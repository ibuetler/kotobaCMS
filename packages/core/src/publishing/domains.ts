import { randomBytes } from 'node:crypto';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { customDomainEntitlements, hostnames, sites, users } from '../db/schema.js';
import { audit } from '../audit.js';
import { checkBanned } from '../auth/banned.js';
import { emails } from '../auth/emails.js';
import { JOBS } from '../media/jobs.js';
import { notifySiteEvent } from '../media/notify.js';
import { checkHostnameDns, type DnsResolver } from './routing.js';
import {
  afterHostnameActivated,
  editorUrl,
  hostnameReady,
  mailOwners,
  primaryHostname,
  refreshSiteStatus,
  type PublishDeps,
} from './service.js';

/**
 * Custom domains (REQUIREMENT.md §4.13): a paid add-on per site. Owners ask,
 * a superadmin enables it (DOM-1); owners then add `www.example.com` (and the
 * bare `example.com` as a redirect), prove it with a TXT record and point it at
 * the platform (DOM-2). The worker verifies with back-off for up to 7 days
 * (DOM-3), the domain becomes primary once its certificate is valid and every
 * other hostname redirects to it (DOM-4), and active domains are re-checked so a
 * domain that moved away stops being served (DOM-6).
 */

type HostnameRow = typeof hostnames.$inferSelect;
type Entitlement = typeof customDomainEntitlements.$inferSelect;

export interface DomainResolver extends DnsResolver {
  resolveTxt(host: string): Promise<string[][]>;
}

/** How long a new domain is checked before giving up (DOM-3). */
export const VERIFY_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** Active custom domains are re-checked this often (DOM-6). */
export const RECHECK_INTERVAL_MS = 6 * 3600 * 1000;
/** A domain whose DNS points elsewhere this long (checked every tick) is deactivated. */
export const DEACTIVATE_AFTER_MS = 30 * 60 * 1000;
/** Delay before the next check of a pending domain: 1 min doubling to 1 h. */
export const domainRetryDelayMs = (attempts: number) =>
  Math.min(60_000 * 2 ** Math.min(attempts, 10), 3600_000);

export const txtRecordName = (hostname: string) => `_kotobacms.${hostname}`;

const DOMAIN_RE =
  /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export type DomainProblem = 'invalid' | 'platform';

/**
 * Lower-case ASCII (punycode) form of what an owner typed, without scheme, path
 * or trailing dot; null when it is not a domain name.
 */
