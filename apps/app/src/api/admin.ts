import type { FastifyPluginAsync } from 'fastify';
import { and, count, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  approveMedia,
  audit,
  BUILTIN_BANNED_CATEGORIES,
  MEDIA_ID_RE,
  readMediaVariant,
  rejectMedia,
  schema,
  uniqueViolation,
  type AuthContext,
} from '@kotoba/core';
import type { AgentService } from '@kotoba/agent';
import { ApiError, meta, parseBody, requireSuperadmin } from './http.js';
import { sendImage } from './media.js';

const { bannedWords, hostnames, media, moderationEvents, siteMembers, sites, users } = schema;

const uuid = z.string().regex(MEDIA_ID_RE);
const resolveSchema = z
  .object({ resolution: z.enum(['dismissed', 'warned']).default('dismissed') })
  .strict();
const rejectSchema = z.object({ reason: z.string().trim().min(1).max(300) }).strict();
const suspendSchema = z.object({ eventId: uuid.optional() }).strict();
const wordSchema = z
  .object({
    term: z.string().trim().min(1).max(100),
    match: z.enum(['word', 'substring']).default('word'),
    category: z.string().trim().max(40).optional(),
  })
  .strict();
const wordPatchSchema = z
  .object({
    active: z.boolean().optional(),
    match: z.enum(['word', 'substring']).optional(),
    category: z.string().trim().max(40).nullable().optional(),
  })
  .strict();

