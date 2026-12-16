import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import multipart from '@fastify/multipart';
import { and, asc, desc, eq, inArray, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import {
  audit,
  emails,
  getSiteForUser,
  IMAGE_MIME,
  MEDIA_ID_RE,
  schema,
  sniffImageFormat,
  type AuthContext,
} from '@kotoba/core';
import { REQUEST_IMAGE_MAX_BYTES, REQUEST_MAX_IMAGES, t, type MessageKey } from '@kotoba/shared';
import { ApiError, meta, parseBody, perHour, requireSuperadmin, requireUser } from './http.js';

const { featureRequestImages, featureRequests, sites, users } = schema;
/** Formats a browser shows as they are; anything else (SVG, HEIC…) is refused. */
const IMAGE_FORMATS = new Set(['jpeg', 'png', 'gif', 'webp']);
const MULTIPART_FIELDS = new Set(['title', 'body', 'siteId']);

export const FEATURE_REQUEST_STATUSES = ['open', 'planned', 'done', 'declined'] as const;
type Status = (typeof FEATURE_REQUEST_STATUSES)[number];
const OPEN: Status[] = ['open', 'planned'];
const CLOSED: Status[] = ['done', 'declined'];

const createSchema = z
  .object({
    title: z.string().trim().min(3).max(120),
    body: z.string().trim().min(10).max(4000),
    siteId: z.string().regex(MEDIA_ID_RE).optional(),
  })
  .strict();
const updateSchema = z
  .object({
    status: z.enum(FEATURE_REQUEST_STATUSES),
    reply: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

const statusLabel = (s: Status) => t(`requests.status.${s}` as MessageKey);

/** Feature requests: members raise them, superadmins triage and answer them. */
export const requestRoutes: FastifyPluginAsync<{ ctx: AuthContext }> = async (app, { ctx }) => {
  const appOrigin = ctx.config.appOrigin;
  const imagesDir = (requestId: string) => path.join(ctx.config.DATA_DIR, 'requests', requestId);
  await app.register(multipart, {
    limits: {
      fileSize: REQUEST_IMAGE_MAX_BYTES,
      files: REQUEST_MAX_IMAGES,
      fields: MULTIPART_FIELDS.size,
      parts: REQUEST_MAX_IMAGES + MULTIPART_FIELDS.size,
    },
  });

  /** The form fields and images of a request sent as multipart (with pictures). */
  async function readMultipart(req: FastifyRequest) {
    const fields: Record<string, string> = {};
    const images: { data: Buffer; format: string }[] = [];
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const data = await part.toBuffer();
          // The real type comes from the bytes, never from the name or the browser.
          const format = sniffImageFormat(data);
          if (!format || !IMAGE_FORMATS.has(format))
            throw new ApiError(400, 'request_image_unsupported');
          images.push({ data, format });
        } else if (MULTIPART_FIELDS.has(part.fieldname) && typeof part.value === 'string') {
          fields[part.fieldname] = part.value;
        }
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'FST_REQ_FILE_TOO_LARGE')
        throw new ApiError(413, 'request_image_too_large', { max: REQUEST_IMAGE_MAX_BYTES });
      if (code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT')
        throw new ApiError(400, 'request_too_many_images', { max: REQUEST_MAX_IMAGES });
      throw err;
    }
    return { fields, images };
  }

  /** Image ids per request, in their order. */
  async function imagesOf(requestIds: string[]) {
    const out = new Map<string, string[]>();
    if (!requestIds.length) return out;
    const rows = await ctx.db
      .select({ id: featureRequestImages.id, requestId: featureRequestImages.requestId })
      .from(featureRequestImages)
      .where(inArray(featureRequestImages.requestId, requestIds))
      .orderBy(asc(featureRequestImages.position));
    for (const r of rows) out.set(r.requestId, [...(out.get(r.requestId) ?? []), r.id]);
    return out;
  }

  app.post('/api/requests', { config: perHour(10) }, async (req, reply) => {
    const { user } = requireUser(req);
    const sent = req.isMultipart() ? await readMultipart(req) : { fields: req.body, images: [] };
    const input = parseBody(createSchema, sent.fields);
    // Only a site the member may open is recorded; anything else is dropped.
    const site = input.siteId ? await getSiteForUser(ctx, user, input.siteId) : null;
    const [row] = await ctx.db
      .insert(featureRequests)
      .values({
        userId: user.id,
        siteId: site?.site.id ?? null,
        title: input.title,
        body: input.body,
      })
      .returning();
    const imageIds: string[] = [];
    if (sent.images.length) {
      const dir = imagesDir(row!.id);
      try {
        await mkdir(dir, { recursive: true });
        for (const [position, image] of sent.images.entries()) {
          const [img] = await ctx.db
            .insert(featureRequestImages)
            .values({
              requestId: row!.id,
              format: image.format,
              bytes: image.data.length,
              position,
            })
            .returning({ id: featureRequestImages.id });
          await writeFile(path.join(dir, img!.id), image.data);
          imageIds.push(img!.id);
        }
      } catch (err) {
        // A request without its pictures would be misleading: take it back.
        await ctx.db.delete(featureRequests).where(eq(featureRequests.id, row!.id));
        await rm(dir, { recursive: true, force: true });
        throw err;
      }
    }
    await audit(ctx.db, {
      action: 'feature_request.create',
      actorUserId: user.id,
      targetType: 'feature_request',
      targetId: row!.id,
      ip: meta(req).ip,
    });

    const admins = await ctx.db
      .select({ email: users.email, username: users.username })
      .from(users)
      .where(and(eq(users.isSuperadmin, true), eq(users.status, 'active')));
    for (const a of admins) {
      try {
        await ctx.mailer.send(
          emails.featureRequested(
            a.email,
            a.username,
            {
              title: row!.title,
              body: row!.body,
              requestedBy: user.username,
              siteName: site?.site.name ?? null,
              images: imageIds.length,
            },
            `${appOrigin}/admin?tab=requests&request=${row!.id}`,
          ),
        );
      } catch (err) {
        ctx.log.error({ err, requestId: row!.id }, 'feature request email failed');
      }
    }
    return reply.code(201).send({ request: memberView(row!, site?.site.name ?? null, imageIds) });
  });

  app.get('/api/requests', async (req) => {
    const { user } = requireUser(req);
    const rows = await ctx.db
      .select({ r: featureRequests, siteName: sites.name })
      .from(featureRequests)
      .leftJoin(sites, eq(sites.id, featureRequests.siteId))
      .where(eq(featureRequests.userId, user.id))
      .orderBy(desc(featureRequests.createdAt))
      .limit(100);
    const images = await imagesOf(rows.map(({ r }) => r.id));
    return {
      requests: rows.map(({ r, siteName }) => memberView(r, siteName, images.get(r.id) ?? [])),
    };
  });

  /** An attached image: for the member who sent the request and for superadmins. */
  app.get<{ Params: { id: string; imageId: string } }>(
    '/api/requests/:id/images/:imageId',
    async (req, reply) => {
      const { user } = requireUser(req);
      const { id, imageId } = req.params;
      if (!MEDIA_ID_RE.test(id) || !MEDIA_ID_RE.test(imageId)) throw new ApiError(404, 'not_found');
      const [row] = await ctx.db
        .select({ format: featureRequestImages.format, userId: featureRequests.userId })
        .from(featureRequestImages)
        .innerJoin(featureRequests, eq(featureRequests.id, featureRequestImages.requestId))
        .where(and(eq(featureRequestImages.id, imageId), eq(featureRequests.id, id)))
        .limit(1);
      if (!row || (row.userId !== user.id && !user.isSuperadmin))
        throw new ApiError(404, 'not_found');
      const data = await readFile(path.join(imagesDir(id), imageId)).catch(() => null);
      if (!data) throw new ApiError(404, 'not_found');
      return reply
        .header('Content-Type', IMAGE_MIME[row.format as keyof typeof IMAGE_MIME])
        .header('Content-Disposition', 'inline')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('Cache-Control', 'private, max-age=3600')
        .send(data);
    },
  );

  // ---- Superadmin ----------------------------------------------------------------

  const editor = alias(users, 'editor');
  const adminRows = (where: SQL | undefined) =>
    ctx.db
      .select({
        r: featureRequests,
        username: users.username,
        siteName: sites.name,
        updatedByName: editor.username,
      })
      .from(featureRequests)
      .leftJoin(users, eq(users.id, featureRequests.userId))
      .leftJoin(sites, eq(sites.id, featureRequests.siteId))
      .leftJoin(editor, eq(editor.id, featureRequests.updatedBy))
      .where(where);
  const adminView = ({ r, username, siteName, updatedByName }: AdminRow, images: string[]) => ({
    ...memberView(r, siteName, images),
    siteId: r.siteId,
    username,
    updatedBy: updatedByName,
  });
  type AdminRow = Awaited<ReturnType<typeof adminRows>>[number];

  // ?state=open (default: open and planned), closed (done and declined) or all.
  app.get<{ Querystring: { state?: string } }>('/api/admin/requests', async (req) => {
    await requireSuperadmin(ctx, req);
    const state =
      req.query.state === 'closed' || req.query.state === 'all' ? req.query.state : 'open';
    const rows = await adminRows(
      state === 'all'
        ? undefined
        : inArray(featureRequests.status, state === 'closed' ? CLOSED : OPEN),
    )
      .orderBy(state === 'open' ? desc(featureRequests.createdAt) : desc(featureRequests.updatedAt))
      .limit(500);
    const images = await imagesOf(rows.map(({ r }) => r.id));
    return { requests: rows.map((row) => adminView(row, images.get(row.r.id) ?? [])) };
  });

  app.get<{ Params: { id: string } }>('/api/admin/requests/:id', async (req) => {
    await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const [row] = await adminRows(eq(featureRequests.id, req.params.id)).limit(1);
    if (!row) throw new ApiError(404, 'not_found');
    const images = await imagesOf([row.r.id]);
    return { request: adminView(row, images.get(row.r.id) ?? []) };
  });

  app.post<{ Params: { id: string } }>('/api/admin/requests/:id', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const input = parseBody(updateSchema, req.body);
    const [before] = await ctx.db
      .select()
      .from(featureRequests)
      .where(eq(featureRequests.id, req.params.id))
      .limit(1);
    if (!before) throw new ApiError(404, 'not_found');
    const replyText = input.reply === undefined ? before.reply : input.reply || null;
    const [row] = await ctx.db
      .update(featureRequests)
      .set({ status: input.status, reply: replyText, updatedBy: user.id, updatedAt: ctx.now() })
      .where(eq(featureRequests.id, before.id))
      .returning();
    await audit(ctx.db, {
      action: 'feature_request.update',
      actorUserId: user.id,
      targetType: 'feature_request',
      targetId: before.id,
      ip: meta(req).ip,
      details: { status: input.status },
    });

    // Tell the member when something they can see changed.
    if ((before.status !== row!.status || before.reply !== row!.reply) && before.userId) {
      const [member] = await ctx.db
        .select({ email: users.email, username: users.username, status: users.status })
        .from(users)
        .where(eq(users.id, before.userId))
        .limit(1);
      if (member?.status === 'active') {
        try {
          await ctx.mailer.send(
            emails.featureRequestUpdated(
              member.email,
              member.username,
              { title: row!.title, status: statusLabel(row!.status), reply: row!.reply },
              `${appOrigin}/requests`,
            ),
          );
        } catch (err) {
          ctx.log.error({ err, requestId: row!.id }, 'feature request update email failed');
        }
      }
    }
    const images = await imagesOf([row!.id]);
    return { request: memberView(row!, null, images.get(row!.id) ?? []) };
  });

  // Removes a request for good, with its images (spam, tests, duplicates). No email.
  app.delete<{ Params: { id: string } }>('/api/admin/requests/:id', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const [row] = await ctx.db
      .delete(featureRequests)
      .where(eq(featureRequests.id, req.params.id))
      .returning({ id: featureRequests.id, title: featureRequests.title });
    if (!row) throw new ApiError(404, 'not_found');
    await rm(imagesDir(row.id), { recursive: true, force: true });
    await audit(ctx.db, {
      action: 'feature_request.delete',
      actorUserId: user.id,
      targetType: 'feature_request',
      targetId: row.id,
      ip: meta(req).ip,
      details: { title: row.title },
    });
    return { ok: true };
  });
};

function memberView(
  r: typeof featureRequests.$inferSelect,
  siteName: string | null,
  images: string[],
) {
  return {
    /** Addresses of the attached images. */
    images: images.map((imageId) => `/api/requests/${r.id}/images/${imageId}`),
    id: r.id,
    title: r.title,
    body: r.body,
    status: r.status,
    reply: r.reply,
    siteName,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}