export function normalizeDomain(input: string): string | null {
  let v = input.trim().toLowerCase();
  v = v
    .replace(/^[a-z]+:\/\//, '')
    .split(/[/?#]/)[0]!
    .replace(/\.$/, '');
  if (!v || v.includes('@') || v.includes(':')) return null;
  try {
    v = new URL(`http://${v}/`).hostname;
  } catch {
    return null;
  }
  return DOMAIN_RE.test(v) ? v : null;
}

export function domainProblem(domain: string, baseDomain: string): DomainProblem | null {
  if (domain === baseDomain || domain.endsWith(`.${baseDomain}`)) return 'platform';
  if (baseDomain.endsWith(`.${domain}`)) return 'platform';
  return null;
}

/** The bare domain behind `www.example.com`, which may redirect to it; null otherwise. */
export function apexOf(domain: string): string | null {
  if (!domain.startsWith('www.')) return null;
  const rest = domain.slice(4);
  return rest.includes('.') ? rest : null;
}

// ---- State for the editor -----------------------------------------------------------

export interface DnsRecord {
  type: 'TXT' | 'A' | 'AAAA' | 'CNAME';
  name: string;
  value: string;
  /** CNAME is an alternative to A/AAAA, not an addition. */
  alternative?: boolean;
}

export interface DomainDto {
  id: string;
  hostname: string;
  kind: 'platform' | 'custom' | 'apex_redirect';
  status: HostnameRow['status'];
  certStatus: string | null;
  primary: boolean;
  dnsError: string | null;
  dnsCheckedAt: Date | null;
  /** Pending custom domains: checks stop at this time (DOM-3). */
  checkUntil: Date | null;
  records: DnsRecord[];
}

export interface DomainState {
  entitlement: Pick<
    Entitlement,
    'status' | 'message' | 'requestedAt' | 'decidedAt' | 'reason'
  > | null;
  /** The site was approved once, so a domain can be added. */
  published: boolean;
  domains: DomainDto[];
  /** Whether the platform IPs are configured (records can be shown). */
  configured: boolean;
}

function recordsFor(deps: Pick<PublishDeps, 'config'>, h: HostnameRow): DnsRecord[] {
  if (h.kind === 'platform') return [];
  const { PUBLIC_IPV4: v4, PUBLIC_IPV6: v6, CUSTOM_DOMAIN_CNAME: cname } = deps.config;
  const out: DnsRecord[] = [];
  if (h.verificationToken)
    out.push({ type: 'TXT', name: txtRecordName(h.hostname), value: h.verificationToken });
  if (v4) out.push({ type: 'A', name: h.hostname, value: v4 });
  if (v6) out.push({ type: 'AAAA', name: h.hostname, value: v6 });
  // A bare domain cannot be a CNAME (it has other records); www. can.
  if (cname && h.kind === 'custom' && apexOf(h.hostname))
    out.push({ type: 'CNAME', name: h.hostname, value: cname, alternative: true });
  return out;
}

export async function domainState(
  deps: Pick<PublishDeps, 'db' | 'config'>,
  siteId: string,
): Promise<DomainState | null> {
  const [site] = await deps.db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
  if (!site) return null;
  const [ent] = await deps.db
    .select()
    .from(customDomainEntitlements)
    .where(eq(customDomainEntitlements.siteId, siteId))
    .limit(1);
  const rows = await deps.db.select().from(hostnames).where(eq(hostnames.siteId, siteId));
  const order = { platform: 0, custom: 1, apex_redirect: 2 } as const;
  rows.sort((a, b) => order[a.kind] - order[b.kind]);
  return {
    entitlement: ent
      ? {
          status: ent.status,
          message: ent.message,
          requestedAt: ent.requestedAt,
          decidedAt: ent.decidedAt,
          reason: ent.reason,
        }
      : null,
    published: !!site.approvedAt,
    configured: !!(deps.config.PUBLIC_IPV4 || deps.config.PUBLIC_IPV6),
    domains: rows.map((h) => ({
      id: h.id,
      hostname: h.hostname,
      kind: h.kind,
      status: h.status,
      certStatus: h.certStatus,
      primary: h.isPrimary,
      dnsError: h.dnsError,
      dnsCheckedAt: h.dnsCheckedAt,
      checkUntil:
        h.kind !== 'platform' && h.status === 'pending_dns' && h.verifyStartedAt
          ? new Date(h.verifyStartedAt.getTime() + VERIFY_WINDOW_MS)
          : null,
      records: recordsFor(deps, h),
    })),
  };
}

// ---- Entitlement (DOM-1) --------------------------------------------------------------

async function entitlementOf(deps: Pick<PublishDeps, 'db'>, siteId: string) {
  const [row] = await deps.db
    .select()
    .from(customDomainEntitlements)
    .where(eq(customDomainEntitlements.siteId, siteId))
    .limit(1);
  return row ?? null;
}

export type RequestDomainError = 'already_enabled' | 'already_requested';

/** An owner asks for the add-on; every superadmin gets an email. */
export async function requestCustomDomain(
  deps: PublishDeps,
  input: {
    siteId: string;
    user: { id: string; username: string };
    message: string | null;
    ip?: string | null;
  },
): Promise<{ ok: true } | { ok: false; error: RequestDomainError }> {
  const current = await entitlementOf(deps, input.siteId);
  if (current?.status === 'enabled') return { ok: false, error: 'already_enabled' };
  if (current?.status === 'requested') return { ok: false, error: 'already_requested' };
  const values = {
    status: 'requested' as const,
    requestedBy: input.user.id,
    message: input.message,
    requestedAt: deps.now(),
    decidedBy: null,
    decidedAt: null,
    reason: null,
  };
  await deps.db
    .insert(customDomainEntitlements)
    .values({ siteId: input.siteId, ...values })
    .onConflictDoUpdate({ target: customDomainEntitlements.siteId, set: values });
  await audit(deps.db, {
    action: 'domain.requested',
    actorUserId: input.user.id,
    targetType: 'site',
    targetId: input.siteId,
    ip: input.ip,
  });
  await notifySiteEvent(deps.db, input.siteId, { type: 'site.changed' });

  const [site] = await deps.db.select().from(sites).where(eq(sites.id, input.siteId)).limit(1);
  const admins = await deps.db
    .select({ email: users.email, username: users.username })
    .from(users)
    .where(and(eq(users.isSuperadmin, true), eq(users.status, 'active')));
  for (const a of admins) {
    try {
      await deps.mailer.send(
        emails.customDomainRequested(
          a.email,
          a.username,
          { siteName: site?.name ?? '', requestedBy: input.user.username, message: input.message },
          `${deps.config.appOrigin}/admin?tab=publishing`,
        ),
      );
    } catch (err) {
      deps.log.error({ err, siteId: input.siteId }, 'custom domain request email failed');
    }
  }
  return { ok: true };
}

export type DecideAction = 'enable' | 'decline' | 'end';
export type DecideError = 'not_requested' | 'not_enabled' | 'already_enabled';

/** Superadmin: enable (after payment), decline a request, or end the add-on (DOM-5). */
export async function decideCustomDomain(
  deps: PublishDeps,
  input: {
    siteId: string;
    action: DecideAction;
    reason: string | null;
    by: { id: string };
    ip?: string | null;
  },
): Promise<{ ok: true } | { ok: false; error: DecideError }> {
  const current = await entitlementOf(deps, input.siteId);
  const { action } = input;
  if (action === 'enable' && current?.status === 'enabled')
    return { ok: false, error: 'already_enabled' };
  if (action === 'decline' && current?.status !== 'requested')
    return { ok: false, error: 'not_requested' };
  if (action === 'end' && current?.status !== 'enabled') return { ok: false, error: 'not_enabled' };

  const status = action === 'enable' ? 'enabled' : action === 'decline' ? 'declined' : 'ended';
  const values = {
    status,
    decidedBy: input.by.id,
    decidedAt: deps.now(),
    reason: action === 'enable' ? null : input.reason,
  } as const;
  await deps.db
    .insert(customDomainEntitlements)
    .values({ siteId: input.siteId, requestedAt: deps.now(), ...values })
    .onConflictDoUpdate({ target: customDomainEntitlements.siteId, set: values });

  let fallback: string | null = null;
  if (action === 'end') fallback = await dropCustomDomains(deps, input.siteId);
  await audit(deps.db, {
    action: `domain.${status}`,
    actorUserId: input.by.id,
    targetType: 'site',
    targetId: input.siteId,
    ip: input.ip,
    details: input.reason ? { reason: input.reason } : undefined,
  });
  await notifySiteEvent(deps.db, input.siteId, { type: 'site.changed' });

  const [site] = await deps.db.select().from(sites).where(eq(sites.id, input.siteId)).limit(1);
  if (site) {
    const url = `${editorUrl(deps.config, site.id)}?panel=domain`;
    const reason = input.reason ?? '—';
    await mailOwners(deps, site.id, (to, username) =>
      action === 'enable'
        ? emails.customDomainEnabled(to, username, site.name, url)
        : action === 'decline'
          ? emails.customDomainDeclined(to, username, site.name, reason, url)
          : emails.customDomainEnded(to, username, { siteName: site.name, reason, fallback }, url),
    );
  }
  return { ok: true };
}

// ---- Adding and removing a domain (DOM-2, DOM-5) ------------------------------------

export type AddDomainError =
  | 'not_enabled'
  | 'not_published'
  | 'already_has_domain'
  | 'invalid'
  | 'platform_domain'
  | 'taken'
  | 'banned';

export async function addCustomDomain(
  deps: PublishDeps,
  input: {
    siteId: string;
    user: { id: string };
    domain: string;
    includeApex: boolean;
    ip?: string | null;
  },
): Promise<{ ok: true } | { ok: false; error: AddDomainError }> {
  const domain = normalizeDomain(input.domain);
  if (!domain) return { ok: false, error: 'invalid' };
  if (domainProblem(domain, deps.config.BASE_DOMAIN))
    return { ok: false, error: 'platform_domain' };
  const ent = await entitlementOf(deps, input.siteId);
  if (ent?.status !== 'enabled') return { ok: false, error: 'not_enabled' };
  const [site] = await deps.db.select().from(sites).where(eq(sites.id, input.siteId)).limit(1);
  if (!site?.approvedAt) return { ok: false, error: 'not_published' };
  const apex = input.includeApex ? apexOf(domain) : null;
  const names = apex ? [domain, apex] : [domain];
  if (
    await checkBanned(deps.db, names.join(' '), {
      context: 'custom_domain',
      userId: input.user.id,
      siteId: input.siteId,
    })
  )
    return { ok: false, error: 'banned' };

  const token = `kotobacms-verify-${randomBytes(16).toString('hex')}`;
  const now = deps.now();
  const result = await deps.db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: hostnames.id })
      .from(hostnames)
      .where(and(eq(hostnames.siteId, input.siteId), ne(hostnames.kind, 'platform')))
      .limit(1);
    if (existing.length) return 'already_has_domain' as const;
    const taken = await tx
      .select({ id: hostnames.id })
      .from(hostnames)
      .where(inArray(hostnames.hostname, names))
      .limit(1);
    if (taken.length) return 'taken' as const;
    await tx.insert(hostnames).values(
      names.map((hostname, i) => ({
        siteId: input.siteId,
        hostname,
        kind: i === 0 ? ('custom' as const) : ('apex_redirect' as const),
        status: 'pending_dns' as const,
        verificationToken: token,
        verifyStartedAt: now,
      })),
    );
    await audit(tx, {
      action: 'domain.added',
      actorUserId: input.user.id,
      targetType: 'site',
      targetId: input.siteId,
      ip: input.ip,
      details: { domain, apex },
    });
    return null;
  });
  if (result) return { ok: false, error: result };
  await deps.jobs.send(JOBS.dnsCheck, {}, { startAfter: 5 });
  await notifySiteEvent(deps.db, input.siteId, { type: 'site.changed' });
  return { ok: true };
}

