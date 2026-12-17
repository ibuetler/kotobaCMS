import type { FastifyPluginAsync } from 'fastify';
import { and, asc, desc, eq, inArray, ne } from 'drizzle-orm';
import { z } from 'zod';
import {
  addCustomDomain,
  decideCustomDomain,
  domainState,
  getSiteForUser,
  MEDIA_ID_RE,
  recheckCustomDomain,
  removeCustomDomain,
  requestCustomDomain,
  schema,
  setPrimaryHostname,
  type AuthContext,
  type JobQueue,
} from '@kotoba/core';
import { ApiError, meta, parseBody, perHour, requireSuperadmin, requireUser } from './http.js';
import { publishDeps } from './publishing.js';

const { customDomainEntitlements, hostnames, sites, users } = schema;

const requestSchema = z.object({ message: z.string().trim().max(500).optional() }).strict();
const addSchema = z
  .object({ domain: z.string().trim().min(1).max(253), includeApex: z.boolean().optional() })
  .strict();
const primarySchema = z.object({ hostnameId: z.string().regex(MEDIA_ID_RE) }).strict();
const decideSchema = z.object({ reason: z.string().trim().max(500).optional() }).strict();

/**
 * Custom domains (REQUIREMENT.md §4.13): owners request the add-on, add their
 * domain and pick the primary address; superadmins enable, decline or end it.
 */
export const domainRoutes: FastifyPluginAsync<{ ctx: AuthContext; jobs: JobQueue }> = async (
  app,
  { ctx, jobs },
) => {
  const deps = publishDeps(ctx, jobs);

  /** Members see the domain; owners (and the superadmin) change it. */
  const load = async (req: Parameters<typeof requireUser>[0], siteId: string, write: boolean) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, siteId);
    if (!found) throw new ApiError(404, 'not_found');
    if (write && found.role === 'editor') throw new ApiError(403, 'owner_only');
    if (found.site.templateId) throw new ApiError(409, 'template_site');
    return { user, site: found.site };
  };
  const state = async (siteId: string) => {
    const s = await domainState(deps, siteId);
    if (!s) throw new ApiError(404, 'not_found');
    return s;
  };

  app.get<{ Params: { id: string } }>('/api/sites/:id/domain', async (req) => {
    const { site } = await load(req, req.params.id, false);
    return state(site.id);
  });

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/domain/request',
    { config: perHour(5) },
    async (req) => {
      const { user, site } = await load(req, req.params.id, true);
      const { message } = parseBody(requestSchema, req.body);
      const r = await requestCustomDomain(deps, {
        siteId: site.id,
        user,
        message: message || null,
        ip: meta(req).ip,
      });
      if (!r.ok) throw new ApiError(409, `domain_${r.error}`);
      return state(site.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/domain',
    { config: perHour(20) },
    async (req) => {
      const { user, site } = await load(req, req.params.id, true);
      const { domain, includeApex } = parseBody(addSchema, req.body);
      const r = await addCustomDomain(deps, {
        siteId: site.id,
        user,
        domain,
        includeApex: includeApex ?? false,
        ip: meta(req).ip,
      });
      if (!r.ok) {
        const status =
          r.error === 'invalid' || r.error === 'platform_domain' || r.error === 'banned'
            ? 400
            : 409;
        throw new ApiError(status, `domain_${r.error}`);
      }
      return state(site.id);
    },
  );

  app.delete<{ Params: { id: string } }>('/api/sites/:id/domain', async (req) => {
    const { user, site } = await load(req, req.params.id, true);
    if (!(await removeCustomDomain(deps, { siteId: site.id, user, ip: meta(req).ip })))
      throw new ApiError(404, 'domain_none');
    return state(site.id);
  });

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/domain/check',
    { config: perHour(60) },
    async (req) => {
      const { site } = await load(req, req.params.id, true);
      if (!(await recheckCustomDomain(deps, site.id))) throw new ApiError(404, 'domain_none');
      return state(site.id);
    },
  );

  app.post<{ Params: { id: string } }>('/api/sites/:id/domain/primary', async (req) => {
    const { user, site } = await load(req, req.params.id, true);
    const { hostnameId } = parseBody(primarySchema, req.body);
    const r = await setPrimaryHostname(deps, {
      siteId: site.id,
      hostnameId,
      user,
      ip: meta(req).ip,
    });
    if (!r.ok) throw new ApiError(r.error === 'not_found' ? 404 : 409, `domain_${r.error}`);
    return state(site.id);
  });

  // ---- Superadmin (DOM-1, ADM-3) ---------------------------------------------------

  app.get('/api/admin/domains', async (req) => {
    await requireSuperadmin(ctx, req);
    const rows = await ctx.db
      .select({
        siteId: sites.id,
        siteName: sites.name,
        siteStatus: sites.status,
        status: customDomainEntitlements.status,
        message: customDomainEntitlements.message,
        requestedAt: customDomainEntitlements.requestedAt,
        decidedAt: customDomainEntitlements.decidedAt,
        reason: customDomainEntitlements.reason,
        requestedBy: users.username,
      })
      .from(customDomainEntitlements)
      .innerJoin(sites, eq(sites.id, customDomainEntitlements.siteId))
      .leftJoin(users, eq(users.id, customDomainEntitlements.requestedBy))
      .where(
        and(
          inArray(customDomainEntitlements.status, ['requested', 'enabled']),
          ne(sites.status, 'deleted'),
        ),
      )
      .orderBy(asc(customDomainEntitlements.status), desc(customDomainEntitlements.requestedAt));
    const ids = rows.map((r) => r.siteId);
    const hosts = ids.length
      ? await ctx.db
          .select({
            id: hostnames.id,
            siteId: hostnames.siteId,
            hostname: hostnames.hostname,
            kind: hostnames.kind,
            status: hostnames.status,
            certStatus: hostnames.certStatus,
            primary: hostnames.isPrimary,
            dnsError: hostnames.dnsError,
            dnsCheckedAt: hostnames.dnsCheckedAt,
          })
          .from(hostnames)
          .where(and(inArray(hostnames.siteId, ids), ne(hostnames.kind, 'platform')))
      : [];
    return {
      sites: rows.map((r) => ({ ...r, domains: hosts.filter((h) => h.siteId === r.siteId) })),
    };
  });

  app.post<{ Params: { id: string; action: string } }>(
    '/api/admin/sites/:id/domain/:action',
    async (req) => {
      const { user } = await requireSuperadmin(ctx, req);
      const { action } = req.params;
      if (action !== 'enable' && action !== 'decline' && action !== 'end')
        throw new ApiError(404, 'not_found');
      if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
      const { reason } = parseBody(decideSchema, req.body);
      if (action !== 'enable' && !reason) throw new ApiError(400, 'domain_reason_required');
      const [site] = await ctx.db
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, req.params.id), ne(sites.status, 'deleted')))
        .limit(1);
      if (!site) throw new ApiError(404, 'not_found');
      const r = await decideCustomDomain(deps, {
        siteId: site.id,
        action,
        reason: reason || null,
        by: user,
        ip: meta(req).ip,
      });
      if (!r.ok) throw new ApiError(409, `domain_${r.error}`);
      return { ok: true };
    },
  );
};
