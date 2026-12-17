import { and, asc, eq, gt, ne } from 'drizzle-orm';
import { audit } from '../audit.js';
import type { AuthContext, RequestMeta } from '../auth/context.js';
import { sendLater } from '../auth/context.js';
import { emails } from '../auth/emails.js';
import { isValidEmail, normalizeEmail } from '../auth/policy.js';
import type { SessionUser } from '../auth/sessions.js';
import { generateToken, hashToken } from '../crypto.js';
import type { Db, DbOrTx } from '../db/client.js';
import { siteInvitations, siteMembers, sites, users } from '../db/schema.js';

/** Invitation links work this long (MEM-1). */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Open invitations per site. */
export const INVITATIONS_PER_SITE = 20;

export type MemberRole = 'owner' | 'editor';

export interface SiteMember {
  userId: string;
  username: string;
  email: string;
  role: MemberRole;
  since: Date;
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: MemberRole;
  invitedBy: string | null;
  createdAt: Date;
  expiresAt: Date;
}

type Actor = Pick<SessionUser, 'id' | 'username'>;

export async function listMembers(db: Db, siteId: string): Promise<SiteMember[]> {
  return (
    db
      .select({
        userId: users.id,
        username: users.username,
        email: users.email,
        role: siteMembers.role,
        since: siteMembers.createdAt,
      })
      .from(siteMembers)
      .innerJoin(users, eq(users.id, siteMembers.userId))
      .where(eq(siteMembers.siteId, siteId))
      // Owners first ('owner' sorts before 'editor' in the enum), then by joining date.
      .orderBy(asc(siteMembers.role), asc(siteMembers.createdAt))
  );
}

export async function listInvitations(
  db: Db,
  siteId: string,
  now: Date,
): Promise<PendingInvitation[]> {
  return db
    .select({
      id: siteInvitations.id,
      email: siteInvitations.email,
      role: siteInvitations.role,
      invitedBy: users.username,
      createdAt: siteInvitations.createdAt,
      expiresAt: siteInvitations.expiresAt,
    })
    .from(siteInvitations)
    .leftJoin(users, eq(users.id, siteInvitations.invitedBy))
    .where(and(eq(siteInvitations.siteId, siteId), gt(siteInvitations.expiresAt, now)))
    .orderBy(asc(siteInvitations.createdAt));
}

/** Whether an open invitation exists for this address (lets it register, MEM-1). */
export async function hasPendingInvitation(db: DbOrTx, email: string, now: Date) {
  const [row] = await db
    .select({ id: siteInvitations.id })
    .from(siteInvitations)
    .innerJoin(sites, eq(sites.id, siteInvitations.siteId))
    .where(
      and(
        eq(siteInvitations.email, normalizeEmail(email)),
        gt(siteInvitations.expiresAt, now),
        ne(sites.status, 'deleted'),
      ),
    )
    .limit(1);
  return !!row;
}

const memberAudit = (
  ctx: AuthContext,
  action: string,
  actor: Actor,
  siteId: string,
  meta: RequestMeta,
  details: Record<string, unknown>,
) =>
  audit(ctx.db, {
    action,
    actorUserId: actor.id,
    targetType: 'site',
    targetId: siteId,
    ip: meta.ip,
    details,
  });

export type InviteError = 'invalid_email' | 'already_member' | 'too_many';

/**
 * Invites an address to the site (MEM-1): an email with a link valid 7 days. A new
 * invitation for the same address replaces the old one (and its link).
 */
export async function inviteMember(
  ctx: AuthContext,
  actor: Actor,
  site: { id: string; name: string },
  input: { email: string; role: MemberRole },
  meta: RequestMeta,
): Promise<{ ok: true; invitation: PendingInvitation } | { ok: false; error: InviteError }> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) return { ok: false, error: 'invalid_email' };
  const [member] = await ctx.db
    .select({ id: users.id })
    .from(siteMembers)
    .innerJoin(users, eq(users.id, siteMembers.userId))
    .where(and(eq(siteMembers.siteId, site.id), eq(users.email, email)))
    .limit(1);
  if (member) return { ok: false, error: 'already_member' };
  const now = ctx.now();
  const open = await listInvitations(ctx.db, site.id, now);
  if (open.length >= INVITATIONS_PER_SITE && !open.some((i) => i.email === email))
    return { ok: false, error: 'too_many' };

  const token = generateToken();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
  const [row] = await ctx.db.transaction(async (tx) => {
    await tx
      .delete(siteInvitations)
      .where(and(eq(siteInvitations.siteId, site.id), eq(siteInvitations.email, email)));
    return tx
      .insert(siteInvitations)
      .values({
        siteId: site.id,
        email,
        role: input.role,
        tokenHash: hashToken(token),
        invitedBy: actor.id,
        createdAt: now,
        expiresAt,
      })
      .returning();
  });
  await memberAudit(ctx, 'site.member_invite', actor, site.id, meta, { email, role: input.role });
  sendLater(
    ctx,
    emails.siteInvitation(email, {
      siteName: site.name,
      invitedBy: actor.username,
      role: input.role,
      url: `${ctx.config.appOrigin}/invite?token=${token}`,
      expiresAt,
    }),
  );
  return {
    ok: true,
    invitation: {
      id: row!.id,
      email,
      role: input.role,
      invitedBy: actor.username,
      createdAt: now,
      expiresAt,
    },
  };
}

export async function revokeInvitation(
  ctx: AuthContext,
  actor: Actor,
  siteId: string,
  invitationId: string,
  meta: RequestMeta,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/.test(invitationId)) return false;
  const rows = await ctx.db
    .delete(siteInvitations)
    .where(and(eq(siteInvitations.siteId, siteId), eq(siteInvitations.id, invitationId)))
    .returning({ email: siteInvitations.email });
  if (!rows.length) return false;
  await memberAudit(ctx, 'site.member_invite_revoke', actor, siteId, meta, {
    email: rows[0]!.email,
  });
  return true;
}