/**
 * Removes the site's custom domains; the platform hostname becomes primary
 * again (DOM-5). Returns the platform hostname.
 */
async function dropCustomDomains(deps: PublishDeps, siteId: string): Promise<string | null> {
  const platform = await deps.db.transaction(async (tx) => {
    const [p] = await tx
      .select()
      .from(hostnames)
      .where(and(eq(hostnames.siteId, siteId), eq(hostnames.kind, 'platform')))
      .limit(1);
    const removed = await tx
      .delete(hostnames)
      .where(and(eq(hostnames.siteId, siteId), ne(hostnames.kind, 'platform')))
      .returning({ primary: hostnames.isPrimary });
    if (p && removed.some((r) => r.primary))
      await tx.update(hostnames).set({ isPrimary: true }).where(eq(hostnames.id, p.id));
    return p ?? null;
  });
  await deps.jobs.send(JOBS.traefikSync, {}, { singletonKey: 'traefik-sync' });
  await refreshSiteStatus(deps, siteId);
  return platform ? `https://${platform.hostname}/` : null;
}

export async function removeCustomDomain(
  deps: PublishDeps,
  input: { siteId: string; user: { id: string }; ip?: string | null },
): Promise<boolean> {
  const rows = await deps.db
    .select({ hostname: hostnames.hostname })
    .from(hostnames)
    .where(and(eq(hostnames.siteId, input.siteId), ne(hostnames.kind, 'platform')));
  if (!rows.length) return false;
  await dropCustomDomains(deps, input.siteId);
  await audit(deps.db, {
    action: 'domain.removed',
    actorUserId: input.user.id,
    targetType: 'site',
    targetId: input.siteId,
    ip: input.ip,
    details: { domains: rows.map((r) => r.hostname) },
  });
  return true;
}

