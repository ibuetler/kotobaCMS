import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  COMMIT_RE,
  getSiteForUser,
  listVersions,
  globalUsage,
  loadSettings,
  notifySiteEvent,
  resolvePalette,
  schema,
  siteQuota,
  siteRepoDir,
  translationUsage,
  versionDiff,
  type AuthContext,
  type ProfileCatalog,
} from '@kotoba/core';
import {
  PROMPT_MAX_ATTACHMENTS,
  PROMPT_MAX_CHARS,
  changeLanguages,
  estimateTranslation,
  languageChangePrompt,
  languageSyncPrompt,
  type AgentService,
  type ScriptedWork,
  type Translator,
  type SiteEvent,
  type StartError,
  type SiteEvents,
} from '@kotoba/agent';
import { eq } from 'drizzle-orm';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  EXTRA_LANGUAGES_MAX,
  SITE_LANGUAGES,
  languageInfo,
  paletteFromPreset,
  parseThemeCss,
  themeCss,
  type Palette,
} from '@kotoba/shared';
import { ApiError, parseBody, requireUser } from './http.js';

const runSchema = z.union([
  z
    .object({
      prompt: z.string().min(1).max(PROMPT_MAX_CHARS),
      media: z.array(z.string().max(40)).max(PROMPT_MAX_ATTACHMENTS).optional(),
    })
    .strict(),
  z.object({ quickAction: z.string().max(40) }).strict(),
]);

const languagesSchema = z
  .object({ languages: z.array(z.string().max(10)).max(EXTRA_LANGUAGES_MAX) })
  .strict();

const designSchema = z
  .object({
    palette: z.union([
      z.object({ presetId: z.string().max(40) }).strict(),
      z.object({ primary: z.string().max(10) }).strict(),
    ]),
  })
  .strict();
const THEME_FILE = path.join('assets', 'theme.css');
const languageCodes: string[] = SITE_LANGUAGES.map((l) => l.code);

const HEARTBEAT_MS = 20_000;
/** Streams end after this long; EventSource reconnects and the session is checked again. */
const STREAM_MAX_MS = 15 * 60_000;