/** Superadmin console API, M4 part: moderation queue and banned words (MOD-1, MOD-3..5). */
export const adminRoutes: FastifyPluginAsync<{ ctx: AuthContext; agent: AgentService }> = async (
  app,
  { ctx, agent },
) => {
  const deps = { db: ctx.db, dataDir: ctx.config.DATA_DIR, now: ctx.now };

  const resolveEvent = async (eventId: string | undefined, by: string, resolution: string) => {
    if (!eventId) return;
    await ctx.db
      .update(moderationEvents)
      .set({ resolvedAt: ctx.now(), resolvedBy: by, resolution })
      .where(and(eq(moderationEvents.id, eventId), isNull(moderationEvents.resolvedAt)));
  };

  // ---- Moderation queue -------------------------------------------------------

  app.get<{ Querystring: { state?: string } }>('/api/admin/moderation', async (req) => {
    await requireSuperadmin(ctx, req);
    const open = req.query.state !== 'resolved';
    const rows = await ctx.db
      .select({
        e: moderationEvents,
        username: users.username,
        userStatus: users.status,
        siteName: sites.name,
        siteStatus: sites.status,
      })
      .from(moderationEvents)
      .leftJoin(users, eq(users.id, moderationEvents.userId))
      .leftJoin(sites, eq(sites.id, moderationEvents.siteId))
      .where(open ? isNull(moderationEvents.resolvedAt) : isNotNull(moderationEvents.resolvedAt))
      .orderBy(desc(moderationEvents.at))
      .limit(200);

    // Repeat offenders (MOD-3): all flagged events per user.
    const userIds = [...new Set(rows.map((r) => r.e.userId).filter((id): id is string => !!id))];
    const counts = userIds.length
      ? await ctx.db
          .select({ userId: moderationEvents.userId, n: count() })
          .from(moderationEvents)
          .where(inArray(moderationEvents.userId, userIds))
          .groupBy(moderationEvents.userId)
      : [];
    const offenses = new Map(counts.map((c) => [c.userId, c.n]));

    const mediaIds = rows
      .map((r) => r.e.details?.mediaId)
      .filter((id): id is string => typeof id === 'string' && MEDIA_ID_RE.test(id));
    const mediaRows = mediaIds.length
      ? await ctx.db
          .select({ id: media.id, status: media.status, name: media.name, siteId: media.siteId })
          .from(media)
          .where(inArray(media.id, mediaIds))
      : [];
    const mediaById = new Map(mediaRows.map((m) => [m.id, m]));

    return {
      events: rows.map(({ e, username, userStatus, siteName, siteStatus }) => {
        const mediaId = typeof e.details?.mediaId === 'string' ? e.details.mediaId : null;
        return {
          id: e.id,
          at: e.at.toISOString(),
          kind: e.kind,
          context: e.context,
          matchedTerm: e.matchedTerm,
          // Flagged text is shown to the superadmin only, shortened.
          excerpt: typeof e.details?.text === 'string' ? e.details.text.slice(0, 200) : null,
          categories: Array.isArray(e.details?.categories) ? e.details.categories : [],
          reason: typeof e.details?.reason === 'string' ? e.details.reason : null,
          user: e.userId
            ? { id: e.userId, username, status: userStatus, offenses: offenses.get(e.userId) ?? 0 }
            : null,
          site: e.siteId ? { id: e.siteId, name: siteName, status: siteStatus } : null,
          media: mediaId ? (mediaById.get(mediaId) ?? { id: mediaId, status: 'deleted' }) : null,
          resolvedAt: e.resolvedAt?.toISOString() ?? null,
          resolution: e.resolution,
        };
      }),
    };
  });

  app.post<{ Params: { id: string } }>('/api/admin/moderation/:id/resolve', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const { resolution } = parseBody(resolveSchema, req.body);
    const [row] = await ctx.db
      .update(moderationEvents)
      .set({ resolvedAt: ctx.now(), resolvedBy: user.id, resolution })
      .where(and(eq(moderationEvents.id, req.params.id), isNull(moderationEvents.resolvedAt)))
      .returning({ id: moderationEvents.id });
    if (!row) throw new ApiError(404, 'not_found');
    await audit(ctx.db, {
      action: 'moderation.resolve',
      actorUserId: user.id,
      targetType: 'moderation_event',
      targetId: row.id,
      ip: meta(req).ip,
      details: { resolution },
    });
    return { resolved: true };
  });

  // ---- Held images ----------------------------------------------------------------

  app.get<{ Params: { id: string } }>('/api/admin/media/:id/preview', async (req, reply) => {
    await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const [row] = await ctx.db.select().from(media).where(eq(media.id, req.params.id)).limit(1);
    if (!row || !['held', 'approved', 'pending'].includes(row.status))
      throw new ApiError(404, 'not_found');
    const pick =
      row.variants.find((v) => v.format === 'svg') ??
      row.variants
        .filter((v) => v.format === 'webp')
        .sort((a, b) => Math.abs(a.width - 960) - Math.abs(b.width - 960))[0];
    if (!pick) throw new ApiError(404, 'not_found');
    const data = await readMediaVariant(ctx.config.DATA_DIR, row.siteId, row.id, pick.file, {
      staging: row.status !== 'approved',
    });
    if (!data) throw new ApiError(404, 'not_found');
    return sendImage(reply, pick.file, data, 'no-store');
  });

  app.post<{ Params: { id: string } }>('/api/admin/media/:id/approve', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    if (!(await approveMedia(deps, req.params.id, { by: user.id })))
      throw new ApiError(409, 'media_not_reviewable');
    await audit(ctx.db, {
      action: 'media.approve',
      actorUserId: user.id,
      targetType: 'media',
      targetId: req.params.id,
      ip: meta(req).ip,
    });
    return { status: 'approved' };
  });

  app.post<{ Params: { id: string } }>('/api/admin/media/:id/reject', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const { reason } = parseBody(rejectSchema, req.body);
    if (!(await rejectMedia(deps, req.params.id, { by: user.id, reason })))
      throw new ApiError(409, 'media_not_reviewable');
    await audit(ctx.db, {
      action: 'media.reject',
      actorUserId: user.id,
      targetType: 'media',
      targetId: req.params.id,
      ip: meta(req).ip,
      details: { reason },
    });
    return { status: 'rejected' };
  });

  // ---- All sites ------------------------------------------------------------------

  /** Every member's sites for the superadmin's Sites page; the editor opens any of them. */
  app.get('/api/admin/sites', async (req) => {
    await requireSuperadmin(ctx, req);
    const rows = await ctx.db
      .select({
        site: sites,
        hostname: hostnames.hostname,
        owner: users.username,
        ownerStatus: users.status,
      })
      .from(sites)
      .leftJoin(siteMembers, and(eq(siteMembers.siteId, sites.id), eq(siteMembers.role, 'owner')))
      .leftJoin(users, eq(users.id, siteMembers.userId))
      .leftJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
      .where(and(ne(sites.status, 'deleted'), isNull(sites.deletedAt)))
      .orderBy(desc(sites.updatedAt));
    return {
      sites: rows.map(({ site, hostname, owner, ownerStatus }) => ({
        id: site.id,
        name: site.name,
        status: site.status,
        profile: site.profile,
        hostname,
        role: 'superadmin' as const,
        updatedAt: site.updatedAt,
        owner,
        ownerStatus,
      })),
    };
  });

  // ---- Suspensions (MOD-5) ----------------------------------------------------------

  app.post<{ Params: { id: string; action: string } }>(
    '/api/admin/users/:id/:action',
    async (req) => {
      const { user } = await requireSuperadmin(ctx, req);
      const { action } = req.params;
      if (action !== 'suspend' && action !== 'unsuspend') throw new ApiError(404, 'not_found');
      if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
      const { eventId } = parseBody(suspendSchema, req.body);
      const [target] = await ctx.db
        .select()
        .from(users)
        .where(eq(users.id, req.params.id))
        .limit(1);
      if (!target || target.status === 'deleted') throw new ApiError(404, 'not_found');
      if (target.isSuperadmin) throw new ApiError(409, 'cannot_suspend_superadmin');
      // Suspended users' sessions stop working at once (resolveSession checks status).
      await ctx.db
        .update(users)
        .set({ status: action === 'suspend' ? 'suspended' : 'active' })
        .where(eq(users.id, target.id));
      if (action === 'suspend') await resolveEvent(eventId, user.id, 'suspended_user');
      await audit(ctx.db, {
        action: `user.${action}`,
        actorUserId: user.id,
        targetType: 'user',
        targetId: target.id,
        ip: meta(req).ip,
      });
      return { status: action === 'suspend' ? 'suspended' : 'active' };
    },
  );

  app.post<{ Params: { id: string; action: string } }>(
    '/api/admin/sites/:id/:action',
    async (req) => {
      const { user } = await requireSuperadmin(ctx, req);
      const { action } = req.params;
      if (action !== 'suspend' && action !== 'unsuspend') throw new ApiError(404, 'not_found');
      if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
      const { eventId } = parseBody(suspendSchema, req.body);
      const [site] = await ctx.db.select().from(sites).where(eq(sites.id, req.params.id)).limit(1);
      if (!site || site.status === 'deleted') throw new ApiError(404, 'not_found');
      let status: (typeof sites.$inferSelect)['status'] = site.status;
      if (action === 'suspend' && site.status !== 'suspended') {
        await ctx.db
          .update(sites)
          .set({ status: 'suspended', suspendedFrom: site.status })
          .where(eq(sites.id, site.id));
        status = 'suspended';
        const running = await agent.running(site.id);
        if (running) agent.cancel(site.id, running.runId);
        await resolveEvent(eventId, user.id, 'suspended_site');
      } else if (action === 'unsuspend' && site.status === 'suspended') {
        status = site.suspendedFrom ?? 'draft';
        await ctx.db
          .update(sites)
          .set({ status, suspendedFrom: null })
          .where(eq(sites.id, site.id));
      }
      await audit(ctx.db, {
        action: `site.${action}`,
        actorUserId: user.id,
        targetType: 'site',
        targetId: site.id,
        ip: meta(req).ip,
      });
      return { status };
    },
  );

  // ---- Banned words (MOD-1) -----------------------------------------------------------

  app.get('/api/admin/banned-words', async (req) => {
    await requireSuperadmin(ctx, req);
    const rows = await ctx.db
      .select()
      .from(bannedWords)
      .orderBy(sql`lower(${bannedWords.term})`);
    return {
      words: rows.map((w) => ({
        id: w.id,
        term: w.term,
        match: w.match,
        category: w.category,
        active: w.active,
        builtin: w.builtin,
        createdAt: w.createdAt.toISOString(),
      })),
    };
  });

  app.post('/api/admin/banned-words', async (req, reply) => {
    const { user } = await requireSuperadmin(ctx, req);
    const body = parseBody(wordSchema, req.body);
    try {
      const [row] = await ctx.db
        .insert(bannedWords)
        .values({ term: body.term, match: body.match, category: body.category || null })
        .returning();
      await audit(ctx.db, {
        action: 'banned_word.create',
        actorUserId: user.id,
        targetType: 'banned_word',
        targetId: row!.id,
        ip: meta(req).ip,
      });
      return reply.code(201).send({ id: row!.id });
    } catch (err) {
      if (uniqueViolation(err)) throw new ApiError(409, 'banned_word_exists');
      throw err;
    }
  });

  // Switches a whole built-in category on or off.
  app.post('/api/admin/banned-words/category', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const body = parseBody(
      z.object({ category: z.enum(BUILTIN_BANNED_CATEGORIES), active: z.boolean() }).strict(),
      req.body,
    );
    const rows = await ctx.db
      .update(bannedWords)
      .set({ active: body.active })
      .where(and(eq(bannedWords.builtin, true), eq(bannedWords.category, body.category)))
      .returning({ id: bannedWords.id });
    await audit(ctx.db, {
      action: 'banned_word.category',
      actorUserId: user.id,
      targetType: 'banned_word',
      targetId: body.category,
      ip: meta(req).ip,
      details: { ...body, count: rows.length },
    });
    return { updated: rows.length };
  });

  app.patch<{ Params: { id: string } }>('/api/admin/banned-words/:id', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const body = parseBody(wordPatchSchema, req.body);
    const [current] = await ctx.db
      .select({ builtin: bannedWords.builtin })
      .from(bannedWords)
      .where(eq(bannedWords.id, req.params.id))
      .limit(1);
    if (!current) throw new ApiError(404, 'not_found');
    // Built-in terms are tuned for few false hits: they can only be switched on or off.
    if (current.builtin && (body.match !== undefined || body.category !== undefined))
      throw new ApiError(400, 'banned_word_builtin');
    const [row] = await ctx.db
      .update(bannedWords)
      .set(body)
      .where(eq(bannedWords.id, req.params.id))
      .returning({ id: bannedWords.id });
    if (!row) throw new ApiError(404, 'not_found');
    await audit(ctx.db, {
      action: 'banned_word.update',
      actorUserId: user.id,
      targetType: 'banned_word',
      targetId: row.id,
      ip: meta(req).ip,
      details: body,
    });
    return { updated: true };
  });

  app.delete<{ Params: { id: string } }>('/api/admin/banned-words/:id', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const [current] = await ctx.db
      .select({ builtin: bannedWords.builtin })
      .from(bannedWords)
      .where(eq(bannedWords.id, req.params.id))
      .limit(1);
    if (!current) throw new ApiError(404, 'not_found');
    // The next deploy would bring a deleted built-in term back: turn it off instead.
    if (current.builtin) throw new ApiError(400, 'banned_word_builtin');
    const [row] = await ctx.db
      .delete(bannedWords)
      .where(eq(bannedWords.id, req.params.id))
      .returning({ id: bannedWords.id, term: bannedWords.term });
    if (!row) throw new ApiError(404, 'not_found');
    await audit(ctx.db, {
      action: 'banned_word.delete',
      actorUserId: user.id,
      targetType: 'banned_word',
      targetId: row.id,
      ip: meta(req).ip,
    });
    return { deleted: true };
  });
};
