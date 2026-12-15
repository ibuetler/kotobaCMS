import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  twoFactorStatus,
  type AuthContext,
  type RequestMeta,
  type SessionRow,
  type SessionUser,
} from '@kotoba/core';

export const SESSION_COOKIE = '__Host-kotoba_session';
export const CSRF_COOKIE = '__Host-kotoba_csrf';
export const CHALLENGE_COOKIE = '__Host-kotoba_pk';

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export function meta(req: FastifyRequest): RequestMeta {
  return { ip: req.ip, userAgent: req.headers['user-agent'] ?? null };
}

/** Parses a request body with zod; invalid input becomes a 400 naming the first bad field. */
export function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new ApiError(400, 'invalid_input', { field: issue?.path.join('.') || undefined });
  }
  return result.data;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: { session: SessionRow; user: SessionUser } | null;
  }
}

/** The active (fully authenticated) session, or 401. */
export function requireUser(req: FastifyRequest) {
  if (!req.auth || req.auth.session.stage !== 'active') throw new ApiError(401, 'unauthenticated');
  return req.auth;
}

/**
 * The superadmin's active session, or 403. The admin API also requires a second
 * factor on the account (AUTH-10), not only in the UI.
 */
export async function requireSuperadmin(ctx: AuthContext, req: FastifyRequest) {
  const auth = requireUser(req);
  if (!auth.user.isSuperadmin) throw new ApiError(403, 'forbidden');
  if (!(await twoFactorStatus(ctx.db, auth.user.id)).enabled)
    throw new ApiError(403, 'superadmin_2fa_required');
  return auth;
}

export const perMinute = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });
export const perHour = (max: number) => ({ rateLimit: { max, timeWindow: '1 hour' } });

/** The pending second-factor session, or 401. */
export function requirePendingMfa(req: FastifyRequest) {
  if (!req.auth || req.auth.session.stage !== 'mfa_pending')
    throw new ApiError(401, 'no_pending_login');
  return req.auth;
}

const cookieBase = { path: '/', secure: true, httpOnly: true, sameSite: 'lax' as const };

export function setSessionCookie(reply: FastifyReply, token: string, maxAgeSeconds: number) {
  reply.setCookie(SESSION_COOKIE, token, { ...cookieBase, maxAge: maxAgeSeconds });
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, cookieBase);
}

export function setChallengeCookie(reply: FastifyReply, handle: string) {
  reply.setCookie(CHALLENGE_COOKIE, handle, { ...cookieBase, sameSite: 'strict', maxAge: 300 });
}

export function takeChallengeCookie(req: FastifyRequest, reply: FastifyReply): string | undefined {
  reply.clearCookie(CHALLENGE_COOKIE, { ...cookieBase, sameSite: 'strict' });
  return req.cookies[CHALLENGE_COOKIE];
}

/** Readable by the SPA (double-submit CSRF token); __Host- prevents sibling-subdomain overwrite. */
export function setCsrfCookie(reply: FastifyReply, token: string) {
  reply.setCookie(CSRF_COOKIE, token, {
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'strict',
    maxAge: 60 * 60 * 24 * 365,
  });
}
