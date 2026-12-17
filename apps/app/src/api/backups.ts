import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  exportFilePath,
  getSiteForUser,
  importSite,
  requestExport,
  schema,
  type AuthContext,
  type JobQueue,
  type ProfileCatalog,
} from '@kotoba/core';
import { checkExtension, normalizeSitePath } from '@kotoba/agent';
import { ApiError, meta, parseBody, requireUser } from './http.js';
import { siteDetail } from './sites.js';

const { siteExports } = schema;
const exportSchema = z.object({ includeChat: z.boolean().default(false) }).strict();
/** At most this many backups per site and day. */
const EXPORTS_PER_DAY = 5;

const exportDto = (row: typeof siteExports.$inferSelect) => ({
  id: row.id,
  status: row.status,
  includeChat: row.includeChat,
  bytes: row.bytes,
  createdAt: row.createdAt,
  readyAt: row.readyAt,
  expiresAt: row.expiresAt,
});

/** Site backups (REQUIREMENT.md EXP-1..3): export for owners, import as a new site. */
export const backupRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  jobs: JobQueue;
  catalog: ProfileCatalog;
}> = async (app, { ctx, jobs, catalog }) => {
  const { config } = ctx;
  await app.register(multipart, {
    limits: { fileSize: config.IMPORT_MAX_BYTES, files: 1, fields: 4, parts: 5 },
  });

  const ownerSite = async (req: FastifyRequest, siteId: string) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, siteId);
    if (!found || found.site.templateId) throw new ApiError(404, 'not_found');
    if (found.role === 'editor') throw new ApiError(403, 'owner_only');
    return { user, site: found.site };
  };

  app.get<{ Params: { id: string } }>('/api/sites/:id/exports', async (req) => {
    const { site } = await ownerSite(req, req.params.id);
    const rows = await ctx.db
      .select()
      .from(siteExports)
      .where(eq(siteExports.siteId, site.id))
      .orderBy(desc(siteExports.createdAt))
      .limit(10);
    const now = ctx.now();
    return { exports: rows.filter((r) => r.expiresAt > now).map(exportDto) };
  });

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/exports',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const { user, site } = await ownerSite(req, req.params.id);
      if (site.status === 'suspended' && !user.isSuperadmin)
        throw new ApiError(403, 'site_suspended');
      const { includeChat } = parseBody(exportSchema, req.body ?? {});
      const recent = await ctx.db
        .select({ status: siteExports.status, createdAt: siteExports.createdAt })
        .from(siteExports)
        .where(eq(siteExports.siteId, site.id))
        .orderBy(desc(siteExports.createdAt))
        .limit(EXPORTS_PER_DAY);
      if (recent.some((r) => r.status === 'pending')) throw new ApiError(409, 'export_running');
      const dayAgo = ctx.now().getTime() - 24 * 60 * 60 * 1000;
      if (recent.filter((r) => r.createdAt.getTime() > dayAgo).length >= EXPORTS_PER_DAY)
        throw new ApiError(429, 'export_limit', { max: EXPORTS_PER_DAY });
      const row = await requestExport(
        { db: ctx.db, jobs, now: ctx.now },
        site.id,
        user.id,
        includeChat,
      );
      return reply.code(202).send({ export: exportDto(row) });
    },
  );

  app.get<{ Params: { id: string; exportId: string } }>(
    '/api/sites/:id/exports/:exportId/download',
    async (req, reply) => {
      const { site } = await ownerSite(req, req.params.id);
      if (!/^[0-9a-f-]{36}$/.test(req.params.exportId)) throw new ApiError(404, 'not_found');
      const [row] = await ctx.db
        .select()
        .from(siteExports)
        .where(and(eq(siteExports.id, req.params.exportId), eq(siteExports.siteId, site.id)))
        .limit(1);
      if (!row || row.status !== 'ready' || row.expiresAt <= ctx.now())
        throw new ApiError(404, 'not_found');
      const file = exportFilePath(config.DATA_DIR, row.id);
      const { size } = await stat(file).catch(() => {
        throw new ApiError(404, 'not_found');
      });
      const slug =
        site.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 40) || 'site';
      const day = (row.readyAt ?? row.createdAt).toISOString().slice(0, 10);
      return reply
        .type('application/gzip')
        .header('Content-Length', size)
        .header('Content-Disposition', `attachment; filename="${slug}-${day}.kotoba.tar.gz"`)
        .header('Cache-Control', 'private, no-store')
        .send(createReadStream(file));
    },
  );

  // Import a backup as a new site (EXP-2), the upload streamed to a temporary file.
  app.post(
    '/api/sites/import',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const { user } = requireUser(req);
      if (!req.isMultipart()) throw new ApiError(400, 'invalid_input', { field: 'file' });
      await mkdir(path.join(config.DATA_DIR, 'imports'), { recursive: true });
      const tmp = await mkdtemp(path.join(config.DATA_DIR, 'imports', 'upload-'));
      const archive = path.join(tmp, 'backup.kotoba');
      const fields: Record<string, string> = {};
      let uploaded = false;
      try {
        for await (const part of req.parts()) {
          if (part.type === 'file') {
            if (part.fieldname !== 'file' || uploaded) {
              part.file.resume();
              continue;
            }
            await pipeline(part.file, createWriteStream(archive, { mode: 0o600 }));
            if (part.file.truncated)
              throw new ApiError(413, 'import_too_large', { max: config.IMPORT_MAX_BYTES });
            uploaded = true;
          } else if (typeof part.value === 'string') {
            fields[part.fieldname] = part.value.slice(0, 300);
          }
        }
        if (!uploaded) throw new ApiError(400, 'invalid_input', { field: 'file' });
        const result = await importSite(
          { ...ctx, jobs },
          catalog,
          user,
          archive,
          { label: fields.label ?? '', name: fields.name },
          meta(req),
          {
            checkPath: (p) => {
              const normalized = normalizeSitePath(p);
              checkExtension(normalized);
              return normalized;
            },
          },
        );
        if (!result.ok) {
          const error = result.error;
          if (error.field === 'file')
            throw new ApiError(error.code === 'too_large' ? 413 : 400, `import_${error.code}`, {
              field: 'file',
              ...(error.detail ? { detail: error.detail } : {}),
            });
          const { field, code } = error;
          if (code === 'email_unverified') throw new ApiError(403, 'email_unverified');
          if (code === 'site_limit')
            throw new ApiError(403, 'site_limit', { limit: config.SITES_PER_USER_LIMIT });
          throw new ApiError(code === 'taken' ? 409 : 400, `site_${code}`, { field });
        }
        const created = await getSiteForUser(ctx, user, result.site.id);
        return reply
          .code(201)
          .send({ site: siteDetail(result.site, 'owner', created?.hostname ?? null) });
      } catch (err) {
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE')
          throw new ApiError(413, 'import_too_large', { max: config.IMPORT_MAX_BYTES });
        throw err;
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  );
};
