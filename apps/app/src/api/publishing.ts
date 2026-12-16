import type { FastifyPluginAsync } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  getSiteForUser,
  notifySiteEvent,
  publishingState,
  requestPublish,
  rollbackPublish,
  schema,
  type AuthContext,
  type JobQueue,
  type PublishDeps,
} from '@kotoba/core';
import type { AgentService } from '@kotoba/agent';
import { ApiError, meta, parseBody, perHour, perMinute, requireUser } from './http.js';

const publishSchema = z.object({ showcaseOptIn: z.boolean().optional() }).strict();
const rollbackSchema = z.object({ n: z.number().int().positive() }).strict();
const showcaseSchema = z.object({ optIn: z.boolean() }).strict();

export const publishDeps = (ctx: AuthContext, jobs: JobQueue): PublishDeps => ({
  db: ctx.db,
  config: ctx.config,
  mailer: ctx.mailer,
  jobs,
  log: ctx.log,
  now: ctx.now,
});

/** Publish, status and rollback for site owners (REQUIREMENT.md ED-8, PUB-2..5). */
export const publishingRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  jobs: JobQueue;
  agent: AgentService;
}> = async (app, { ctx, jobs, agent }) => {
  const deps = publishDeps(ctx, jobs);

  /** Members read the status; only owners (and the superadmin) change it. */
  const load = async (req: Parameters<typeof requireUser>[0], siteId: string, write: boolean) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, siteId);
    if (!found) throw new ApiError(404, 'not_found');
    if (write && found.role === 'editor') throw new ApiError(403, 'owner_only');
    // Template workspaces are never published (TPL).
    if (write && found.site.templateId) throw new ApiError(409, 'template_site');
    return { user, site: found.site };
  };

  app.get<{ Params: { id: string } }>('/api/sites/:id/publishing', async (req) => {
    const { site } = await load(req, req.params.id, false);
    const state = await publishingState(deps, site.id);
    if (!state) throw new ApiError(404, 'not_found');
    return state;
  });

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/publish',
    { config: perHour(30) },
    async (req) => {
      const { user, site } = await load(req, req.params.id, true);
      const { showcaseOptIn } = parseBody(publishSchema, req.body);
      if (await agent.running(site.id)) throw new ApiError(409, 'publish_ai_running');
      const result = await requestPublish(deps, {
        siteId: site.id,
        user,
        showcaseOptIn,
        ip: meta(req).ip,
      });
      if (!result.ok) {
        if (result.error === 'banned') throw new ApiError(400, 'publish_banned');
        if (result.error === 'suspended') throw new ApiError(409, 'site_suspended');
        throw new ApiError(409, 'nothing_to_publish');
      }
      return {
        n: result.n,
        status: result.status,
        publishing: await publishingState(deps, site.id),
      };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/rollback',
    { config: perMinute(10) },
    async (req) => {
      const { user, site } = await load(req, req.params.id, true);
      const { n } = parseBody(rollbackSchema, req.body);
      const result = await rollbackPublish(deps, { siteId: site.id, n, user, ip: meta(req).ip });
      if (!result.ok) {
        if (result.error === 'not_found') throw new ApiError(404, 'not_found');
        if (result.error === 'suspended') throw new ApiError(409, 'site_suspended');
        throw new ApiError(409, `rollback_${result.error}`);
      }
      return { publishing: await publishingState(deps, site.id) };
    },
  );

  /** Showcase opt-in on the landing page (LAND-2). */
  app.put<{ Params: { id: string } }>('/api/sites/:id/showcase', async (req) => {
    const { site } = await load(req, req.params.id, true);
    const { optIn } = parseBody(showcaseSchema, req.body);
    await ctx.db
      .update(schema.sites)
      .set({ showcaseOptIn: optIn })
      .where(eq(schema.sites.id, site.id));
    await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
    return { showcaseOptIn: optIn };
  });
};
