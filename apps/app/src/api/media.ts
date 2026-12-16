import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { and, count, desc, eq, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  checkBanned,
  cleanFileName,
  findMediaUsage,
  getSiteForUser,
  JOBS,
  MEDIA_ID_RE,
  mediaOriginalPath,
  readMediaVariant,
  removeMediaFiles,
  schema,
  siteRepoDir,
  sniffImageFormat,
  toMediaDto,
  type AuthContext,
  type JobQueue,
} from '@kotoba/core';
import type { SiteEvents } from '@kotoba/agent';
import { ApiError, parseBody, perMinute, requireUser } from './http.js';

const { media } = schema;

const altSchema = z.object({ alt: z.string().max(300) }).strict();

const VARIANT_TYPES: Record<string, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
};

/** Sends an image so that it can only ever render as an image (SVG included). */
export function sendImage(
  reply: FastifyReply,
  file: string,
  data: Buffer,
  cache = 'private, max-age=3600',
) {
  const ext = path.extname(file).slice(1);
  return reply
    .type(VARIANT_TYPES[ext] ?? 'application/octet-stream')
    .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    .header('Cache-Control', cache)
    .send(data);
}

/** Media library of a site (REQUIREMENT.md §4.7, ED-5). */
export const mediaRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  jobs: JobQueue;
  events: SiteEvents;
}> = async (app, { ctx, jobs, events }) => {
  const changed = (siteId: string, mediaId: string, status: string) =>
    events.emit(siteId, { type: 'media.changed', mediaId, status });
  const { config } = ctx;
  await app.register(multipart, {
    limits: { fileSize: config.MEDIA_MAX_UPLOAD_BYTES, files: 1, fields: 2, parts: 3 },
  });

  async function memberSite(req: FastifyRequest<{ Params: { id: string } }>) {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, req.params.id);
    if (!found) throw new ApiError(404, 'not_found');
    if (found.site.status === 'suspended' && !user.isSuperadmin)
      throw new ApiError(403, 'site_suspended');
    return { user, site: found.site };
  }

  async function mediaRow(siteId: string, mediaId: string) {
    if (!MEDIA_ID_RE.test(mediaId)) throw new ApiError(404, 'not_found');
    const [row] = await ctx.db
      .select()
      .from(media)
      .where(and(eq(media.id, mediaId), eq(media.siteId, siteId)))
      .limit(1);
    if (!row) throw new ApiError(404, 'not_found');
    return row;
  }

  app.get<{ Params: { id: string } }>('/api/sites/:id/media', async (req) => {
    const { site } = await memberSite(req);
    const rows = await ctx.db
      .select()
      .from(media)
      .where(eq(media.siteId, site.id))
      .orderBy(desc(media.createdAt))
      .limit(1000);
    const usage = await findMediaUsage(siteRepoDir(config.DATA_DIR, site.id));
    return {
      media: rows.map((r) => toMediaDto(r, usage.get(r.id) ?? [])),
      limits: {
        maxUploadBytes: config.MEDIA_MAX_UPLOAD_BYTES,
        maxPerSite: config.MEDIA_MAX_PER_SITE,
      },
    };
  });

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/media',
    { config: perMinute(30) },
    async (req, reply) => {
      const { user, site } = await memberSite(req);
      // Uploads belong to one site; a template must not point at them (TPL).
      if (site.templateId) throw new ApiError(409, 'template_no_media');
      if (!req.isMultipart()) throw new ApiError(400, 'invalid_input', { field: 'file' });
      const part = await req.file();
      if (!part) throw new ApiError(400, 'invalid_input', { field: 'file' });
      let data: Buffer;
      try {
        data = await part.toBuffer();
      } catch (err) {
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE')
          throw new ApiError(413, 'media_too_large', { max: config.MEDIA_MAX_UPLOAD_BYTES });
        throw err;
      }
      // The real type comes from the bytes, never from the name or the browser (MED-1).
      const format = sniffImageFormat(data);
      if (!format) throw new ApiError(400, 'media_unsupported');

      const [{ n } = { n: 0 }] = await ctx.db
        .select({ n: count() })
        .from(media)
        .where(and(eq(media.siteId, site.id), notInArray(media.status, ['rejected', 'failed'])));
      if (n >= config.MEDIA_MAX_PER_SITE)
        throw new ApiError(409, 'media_limit', { max: config.MEDIA_MAX_PER_SITE });

      const [row] = await ctx.db
        .insert(media)
        .values({
          siteId: site.id,
          uploadedBy: user.id,
          name: cleanFileName(part.filename),
          format,
          bytes: data.length,
          createdAt: ctx.now(),
        })
        .returning();
      const file = mediaOriginalPath(config.DATA_DIR, site.id, row!.id);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, data, { mode: 0o600 });
      await jobs.send(JOBS.mediaProcess, { mediaId: row!.id });
      changed(site.id, row!.id, 'pending');
      return reply.code(201).send({ media: toMediaDto(row!) });
    },
  );

  app.patch<{ Params: { id: string; mediaId: string } }>(
    '/api/sites/:id/media/:mediaId',
    async (req) => {
      const { user, site } = await memberSite(req);
      const row = await mediaRow(site.id, req.params.mediaId);
      const alt = parseBody(altSchema, req.body).alt.replace(/\s+/g, ' ').trim();
      // Alt text is published content: banned words apply (MOD-2).
      if (
        alt &&
        (await checkBanned(ctx.db, alt, { context: 'media.alt', userId: user.id, siteId: site.id }))
      )
        throw new ApiError(400, 'alt_banned');
      const [updated] = await ctx.db
        .update(media)
        .set({ alt, altSource: 'user' })
        .where(eq(media.id, row.id))
        .returning();
      const usage = await findMediaUsage(siteRepoDir(config.DATA_DIR, site.id));
      changed(site.id, row.id, row.status);
      return { media: toMediaDto(updated!, usage.get(row.id) ?? []) };
    },
  );

  app.delete<{ Params: { id: string; mediaId: string }; Querystring: { force?: string } }>(
    '/api/sites/:id/media/:mediaId',
    async (req) => {
      const { site } = await memberSite(req);
      const row = await mediaRow(site.id, req.params.mediaId);
      const usedIn =
        (await findMediaUsage(siteRepoDir(config.DATA_DIR, site.id))).get(row.id) ?? [];
      // MED-4: deleting a referenced image would break pages; ask first.
      if (usedIn.length && req.query.force !== '1')
        throw new ApiError(409, 'media_in_use', { files: usedIn });
      await removeMediaFiles(config.DATA_DIR, site.id, row.id);
      await ctx.db.delete(media).where(eq(media.id, row.id));
      changed(site.id, row.id, 'deleted');
      return { deleted: true };
    },
  );

  // Approved variants for the editor's own UI (thumbnails); the site itself is
  // served by site-server.
  app.get<{ Params: { id: string; mediaId: string; file: string } }>(
    '/api/sites/:id/media/:mediaId/:file',
    async (req, reply) => {
      const { site } = await memberSite(req);
      const row = await mediaRow(site.id, req.params.mediaId);
      if (row.status !== 'approved') throw new ApiError(404, 'not_found');
      const data = await readMediaVariant(config.DATA_DIR, site.id, row.id, req.params.file);
      if (!data) throw new ApiError(404, 'not_found');
      return sendImage(reply, req.params.file, data);
    },
  );
};
