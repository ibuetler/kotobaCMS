import type { FastifyPluginAsync, RouteShorthandOptions } from 'fastify';
import {
  generateToken,
  resolveSession,
  safeEqual,
  twoFactorStatus,
  type AuthContext,
  type ProfileCatalog,
  type SessionUser,
} from '@kotoba/core';
import {
  ApiError,
  CSRF_COOKIE,
  SESSION_COOKIE,
  clearSessionCookie,
  setCsrfCookie,
} from './http.js';
import { authRoutes } from './auth.js';
import { accountRoutes } from './account.js';
import { inboxRoutes } from './inbox.js';
import { memberRoutes } from './members.js';
import { backupRoutes } from './backups.js';
import { domainRoutes } from './domains.js';
import { siteRoutes } from './sites.js';
import { aiRoutes } from './ai.js';
import { siteDeletionRoutes } from './site-deletion.js';
import { mediaRoutes } from './media.js';
import { adminConsoleRoutes } from './admin-console.js';
import { adminTemplateRoutes } from './admin-templates.js';
import { adminRoutes } from './admin.js';
import { requestRoutes } from './requests.js';
import { adminPublishingRoutes } from './admin-publishing.js';
import { publishingRoutes } from './publishing.js';
import type { AgentService, SiteEvents, Translator } from '@kotoba/agent';
import type { JobQueue } from '@kotoba/core';

interface Opts {
  ctx: AuthContext;
  catalog: ProfileCatalog;
  agent: AgentService;
  events: SiteEvents;
  jobs: JobQueue;
  translator: Translator | null;
  constraints: NonNullable<RouteShorthandOptions['constraints']>;
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function userSummary(ctx: AuthContext, user: SessionUser) {
  const twoFactor = await twoFactorStatus(ctx.db, user.id);
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    emailVerified: !!user.emailVerifiedAt,
    isSuperadmin: user.isSuperadmin,
    twoFactor,
    // Superadmins must protect their account with a second factor (AUTH-10).
    mustEnroll2fa: user.isSuperadmin && !twoFactor.enabled,
  };
}

/** JSON API on app.BASE_DOMAIN under /api. */
export const apiPlugin: FastifyPluginAsync<Opts> = async (
  app,
  { ctx, catalog, agent, events, jobs, translator, constraints },
) => {
  // Every route in this plugin is bound to the app host.
  app.addHook('onRoute', (route) => {
    route.constraints = { ...route.constraints, ...constraints };
  });

  app.decorateRequest('auth', null);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');

    // CSRF defence (REQUIREMENT.md §3.5): exact Origin plus double-submit token.
    if (UNSAFE.has(req.method)) {
      const origin = req.headers.origin;
      const header = req.headers['x-csrf-token'];
      const cookie = req.cookies[CSRF_COOKIE];
      if (origin !== ctx.config.appOrigin) throw new ApiError(403, 'bad_origin');
      if (typeof header !== 'string' || !cookie || !safeEqual(header, cookie)) {
        throw new ApiError(403, 'bad_csrf_token');
      }
    }

    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      req.auth = await resolveSession(ctx, token);
      if (!req.auth) clearSessionCookie(reply);
    }
  });

  app.setErrorHandler(async (err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.statusCode).send({ error: err.code, ...err.extra });
    }
    const e = err as Error & { statusCode?: number };
    if (e.statusCode === 429) return reply.code(429).send({ error: 'rate_limited' });
    if (e.statusCode && e.statusCode < 500)
      return reply.code(e.statusCode).send({ error: 'bad_request' });
    req.log.error({ err }, 'api request failed');
    return reply.code(500).send({ error: 'internal_error' });
  });

  /** Session bootstrap for the SPA: current user (if any) and the CSRF cookie. */
  app.get('/api/auth/session', async (req, reply) => {
    if (!req.cookies[CSRF_COOKIE]) setCsrfCookie(reply, generateToken());
    if (!req.auth) return { user: null, pendingMfa: false };
    if (req.auth.session.stage === 'mfa_pending') return { user: null, pendingMfa: true };
    return { user: await userSummary(ctx, req.auth.user), pendingMfa: false };
  });

  app.get('/api/health', async () => ({ status: 'ok', milestone: 'M5' }));

  await app.register(authRoutes, { ctx });
  await app.register(accountRoutes, { ctx });
  await app.register(siteRoutes, { ctx, catalog });
  await app.register(siteDeletionRoutes, { ctx, jobs, agent });
  await app.register(aiRoutes, { ctx, agent, events, translator, catalog });
  await app.register(mediaRoutes, { ctx, jobs, events });
  await app.register(adminRoutes, { ctx, agent });
  await app.register(adminConsoleRoutes, { ctx });
  await app.register(adminTemplateRoutes, { ctx, catalog, agent });
  await app.register(publishingRoutes, { ctx, jobs, agent });
  await app.register(adminPublishingRoutes, { ctx, jobs });
  await app.register(domainRoutes, { ctx, jobs });
  await app.register(requestRoutes, { ctx });
  await app.register(inboxRoutes, { ctx, events });
  await app.register(memberRoutes, { ctx });
  await app.register(backupRoutes, { ctx, jobs, catalog });

  app.all('/api/*', async () => {
    throw new ApiError(404, 'not_found');
  });
};
