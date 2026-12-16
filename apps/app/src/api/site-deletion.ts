import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  deleteSite,
  JOBS,
  listDeletedSites,
  notifySiteEvent,
  restoreSite,
  type AuthContext,
  type JobQueue,
} from '@kotoba/core';
import type { AgentService } from '@kotoba/agent';
import { ApiError, meta, parseBody, requireUser } from './http.js';

const deleteSchema = z.object({ confirm: z.string().max(300) }).strict();

/** Owners delete a site and may restore it within 30 days (REQUIREMENT.md DEL-1). */
export const siteDeletionRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  jobs: JobQueue;
  agent: AgentService;
}> = async (app, { ctx, jobs, agent }) => {
  // Routes follow the database; the site server drops the site within its cache time.
  const reroute = () => jobs.send(JOBS.traefikSync, {}, { singletonKey: 'traefik-sync' });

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
