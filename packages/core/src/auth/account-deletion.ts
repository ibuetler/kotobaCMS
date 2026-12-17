import { rm } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, gte, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { audit } from '../audit.js';
import type { Db } from '../db/client.js';
import { emailTokens, featureRequests, sessions, siteMembers, sites, users } from '../db/schema.js';
import type { Mailer } from '../mailer.js';
import { confirmPassword } from './accounts.js';
import { sendLater, type AuthContext, type RequestMeta } from './context.js';
import { emails } from './emails.js';
import type { SessionUser } from './sessions.js';
import { twoFactorStatus, useRecoveryCode, verifyTotpLogin } from './twofactor.js';

/** A deleted account can be restored this long (by a superadmin); then it is removed. */
export const ACCOUNT_RESTORE_DAYS = 30;
/** The "removed for good soon" email goes out this many days before (DEL-3). */
export const ACCOUNT_PURGE_NOTICE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export type DeleteAccountError =
  'wrong_password' | 'code_required' | 'wrong_code' | 'superadmin' | 'not_found';

export interface AccountDeletion {
  /** Sites this user owned alone: deleted with the account (restorable for 30 days). */
  deletedSites: string[];
  /** Sites with another owner: the user is no longer a member. */
  leftSites: string[];
  purgeAt: Date;
}

const purgeDate = (deletedAt: Date) =>
  new Date(deletedAt.getTime() + ACCOUNT_RESTORE_DAYS * DAY_MS);

/**
 * Takes an account out of service (DEL-2): sites the user owns alone are deleted (with
 * the usual grace period), memberships of other sites end, every session ends and the
 * user can no longer sign in. The row stays for the grace period so a superadmin can
 * restore it; purgeDeletedAccounts removes it for good.
 */
async function retireAccount(
  ctx: AuthContext,
  target: SessionUser,
  actorId: string,
  meta: RequestMeta,
): Promise<AccountDeletion> {
  const now = ctx.now();
  const result = await ctx.db.transaction(async (tx) => {
    const memberships = await tx
      .select({
        siteId: sites.id,
        name: sites.name,
        status: sites.status,
        role: siteMembers.role,
        otherOwners: sql<number>`(select count(*) from ${siteMembers} o where o.site_id = ${sites.id} and o.role = 'owner' and o.user_id <> ${target.id})::int`,
      })
      .from(siteMembers)
      .innerJoin(sites, eq(sites.id, siteMembers.siteId))
      .where(and(eq(siteMembers.userId, target.id), isNull(sites.templateId)));
    const deletedSites: string[] = [];
    const leftSites: string[] = [];
    for (const m of memberships) {
      if (m.role === 'owner' && m.otherOwners === 0) {
        // Kept as a member, so restoring the account can bring the site back.
        if (m.status !== 'deleted') {
          await tx
            .update(sites)
            .set({ status: 'deleted', deletedFrom: m.status, deletedAt: now })
            .where(eq(sites.id, m.siteId));
          deletedSites.push(m.siteId);
        }
      } else {
        await tx
          .delete(siteMembers)
          .where(and(eq(siteMembers.siteId, m.siteId), eq(siteMembers.userId, target.id)));
        leftSites.push(m.siteId);
      }
    }
    await tx
      .update(users)
      .set({ status: 'deleted', deletedAt: now, purgeNoticeAt: null })
      .where(eq(users.id, target.id));
    await tx.delete(sessions).where(eq(sessions.userId, target.id));
    await tx.delete(emailTokens).where(eq(emailTokens.userId, target.id));
    return { deletedSites, leftSites, names: memberships };
  });
  await audit(ctx.db, {
    action: 'user.delete',
    actorUserId: actorId,
    targetType: 'user',
    targetId: target.id,
    ip: meta.ip,
    details: { deletedSites: result.deletedSites, leftSites: result.leftSites },
  });
  const purgeAt = purgeDate(now);
  const names = (ids: string[]) =>
    result.names.filter((m) => ids.includes(m.siteId)).map((m) => m.name);
  sendLater(
    ctx,
    emails.accountDeleted(target.email, target.username, {
      purgeAt,
      deletedSites: names(result.deletedSites),
      leftSites: names(result.leftSites),
      byOperator: actorId !== target.id,
    }),
  );
  return { deletedSites: result.deletedSites, leftSites: result.leftSites, purgeAt };
}

/**
 * The user deletes their own account. Confirmed with the password and, when two-factor
 * authentication is on, an authenticator code or a recovery code. Superadmins cannot
 * delete their own account (another superadmin can, after removing the role).
 */
export async function deleteOwnAccount(
  ctx: AuthContext,
  user: SessionUser,
  input: { password: string; code?: string },
  meta: RequestMeta,
): Promise<({ ok: true } & AccountDeletion) | { ok: false; error: DeleteAccountError }> {
  if (user.isSuperadmin) return { ok: false, error: 'superadmin' };
  if (!(await confirmPassword(user, input.password))) return { ok: false, error: 'wrong_password' };
  const factors = await twoFactorStatus(ctx.db, user.id);
  if (factors.enabled) {
    const code = (input.code ?? '').trim();
    if (!code) return { ok: false, error: 'code_required' };
    const ok =
      (factors.totp && /^\d{6}$/.test(code.replace(/\s/g, ''))
        ? await verifyTotpLogin(ctx, user.id, code.replace(/\s/g, ''))
        : false) || (await useRecoveryCode(ctx, user.id, code));
    if (!ok) return { ok: false, error: 'wrong_code' };
  }
  return { ok: true, ...(await retireAccount(ctx, user, user.id, meta)) };
}