/** "Check now" by an owner: also restarts a check that gave up or a domain that moved away. */
export async function recheckCustomDomain(deps: PublishDeps, siteId: string): Promise<boolean> {
  const rows = await deps.db
    .select()
    .from(hostnames)
    .where(and(eq(hostnames.siteId, siteId), ne(hostnames.kind, 'platform')));
  if (!rows.length) return false;
  for (const h of rows) {
    if (h.status === 'active') continue;
    await deps.db
      .update(hostnames)
      .set({
        status: 'pending_dns',
        verifyStartedAt: deps.now(),
        dnsAttempts: 0,
        dnsFailingSince: null,
        dnsError: h.status === 'inactive' ? null : h.dnsError,
      })
      .where(eq(hostnames.id, h.id));
    await deps.jobs.send(JOBS.dnsCheck, { hostnameId: h.id });
  }
  if (rows.every((h) => h.status === 'active'))
    for (const h of rows) await deps.jobs.send(JOBS.dnsCheck, { hostnameId: h.id });
  await notifySiteEvent(deps.db, siteId, { type: 'site.changed' });
  return true;
}

export type PrimaryError = 'not_found' | 'not_ready';

/** Owners choose which address visitors end up on (DOM-4); it must be served already. */
export async function setPrimaryHostname(
  deps: PublishDeps,
  input: { siteId: string; hostnameId: string; user: { id: string }; ip?: string | null },
): Promise<{ ok: true } | { ok: false; error: PrimaryError }> {
  const [h] = await deps.db
    .select()
    .from(hostnames)
    .where(and(eq(hostnames.id, input.hostnameId), eq(hostnames.siteId, input.siteId)))
    .limit(1);
  if (!h || h.kind === 'apex_redirect') return { ok: false, error: 'not_found' };
  if (!hostnameReady(h)) return { ok: false, error: 'not_ready' };
  if (!h.isPrimary) {
    await makePrimary(deps, h);
    await audit(deps.db, {
      action: 'domain.primary',
      actorUserId: input.user.id,
      targetType: 'site',
      targetId: input.siteId,
      ip: input.ip,
      details: { hostname: h.hostname },
    });
  }
  return { ok: true };
}