/** AI editing: chat, runs, live events, history (REQUIREMENT.md ED-3/4/6/7/10, AI-*). */
export const aiRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  agent: AgentService;
  events: SiteEvents;
  /** DeepL; null = the AI translates. */
  translator: Translator | null;
  catalog: ProfileCatalog;
}> = async (app, { ctx, agent, events, translator, catalog }) => {
  async function memberSite(req: FastifyRequest<{ Params: { id: string } }>) {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, req.params.id);
    if (!found) throw new ApiError(404, 'not_found');
    if (found.site.status === 'suspended' && !user.isSuperadmin)
      throw new ApiError(403, 'site_suspended');
    return { user, found, target: { site: found.site, hostname: found.hostname } };
  }

  /** The site's token standing for the editor's meter (TOK-6). */
  async function tokenStatus(siteId: string, superadmin: boolean) {
    const settings = await loadSettings(ctx.db, ctx.config);
    const now = ctx.now();
    const [quota, global] = await Promise.all([
      siteQuota(ctx.db, settings, siteId, now),
      globalUsage(ctx.db, settings, now),
    ]);
    return {
      ...quota,
      paused: global.reached && !superadmin,
      contact: settings['tokens.contact'],
    };
  }

  app.get<{ Params: { id: string } }>('/api/sites/:id/chat', async (req) => {
    const { user, found } = await memberSite(req);
    return {
      messages: await agent.chat(found.site.id),
      running: await agent.running(found.site.id),
      quickActions: agent.quickActions,
      aiConfigured: agent.configured,
      tokens: await tokenStatus(found.site.id, user.isSuperadmin),
    };
  });

  app.get<{ Params: { id: string } }>('/api/sites/:id/tokens', async (req) => {
    const { user, found } = await memberSite(req);
    return tokenStatus(found.site.id, user.isSuperadmin);
  });

  app.post<{ Params: { id: string } }>('/api/sites/:id/runs', async (req, reply) => {
    const { user, target } = await memberSite(req);
    const body = parseBody(runSchema, req.body);
    const result = await agent.start(
      user,
      target,
      'prompt' in body
        ? { prompt: body.prompt, media: body.media }
        : { quickActionId: body.quickAction },
    );
    if (result.ok) return reply.code(202).send({ runId: result.runId });
    return startFailed(result.error);
  });

  /** Whether DeepL can translate between the main language and `codes`. */
  const deeplFor = (main: string, codes: string[]) =>
    translator !== null && translator.supports(main) && codes.every((c) => translator.supports(c));

  /** How languages would be added: DeepL or the AI, with DeepL's estimate and budget. */
  app.get<{ Params: { id: string } }>('/api/sites/:id/languages', async (req) => {
    const { found } = await memberSite(req);
    const { site } = found;
    if (!translator || !translator.supports(site.contentLanguage))
      return { engine: 'ai', deeplLanguages: [], estimate: null, monthly: null };
    const settings = await loadSettings(ctx.db, ctx.config);
    const [estimate, monthly] = await Promise.all([
      estimateTranslation(siteRepoDir(ctx.config.DATA_DIR, site.id)),
      translationUsage(ctx.db, settings, ctx.now()),
    ]);
    return {
      engine: 'deepl',
      deeplLanguages: languageCodes.filter((c) => translator.supports(c)),
      estimate,
      monthly: { used: monthly.used, limit: monthly.limit },
    };
  });

  /**
   * Further languages (multilingual sites). With DeepL, the platform translates and
   * writes the language switcher itself; otherwise the AI does the whole change.
   */
  app.put<{ Params: { id: string } }>('/api/sites/:id/languages', async (req, reply) => {
    const { user, found, target } = await memberSite(req);
    const { site } = found;
    if (found.role === 'editor') throw new ApiError(403, 'owner_only');
    if (site.templateId) throw new ApiError(409, 'template_site');
    const { languages } = parseBody(languagesSchema, req.body);
    const next = [...new Set(languages)];
    if (next.some((c) => c === site.contentLanguage || !languageInfo(c))) {
      throw new ApiError(400, 'invalid_input', { field: 'languages' });
    }
    const added = next.filter((c) => !site.extraLanguages.includes(c));
    const removed = site.extraLanguages.filter((c) => !next.includes(c));
    if (!added.length && !removed.length) {
      return reply.send({ languages: site.extraLanguages, runId: null });
    }
    const names = (codes: string[]) => codes.map((c) => languageInfo(c)!.name).join(', ');
    const display = [
      added.length ? `Add ${added.length === 1 ? 'language' : 'languages'}: ${names(added)}` : null,
      removed.length
        ? `Remove ${removed.length === 1 ? 'language' : 'languages'}: ${names(removed)}`
        : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const dir = siteRepoDir(ctx.config.DATA_DIR, site.id);
    // Removing needs no translation; adding needs DeepL for every new language.
    let work: ScriptedWork | undefined;
    if (!added.length || deeplFor(site.contentLanguage, added)) {
      if (added.length) await checkTranslationBudget(dir, added.length);
      work = {
        engine: added.length ? 'deepl' : 'platform',
        run: ({ signal, activity }) =>
          changeLanguages({
            root: dir,
            main: site.contentLanguage,
            added,
            removed,
            extra: next,
            translator,
            signal,
            onActivity: activity,
            limits: {
              maxFileBytes: ctx.config.SITE_MAX_FILE_BYTES,
              maxSiteBytes: ctx.config.SITE_MAX_BYTES,
              maxFiles: ctx.config.SITE_MAX_FILES,
            },
          }),
      };
    }
    // Saved first, so the run sees the new rules; put back if it cannot start.
    await setLanguages(site.id, next);
    const result = await agent.start(
      user,
      { ...target, site: { ...site, extraLanguages: next } },
      {
        task: {
          kind: 'languages',
          display,
          prompt: work
            ? display
            : languageChangePrompt({ main: site.contentLanguage, added, removed }),
          work,
          // Nothing translated (failed, stopped or no changes): the old languages apply.
          onDone: async (commit, completed) => {
            // Platform work that finished is right even when no file changed.
            if (commit || (work && completed)) return;
            await setLanguages(site.id, site.extraLanguages);
            await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
          },
        },
      },
    );
    if (!result.ok) {
      await setLanguages(site.id, site.extraLanguages);
      return startFailed(result.error);
    }
    await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
    return reply.code(202).send({ languages: next, runId: result.runId });
  });

  /**
   * The site's colors after creation: `assets/theme.css` is generated again from the
   * new palette, as one history entry. `customized` warns that the file was edited by
   * hand (or by the AI) and those edits would be replaced.
   */
  app.get<{ Params: { id: string } }>('/api/sites/:id/design', async (req) => {
    const { found } = await memberSite(req);
    const { site } = found;
    const file = path.join(siteRepoDir(ctx.config.DATA_DIR, site.id), THEME_FILE);
    const current = await readFile(file, 'utf8').catch(() => null);
    return { customized: current !== null && current !== themeCss(site.palette as Palette) };
  });

  app.put<{ Params: { id: string } }>('/api/sites/:id/design', async (req, reply) => {
    const { user, found, target } = await memberSite(req);
    const { site } = found;
    if (site.templateId) throw new ApiError(409, 'template_site');
    const input = parseBody(designSchema, req.body);
    const palette = resolvePalette(catalog, input.palette);
    if (!palette) throw new ApiError(400, 'invalid_input', { field: 'palette' });
    const name =
      palette.presetId !== null
        ? (catalog.preset(palette.presetId)?.name ?? palette.presetId)
        : `custom ${palette.light.primary}`;
    const file = path.join(siteRepoDir(ctx.config.DATA_DIR, site.id), THEME_FILE);
    const result = await agent.start(user, target, {
      task: {
        kind: 'design',
        display: `Change the colors: ${name}`,
        prompt: `Change the colors: ${name}`,
        work: {
          engine: 'platform',
          run: async ({ activity }) => {
            const css = themeCss(palette);
            const before = await readFile(file, 'utf8').catch(() => null);
            if (before !== css) {
              await mkdir(path.dirname(file), { recursive: true });
              await writeFile(file, css);
              activity({ tool: 'write_file', path: 'assets/theme.css', ok: true });
            }
            return {
              text:
                before === css
                  ? `The site already uses the ${name} colors.`
                  : `Changed the colors to ${name}. Publish the site to make them live.`,
              characters: 0,
            };
          },
        },
        // The palette follows the file: saved only when the run got through.
        onDone: async (commit, completed) => {
          if (!commit && !completed) return;
          await ctx.db
            .update(schema.sites)
            .set({ palette: palette as typeof site.palette })
            .where(eq(schema.sites.id, site.id));
          await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
        },
      },
    });
    if (!result.ok) return startFailed(result.error);
    return reply.code(202).send({ runId: result.runId });
  });

  /** Lets the AI complete missing or outdated translations. */
  app.post<{ Params: { id: string } }>('/api/sites/:id/languages/check', async (req, reply) => {
    const { user, found, target } = await memberSite(req);
    const { site } = found;
    if (!site.extraLanguages.length) throw new ApiError(409, 'no_languages');
    const result = await agent.start(user, target, {
      task: {
        kind: 'languages',
        display: 'Check all language versions',
        prompt: languageSyncPrompt(site.contentLanguage, site.extraLanguages),
      },
    });
    if (!result.ok) return startFailed(result.error);
    return reply.code(202).send({ runId: result.runId });
  });

  /** Refuses a DeepL translation that would go over this month's characters. */
  async function checkTranslationBudget(dir: string, languages: number) {
    const settings = await loadSettings(ctx.db, ctx.config);
    const [estimate, monthly, remote] = await Promise.all([
      estimateTranslation(dir),
      translationUsage(ctx.db, settings, ctx.now()),
      translator!.usage(),
    ]);
    const needed = estimate.characters * languages;
    const left = Math.max(0, monthly.limit - monthly.used);
    if (needed > left) throw new ApiError(409, 'translation_limit', { needed, left });
    if (remote && needed > remote.limit - remote.used)
      throw new ApiError(409, 'deepl_quota', {
        needed,
        left: Math.max(0, remote.limit - remote.used),
      });
  }

  async function setLanguages(siteId: string, languages: string[]) {
    await ctx.db
      .update(schema.sites)
      .set({ extraLanguages: languages })
      .where(eq(schema.sites.id, siteId));
  }

  async function startFailed(error: StartError): Promise<never> {
    switch (error.code) {
      case 'not_configured':
        throw new ApiError(503, 'ai_not_configured');
      case 'busy':
        throw new ApiError(409, 'site_busy', {
          by: error.running?.user?.username ?? null,
        });
      case 'banned':
        throw new ApiError(400, 'prompt_banned');
      case 'rate_limited':
        throw new ApiError(429, 'prompt_rate_limited');
      case 'tokens_exhausted': {
        const settings = await loadSettings(ctx.db, ctx.config);
        throw new ApiError(402, 'tokens_exhausted', { contact: settings['tokens.contact'] });
      }
      case 'paused':
        throw new ApiError(503, 'ai_paused');
      case 'invalid_media':
        throw new ApiError(400, 'invalid_input', { field: 'media' });
      case 'unknown_action':
        throw new ApiError(400, 'invalid_input', { field: 'quickAction' });
      default:
        throw new ApiError(400, 'invalid_input', { field: 'prompt' });
    }
  }

  app.post<{ Params: { id: string; runId: string } }>(
    '/api/sites/:id/runs/:runId/cancel',
    async (req) => {
      const { found } = await memberSite(req);
      return { cancelled: agent.cancel(found.site.id, req.params.runId) };
    },
  );

  app.get<{ Params: { id: string } }>('/api/sites/:id/versions', async (req) => {
    const { found } = await memberSite(req);
    return { versions: await listVersions(siteRepoDir(ctx.config.DATA_DIR, found.site.id), 100) };
  });

  app.get<{ Params: { id: string; commit: string } }>(
    '/api/sites/:id/versions/:commit/diff',
    async (req) => {
      const { found } = await memberSite(req);
      if (!COMMIT_RE.test(req.params.commit)) throw new ApiError(404, 'not_found');
      const diff = await versionDiff(
        siteRepoDir(ctx.config.DATA_DIR, found.site.id),
        req.params.commit,
      );
      if (!diff) throw new ApiError(404, 'not_found');
      return diff;
    },
  );

  /**
   * After undo or restore the colors follow theme.css again: when the file is one the
   * platform generated, its palette becomes the site's (an edited file is left alone).
   */
  async function syncPalette(site: { id: string; palette: unknown }) {
    const file = path.join(siteRepoDir(ctx.config.DATA_DIR, site.id), THEME_FILE);
    const colors = parseThemeCss(await readFile(file, 'utf8').catch(() => ''));
    if (!colors) return;
    const current = site.palette as Palette;
    if (themeCss(colors) === themeCss(current)) return;
    const preset = catalog.presets.find((p) => themeCss(paletteFromPreset(p)) === themeCss(colors));
    const palette: Palette = { presetId: preset?.id ?? null, ...colors };
    await ctx.db
      .update(schema.sites)
      .set({ palette: palette as schema.SitePalette })
      .where(eq(schema.sites.id, site.id));
    await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
  }

  const historyResult = async (
    site: { id: string; palette: unknown },
    r: Awaited<ReturnType<AgentService['changeHistory']>>,
  ) => {
    if (r.ok) {
      if (r.commit) await syncPalette(site);
      return { commit: r.commit };
    }
    throw r.error === 'busy'
      ? new ApiError(409, 'site_busy', { by: null })
      : new ApiError(404, 'not_found');
  };

  app.post<{ Params: { id: string } }>('/api/sites/:id/undo', async (req) => {
    const { user, target } = await memberSite(req);
    return historyResult(target.site, await agent.changeHistory(user, target, { type: 'undo' }));
  });

  app.post<{ Params: { id: string; commit: string } }>(
    '/api/sites/:id/versions/:commit/restore',
    async (req) => {
      const { user, target } = await memberSite(req);
      if (!COMMIT_RE.test(req.params.commit)) throw new ApiError(404, 'not_found');
      return historyResult(
        target.site,
        await agent.changeHistory(user, target, { type: 'restore', commit: req.params.commit }),
      );
    },
  );

  /** Live events for every member's editor (Server-Sent Events). */
  app.get<{ Params: { id: string } }>('/api/sites/:id/events', async (req, reply) => {
    const { found } = await memberSite(req);
    const siteId = found.site.id;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: SiteEvent | { type: 'ready'; running: unknown }) => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const unsubscribe = events.subscribe(siteId, send);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    const close = () => {
      clearInterval(heartbeat);
      clearTimeout(limit);
      unsubscribe();
      if (!res.writableEnded) res.end();
    };
    const limit = setTimeout(close, STREAM_MAX_MS);
    req.raw.on('close', close);
    res.write('retry: 3000\n\n');
    send({ type: 'ready', running: await agent.running(siteId) });
  });
};
