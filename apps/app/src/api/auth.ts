import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  completeLogin,
  createSession,
  finishPasskeyLogin,
  isLocked,
  loginWithPassword,
  MFA_PENDING_MS,
  passkeyLoginOptions,
  purgeExpiredChallenges,
  recordLoginFailure,
  registerUser,
  requestPasswordReset,
  resetPassword,
  revokeSession,
  SESSION_ABSOLUTE_MS,
  twoFactorStatus,
  useRecoveryCode,
  findUserById,
  verifyEmail,
  verifyTotpLogin,
  type AuthContext,
  type SessionUser,
} from '@kotoba/core';
import {
  ApiError,
  clearSessionCookie,
  meta,
  parseBody,
  requirePendingMfa,
  setChallengeCookie,
  setSessionCookie,
  takeChallengeCookie,
} from './http.js';
import { userSummary } from './plugin.js';

const perMinute = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });
const perHour = (max: number) => ({ rateLimit: { max, timeWindow: '1 hour' } });

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const password = z.string().min(1).max(1024);

/** Issues a fresh, fully authenticated session (new token: no session fixation). */
async function startActiveSession(
  ctx: AuthContext,
  req: FastifyRequest,
  reply: FastifyReply,
  user: SessionUser,
  method: string,
) {
  await completeLogin(ctx, user, meta(req), method);
  if (req.auth) await revokeSession(ctx, req.auth.session.id);
  const { token: t } = await createSession(ctx, user.id, 'active', meta(req));
  setSessionCookie(reply, t, SESSION_ABSOLUTE_MS / 1000);
  return { status: 'ok' as const, user: await userSummary(ctx, user) };
}

