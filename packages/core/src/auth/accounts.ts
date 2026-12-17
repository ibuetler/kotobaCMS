import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { audit } from '../audit.js';
import { generateToken, hashToken } from '../crypto.js';
import { uniqueViolation } from '../db/client.js';
import { emailTokens, sessions, users } from '../db/schema.js';
import { hashPassword, verifyPassword } from '../passwords.js';
import { checkBanned } from './banned.js';
import { sendLater, type AuthContext, type RequestMeta } from './context.js';
import { emails } from './emails.js';
import {
  checkPasswordPolicy,
  checkUsername,
  isValidEmail,
  normalizeEmail,
  type PasswordProblem,
} from './policy.js';
import { revokeAllSessions, type SessionUser } from './sessions.js';
import { hasPendingInvitation } from '../sites/members.js';

export const VERIFY_EMAIL_TTL_MS = 48 * 60 * 60 * 1000;
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
/** Failures allowed before the progressive lockout starts (AUTH-8). */
export const FREE_FAILURES = 5;
export const MAX_LOCK_MS = 60 * 60 * 1000;

// Verified against when the account does not exist, so response time does not reveal it.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hashPassword('kotoba-dummy-password-for-timing'));

export async function findUserById(ctx: AuthContext, id: string): Promise<SessionUser | null> {
  const [user] = await ctx.db.select().from(users).where(eq(users.id, id)).limit(1);
  return user ?? null;
}

// ---------------------------------------------------------------- registration

export type RegisterError =
  | { field: 'username'; code: 'invalid' | 'reserved' | 'taken' | 'banned' }
  | { field: 'email'; code: 'invalid' | 'taken' | 'not_invited' }
  | { field: 'password'; code: PasswordProblem }
  | { field: 'terms'; code: 'required' };

/** Whether `email` (normalized) may register under the REGISTRATION setting. */
export function registrationAllowed(
  config: Pick<AuthContext['config'], 'REGISTRATION' | 'REGISTRATION_ALLOWLIST'>,
  email: string,
): boolean {
  if (config.REGISTRATION === 'open') return true;
  const domain = email.slice(email.lastIndexOf('@'));
  return config.REGISTRATION_ALLOWLIST.some((entry) => entry === email || entry === domain);
}

export async function registerUser(
  ctx: AuthContext,
  input: { username: string; email: string; password: string; acceptTerms: boolean },
  meta: RequestMeta,
): Promise<{ ok: true; user: SessionUser } | { ok: false; error: RegisterError }> {
  const username = input.username.trim();
  const email = normalizeEmail(input.email);

  const usernameProblem = checkUsername(username);
  if (usernameProblem) return { ok: false, error: { field: 'username', code: usernameProblem } };
  if (!isValidEmail(email)) return { ok: false, error: { field: 'email', code: 'invalid' } };
  // Invited to a site (MEM-1): the invitation lets the address register.
  if (
    !registrationAllowed(ctx.config, email) &&
    !(await hasPendingInvitation(ctx.db, email, ctx.now()))
  ) {
    return { ok: false, error: { field: 'email', code: 'not_invited' } };
  }
  const pw = checkPasswordPolicy(input.password, { username, email });
  if (pw) return { ok: false, error: { field: 'password', code: pw } };
  if (!input.acceptTerms) return { ok: false, error: { field: 'terms', code: 'required' } };

  if (await checkBanned(ctx.db, username, { context: 'registration.username' })) {
    return { ok: false, error: { field: 'username', code: 'banned' } };
  }

  const passwordHash = await hashPassword(input.password);
  const now = ctx.now();
  try {
    const user = await ctx.db.transaction(async (tx) => {
      const [clash] = await tx
        .select({ username: users.username, email: users.email })
        .from(users)
        .where(
          or(
            sql`lower(${users.username}) = lower(${username})`,
            sql`lower(${users.email}) = ${email}`,
          ),
        )
        .limit(1);
      if (clash) {
        throw new RegisterConflict(
          clash.username.toLowerCase() === username.toLowerCase() ? 'username' : 'email',
        );
      }
      const [created] = await tx
        .insert(users)
        .values({ username, email, passwordHash, termsAcceptedAt: now })
        .returning();
      await audit(tx, {
        action: 'user.registered',
        actorUserId: created!.id,
        targetType: 'user',
        targetId: created!.id,
        ip: meta.ip ?? null,
      });
      return created!;
    });
    await sendVerificationEmail(ctx, user);
    return { ok: true, user };
  } catch (err) {
    if (err instanceof RegisterConflict) {
      return { ok: false, error: { field: err.field, code: 'taken' } as RegisterError };
    }
    // Unique index race between the check and the insert.
    const violation = uniqueViolation(err);
    if (violation) {
      const field = String(violation.constraint).includes('email') ? 'email' : 'username';
      return { ok: false, error: { field, code: 'taken' } as RegisterError };
    }
    throw err;
  }
}

class RegisterConflict extends Error {
  constructor(readonly field: 'username' | 'email') {
    super(`${field} taken`);
  }
}