async function findInvitation(db: Db, token: string, now: Date) {
  if (!/^[\w-]{20,100}$/.test(token)) return null;
  const [row] = await db
    .select({
      invitation: siteInvitations,
      siteName: sites.name,
      siteStatus: sites.status,
      invitedBy: users.username,
    })
    .from(siteInvitations)
    .innerJoin(sites, eq(sites.id, siteInvitations.siteId))
    .leftJoin(users, eq(users.id, siteInvitations.invitedBy))
    .where(eq(siteInvitations.tokenHash, hashToken(token)))
    .limit(1);
  if (!row || row.siteStatus === 'deleted' || row.invitation.expiresAt <= now) return null;
  return row;
}

/** What the invitation page shows before accepting (works signed out, too). */
export async function invitationInfo(ctx: AuthContext, token: string) {
  const row = await findInvitation(ctx.db, token, ctx.now());
  if (!row) return null;
  return {
    siteName: row.siteName,
    role: row.invitation.role,
    email: row.invitation.email,
    invitedBy: row.invitedBy,
    expiresAt: row.invitation.expiresAt,
  };
}

export type AcceptError = 'invalid_token' | 'wrong_email' | 'unverified';

/**
 * Joins the site with the invited role. Only the account with the invited, verified
 * email address can accept, so a forwarded link is of no use to anyone else.
 */
export async function acceptInvitation(
  ctx: AuthContext,
  user: SessionUser,
  token: string,
  meta: RequestMeta,
): Promise<{ ok: true; siteId: string } | { ok: false; error: AcceptError }> {
  const row = await findInvitation(ctx.db, token, ctx.now());
  if (!row) return { ok: false, error: 'invalid_token' };
  const inv = row.invitation;
  if (normalizeEmail(user.email) !== inv.email) return { ok: false, error: 'wrong_email' };
  if (!user.emailVerifiedAt) return { ok: false, error: 'unverified' };
  await ctx.db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ role: siteMembers.role })
      .from(siteMembers)
      .where(and(eq(siteMembers.siteId, inv.siteId), eq(siteMembers.userId, user.id)));
    if (!existing) {
      await tx.insert(siteMembers).values({ siteId: inv.siteId, userId: user.id, role: inv.role });
    } else if (existing.role === 'editor' && inv.role === 'owner') {
      await tx
        .update(siteMembers)
        .set({ role: 'owner' })
        .where(and(eq(siteMembers.siteId, inv.siteId), eq(siteMembers.userId, user.id)));
    }
    await tx.delete(siteInvitations).where(eq(siteInvitations.id, inv.id));
  });
  await memberAudit(ctx, 'site.member_join', user, inv.siteId, meta, { role: inv.role });
  return { ok: true, siteId: inv.siteId };
}

export type MemberChangeError = 'not_found' | 'last_owner';

/** Owners change a member's role (MEM-2); the last owner cannot be demoted. */
export async function changeMemberRole(
  ctx: AuthContext,
  actor: Actor,
  siteId: string,
  userId: string,
  role: MemberRole,
  meta: RequestMeta,
): Promise<{ ok: true } | { ok: false; error: MemberChangeError }> {
  if (!/^[0-9a-f-]{36}$/.test(userId)) return { ok: false, error: 'not_found' };
  const result = await ctx.db.transaction(async (tx) => {
    // Lock the site's memberships, so two owners cannot demote each other at once.
    const members = await tx
      .select({ userId: siteMembers.userId, role: siteMembers.role })
      .from(siteMembers)
      .where(eq(siteMembers.siteId, siteId))
      .for('update');
    const target = members.find((m) => m.userId === userId);
    if (!target) return 'not_found' as const;
    if (target.role === role) return null;
    if (target.role === 'owner' && members.filter((m) => m.role === 'owner').length <= 1)
      return 'last_owner' as const;
    await tx
      .update(siteMembers)
      .set({ role })
      .where(and(eq(siteMembers.siteId, siteId), eq(siteMembers.userId, userId)));
    return null;
  });
  if (result) return { ok: false, error: result };
  await memberAudit(ctx, 'site.member_role', actor, siteId, meta, { userId, role });
  return { ok: true };
}

/**
 * Removes a member (owners), or the actor leaves the site themselves (MEM-2). The last
 * owner can neither be removed nor leave.
 */
export async function removeMember(
  ctx: AuthContext,
  actor: Actor,
  siteId: string,
  userId: string,
  meta: RequestMeta,
): Promise<{ ok: true } | { ok: false; error: MemberChangeError }> {
  if (!/^[0-9a-f-]{36}$/.test(userId)) return { ok: false, error: 'not_found' };
  const result = await ctx.db.transaction(async (tx) => {
    const members = await tx
      .select({ userId: siteMembers.userId, role: siteMembers.role })
      .from(siteMembers)
      .where(eq(siteMembers.siteId, siteId))
      .for('update');
    const target = members.find((m) => m.userId === userId);
    if (!target) return 'not_found' as const;
    if (target.role === 'owner' && members.filter((m) => m.role === 'owner').length <= 1)
      return 'last_owner' as const;
    await tx
      .delete(siteMembers)
      .where(and(eq(siteMembers.siteId, siteId), eq(siteMembers.userId, userId)));
    return null;
  });
  if (result) return { ok: false, error: result };
  await memberAudit(
    ctx,
    userId === actor.id ? 'site.member_leave' : 'site.member_remove',
    actor,
    siteId,
    meta,
    { userId },
  );
  return { ok: true };
}
