import { and, eq, ne, sql } from 'drizzle-orm';
import { generateToken, hashToken } from '../crypto.js';
import { sessions, users } from '../db/schema.js';
import type { AuthContext, RequestMeta } from './context.js';

export const SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const MFA_PENDING_MS = 10 * 60 * 1000;
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export type SessionStage = 'mfa_pending' | 'active';
export type SessionUser = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;

export async function createSession(
  ctx: AuthContext,
  userId: string,
  stage: SessionStage,
  meta: RequestMeta,
): Promise<{ token: string; session: SessionRow }> {
  const token = generateToken();
  const now = ctx.now();
  const ttl = stage === 'active' ? SESSION_ABSOLUTE_MS : MFA_PENDING_MS;
  const [session] = await ctx.db
    .insert(sessions)
    .values({
      tokenHash: hashToken(token),
      userId,
      stage,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + ttl),
      ip: meta.ip ?? null,
      userAgent: meta.userAgent?.slice(0, 500) ?? null,
    })
    .returning();
  return { token, session: session! };
}

/**
 * Resolves a session cookie token. Expired, idle or orphaned sessions are deleted
 * and yield null; active sessions get their last-seen time refreshed (sliding idle timeout).
 */
export async function resolveSession(
  ctx: AuthContext,
  token: string | undefined,
): Promise<{ session: SessionRow; user: SessionUser } | null> {
  if (!token || token.length > 100) return null;
  const now = ctx.now();
  const [row] = await ctx.db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, hashToken(token)))
    .limit(1);
  if (!row) return null;
  const { session, user } = row;
  const idleExpired =
    session.stage === 'active' && now.getTime() - session.lastSeenAt.getTime() > SESSION_IDLE_MS;
  if (session.expiresAt <= now || idleExpired || user.status !== 'active') {
    await ctx.db.delete(sessions).where(eq(sessions.id, session.id));
    return null;
  }
  if (
    session.stage === 'active' &&
    now.getTime() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS
  ) {
    await ctx.db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, session.id));
    session.lastSeenAt = now;
  }
  return { session, user };
}

export async function revokeSession(ctx: AuthContext, sessionId: string): Promise<void> {
  await ctx.db.delete(sessions).where(eq(sessions.id, sessionId));
}

/** Revokes one of the user's own sessions; returns false if it is not theirs. */
export async function revokeUserSession(
  ctx: AuthContext,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const deleted = await ctx.db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
    .returning({ id: sessions.id });
  return deleted.length > 0;
}

export async function revokeAllSessions(
  ctx: AuthContext,
  userId: string,
  exceptSessionId?: string,
): Promise<number> {
  const where = exceptSessionId
    ? and(eq(sessions.userId, userId), ne(sessions.id, exceptSessionId))
    : eq(sessions.userId, userId);
  const deleted = await ctx.db.delete(sessions).where(where).returning({ id: sessions.id });
  return deleted.length;
}

export async function listActiveSessions(ctx: AuthContext, userId: string) {
  return ctx.db
    .select({
      id: sessions.id,
      createdAt: sessions.createdAt,
      lastSeenAt: sessions.lastSeenAt,
      ip: sessions.ip,
      userAgent: sessions.userAgent,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        eq(sessions.stage, 'active'),
        sql`${sessions.expiresAt} > ${ctx.now()}`,
      ),
    )
    .orderBy(sql`${sessions.lastSeenAt} desc`);
}