async function issueEmailToken(
  ctx: AuthContext,
  userId: string,
  purpose: 'verify_email' | 'password_reset',
  ttlMs: number,
): Promise<string> {
  const now = ctx.now();
  const token = generateToken();
  await ctx.db.transaction(async (tx) => {
    // Only the newest link of each kind stays valid.
    await tx
      .update(emailTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(emailTokens.userId, userId),
          eq(emailTokens.purpose, purpose),
          isNull(emailTokens.usedAt),
        ),
      );
    await tx.insert(emailTokens).values({
      userId,
      purpose,
      tokenHash: hashToken(token),
      expiresAt: new Date(now.getTime() + ttlMs),
    });
  });
  return token;
}

export async function sendVerificationEmail(ctx: AuthContext, user: SessionUser): Promise<boolean> {
  if (user.emailVerifiedAt) return false;
  const token = await issueEmailToken(ctx, user.id, 'verify_email', VERIFY_EMAIL_TTL_MS);
  sendLater(
    ctx,
    emails.verifyEmail(
      user.email,
      user.username,
      `${ctx.config.appOrigin}/verify-email?token=${token}`,
    ),
  );
  return true;
}

/** Consumes a single-use email token; returns the user id or null. */
async function consumeEmailToken(
  ctx: AuthContext,
  token: string,
  purpose: 'verify_email' | 'password_reset',
): Promise<string | null> {
  const now = ctx.now();
  const [row] = await ctx.db
    .update(emailTokens)
    .set({ usedAt: now })
    .where(
      and(
        eq(emailTokens.tokenHash, hashToken(token)),
        eq(emailTokens.purpose, purpose),
        isNull(emailTokens.usedAt),
        gt(emailTokens.expiresAt, now),
      ),
    )
    .returning({ userId: emailTokens.userId });
  return row?.userId ?? null;
}

export async function verifyEmail(
  ctx: AuthContext,
  token: string,
  meta: RequestMeta,
): Promise<boolean> {
  const userId = await consumeEmailToken(ctx, token, 'verify_email');
  if (!userId) return false;
  await ctx.db
    .update(users)
    .set({ emailVerifiedAt: ctx.now() })
    .where(and(eq(users.id, userId), isNull(users.emailVerifiedAt)));
  await audit(ctx.db, {
    action: 'user.email_verified',
    actorUserId: userId,
    targetType: 'user',
    targetId: userId,
    ip: meta.ip ?? null,
  });
  return true;
}

// ----------------------------------------------------------------------- login

export type PasswordLoginResult =
  { status: 'ok'; user: SessionUser } | { status: 'invalid' } | { status: 'locked'; until: Date };

export function lockDuration(failures: number): number {
  if (failures < FREE_FAILURES) return 0;
  return Math.min(MAX_LOCK_MS, 2 ** (failures - FREE_FAILURES) * 60 * 1000);
}

/** Records a failed password or 2FA attempt and applies the progressive lockout. */
export async function recordLoginFailure(ctx: AuthContext, userId: string, meta: RequestMeta) {
  const now = ctx.now();
  const [row] = await ctx.db
    .update(users)
    .set({ failedLoginCount: sql`${users.failedLoginCount} + 1` })
    .where(eq(users.id, userId))
    .returning({ failures: users.failedLoginCount });
  const failures = row?.failures ?? 0;
  const lockMs = lockDuration(failures);
  if (lockMs > 0) {
    await ctx.db
      .update(users)
      .set({ lockedUntil: new Date(now.getTime() + lockMs) })
      .where(eq(users.id, userId));
  }
  await audit(ctx.db, {
    action: 'auth.login_failed',
    targetType: 'user',
    targetId: userId,
    ip: meta.ip ?? null,
    details: { failures, lockedForMs: lockMs },
  });
}

export function isLocked(user: SessionUser, now: Date): boolean {
  return !!user.lockedUntil && user.lockedUntil > now;
}

/**
 * Step one of login. Unknown accounts, wrong passwords and inactive accounts all
 * answer 'invalid' (no account enumeration beyond the lockout notice).
 */
export async function loginWithPassword(
  ctx: AuthContext,
  identifier: string,
  password: string,
  meta: RequestMeta,
): Promise<PasswordLoginResult> {
  const id = identifier.trim().toLowerCase();
  const [user] = id
    ? await ctx.db
        .select()
        .from(users)
        .where(or(sql`lower(${users.username}) = ${id}`, sql`lower(${users.email}) = ${id}`))
        .limit(1)
    : [];
  if (!user || !user.passwordHash) {
    await verifyPassword(await getDummyHash(), password);
    return { status: 'invalid' };
  }
  const now = ctx.now();
  if (isLocked(user, now)) return { status: 'locked', until: user.lockedUntil! };
  if (!(await verifyPassword(user.passwordHash, password))) {
    await recordLoginFailure(ctx, user.id, meta);
    return { status: 'invalid' };
  }
  if (user.status !== 'active') return { status: 'invalid' };
  return { status: 'ok', user };
}

/**
 * Bookkeeping once every factor has passed: resets the failure counter and sends a
 * new-login notice when the browser has not been seen in this account's sessions.
 * Call it before creating the new active session.
 */
