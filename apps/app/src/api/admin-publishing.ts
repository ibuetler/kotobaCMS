import type { FastifyPluginAsync } from 'fastify';
import {
  aliasedTable,
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
} from 'drizzle-orm';
import { z } from 'zod';
import {
  approvePublish,
  audit,
  JOBS,
  MEDIA_ID_RE,
  notifySiteEvent,
  rejectPublish,
  schema,
  type AuthContext,
  type JobQueue,
} from '@kotoba/core';
import { ApiError, meta, parseBody, requireSuperadmin } from './http.js';
import { publishDeps } from './publishing.js';

const { hostnames, publishes, sites, users } = schema;

const rejectSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
const sitePatchSchema = z
  .object({ showcaseHidden: z.boolean().optional(), reReview: z.boolean().optional() })
  .strict();

/**
 * Superadmin console, publishing part (REQUIREMENT.md MOD-5, ADM-1, ADM-4):
 * approvals, the DNS queue with certificate status, and live-site controls.
 */
export const adminPublishingRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  jobs: JobQueue;
}> = async (app, { ctx, jobs }) => {
  const deps = publishDeps(ctx, jobs);
  const idParam = (id: string) => {
    if (!MEDIA_ID_RE.test(id)) throw new ApiError(404, 'not_found');
    return id;
  };

  app.get('/api/admin/publishing', async (req) => {
    await requireSuperadmin(ctx, req);
    const primary = and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true));
    const requester = aliasedTable(users, 'requester');

    const approvals = await ctx.db
      .select({
        id: publishes.id,
        n: publishes.n,
        createdAt: publishes.createdAt,
        reReview: publishes.reReview,
        siteId: sites.id,
        siteName: sites.name,
        siteStatus: sites.status,
        approvedAt: sites.approvedAt,
        hostname: hostnames.hostname,
        requestedBy: requester.username,
      })
      .from(publishes)
      .innerJoin(sites, eq(sites.id, publishes.siteId))
      .leftJoin(hostnames, primary)
      .leftJoin(requester, eq(requester.id, publishes.publishedBy))
      .where(and(eq(publishes.status, 'pending_approval'), ne(sites.status, 'deleted')))
      .orderBy(asc(publishes.createdAt));

    const dns = await ctx.db
      .select({
        id: hostnames.id,
        hostname: hostnames.hostname,
        status: hostnames.status,
        dnsCheckedAt: hostnames.dnsCheckedAt,
        dnsError: hostnames.dnsError,
        certStatus: hostnames.certStatus,
        certError: hostnames.certError,
        certCheckedAt: hostnames.certCheckedAt,
        certExpiresAt: hostnames.certExpiresAt,
        siteId: sites.id,
        siteName: sites.name,
        siteStatus: sites.status,
        approvedAt: sites.approvedAt,
      })
      .from(hostnames)
      .innerJoin(sites, eq(sites.id, hostnames.siteId))
      .where(
        and(
          ne(sites.status, 'deleted'),
          // Custom domains are set up by their owners; they have their own section.
          eq(hostnames.kind, 'platform'),
          or(
            eq(hostnames.status, 'pending_dns'),
            and(
              eq(hostnames.status, 'active'),
              or(isNull(hostnames.certStatus), ne(hostnames.certStatus, 'valid')),
            ),
          ),
        ),
      )
      .orderBy(asc(hostnames.createdAt));

    const live = await ctx.db
      .select({
        id: sites.id,
        name: sites.name,
        status: sites.status,
        hostname: hostnames.hostname,
        certStatus: hostnames.certStatus,
        certExpiresAt: hostnames.certExpiresAt,
        showcaseOptIn: sites.showcaseOptIn,
        showcaseHidden: sites.showcaseHidden,
        reReview: sites.reReview,
        livePublishN: sites.livePublishN,
        approvedAt: sites.approvedAt,
      })
      .from(sites)
      .leftJoin(hostnames, primary)
      .where(
        and(
          isNotNull(sites.approvedAt),
          inArray(sites.status, ['live', 'pending_dns', 'suspended']),
        ),
      )
      .orderBy(desc(sites.approvedAt))
      .limit(200);

    const weekAgo = new Date(ctx.now().getTime() - 7 * 24 * 3600 * 1000);
    const [certs] = await ctx.db
      .select({ n: count() })
      .from(hostnames)
      .where(gt(hostnames.certIssuedAt, weekAgo));

    return {
      approvals,
      dns,
      sites: live,
      certificatesLast7Days: certs?.n ?? 0,
      records: { a: ctx.config.PUBLIC_IPV4 ?? null, aaaa: ctx.config.PUBLIC_IPV6 ?? null },
      wildcardDns: ctx.config.WILDCARD_DNS,
    };
  });

  app.post<{ Params: { id: string } }>('/api/admin/publishes/:id/approve', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const ok = await approvePublish(deps, idParam(req.params.id), {
      id: user.id,
      ip: meta(req).ip,
    });
    if (!ok) throw new ApiError(409, 'publish_not_pending');
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/admin/publishes/:id/reject', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const { reason } = parseBody(rejectSchema, req.body);
    const ok = await rejectPublish(
      deps,
      idParam(req.params.id),
      { id: user.id, ip: meta(req).ip },
      reason,
    );
    if (!ok) throw new ApiError(409, 'publish_not_pending');
    return { ok: true };
  });

  /** "Verify now" in the DNS queue (ADM-4): runs on the worker, which has DNS egress. */
  app.post<{ Params: { id: string } }>('/api/admin/hostnames/:id/verify', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const [h] = await ctx.db
      .select()
      .from(hostnames)
      .where(eq(hostnames.id, idParam(req.params.id)))
      .limit(1);
    if (!h) throw new ApiError(404, 'not_found');
    if (h.status === 'pending_dns') {
      await jobs.send(JOBS.dnsCheck, { hostnameId: h.id });
    } else if (h.status === 'active') {
      await jobs.send(JOBS.traefikSync, {}, { singletonKey: 'traefik-sync' });
      await jobs.send(JOBS.certCheck, { hostnameId: h.id, attempt: 0 });
    } else {
      throw new ApiError(409, 'hostname_not_queued');
    }
    await audit(ctx.db, {
      action: 'hostname.verify',
      actorUserId: user.id,
      targetType: 'hostname',
      targetId: h.id,
      ip: meta(req).ip,
    });
    return { queued: true };
  });

  /** Hide a showcase tile (LAND-2) or put a site under re-review (PUB-4). */
  app.patch<{ Params: { id: string } }>('/api/admin/sites/:id/publishing', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const patch = parseBody(sitePatchSchema, req.body);
    const [site] = await ctx.db
      .update(sites)
      .set(patch)
      .where(and(eq(sites.id, idParam(req.params.id)), ne(sites.status, 'deleted')))
      .returning({ id: sites.id, showcaseHidden: sites.showcaseHidden, reReview: sites.reReview });
    if (!site) throw new ApiError(404, 'not_found');
    await audit(ctx.db, {
      action: 'site.publishing_flags',
      actorUserId: user.id,
      targetType: 'site',
      targetId: site.id,
      ip: meta(req).ip,
      details: patch,
    });
    await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
    return site;
  });
};
