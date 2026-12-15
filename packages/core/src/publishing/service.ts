import { mkdir, rename, rm } from 'node:fs/promises';
import { and, desc, eq, inArray, isNotNull, max } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { Config } from '../config.js';
import type { Db, DbOrTx } from '../db/client.js';
import { hostnames, publishes, siteMembers, sites, users } from '../db/schema.js';
import type { Mailer, MailMessage } from '../mailer.js';
import { audit } from '../audit.js';
import { checkBanned } from '../auth/banned.js';
import { emails } from '../auth/emails.js';
import { headCommit } from '../sites/history.js';
import { git } from '../sites/git.js';
import { siteRepoDir } from '../sites/workspace.js';
import { JOBS, type JobQueue } from '../media/jobs.js';
import { notifySiteEvent } from '../media/notify.js';
import {
  exportCommit,
  publishedRoot,
  removeSnapshot,
  snapshotDir,
  snapshotText,
  switchCurrent,
} from './snapshot.js';

export interface PublishLog {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface PublishDeps {
  db: Db;
  config: Config;
  mailer: Mailer;
  jobs: JobQueue;
  log: PublishLog;
  now(): Date;
}

type SiteStatus = (typeof sites.$inferSelect)['status'];
type HostnameRow = typeof hostnames.$inferSelect;
export type PublishRow = typeof publishes.$inferSelect;

export const editorUrl = (config: Config, siteId: string) => `${config.appOrigin}/sites/${siteId}`;

/** Owners with a verified email address, for publishing notifications (MAIL-1). */
async function owners(db: DbOrTx, siteId: string) {
  return db
    .select({ email: users.email, username: users.username })
    .from(siteMembers)
    .innerJoin(users, eq(users.id, siteMembers.userId))
    .where(
      and(
        eq(siteMembers.siteId, siteId),
        eq(siteMembers.role, 'owner'),
        eq(users.status, 'active'),
        isNotNull(users.emailVerifiedAt),
      ),
    );
}

export async function mailOwners(
  deps: Pick<PublishDeps, 'db' | 'mailer' | 'log'>,
  siteId: string,
  make: (to: string, username: string) => MailMessage,
): Promise<void> {
  for (const o of await owners(deps.db, siteId)) {
    try {
      await deps.mailer.send(make(o.email, o.username));
    } catch (err) {
      deps.log.error({ err, siteId }, 'publishing email failed');
    }
  }
}

export async function primaryHostname(db: DbOrTx, siteId: string): Promise<HostnameRow | null> {
  const [row] = await db
    .select()
    .from(hostnames)
    .where(and(eq(hostnames.siteId, siteId), eq(hostnames.isPrimary, true)))
    .limit(1);
  return row ?? null;
}

/** Whether a hostname serves the site with a valid certificate. */
export const hostnameReady = (h: Pick<HostnameRow, 'status' | 'certStatus'> | null) =>
  !!h && h.status === 'active' && h.certStatus === 'valid';

/**
 * Derives the site status from approval, DNS and certificate (PUB-3): never
 * approved → draft or pending_approval; approved → pending_dns until the primary
 * hostname is active with a valid certificate, then live. Suspended and deleted
 * sites are left alone. Emails owners when the site goes live.
 */
export async function refreshSiteStatus(
  deps: Pick<PublishDeps, 'db' | 'config' | 'mailer' | 'log'>,
  siteId: string,
): Promise<SiteStatus | null> {
  const [site] = await deps.db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
  if (!site) return null;
  if (site.status === 'suspended' || site.status === 'deleted') return site.status;
  let next: SiteStatus;
  if (!site.approvedAt) {
    const [pending] = await deps.db
      .select({ id: publishes.id })
      .from(publishes)
      .where(and(eq(publishes.siteId, siteId), eq(publishes.status, 'pending_approval')))
      .limit(1);
    next = pending ? 'pending_approval' : 'draft';
  } else {
    next = hostnameReady(await primaryHostname(deps.db, siteId)) ? 'live' : 'pending_dns';
  }
  if (next !== site.status) {
    await deps.db.update(sites).set({ status: next }).where(eq(sites.id, siteId));
    if (next === 'live') {
      const host = await primaryHostname(deps.db, siteId);
      await mailOwners(deps, siteId, (to, username) =>
        emails.siteLive(to, username, site.name, `https://${host?.hostname ?? ''}/`),
      );
    }
  }
  await notifySiteEvent(deps.db, siteId, { type: 'site.changed' });
  return next;
}

/**
 * Puts the primary hostname into the DNS queue (first publish, PUB-3). With
 * WILDCARD_DNS the record already exists, so it is activated straight away
 * once approved instead.
 */
async function queueHostname(deps: PublishDeps, db: DbOrTx, siteId: string) {
  const host = await primaryHostname(db, siteId);
  if (!host || host.status !== 'reserved') return;
  if (deps.config.WILDCARD_DNS) return;
  await db.update(hostnames).set({ status: 'pending_dns' }).where(eq(hostnames.id, host.id));
}

async function activateWildcardHostname(deps: PublishDeps, siteId: string): Promise<boolean> {
  if (!deps.config.WILDCARD_DNS) return false;
  const host = await primaryHostname(deps.db, siteId);
  if (!host || host.kind !== 'platform' || host.status === 'active') return false;
  await deps.db
    .update(hostnames)
    .set({ status: 'active', activatedAt: deps.now(), certStatus: 'pending', dnsError: null })
    .where(eq(hostnames.id, host.id));
  return true;
}

/** Follow-up jobs after a hostname became active: route it, then watch its certificate. */
export async function afterHostnameActivated(deps: Pick<PublishDeps, 'jobs'>, hostnameId: string) {
  await deps.jobs.send(JOBS.traefikSync, {}, { singletonKey: 'traefik-sync' });
  await deps.jobs.send(JOBS.certCheck, { hostnameId, attempt: 0 }, { startAfter: 20 });
}

async function makeLive(deps: PublishDeps, db: DbOrTx, siteId: string, n: number) {
  await switchCurrent(deps.config.DATA_DIR, siteId, n);
  await db.update(sites).set({ livePublishN: n }).where(eq(sites.id, siteId));
}

export type PublishError = 'nothing_to_publish' | 'banned' | 'suspended';

export type PublishResult =
  | { ok: true; n: number; status: 'published' | 'pending_approval' }
  | { ok: false; error: PublishError };

/**
 * Publish (PUB-2): banned-word scan of the exported text → snapshot as
 * `publish-<n>` → live at once, or waiting for approval on the first publish and
 * under re-review (PUB-3, PUB-4). A newer request replaces a pending one.
 */
export async function requestPublish(
  deps: PublishDeps,
  input: {
    siteId: string;
    user: { id: string; username: string };
    showcaseOptIn?: boolean;
    ip?: string | null;
  },
): Promise<PublishResult> {
  const { siteId, user } = input;
  const dataDir = deps.config.DATA_DIR;
  const repo = siteRepoDir(dataDir, siteId);

  const result = await deps.db.transaction(async (tx) => {
    // One publish per site at a time; numbering and the snapshot depend on it.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`publish:${siteId}`}))`);
    const [site] = await tx.select().from(sites).where(eq(sites.id, siteId)).limit(1);
    if (!site || site.status === 'deleted') throw new Error('site not found');
    if (site.status === 'suspended') return { ok: false, error: 'suspended' } as const;

    const commit = await headCommit(repo);
    const recent = await tx
      .select()
      .from(publishes)
      .where(
        and(
          eq(publishes.siteId, siteId),
          inArray(publishes.status, ['published', 'pending_approval']),
        ),
      )
      .orderBy(desc(publishes.n));
    const pending = recent.filter((p) => p.status === 'pending_approval');
    const live = recent.find((p) => p.n === site.livePublishN);
    if (pending.some((p) => p.commit === commit) || (!pending.length && live?.commit === commit)) {
      return { ok: false, error: 'nothing_to_publish' } as const;
    }

    const [{ last }] = (await tx
      .select({ last: max(publishes.n) })
      .from(publishes)
      .where(eq(publishes.siteId, siteId))) as [{ last: number | null }];
    const n = (last ?? 0) + 1;
    const dest = snapshotDir(dataDir, siteId, n);
    const staging = `${dest}.tmp`;
    await rm(staging, { recursive: true, force: true });
    await rm(dest, { recursive: true, force: true });
    await mkdir(publishedRoot(dataDir, siteId), { recursive: true });
    try {
      const files = await exportCommit(repo, commit, staging);
      const hit = await checkBanned(tx, await snapshotText(files), {
        context: 'publish',
        userId: user.id,
        siteId,
      });
      if (hit) {
        await rm(staging, { recursive: true, force: true });
        return { ok: false, error: 'banned' } as const;
      }
      await rename(staging, dest);
    } catch (err) {
      await rm(staging, { recursive: true, force: true });
      throw err;
    }
    await git(repo, ['tag', '-f', `publish-${n}`, commit]);

    const needsApproval = !site.approvedAt || site.reReview;
    for (const p of pending) {
      await tx.update(publishes).set({ status: 'superseded' }).where(eq(publishes.id, p.id));
      await removeSnapshot(dataDir, siteId, p.n);
    }
    await tx.insert(publishes).values({
      siteId,
      n,
      commit,
      status: needsApproval ? 'pending_approval' : 'published',
      publishedBy: user.id,
      reReview: !!site.approvedAt && site.reReview,
    });
    if (input.showcaseOptIn !== undefined) {
      await tx
        .update(sites)
        .set({ showcaseOptIn: input.showcaseOptIn })
        .where(eq(sites.id, siteId));
    }
    if (needsApproval) {
      if (!site.approvedAt) await queueHostname(deps, tx, siteId);
    } else {
      await makeLive(deps, tx, siteId, n);
    }
    await audit(tx, {
      action: needsApproval ? 'site.publish_requested' : 'site.published',
      actorUserId: user.id,
      targetType: 'site',
      targetId: siteId,
      ip: input.ip,
      details: { n, commit },
    });
    return { ok: true, n, status: needsApproval ? 'pending_approval' : 'published' } as const;
  });

  if (result.ok) {
    await refreshSiteStatus(deps, siteId);
    if (result.status === 'published') await deps.jobs.send(JOBS.thumbnail, { siteId });
    else {
      await deps.jobs.send(JOBS.dnsCheck, {});
      await mailApprovers(deps, siteId, user.username);
    }
  }
  return result;
}

/** Tells every active superadmin that a publish waits for approval (MOD-5). */
async function mailApprovers(deps: PublishDeps, siteId: string, requestedBy: string) {
  const [site] = await deps.db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
  if (!site) return;
  const host = await primaryHostname(deps.db, siteId);
  const admins = await deps.db
    .select({ email: users.email, username: users.username })
    .from(users)
    .where(and(eq(users.isSuperadmin, true), eq(users.status, 'active')));
  const p = {
    siteName: site.name,
    hostname: host?.hostname ?? null,
    requestedBy,
    reReview: !!site.approvedAt && site.reReview,
  };
  for (const a of admins) {
    try {
      await deps.mailer.send(
        emails.approvalRequested(
          a.email,
          a.username,
          p,
          `${deps.config.appOrigin}/admin?tab=publishing`,
        ),
      );
    } catch (err) {
      deps.log.error({ err, siteId }, 'approval request email failed');
    }
  }
}

/** Superadmin approval of a pending publish (PUB-3, PUB-4, MOD-5). */
export async function approvePublish(
  deps: PublishDeps,
  publishId: string,
  by: { id: string; ip?: string | null },
): Promise<boolean> {
  const approved = await deps.db.transaction(async (tx) => {
    const [p] = await tx.select().from(publishes).where(eq(publishes.id, publishId)).limit(1);
    if (!p) return null;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`publish:${p.siteId}`}))`);
    const [current] = await tx
      .update(publishes)
      .set({ status: 'published', approvedBy: by.id, reviewedAt: deps.now() })
      .where(and(eq(publishes.id, publishId), eq(publishes.status, 'pending_approval')))
      .returning();
    if (!current) return null;
    const [site] = await tx.select().from(sites).where(eq(sites.id, p.siteId)).limit(1);
    if (!site || site.status === 'deleted') return null;
    await tx
      .update(sites)
      .set({ approvedAt: site.approvedAt ?? deps.now(), reReview: false })
      .where(eq(sites.id, site.id));
    await makeLive(deps, tx, site.id, current.n);
    await audit(tx, {
      action: 'site.publish_approved',
      actorUserId: by.id,
      targetType: 'site',
      targetId: site.id,
      ip: by.ip,
      details: { n: current.n },
    });
    return site;
  });
  if (!approved) return false;

  if (await activateWildcardHostname(deps, approved.id)) {
    const host = await primaryHostname(deps.db, approved.id);
    if (host) await afterHostnameActivated(deps, host.id);
  }
  await refreshSiteStatus(deps, approved.id);
  await deps.jobs.send(JOBS.thumbnail, { siteId: approved.id });
  await mailOwners(deps, approved.id, (to, username) =>
    emails.publishApproved(to, username, approved.name, editorUrl(deps.config, approved.id)),
  );
  return true;
}

/** Superadmin rejection of a pending publish, with the reason sent to owners (MOD-5). */
export async function rejectPublish(
  deps: PublishDeps,
  publishId: string,
  by: { id: string; ip?: string | null },
  reason: string,
): Promise<boolean> {
  const [p] = await deps.db
    .update(publishes)
    .set({ status: 'rejected', approvedBy: by.id, reviewedAt: deps.now(), rejectReason: reason })
    .where(and(eq(publishes.id, publishId), eq(publishes.status, 'pending_approval')))
    .returning();
  if (!p) return false;
  await removeSnapshot(deps.config.DATA_DIR, p.siteId, p.n);
  const [site] = await deps.db.select().from(sites).where(eq(sites.id, p.siteId)).limit(1);
  if (site && !site.approvedAt) {
    // Never approved: take the hostname out of the DNS queue again.
    const host = await primaryHostname(deps.db, site.id);
    if (host?.status === 'pending_dns') {
      await deps.db
        .update(hostnames)
        .set({ status: 'reserved', dnsError: null })
        .where(eq(hostnames.id, host.id));
    }
  }
  await audit(deps.db, {
    action: 'site.publish_rejected',
    actorUserId: by.id,
    targetType: 'site',
    targetId: p.siteId,
    ip: by.ip,
    details: { n: p.n, reason },
  });
  await refreshSiteStatus(deps, p.siteId);
  if (site) {
    await mailOwners(deps, site.id, (to, username) =>
      emails.publishRejected(to, username, site.name, reason, editorUrl(deps.config, site.id)),
    );
  }
  return true;
}

export type RollbackError = 'not_found' | 'not_live' | 'suspended' | 'already_live';

/** Makes an earlier publish live again (PUB-5). */
export async function rollbackPublish(
  deps: PublishDeps,
  input: { siteId: string; n: number; user: { id: string }; ip?: string | null },
): Promise<{ ok: true } | { ok: false; error: RollbackError }> {
  const result = await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`publish:${input.siteId}`}))`);
    const [site] = await tx.select().from(sites).where(eq(sites.id, input.siteId)).limit(1);
    if (!site || site.status === 'deleted') return { ok: false, error: 'not_found' } as const;
    if (site.status === 'suspended') return { ok: false, error: 'suspended' } as const;
    if (!site.approvedAt) return { ok: false, error: 'not_live' } as const;
    const [p] = await tx
      .select()
      .from(publishes)
      .where(
        and(
          eq(publishes.siteId, input.siteId),
          eq(publishes.n, input.n),
          eq(publishes.status, 'published'),
        ),
      )
      .limit(1);
    if (!p) return { ok: false, error: 'not_found' } as const;
    if (site.livePublishN === p.n) return { ok: false, error: 'already_live' } as const;
    await makeLive(deps, tx, site.id, p.n);
    await audit(tx, {
      action: 'site.rollback',
      actorUserId: input.user.id,
      targetType: 'site',
      targetId: site.id,
      ip: input.ip,
      details: { n: p.n, from: site.livePublishN },
    });
    return { ok: true } as const;
  });
  if (result.ok) {
    await notifySiteEvent(deps.db, input.siteId, { type: 'site.changed' });
    await deps.jobs.send(JOBS.thumbnail, { siteId: input.siteId });
  }
  return result;
}