export async function completeLogin(
  ctx: AuthContext,
  user: SessionUser,
  meta: RequestMeta,
  method: string,
): Promise<void> {
  const now = ctx.now();
  const ua = meta.userAgent?.slice(0, 500) ?? null;
  const [known] = ua
    ? await ctx.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.userId, user.id),
            eq(sessions.userAgent, ua),
            eq(sessions.stage, 'active'),
          ),
        )
        .limit(1)
    : [];
  await ctx.db
    .update(users)
    .set({ failedLoginCount: 0, lockedUntil: null, lastLoginAt: now })
    .where(eq(users.id, user.id));
  await audit(ctx.db, {
    action: 'auth.login',
    actorUserId: user.id,
    targetType: 'user',
    targetId: user.id,
    ip: meta.ip ?? null,
    details: { method },
  });
  const brandNewAccount = now.getTime() - user.createdAt.getTime() < 10 * 60 * 1000;
  if (!known && user.lastLoginAt && !brandNewAccount) {
    sendLater(
      ctx,
      emails.newLogin(user.email, user.username, {
        ip: meta.ip ?? 'unknown',
        userAgent: ua ?? 'unknown',
        at: now,
      }),
    );
  }
}

// -------------------------------------------------------------- password reset

/** Always succeeds from the caller's view; an email is sent only to existing active accounts. */
export async function requestPasswordReset(ctx: AuthContext, rawEmail: string, meta: RequestMeta) {
  const email = normalizeEmail(rawEmail);
  if (!isValidEmail(email)) return;
  const [user] = await ctx.db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = ${email}`)
    .limit(1);
  if (!user || user.status !== 'active') return;
  const token = await issueEmailToken(ctx, user.id, 'password_reset', PASSWORD_RESET_TTL_MS);
  await audit(ctx.db, {
    action: 'auth.password_reset_requested',
    targetType: 'user',
    targetId: user.id,
    ip: meta.ip ?? null,
  });
  sendLater(
    ctx,
    emails.passwordReset(
      user.email,
      user.username,
      `${ctx.config.appOrigin}/reset-password?token=${token}`,
    ),
  );
}

export type ResetResult = { ok: true } | { ok: false; error: 'invalid_token' | PasswordProblem };

/**
 * Sets a new password from a reset link. All sessions are revoked; 2FA stays in
 * place, so the next login still needs the second factor (AUTH-7).
 */
export async function resetPassword(
  ctx: AuthContext,
  token: string,
  password: string,
  meta: RequestMeta,
): Promise<ResetResult> {
  const now = ctx.now();
  const [pending] = await ctx.db
    .select({ user: users })
    .from(emailTokens)
    .innerJoin(users, eq(users.id, emailTokens.userId))
    .where(
      and(
        eq(emailTokens.tokenHash, hashToken(token)),
        eq(emailTokens.purpose, 'password_reset'),
        isNull(emailTokens.usedAt),
        gt(emailTokens.expiresAt, now),
      ),
    )
    .limit(1);
  if (!pending) return { ok: false, error: 'invalid_token' };
  const problem = checkPasswordPolicy(password, pending.user);
  if (problem) return { ok: false, error: problem };

  const userId = await consumeEmailToken(ctx, token, 'password_reset');
  if (!userId) return { ok: false, error: 'invalid_token' };
  await ctx.db
    .update(users)
    .set({ passwordHash: await hashPassword(password), failedLoginCount: 0, lockedUntil: null })
    .where(eq(users.id, userId));
  await revokeAllSessions(ctx, userId);
  await audit(ctx.db, {
    action: 'auth.password_reset',
    actorUserId: userId,
    targetType: 'user',
    targetId: userId,
    ip: meta.ip ?? null,
  });
  sendLater(
    ctx,
    emails.securityNotice(pending.user.email, pending.user.username, 'password reset'),
  );
  return { ok: true };
}

/** Checks the current password for sensitive account changes (re-authentication). */
export async function confirmPassword(user: SessionUser, password: string): Promise<boolean> {
  return !!user.passwordHash && (await verifyPassword(user.passwordHash, password));
}

export async function changePassword(
  ctx: AuthContext,
  user: SessionUser,
  input: { current: string; next: string },
  meta: RequestMeta & { sessionId: string },
): Promise<{ ok: true } | { ok: false; error: 'wrong_password' | PasswordProblem }> {
  if (!(await confirmPassword(user, input.current))) return { ok: false, error: 'wrong_password' };
  const problem = checkPasswordPolicy(input.next, user);
  if (problem) return { ok: false, error: problem };
  await ctx.db
    .update(users)
    .set({ passwordHash: await hashPassword(input.next) })
    .where(eq(users.id, user.id));
  await revokeAllSessions(ctx, user.id, meta.sessionId);
  await audit(ctx.db, {
    action: 'auth.password_changed',
    actorUserId: user.id,
    targetType: 'user',
    targetId: user.id,
    ip: meta.ip ?? null,
  });
  sendLater(ctx, emails.securityNotice(user.email, user.username, 'password changed'));
  return { ok: true };
}
