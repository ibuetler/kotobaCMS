import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  beginTotpSetup,
  changePassword,
  confirmPassword,
  confirmTotpSetup,
  disableTotp,
  finishPasskeyRegistration,
  listActiveSessions,
  listPasskeys,
  passkeyRegistrationOptions,
  regenerateRecoveryCodesFor,
  removePasskey,
  revokeAllSessions,
  revokeUserSession,
  sendVerificationEmail,
  type AuthContext,
} from '@kotoba/core';
import {
  ApiError,
  meta,
  parseBody,
  requireUser,
  setChallengeCookie,
  takeChallengeCookie,
} from './http.js';
import { userSummary } from './plugin.js';

const perMinute = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });
const passwordBody = z.object({ password: z.string().min(1).max(1024) });

/** Re-authentication for sensitive changes: the current password is required. */
async function reauth(req: FastifyRequest) {
  const auth = requireUser(req);
  const { password } = parseBody(passwordBody, req.body);
  if (!(await confirmPassword(auth.user, password))) throw new ApiError(403, 'wrong_password');
  return auth;
}

export const accountRoutes: FastifyPluginAsync<{ ctx: AuthContext }> = async (app, { ctx }) => {
  app.get('/api/account', async (req) => {
    const { user, session } = requireUser(req);
    const [passkeys, sessions] = await Promise.all([
      listPasskeys(ctx.db, user.id),
      listActiveSessions(ctx, user.id),
    ]);
    return {
      user: await userSummary(ctx, user),
      passkeys,
      sessions: sessions.map((s) => ({ ...s, current: s.id === session.id })),
    };
  });

  app.post(
    '/api/account/resend-verification',
    { config: { rateLimit: { max: 3, timeWindow: '1 hour' } } },
    async (req) => {
      const { user } = requireUser(req);
      if (!(await sendVerificationEmail(ctx, user))) throw new ApiError(409, 'already_verified');
      return { ok: true };
    },
  );

  app.post('/api/account/password', { config: perMinute(5) }, async (req) => {
    const { user, session } = requireUser(req);
    const body = parseBody(
      z.object({ current: z.string().max(1024), next: z.string().max(1024) }),
      req.body,
    );
    const result = await changePassword(ctx, user, body, { ...meta(req), sessionId: session.id });
    if (!result.ok) {
      throw new ApiError(result.error === 'wrong_password' ? 403 : 422, result.error, {
        field: result.error === 'wrong_password' ? 'current' : 'next',
      });
    }
    return { ok: true };
  });

  // ---- TOTP
  app.post('/api/account/totp/setup', { config: perMinute(10) }, async (req) => {
    const { user } = await reauth(req);
    const result = await beginTotpSetup(ctx, user);
    if (!result.ok) throw new ApiError(409, result.error);
    return {
      secret: result.secret,
      uri: result.uri,
      qr: `data:image/svg+xml;base64,${Buffer.from(result.qrSvg).toString('base64')}`,
    };
  });

  app.post('/api/account/totp/confirm', { config: perMinute(10) }, async (req) => {
    const { user } = requireUser(req);
    const body = parseBody(z.object({ code: z.string().max(12) }), req.body);
    const result = await confirmTotpSetup(ctx, user, body.code, meta(req));
    if (!result.ok) throw new ApiError(400, result.error);
    return result;
  });

  app.post('/api/account/totp/disable', { config: perMinute(10) }, async (req) => {
    const { user } = await reauth(req);
    const result = await disableTotp(ctx, user, meta(req));
    if (!result.ok) throw new ApiError(409, result.error);
    return { ok: true };
  });

  // ---- Passkeys
  app.post('/api/account/passkeys/options', { config: perMinute(10) }, async (req, reply) => {
    const { user } = await reauth(req);
    const { options, handle } = await passkeyRegistrationOptions(ctx, user);
    setChallengeCookie(reply, handle);
    return options;
  });

  app.post('/api/account/passkeys/verify', { config: perMinute(10) }, async (req, reply) => {
    const { user } = requireUser(req);
    const body = parseBody(
      z.object({
        response: z.record(z.string(), z.unknown()),
        name: z.string().max(60).optional(),
      }),
      req.body,
    );
    const handle = takeChallengeCookie(req, reply);
    const result = await finishPasskeyRegistration(
      ctx,
      user,
      { handle, response: body.response as never, name: body.name },
      meta(req),
    );
    if (!result.ok) throw new ApiError(400, result.error);
    return result;
  });

  app.post<{ Params: { id: string } }>(
    '/api/account/passkeys/:id/delete',
    { config: perMinute(10) },
    async (req) => {
      const { user } = await reauth(req);
      if (!z.string().uuid().safeParse(req.params.id).success) throw new ApiError(404, 'not_found');
      const result = await removePasskey(ctx, user, req.params.id, meta(req));
      if (!result.ok) throw new ApiError(result.error === 'not_found' ? 404 : 409, result.error);
      return { ok: true };
    },
  );

  // ---- Recovery codes
  app.post('/api/account/recovery-codes', { config: perMinute(5) }, async (req) => {
    const { user } = await reauth(req);
    const result = await regenerateRecoveryCodesFor(ctx, user, meta(req));
    if (!result.ok) throw new ApiError(409, result.error);
    return { recoveryCodes: result.codes };
  });

  // ---- Sessions
  app.post<{ Params: { id: string } }>('/api/account/sessions/:id/revoke', async (req) => {
    const { user } = requireUser(req);
    if (!z.string().uuid().safeParse(req.params.id).success) throw new ApiError(404, 'not_found');
    if (!(await revokeUserSession(ctx, user.id, req.params.id)))
      throw new ApiError(404, 'not_found');
    return { ok: true };
  });

  app.post('/api/account/sessions/revoke-others', async (req) => {
    const { user, session } = requireUser(req);
    return { revoked: await revokeAllSessions(ctx, user.id, session.id) };
  });
};
