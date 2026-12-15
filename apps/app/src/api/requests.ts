import type { FastifyPluginAsync } from 'fastify';
import { and, desc, eq, inArray, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { audit, emails, getSiteForUser, MEDIA_ID_RE, schema, type AuthContext } from '@kotoba/core';
import { t, type MessageKey } from '@kotoba/shared';
import { ApiError, meta, parseBody, perHour, requireSuperadmin, requireUser } from './http.js';

const { featureRequests, sites, users } = schema;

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

  app.post('/api/requests', { config: perHour(10) }, async (req, reply) => {
    const { user } = requireUser(req);
    const input = parseBody(createSchema, req.body);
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
            },
            `${appOrigin}/admin?tab=requests&request=${row!.id}`,
          ),
        );
      } catch (err) {
        ctx.log.error({ err, requestId: row!.id }, 'feature request email failed');
      }
    }
    return reply.code(201).send({ request: memberView(row!, site?.site.name ?? null) });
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
    return { requests: rows.map(({ r, siteName }) => memberView(r, siteName)) };
  });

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
  const adminView = ({ r, username, siteName, updatedByName }: AdminRow) => ({
    ...memberView(r, siteName),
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
    return { requests: rows.map(adminView) };
  });

  app.get<{ Params: { id: string } }>('/api/admin/requests/:id', async (req) => {
    await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const [row] = await adminRows(eq(featureRequests.id, req.params.id)).limit(1);
    if (!row) throw new ApiError(404, 'not_found');
    return { request: adminView(row) };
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
    return { request: memberView(row!, null) };
  });
};

function memberView(r: typeof featureRequests.$inferSelect, siteName: string | null) {
  return {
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