async function makePrimary(deps: PublishDeps, h: HostnameRow) {
  await deps.db.transaction(async (tx) => {
    await tx
      .update(hostnames)
      .set({ isPrimary: false })
      .where(and(eq(hostnames.siteId, h.siteId), ne(hostnames.id, h.id)));
    await tx.update(hostnames).set({ isPrimary: true }).where(eq(hostnames.id, h.id));
  });
  await refreshSiteStatus(deps, h.siteId);
}

/**
 * Called when a hostname's certificate becomes valid: a site's first custom
 * domain becomes its primary address, and owners hear about it (DOM-4).
 */
export async function onCertificateValid(deps: PublishDeps, hostnameId: string) {
  const [h] = await deps.db.select().from(hostnames).where(eq(hostnames.id, hostnameId)).limit(1);
  if (!h || h.kind !== 'custom' || h.isPrimary) return;
  const current = await primaryHostname(deps.db, h.siteId);
  if (current?.kind === 'custom') return;
  await makePrimary(deps, h);
  deps.log.info({ hostname: h.hostname }, 'custom domain is now the primary address');
  const [site] = await deps.db.select().from(sites).where(eq(sites.id, h.siteId)).limit(1);
  if (site)
    await mailOwners(deps, site.id, (to, username) =>
      emails.customDomainLive(to, username, site.name, `https://${h.hostname}/`),
    );
}