// ---- Editor view (ED-8) --------------------------------------------------------

export type PublishState =
  'unpublished' | 'waiting_approval' | 'waiting_dns' | 'waiting_certificate' | 'live' | 'suspended';

export interface PublishingDto {
  state: PublishState;
  siteStatus: SiteStatus;
  /** The draft has commits that are not live (or pending). */
  changesPending: boolean;
  hostname: string | null;
  url: string | null;
  hostnameStatus: string | null;
  certStatus: string | null;
  showcaseOptIn: boolean;
  live: { n: number; commit: string; at: Date } | null;
  pending: { n: number; commit: string; at: Date; reReview: boolean } | null;
  publishes: {
    n: number;
    status: PublishRow['status'];
    commit: string;
    at: Date;
    by: string | null;
    rejectReason: string | null;
    live: boolean;
  }[];
}

export async function publishingState(
  deps: Pick<PublishDeps, 'db' | 'config'>,
  siteId: string,
): Promise<PublishingDto | null> {
  const [site] = await deps.db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
  if (!site) return null;
  const host = await primaryHostname(deps.db, siteId);
  const rows = await deps.db
    .select({ p: publishes, by: users.username })
    .from(publishes)
    .leftJoin(users, eq(users.id, publishes.publishedBy))
    .where(and(eq(publishes.siteId, siteId)))
    .orderBy(desc(publishes.n))
    .limit(50);
  const live = rows.find((r) => r.p.n === site.livePublishN)?.p ?? null;
  const pending = rows.find((r) => r.p.status === 'pending_approval')?.p ?? null;
  let head: string | null = null;
  try {
    head = await headCommit(siteRepoDir(deps.config.DATA_DIR, siteId));
  } catch {
    // workspace missing: treat as no changes
  }
  const latest = pending ?? live;
  let state: PublishState;
  if (site.status === 'suspended') state = 'suspended';
  else if (pending) state = 'waiting_approval';
  else if (!site.approvedAt) state = 'unpublished';
  else if (host?.status !== 'active') state = 'waiting_dns';
  else if (host.certStatus !== 'valid') state = 'waiting_certificate';
  else state = 'live';
  return {
    state,
    siteStatus: site.status,
    changesPending: !!head && head !== latest?.commit,
    hostname: host?.hostname ?? null,
    url: host ? `https://${host.hostname}/` : null,
    hostnameStatus: host?.status ?? null,
    certStatus: host?.certStatus ?? null,
    showcaseOptIn: site.showcaseOptIn,
    live: live ? { n: live.n, commit: live.commit, at: live.reviewedAt ?? live.createdAt } : null,
    pending: pending
      ? { n: pending.n, commit: pending.commit, at: pending.createdAt, reReview: pending.reReview }
      : null,
    publishes: rows
      .filter((r) => r.p.status !== 'superseded')
      .map(({ p, by }) => ({
        n: p.n,
        status: p.status,
        commit: p.commit,
        at: p.createdAt,
        by,
        rejectReason: p.rejectReason,
        live: p.n === site.livePublishN,
      })),
  };
}
