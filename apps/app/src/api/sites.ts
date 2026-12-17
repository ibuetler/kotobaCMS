import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  checkLabelAvailability,
  createPreviewToken,
  createSite,
  getSiteForUser,
  statsReport,
  listSitesForUser,
  PREVIEW_TOKEN_TTL_MS,
  SITE_DESCRIPTION_MAX,
  SITE_NAME_MAX,
  type AuthContext,
  type ProfileCatalog,
  type SiteRow,
} from '@kotoba/core';
import {
  derivePalette,
  HEX_RE,
  isPaletteVariant,
  paletteFromPreset,
  type PaletteVariant,
} from '@kotoba/shared';
import { ApiError, meta, parseBody, requireUser } from './http.js';

const createSchema = z.object({
  name: z.string().max(200),
  label: z.string().max(100),
  profile: z.string().max(40),
  palette: z.union([
    z.object({ presetId: z.string().max(40) }).strict(),
    z.object({ primary: z.string().max(10) }).strict(),
  ]),
  description: z.string().max(1000).optional(),
  contentLanguage: z.string().max(10),
});

function sendSvg(reply: FastifyReply, svg: string) {
  return reply
    .type('image/svg+xml')
    .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
    .header('Cache-Control', 'private, max-age=300')
    .send(svg);
}

export function siteDetail(
  site: SiteRow,
  role: string,
  hostname: string | null,
  catalog?: ProfileCatalog,
) {
  const template = site.templateId ? catalog?.find(site.templateId) : undefined;
  return {
    template: site.templateId
      ? { id: site.templateId, name: template?.name ?? site.templateId }
      : null,
    id: site.id,
    name: site.name,
    status: site.status,
    profile: site.profile,
    palette: site.palette,
    contentLanguage: site.contentLanguage,
    extraLanguages: site.extraLanguages,
    description: site.description,
    hostname,
    role,
    createdAt: site.createdAt,
    updatedAt: site.updatedAt,
  };
}

/** Sites, the creation wizard and draft previews (REQUIREMENT.md WIZ-*, ED-1, §3.4). */
export const siteRoutes: FastifyPluginAsync<{ ctx: AuthContext; catalog: ProfileCatalog }> = async (
  app,
  { ctx, catalog },
) => {
  app.get('/api/catalog', async (req) => {
    requireUser(req);
    return {
      profiles: catalog.profiles.map(({ id, name, description, defaultDescription, pages }) => ({
        id,
        name,
        description,
        defaultDescription,
        pages,
      })),
      presets: catalog.presets.map((p) => ({ id: p.id, name: p.name, ...paletteFromPreset(p) })),
      limits: { name: SITE_NAME_MAX, description: SITE_DESCRIPTION_MAX },
      baseDomain: ctx.config.BASE_DOMAIN,
    };
  });

  app.get<{
    Params: { id: string };
    Querystring: { preset?: string; primary?: string; dark?: string };
  }>('/api/profiles/:id/preview.svg', async (req, reply) => {
    requireUser(req);
    const { preset, primary, dark } = req.query;
    let palette;
    if (preset) {
      const p = catalog.preset(preset);
      palette = p && paletteFromPreset(p);
    } else if (primary && HEX_RE.test(primary.toLowerCase())) {
      palette = derivePalette(primary.toLowerCase());
    } else {
      palette = paletteFromPreset(catalog.presets[0]!);
    }
    const colors: PaletteVariant | undefined =
      palette && (dark === '1' ? palette.dark : palette.light);
    const svg = colors && catalog.previewSvg(req.params.id, colors);
    if (!svg) throw new ApiError(404, 'not_found');
    return sendSvg(reply, svg);
  });

  app.get<{ Querystring: { label?: string } }>(
    '/api/sites/label-check',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req) => {
      requireUser(req);
      return checkLabelAvailability(
        ctx,
        String(req.query.label ?? '')
          .trim()
          .toLowerCase(),
      );
    },
  );

  app.get('/api/sites', async (req) => {
    const { user } = requireUser(req);
    return {
      sites: await listSitesForUser(ctx, user.id),
      limit: user.isSuperadmin ? null : ctx.config.SITES_PER_USER_LIMIT,
    };
  });

  app.post(
    '/api/sites',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const { user } = requireUser(req);
      const input = parseBody(createSchema, req.body);
      const result = await createSite(ctx, catalog, user, input, meta(req));
      if (!result.ok) {
        const { field, code } = result.error;
        if (code === 'email_unverified') throw new ApiError(403, 'email_unverified');
        if (code === 'site_limit')
          throw new ApiError(403, 'site_limit', { limit: ctx.config.SITES_PER_USER_LIMIT });
        throw new ApiError(code === 'taken' ? 409 : 400, `site_${code}`, { field });
      }
      const created = await getSiteForUser(ctx, user, result.site.id);
      return reply
        .code(201)
        .send({ site: siteDetail(result.site, 'owner', created?.hostname ?? null) });
    },
  );

  app.get<{ Params: { id: string } }>('/api/sites/:id', async (req) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, req.params.id);
    if (!found) throw new ApiError(404, 'not_found');
    return { site: siteDetail(found.site, found.role, found.hostname, catalog) };
  });

  /** Visitor statistics of the published site (aggregates only), for its members. */
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>(
    '/api/sites/:id/stats',
    async (req) => {
      const { user } = requireUser(req);
      const found = await getSiteForUser(ctx, user, req.params.id);
      if (!found) throw new ApiError(404, 'not_found');
      const days = [7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
      return {
        published: found.site.livePublishN !== null,
        stats: await statsReport(ctx.db, found.site.id, days, ctx.now()),
      };
    },
  );

  /** The profile thumbnail in the site's own colors (dashboard tiles). */
  app.get<{ Params: { id: string } }>('/api/sites/:id/thumbnail.svg', async (req, reply) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, req.params.id);
    const colors = found?.site.palette.light;
    const svg = found && isPaletteVariant(colors) && catalog.previewSvg(found.site.profile, colors);
    if (!svg) throw new ApiError(404, 'not_found');
    return sendSvg(reply, svg);
  });

  /** A short-lived signed URL for the draft preview iframe; the editor refreshes it. */
  app.post<{ Params: { id: string } }>('/api/sites/:id/preview-token', async (req) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, req.params.id);
    if (!found) throw new ApiError(404, 'not_found');
    const expiresAt = new Date(ctx.now().getTime() + PREVIEW_TOKEN_TTL_MS);
    const token = createPreviewToken(
      { siteId: found.site.id, userId: user.id, expiresAt },
      ctx.config.PREVIEW_TOKEN_SECRET,
    );
    return { url: `https://${ctx.config.hosts.preview}/s/${token}/`, expiresAt };
  });
};