// ---- Verification and re-checks (DOM-3, DOM-6) --------------------------------------

const NO_RECORD = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN', 'ENONAME']);

/** Whether `_kotobacms.<host>` carries the token: null = yes, else a reason. */
export async function checkTxt(
  resolver: DomainResolver,
  hostname: string,
  token: string,
): Promise<string | null> {
  let records: string[][];
  try {
    records = await resolver.resolveTxt(txtRecordName(hostname));
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'ERROR';
    if (NO_RECORD.has(code)) return 'txt_missing';
    return `dns_${code.toLowerCase()}`;
  }
  if (!records.length) return 'txt_missing';
  return records.some((chunks) => chunks.join('').trim() === token) ? null : 'txt_wrong';
}

/** DNS answers that really say "not here" (not a timeout or a broken resolver). */
const DEFINITE = new Set(['no_records', 'wrong_address']);

export interface DomainCheckResult {
  activated: string[];
  deactivated: string[];
  gaveUp: string[];
}

/**
 * One round of custom-domain checks: pending domains whose back-off has passed
 * (or `hostnameId`, at once) are verified; active ones are re-checked every few
 * hours, and every round while they fail.
 */
export async function runCustomDomainChecks(
  deps: PublishDeps,
  resolver: DomainResolver,
  hostnameId?: string,
): Promise<DomainCheckResult> {
  const rows = await deps.db
    .select({ h: hostnames, site: { name: sites.name, status: sites.status } })
    .from(hostnames)
    .innerJoin(sites, eq(sites.id, hostnames.siteId))
    .where(
      and(
        ne(hostnames.kind, 'platform'),
        inArray(hostnames.status, ['pending_dns', 'active']),
        ne(sites.status, 'deleted'),
        hostnameId ? eq(hostnames.id, hostnameId) : undefined,
      ),
    );
  const out: DomainCheckResult = { activated: [], deactivated: [], gaveUp: [] };
  const ips = { v4: deps.config.PUBLIC_IPV4, v6: deps.config.PUBLIC_IPV6 };
  const now = deps.now();

  for (const { h, site } of rows) {
    const last = h.dnsCheckedAt?.getTime() ?? 0;
    if (h.status === 'pending_dns') {
      if (!hostnameId && now.getTime() - last < domainRetryDelayMs(h.dnsAttempts)) continue;
      const [txt, addr] = await Promise.all([
        h.verificationToken
          ? checkTxt(resolver, h.hostname, h.verificationToken)
          : Promise.resolve('txt_missing'),
        checkHostnameDns(resolver, h.hostname, ips),
      ]);
      if (!txt && addr.ok) {
        const [updated] = await deps.db
          .update(hostnames)
          .set({
            status: 'active',
            dnsCheckedAt: now,
            dnsError: null,
            dnsAttempts: 0,
            dnsFailingSince: null,
            activatedAt: now,
            certStatus: 'pending',
            certError: null,
          })
          .where(and(eq(hostnames.id, h.id), eq(hostnames.status, 'pending_dns')))
          .returning({ id: hostnames.id });
        if (!updated) continue;
        deps.log.info({ hostname: h.hostname }, 'custom domain verified; activating route');
        out.activated.push(h.hostname);
        await afterHostnameActivated(deps, h.id);
        await notifySiteEvent(deps.db, h.siteId, { type: 'site.changed' });
        continue;
      }
      const error = [txt, addr.error].filter(Boolean).join(',');
      const expired =
        now.getTime() - (h.verifyStartedAt ?? h.createdAt).getTime() >= VERIFY_WINDOW_MS;
      await deps.db
        .update(hostnames)
        .set({
          dnsCheckedAt: now,
          dnsError: error,
          dnsAttempts: h.dnsAttempts + 1,
          ...(expired ? { status: 'inactive' as const } : {}),
        })
        .where(eq(hostnames.id, h.id));
      if (expired) {
        out.gaveUp.push(h.hostname);
        await problemMail(deps, h, site.name, 'timeout');
      }
      if (hostnameId || expired) await notifySiteEvent(deps.db, h.siteId, { type: 'site.changed' });
      continue;
    }

    // Active: re-check that it still points here (DOM-6).
    if (!hostnameId && !h.dnsFailingSince && now.getTime() - last < RECHECK_INTERVAL_MS) continue;
    const addr = await checkHostnameDns(resolver, h.hostname, ips);
    if (addr.ok) {
      await deps.db
        .update(hostnames)
        .set({ dnsCheckedAt: now, dnsError: null, dnsFailingSince: null })
        .where(eq(hostnames.id, h.id));
      continue;
    }
    if (!DEFINITE.has(addr.error ?? '')) {
      // The resolver failed: say so, but never take a domain down for it.
      await deps.db
        .update(hostnames)
        .set({ dnsCheckedAt: now, dnsError: addr.error })
        .where(eq(hostnames.id, h.id));
      continue;
    }
    const since = h.dnsFailingSince ?? now;
    if (now.getTime() - since.getTime() < DEACTIVATE_AFTER_MS) {
      await deps.db
        .update(hostnames)
        .set({ dnsCheckedAt: now, dnsError: addr.error, dnsFailingSince: since })
        .where(eq(hostnames.id, h.id));
      continue;
    }
    await deactivate(deps, h, 'dns_changed');
    out.deactivated.push(h.hostname);
    await problemMail(deps, h, site.name, 'dns_changed');
  }
  return out;
}