/** A superadmin deletes another user's account (DEL-2). */
export async function deleteAccountAsAdmin(
  ctx: AuthContext,
  actor: Pick<SessionUser, 'id'>,
  userId: string,
  meta: RequestMeta,
): Promise<({ ok: true } & AccountDeletion) | { ok: false; error: DeleteAccountError }> {
  const [target] = await ctx.db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!target || target.status === 'deleted') return { ok: false, error: 'not_found' };
  if (target.isSuperadmin || target.id === actor.id) return { ok: false, error: 'superadmin' };
  return { ok: true, ...(await retireAccount(ctx, target, actor.id, meta)) };
}

/**
 * Brings a deleted account back within the grace period, with the sites that were
 * deleted together with it (not those the user had deleted before). Returns those sites.
 */
export async function restoreAccount(
  ctx: AuthContext,
  actor: Pick<SessionUser, 'id'>,
  userId: string,
  meta: RequestMeta,
): Promise<{ ok: true; restoredSites: string[] } | { ok: false; error: 'not_found' }> {
  const [target] = await ctx.db.select().from(users).where(eq(users.id, userId)).limit(1);
  const since = new Date(ctx.now().getTime() - ACCOUNT_RESTORE_DAYS * DAY_MS);
  if (!target || target.status !== 'deleted' || !target.deletedAt || target.deletedAt < since)
    return { ok: false, error: 'not_found' };
  const restoredSites = await ctx.db.transaction(async (tx) => {
    const owned = await tx
      .select({ id: sites.id, deletedFrom: sites.deletedFrom })
      .from(siteMembers)
      .innerJoin(sites, eq(sites.id, siteMembers.siteId))
      .where(
        and(
          eq(siteMembers.userId, target.id),
          eq(siteMembers.role, 'owner'),
          eq(sites.status, 'deleted'),
          eq(sites.deletedAt, target.deletedAt!),
        ),
      );
    for (const s of owned) {
      await tx
        .update(sites)
        .set({ status: s.deletedFrom ?? 'draft', deletedFrom: null, deletedAt: null })
        .where(eq(sites.id, s.id));
    }
    await tx
      .update(users)
      .set({ status: 'active', deletedAt: null, purgeNoticeAt: null })
      .where(eq(users.id, target.id));
    return owned.map((s) => s.id);
  });
  await audit(ctx.db, {
    action: 'user.restore',
    actorUserId: actor.id,
    targetType: 'user',
    targetId: target.id,
    ip: meta.ip,
    details: { restoredSites },
  });
  return { ok: true, restoredSites };
}

export interface DeletedAccount {
  id: string;
  username: string;
  email: string;
  deletedAt: Date;
  purgeAt: Date;
}

/** Accounts that can still be restored, newest first (superadmin console). */
export async function listDeletedAccounts(db: Db, now: Date): Promise<DeletedAccount[]> {
  const since = new Date(now.getTime() - ACCOUNT_RESTORE_DAYS * DAY_MS);
  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      email: users.email,
      deletedAt: users.deletedAt,
    })
    .from(users)
    .where(and(eq(users.status, 'deleted'), gte(users.deletedAt, since)))
    .orderBy(sql`${users.deletedAt} desc`);
  return rows.map((r) => ({ ...r, deletedAt: r.deletedAt!, purgeAt: purgeDate(r.deletedAt!) }));
}

/** Emails users whose account is removed for good in the next few days (DEL-3). */
export async function sendAccountPurgeNotices(deps: {
  db: Db;
  mailer: Mailer;
  now: () => Date;
}): Promise<number> {
  const now = deps.now();
  const from = new Date(now.getTime() - ACCOUNT_RESTORE_DAYS * DAY_MS);
  const to = new Date(from.getTime() + ACCOUNT_PURGE_NOTICE_DAYS * DAY_MS);
  const due = await deps.db
    .update(users)
    .set({ purgeNoticeAt: now })
    .where(
      and(
        eq(users.status, 'deleted'),
        gte(users.deletedAt, from),
        lt(users.deletedAt, to),
        isNull(users.purgeNoticeAt),
      ),
    )
    .returning({ email: users.email, username: users.username, deletedAt: users.deletedAt });
  for (const u of due) {
    await deps.mailer.send(
      emails.accountPurgeSoon(u.email, u.username, { purgeAt: purgeDate(u.deletedAt!) }),
    );
  }
  return due.length;
}

/**
 * Removes accounts deleted longer ago than the grace period for good: the user row and
 * everything that cascades from it (factors, memberships), and the user's feature
 * requests with their images. Audit log and usage ledger keep their entries with the
 * user reference cleared (pseudonymized). Their sites are removed by purgeDeletedSites.
 */
export async function purgeDeletedAccounts(deps: {
  db: Db;
  config: { DATA_DIR: string };
  now: () => Date;
}): Promise<string[]> {
  const before = new Date(deps.now().getTime() - ACCOUNT_RESTORE_DAYS * DAY_MS);
  const due = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(
      and(eq(users.status, 'deleted'), lt(users.deletedAt, before), ne(users.isSuperadmin, true)),
    );
  const ids = due.map((u) => u.id);
  if (!ids.length) return [];
  const requests = await deps.db
    .delete(featureRequests)
    .where(inArray(featureRequests.userId, ids))
    .returning({ id: featureRequests.id });
  for (const r of requests) {
    await rm(path.join(deps.config.DATA_DIR, 'requests', r.id), { recursive: true, force: true });
  }
  await deps.db.delete(users).where(inArray(users.id, ids));
  return ids;
}
