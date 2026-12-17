import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  deleteAccountAsAdmin,
  deleteOwnAccount,
  deleteSite,
  JOBS,
  listDeletedAccounts,
  listDeletedSites,
  notifySiteEvent,
  restoreAccount,
  restoreSite,
  type AuthContext,
  type JobQueue,
} from '@kotoba/core';
import type { AgentService } from '@kotoba/agent';
import {
  ApiError,
  clearSessionCookie,
  meta,
  parseBody,
  requireSuperadmin,
  requireUser,
} from './http.js';

const deleteSchema = z.object({ confirm: z.string().max(300) }).strict();
const accountSchema = z
  .object({ password: z.string().min(1).max(1024), code: z.string().max(40).optional() })
  .strict();
const UUID_RE = /^[0-9a-f-]{36}$/;

/**
 * Owners delete a site and may restore it within 30 days (REQUIREMENT.md DEL-1); users
 * delete their account, superadmins delete and restore accounts (DEL-2).
 */
export const siteDeletionRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  jobs: JobQueue;
  agent: AgentService;
}> = async (app, { ctx, jobs, agent }) => {
  // Routes follow the database; the site server drops the site within its cache time.
  const reroute = () => jobs.send(JOBS.traefikSync, {}, { singletonKey: 'traefik-sync' });

  /** Sites deleted with an account go offline; their AI runs stop. */
  const takeOffline = async (siteIds: string[]) => {
    for (const id of siteIds) {
      const running = await agent.running(id);
      if (running) agent.cancel(id, running.runId);
      await notifySiteEvent(ctx.db, id, { type: 'site.changed' });
    }
    if (siteIds.length) await reroute();
  };

  app.post(
    '/api/account/delete',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { user } = requireUser(req);
      const body = parseBody(accountSchema, req.body);
      const result = await deleteOwnAccount(ctx, user, body, meta(req));
      if (!result.ok) {
        if (result.error === 'wrong_password')
          throw new ApiError(403, 'wrong_password', { field: 'password' });
        if (result.error === 'code_required' || result.error === 'wrong_code')
          throw new ApiError(403, `account_delete_${result.error}`, { field: 'code' });
        throw new ApiError(409, 'account_delete_superadmin');
      }
      await takeOffline(result.deletedSites);
      clearSessionCookie(reply);
      return { ok: true, purgeAt: result.purgeAt };
    },
  );

  app.get('/api/admin/users/deleted', async (req) => {
    await requireSuperadmin(ctx, req);
    return { users: await listDeletedAccounts(ctx.db, ctx.now()) };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/delete', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!UUID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const result = await deleteAccountAsAdmin(ctx, user, req.params.id, meta(req));
    if (!result.ok) {
      if (result.error === 'superadmin') throw new ApiError(409, 'account_delete_superadmin');
      throw new ApiError(404, 'not_found');
    }
    await takeOffline(result.deletedSites);
    return { ok: true, purgeAt: result.purgeAt };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/restore', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!UUID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const result = await restoreAccount(ctx, user, req.params.id, meta(req));
    if (!result.ok) throw new ApiError(404, 'not_found');
    if (result.restoredSites.length) await reroute();
    return { ok: true, restoredSites: result.restoredSites.length };
  });

  app.get('/api/sites/deleted', async (req) => {
    const { user } = requireUser(req);
    return { sites: await listDeletedSites(ctx, user.id) };
  });

  app.delete<{ Params: { id: string } }>('/api/sites/:id', async (req) => {
    const { user } = requireUser(req);
    const { confirm } = parseBody(deleteSchema, req.body);
    const result = await deleteSite(ctx, user, req.params.id, confirm, meta(req));
    if (!result.ok) {
      if (result.error === 'confirm')
        throw new ApiError(400, 'site_delete_confirm', { field: 'confirm' });
      throw new ApiError(404, 'not_found');
    }
    const running = await agent.running(req.params.id);
    if (running) agent.cancel(req.params.id, running.runId);
    await reroute();
    // Other editors of the site see it is gone.
    await notifySiteEvent(ctx.db, req.params.id, { type: 'site.changed' });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/sites/:id/restore', async (req) => {
    const { user } = requireUser(req);
    const result = await restoreSite(ctx, user, req.params.id, meta(req));
    if (!result.ok) {
      if (result.error === 'site_limit')
        throw new ApiError(403, 'site_limit', { limit: ctx.config.SITES_PER_USER_LIMIT });
      throw new ApiError(404, 'not_found');
    }
    await reroute();
    return { ok: true };
  });
};
