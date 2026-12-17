import type { FastifyPluginAsync } from 'fastify';
import { and, count, desc, eq, gte, ilike, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  audit,
  globalUsage,
  loadSettings,
  MEDIA_ID_RE,
  monthStart,
  saveSettings,
  schema,
  settingSchemas,
  siteQuota,
  type AuthContext,
  type SettingKey,
  type Settings,
  translationUsage,
} from '@kotoba/core';
import { ApiError, meta, parseBody, requireSuperadmin } from './http.js';

const {
  auditLog,
  featureRequests,
  hostnames,
  moderationEvents,
  publishes,
  siteMembers,
  sites,
  tokenCredits,
  tokenLedger,
  users,
} = schema;

const freeSchema = z.object({ free: z.boolean() }).strict();
const allowanceSchema = z
  .object({ allowance: z.number().int().min(0).max(1_000_000_000).nullable() })
  .strict();
const creditSchema = z
  .object({
    amount: z
      .number()
      .int()
      .min(-1_000_000_000)
      .max(1_000_000_000)
      .refine((n) => n !== 0),
    note: z.string().trim().max(300).optional(),
    reference: z.string().trim().max(100).optional(),
  })
  .strict();
const settingsSchema = z
  .object(
    Object.fromEntries(
      Object.entries(settingSchemas).map(([k, s]) => [k, (s as z.ZodTypeAny).optional()]),
    ),
  )
  .strict();

const tokenSum = sql<number>`coalesce(sum(${tokenLedger.inputTokens} + ${tokenLedger.outputTokens}), 0)::bigint`;
const AUDIT_PAGE = 100;

/**
 * Superadmin console, M6 part (REQUIREMENT.md ADM-1..7, TOK-1..4): overview, users,
 * per-site tokens and credits, audit log, runtime settings.
 */