export const authRoutes: FastifyPluginAsync<{ ctx: AuthContext }> = async (app, { ctx }) => {
  app.post('/api/auth/register', { config: perHour(10) }, async (req, reply) => {
    const body = parseBody(
      z.object({
        username: z.string().max(64),
        email: z.string().max(254),
        password,
        acceptTerms: z.boolean(),
      }),
      req.body,
    );
    const result = await registerUser(ctx, body, meta(req));
    if (!result.ok) throw new ApiError(422, result.error.code, { field: result.error.field });
    return startActiveSession(ctx, req, reply, result.user, 'registration');
  });

  app.post('/api/auth/verify-email', { config: perHour(30) }, async (req) => {
    const body = parseBody(z.object({ token }), req.body);
    if (!(await verifyEmail(ctx, body.token, meta(req)))) throw new ApiError(400, 'invalid_token');
    return { ok: true };
  });

  app.post('/api/auth/login', { config: perMinute(10) }, async (req, reply) => {
    const body = parseBody(z.object({ identifier: z.string().max(254), password }), req.body);
    const result = await loginWithPassword(ctx, body.identifier, body.password, meta(req));
    if (result.status === 'locked') {
      throw new ApiError(429, 'account_locked', { until: result.until.toISOString() });
    }
    if (result.status === 'invalid') throw new ApiError(401, 'invalid_credentials');

    const twoFactor = await twoFactorStatus(ctx.db, result.user.id);
    if (!twoFactor.enabled) return startActiveSession(ctx, req, reply, result.user, 'password');

    if (req.auth) await revokeSession(ctx, req.auth.session.id);
    const { token: t } = await createSession(ctx, result.user.id, 'mfa_pending', meta(req));
    setSessionCookie(reply, t, MFA_PENDING_MS / 1000);
    return {
      status: 'mfa' as const,
      methods: {
        totp: twoFactor.totp,
        passkey: twoFactor.passkeys > 0,
        recovery: twoFactor.recoveryCodesLeft > 0,
      },
    };
  });

  /** Shared handling of a second-factor attempt, including lockout. */
  async function secondFactor(
    req: FastifyRequest,
    reply: FastifyReply,
    method: string,
    check: (userId: string) => Promise<boolean>,
  ) {
    const { user } = requirePendingMfa(req);
    const fresh = await findUserById(ctx, user.id);
    if (!fresh) throw new ApiError(401, 'no_pending_login');
    if (isLocked(fresh, ctx.now())) {
      throw new ApiError(429, 'account_locked', { until: fresh.lockedUntil!.toISOString() });
    }
    if (!(await check(user.id))) {
      await recordLoginFailure(ctx, user.id, meta(req));
      throw new ApiError(401, 'invalid_code');
    }
    return startActiveSession(ctx, req, reply, fresh, method);
  }

  app.post('/api/auth/mfa/totp', { config: perMinute(10) }, async (req, reply) => {
    const body = parseBody(z.object({ code: z.string().max(12) }), req.body);
    return secondFactor(req, reply, 'totp', (id) => verifyTotpLogin(ctx, id, body.code));
  });

  app.post('/api/auth/mfa/recovery', { config: perMinute(10) }, async (req, reply) => {
    const body = parseBody(z.object({ code: z.string().max(20) }), req.body);
    return secondFactor(req, reply, 'recovery_code', (id) => useRecoveryCode(ctx, id, body.code));
  });

  app.post('/api/auth/mfa/passkey/options', { config: perMinute(10) }, async (req, reply) => {
    const { user } = requirePendingMfa(req);
    const { options, handle } = await passkeyLoginOptions(ctx, user.id);
    setChallengeCookie(reply, handle);
    return options;
  });

  app.post('/api/auth/mfa/passkey/verify', { config: perMinute(10) }, async (req, reply) => {
    const body = parseBody(z.object({ response: z.record(z.string(), z.unknown()) }), req.body);
    const handle = takeChallengeCookie(req, reply);
    return secondFactor(req, reply, 'passkey', async (id) => {
      const userId = await finishPasskeyLogin(ctx, { handle, response: body.response as never });
      return userId === id;
    });
  });

  /** Passwordless login with a discoverable passkey (AUTH-6). */
  app.post('/api/auth/passkey/options', { config: perMinute(10) }, async (_req, reply) => {
    await purgeExpiredChallenges(ctx.db, ctx.now());
    const { options, handle } = await passkeyLoginOptions(ctx, null);
    setChallengeCookie(reply, handle);
    return options;
  });

  app.post('/api/auth/passkey/verify', { config: perMinute(10) }, async (req, reply) => {
    const body = parseBody(z.object({ response: z.record(z.string(), z.unknown()) }), req.body);
    const handle = takeChallengeCookie(req, reply);
    const userId = await finishPasskeyLogin(ctx, { handle, response: body.response as never });
    if (!userId) throw new ApiError(401, 'invalid_credentials');
    const user = await findUserById(ctx, userId);
    if (!user || user.status !== 'active') throw new ApiError(401, 'invalid_credentials');
    if (isLocked(user, ctx.now())) {
      throw new ApiError(429, 'account_locked', { until: user.lockedUntil!.toISOString() });
    }
    return startActiveSession(ctx, req, reply, user, 'passkey_passwordless');
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.auth) await revokeSession(ctx, req.auth.session.id);
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.post('/api/auth/password/forgot', { config: perHour(5) }, async (req) => {
    const body = parseBody(z.object({ email: z.string().max(254) }), req.body);
    await requestPasswordReset(ctx, body.email, meta(req));
    // Same answer whether or not the account exists.
    return { ok: true };
  });

  app.post('/api/auth/password/reset', { config: perHour(10) }, async (req, reply) => {
    const body = parseBody(z.object({ token, password }), req.body);
    const result = await resetPassword(ctx, body.token, body.password, meta(req));
    if (!result.ok) {
      throw new ApiError(result.error === 'invalid_token' ? 400 : 422, result.error, {
        field: result.error === 'invalid_token' ? undefined : 'password',
      });
    }
    clearSessionCookie(reply);
    return { ok: true };
  });
};