/** Stops serving a custom domain; the platform hostname takes over as primary. */
async function deactivate(deps: PublishDeps, h: HostnameRow, reason: string) {
  await deps.db.transaction(async (tx) => {
    await tx
      .update(hostnames)
      .set({
        status: 'inactive',
        isPrimary: false,
        dnsError: reason,
        dnsCheckedAt: deps.now(),
        dnsFailingSince: null,
        certStatus: null,
        certError: null,
      })
      .where(eq(hostnames.id, h.id));
    if (h.isPrimary)
      await tx
        .update(hostnames)
        .set({ isPrimary: true })
        .where(and(eq(hostnames.siteId, h.siteId), eq(hostnames.kind, 'platform')));
  });
  deps.log.warn({ hostname: h.hostname, reason }, 'custom domain deactivated');
  await audit(deps.db, {
    action: 'domain.deactivated',
    targetType: 'site',
    targetId: h.siteId,
    details: { hostname: h.hostname, reason },
  });
  await deps.jobs.send(JOBS.traefikSync, {}, { singletonKey: 'traefik-sync' });
  await refreshSiteStatus(deps, h.siteId);
}

async function problemMail(
  deps: PublishDeps,
  h: HostnameRow,
  siteName: string,
  kind: 'timeout' | 'dns_changed',
) {
  const platform = await deps.db
    .select({ hostname: hostnames.hostname, status: hostnames.status })
    .from(hostnames)
    .where(and(eq(hostnames.siteId, h.siteId), eq(hostnames.kind, 'platform')))
    .limit(1);
  const fallback = platform[0]?.status === 'active' ? `https://${platform[0].hostname}/` : null;
  const url = `${editorUrl(deps.config, h.siteId)}?panel=domain`;
  await mailOwners(deps, h.siteId, (to, username) =>
    emails.customDomainProblem(to, username, { siteName, domain: h.hostname, kind, fallback }, url),
  );
}