export const adminConsoleRoutes: FastifyPluginAsync<{ ctx: AuthContext }> = async (
  app,
  { ctx },
) => {
  const siteOr404 = async (id: string) => {
    if (!MEDIA_ID_RE.test(id)) throw new ApiError(404, 'not_found');
    const [site] = await ctx.db.select().from(sites).where(eq(sites.id, id)).limit(1);
    if (!site || site.status === 'deleted') throw new ApiError(404, 'not_found');
    return site;
  };

  /** DeepL use this month, for the settings page. */
  const translationInfo = async (settings: Settings) => ({
    deepl: Boolean(ctx.config.DEEPL_API_KEY),
    ...(await translationUsage(ctx.db, settings, ctx.now())),
  });

  // ---- Overview (ADM-1) --------------------------------------------------------------

  app.get('/api/admin/overview', async (req) => {
    await requireSuperadmin(ctx, req);
    const now = ctx.now();
    const settings = await loadSettings(ctx.db, ctx.config);
    const since = monthStart(now);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 3600_000);
    const one = async (q: Promise<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);
    const [
      tokens,
      userCount,
      siteCount,
      publishedCount,
      certs,
      approvals,
      dnsQueue,
      moderation,
      requests,
      top,
    ] = await Promise.all([
      globalUsage(ctx.db, settings, now),
      one(ctx.db.select({ n: count() }).from(users).where(ne(users.status, 'deleted'))),
      one(
        ctx.db
          .select({ n: count() })
          .from(sites)
          .where(
            and(ne(sites.status, 'deleted'), isNull(sites.deletedAt), isNull(sites.templateId)),
          ),
      ),
      one(ctx.db.select({ n: count() }).from(sites).where(eq(sites.status, 'live'))),
      one(
        ctx.db.select({ n: count() }).from(hostnames).where(gte(hostnames.certIssuedAt, weekAgo)),
      ),
      one(
        ctx.db
          .select({ n: count() })
          .from(publishes)
          .where(eq(publishes.status, 'pending_approval')),
      ),
      one(
        ctx.db
          .select({ n: count() })
          .from(hostnames)
          .where(and(eq(hostnames.status, 'pending_dns'), eq(hostnames.kind, 'platform'))),
      ),
      one(
        ctx.db
          .select({ n: count() })
          .from(moderationEvents)
          .where(isNull(moderationEvents.resolvedAt)),
      ),
      one(
        ctx.db
          .select({ n: count() })
          .from(featureRequests)
          .where(eq(featureRequests.status, 'open')),
      ),
      ctx.db
        .select({ id: sites.id, name: sites.name, tokens: tokenSum })
        .from(tokenLedger)
        .innerJoin(sites, eq(sites.id, tokenLedger.siteId))
        .where(gte(tokenLedger.createdAt, since))
        .groupBy(sites.id, sites.name)
        .orderBy(desc(tokenSum))
        .limit(5),
    ]);
    return {
      tokens,
      users: userCount,
      sites: siteCount,
      live: publishedCount,
      certificatesLastWeek: certs,
      pendingApprovals: approvals,
      dnsQueue,
      openModeration: moderation,
      openRequests: requests,
      topSites: top.map((s) => ({ ...s, tokens: Number(s.tokens) })),
    };
  });

  // ---- Users (ADM-2) -----------------------------------------------------------------

  app.get<{ Querystring: { q?: string } }>('/api/admin/users', async (req) => {
    await requireSuperadmin(ctx, req);
    const q = (req.query.q ?? '').trim().slice(0, 100);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await ctx.db
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
        status: users.status,
        isFree: users.isFree,
        isSuperadmin: users.isSuperadmin,
        createdAt: users.createdAt,
        lastLoginAt: users.lastLoginAt,
        sites: sql<number>`(select count(*) from ${siteMembers} where ${siteMembers.userId} = ${users.id})::int`,
      })
      .from(users)
      .where(
        and(
          ne(users.status, 'deleted'),
          q ? or(ilike(users.username, like), ilike(users.email, like)) : undefined,
        ),
      )
      .orderBy(desc(users.createdAt))
      .limit(200);
    return { users: rows };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/free', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    if (!MEDIA_ID_RE.test(req.params.id)) throw new ApiError(404, 'not_found');
    const { free } = parseBody(freeSchema, req.body);
    const [target] = await ctx.db
      .update(users)
      .set({ isFree: free })
      .where(and(eq(users.id, req.params.id), ne(users.status, 'deleted')))
      .returning({ id: users.id });
    if (!target) throw new ApiError(404, 'not_found');
    await audit(ctx.db, {
      action: free ? 'user.free' : 'user.unfree',
      actorUserId: user.id,
      targetType: 'user',
      targetId: target.id,
      ip: meta(req).ip,
    });
    return { isFree: free };
  });

  // ---- Tokens per site (TOK-1..4, ADM-3) -----------------------------------------------

  app.get('/api/admin/tokens', async (req) => {
    await requireSuperadmin(ctx, req);
    const now = ctx.now();
    const settings = await loadSettings(ctx.db, ctx.config);
    const since = monthStart(now);
    const rows = await ctx.db
      .select({
        id: sites.id,
        name: sites.name,
        status: sites.status,
        allowance: sites.tokenAllowance,
        hostname: hostnames.hostname,
        owner: users.username,
        ownerFree: sql<boolean>`coalesce(${users.isFree} or ${users.isSuperadmin}, false)`,
        used: sql<number>`(select coalesce(sum(${tokenLedger.inputTokens} + ${tokenLedger.outputTokens}), 0) from ${tokenLedger} where ${tokenLedger.siteId} = ${sites.id} and ${tokenLedger.createdAt} >= ${since.toISOString()})::bigint`,
        credits: sql<number>`(select coalesce(sum(${tokenCredits.amount}), 0) from ${tokenCredits} where ${tokenCredits.siteId} = ${sites.id})::bigint`,
      })
      .from(sites)
      .leftJoin(siteMembers, and(eq(siteMembers.siteId, sites.id), eq(siteMembers.role, 'owner')))
      .leftJoin(users, eq(users.id, siteMembers.userId))
      .leftJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
      .where(and(ne(sites.status, 'deleted'), isNull(sites.deletedAt), isNull(sites.templateId)))
      .orderBy(desc(sites.updatedAt));
    // A site with several owners appears once; it is free if any owner is.
    const bySite = new Map<string, ReturnType<typeof toRow>>();
    function toRow(r: (typeof rows)[number]) {
      const allowance = r.allowance ?? settings['tokens.freePerMonth'];
      const used = Number(r.used);
      const credits = Number(r.credits);
      return {
        id: r.id,
        name: r.name,
        status: r.status,
        hostname: r.hostname,
        owner: r.owner,
        free: r.ownerFree,
        allowance,
        customAllowance: r.allowance !== null,
        used,
        credits,
        blocked: !r.ownerFree && used >= allowance && credits <= 0,
      };
    }
    for (const r of rows) {
      const row = toRow(r);
      const seen = bySite.get(r.id);
      if (!seen) bySite.set(r.id, row);
      else if (row.free) bySite.set(r.id, { ...seen, free: true, blocked: false });
    }
    return {
      period: since.toISOString().slice(0, 7),
      defaultAllowance: settings['tokens.freePerMonth'],
      sites: [...bySite.values()],
    };
  });

  app.get<{ Params: { id: string } }>('/api/admin/sites/:id/tokens', async (req) => {
    await requireSuperadmin(ctx, req);
    const site = await siteOr404(req.params.id);
    const settings = await loadSettings(ctx.db, ctx.config);
    const [quota, credits] = await Promise.all([
      siteQuota(ctx.db, settings, site.id, ctx.now()),
      ctx.db
        .select({
          id: tokenCredits.id,
          kind: tokenCredits.kind,
          amount: tokenCredits.amount,
          note: tokenCredits.note,
          reference: tokenCredits.reference,
          createdAt: tokenCredits.createdAt,
          createdBy: users.username,
        })
        .from(tokenCredits)
        .leftJoin(users, eq(users.id, tokenCredits.createdBy))
        .where(eq(tokenCredits.siteId, site.id))
        .orderBy(desc(tokenCredits.createdAt))
        .limit(100),
    ]);
    return {
      site: { id: site.id, name: site.name },
      quota,
      defaultAllowance: settings['tokens.freePerMonth'],
      credits: credits.map((c) => ({ ...c, amount: Number(c.amount) })),
    };
  });

  app.post<{ Params: { id: string } }>('/api/admin/sites/:id/allowance', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const site = await siteOr404(req.params.id);
    const { allowance } = parseBody(allowanceSchema, req.body);
    await ctx.db.update(sites).set({ tokenAllowance: allowance }).where(eq(sites.id, site.id));
    await audit(ctx.db, {
      action: 'site.allowance',
      actorUserId: user.id,
      targetType: 'site',
      targetId: site.id,
      ip: meta(req).ip,
      details: { from: site.tokenAllowance, to: allowance },
    });
    return { allowance };
  });

  app.post<{ Params: { id: string } }>('/api/admin/sites/:id/credits', async (req, reply) => {
    const { user } = await requireSuperadmin(ctx, req);
    const site = await siteOr404(req.params.id);
    const body = parseBody(creditSchema, req.body);
    const [row] = await ctx.db
      .insert(tokenCredits)
      .values({
        siteId: site.id,
        kind: body.amount > 0 ? 'topup' : 'adjustment',
        amount: body.amount,
        note: body.note || null,
        reference: body.reference || null,
        createdBy: user.id,
        createdAt: ctx.now(),
      })
      .returning({ id: tokenCredits.id });
    await audit(ctx.db, {
      action: 'site.credits',
      actorUserId: user.id,
      targetType: 'site',
      targetId: site.id,
      ip: meta(req).ip,
      details: { amount: body.amount, reference: body.reference ?? null },
    });
    return reply.code(201).send({ id: row!.id });
  });

  // ---- Audit log (ADM-6) ---------------------------------------------------------------

  app.get<{ Querystring: { action?: string; actor?: string; before?: string } }>(
    '/api/admin/audit',
    async (req) => {
      await requireSuperadmin(ctx, req);
      const action = (req.query.action ?? '').trim().slice(0, 60);
      const actor = (req.query.actor ?? '').trim().slice(0, 60);
      const before = Number(req.query.before);
      const rows = await ctx.db
        .select({
          id: auditLog.id,
          at: auditLog.at,
          action: auditLog.action,
          actor: users.username,
          targetType: auditLog.targetType,
          targetId: auditLog.targetId,
          ip: auditLog.ip,
          details: auditLog.details,
        })
        .from(auditLog)
        .leftJoin(users, eq(users.id, auditLog.actorUserId))
        .where(
          and(
            action
              ? ilike(auditLog.action, `${action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
              : undefined,
            actor ? sql`lower(${users.username}) = lower(${actor})` : undefined,
            Number.isSafeInteger(before) && before > 0 ? lt(auditLog.id, before) : undefined,
          ),
        )
        .orderBy(desc(auditLog.id))
        .limit(AUDIT_PAGE + 1);
      return {
        entries: rows.slice(0, AUDIT_PAGE),
        more: rows.length > AUDIT_PAGE,
      };
    },
  );

  // ---- Runtime settings (ADM-7) ---------------------------------------------------------

  app.get('/api/admin/settings', async (req) => {
    await requireSuperadmin(ctx, req);
    const settings = await loadSettings(ctx.db, ctx.config);
    return { settings, translation: await translationInfo(settings) };
  });

  app.put('/api/admin/settings', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const changes = parseBody(settingsSchema, req.body) as Partial<Record<SettingKey, unknown>>;
    const settings = await saveSettings(ctx.db, ctx.config, changes, ctx.now());
    const translation = await translationInfo(settings);
    await audit(ctx.db, {
      action: 'settings.update',
      actorUserId: user.id,
      targetType: 'settings',
      ip: meta(req).ip,
      details: { keys: Object.keys(changes) },
    });
    return { settings, translation };
  });
};
