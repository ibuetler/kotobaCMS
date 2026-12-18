import { EventEmitter } from 'node:events';
import { and, count, desc, eq, gte, inArray } from 'drizzle-orm';
import {
  aiBlockReason,
  checkBanned,
  commitMessage,
  discardChanges,
  gitAuthor,
  gitCommitAll,
  hasChanges,
  listVersions,
  recordUsage,
  restoreVersion,
  schema,
  siteRepoDir,
  uniqueViolation,
  undoLast,
  type AuthContext,
  type SessionUser,
  type SiteRow,
} from '@kotoba/core';
import type { AgentProvider, HistoryMessage } from './provider.js';
import { ProviderError } from './provider.js';
import type { PromptLibrary } from './prompts.js';
import { languageRules } from './languages.js';
import { runAgent, type RunOutcome, type RunResult } from './run.js';
import type { Activity, ServiceInfo } from './tools.js';
import { approvedMedia, createMediaAccess } from './media.js';
import { createPageFetcher, createWebAccess, type PageFetcher } from './web.js';
import { createPageViewer, type PageViewer } from './view.js';

const { aiRuns, chatMessages, users } = schema;

export const PROMPT_MAX_CHARS = 8000;
/** Images a user may attach to one prompt (ED-5). */
export const PROMPT_MAX_ATTACHMENTS = 6;
export type RunKind = 'prompt' | 'quick_action' | 'languages' | 'design';
/** Language runs may take this many times the usual steps and time. */
export const LANGUAGE_RUN_FACTOR = 3;
const HISTORY_MESSAGES = 10;
const HISTORY_CHARS = 2000;

export interface ChatMessageDto {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  author: { id: string; username: string } | null;
  runId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
}

export interface RunningInfo {
  runId: string;
  user: { id: string; username: string } | null;
  startedAt: string;
}

/** Events pushed to every editor of a site (SSE, ED-3/ED-10). */
export type SiteEvent =
  | { type: 'run.started'; run: RunningInfo; kind: string }
  | { type: 'run.text'; runId: string; delta: string }
  | { type: 'run.activity'; runId: string; activity: Activity }
  | {
      type: 'run.finished';
      runId: string;
      status: 'completed' | 'failed' | 'cancelled';
      outcome: RunOutcome;
      commit: string | null;
    }
  | { type: 'chat.message'; message: ChatMessageDto }
  | { type: 'history.changed'; commit: string | null; reason: 'undo' | 'restore' }
  /** From the worker via Postgres NOTIFY: an image finished processing or was reviewed. */
  | { type: 'media.changed'; mediaId: string; status: string }
  | { type: 'site.changed' }
  /** A visitor sent a contact form (SRV-1). */
  | { type: 'inbox.changed' };

/** In-process pub/sub per site (one app instance). */
export class SiteEvents {
  private readonly emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(0);
  }
  emit(siteId: string, event: SiteEvent) {
    this.emitter.emit(siteId, event);
  }
  subscribe(siteId: string, fn: (event: SiteEvent) => void): () => void {
    this.emitter.on(siteId, fn);
    return () => this.emitter.off(siteId, fn);
  }
}

export interface SiteForRun {
  site: SiteRow;
  hostname: string | null;
}

export type StartError =
  | { code: 'not_configured' }
  | { code: 'busy'; running: RunningInfo | null }
  | { code: 'banned' }
  | { code: 'rate_limited' }
  /** The site's allowance and credits are used up (TOK-4). */
  | { code: 'tokens_exhausted' }
  /** The global monthly cap is reached (TOK-6). */
  | { code: 'paused' }
  | { code: 'invalid_prompt' }
  | { code: 'invalid_media' }
  | { code: 'unknown_action' };

export interface AgentServiceDeps {
  ctx: AuthContext;
  provider: AgentProvider | null;
  prompts: PromptLibrary;
  events: SiteEvents;
  /** Reads web pages for `fetch_page`; defaults to the guarded fetcher. Tests pass a stub. */
  fetchPage?: PageFetcher;
  /** Shows web pages for `view_page`; defaults to Chromium when AI_WEB_VIEW_CHROMIUM_PATH is set. */
  viewPage?: PageViewer | null;
  /** services/catalog.json (SRV-4); `{forms}`, `{siteId}` are filled in per site. */
  services?: ServiceInfo[];
}

const WEB_READS_PER_RUN = 5;

const OUTCOME_TEXT: Record<Exclude<RunOutcome, 'completed'>, string> = {
  refused: 'The AI declined this request. Nothing was changed.',
  step_limit:
    'The request needed too many steps and was stopped. Nothing was changed; try a smaller request.',
  truncated: 'The answer got too long and was cut off. Nothing was changed; try a smaller request.',
  cancelled: 'Stopped. Nothing was changed.',
  error: 'The AI could not complete this request. Nothing was changed.',
};

function providerMessage(err: Error | undefined): string | null {
  if (!(err instanceof ProviderError)) return null;
  switch (err.kind) {
    case 'auth':
      return 'The AI provider rejected the configured API key. Please tell the administrator.';
    case 'rate_limited':
    case 'overloaded':
      return 'The AI provider is busy right now. Please try again in a minute.';
    case 'unavailable':
      return 'The AI provider could not be reached. Please try again later.';
    default:
      return null;
  }
}

/** Runs AI prompts on sites: one at a time per site, committed as one version each. */
export class AgentService {
  private readonly active = new Map<
    string,
    { runId: string; controller: AbortController; done: Promise<void> }
  >();
  /** Sites with a manual history action (undo/restore) in progress. */
  private readonly manual = new Set<string>();
  /** Recent web page reads per member, for AI_WEB_FETCHES_PER_HOUR. */
  private readonly webReads = new Map<string, number[]>();
  private readonly fetchPage: PageFetcher;
  private readonly viewPage: PageViewer | null;

  constructor(private readonly deps: AgentServiceDeps) {
    const blockedDomains = [deps.ctx.config.BASE_DOMAIN];
    this.fetchPage = deps.fetchPage ?? createPageFetcher({ blockedDomains });
    const chromiumPath = deps.ctx.config.AI_WEB_VIEW_CHROMIUM_PATH;
    this.viewPage =
      deps.viewPage !== undefined
        ? deps.viewPage
        : chromiumPath
          ? createPageViewer({ chromiumPath, blockedDomains })
          : null;
  }

  /** Takes one web read from the member's hourly budget, if any is left. */
  private takeWebRead(user: SessionUser): boolean {
    if (user.isSuperadmin) return true;
    const now = this.deps.ctx.now().getTime();
    const recent = (this.webReads.get(user.id) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    if (recent.length >= this.deps.ctx.config.AI_WEB_FETCHES_PER_HOUR) {
      this.webReads.set(user.id, recent);
      return false;
    }
    recent.push(now);
    this.webReads.set(user.id, recent);
    return true;
  }

  get configured(): boolean {
    return this.deps.provider !== null;
  }

  get quickActions() {
    return this.deps.prompts.quickActions.map(({ id, title, description }) => ({
      id,
      title,
      description,
    }));
  }

  async running(siteId: string): Promise<RunningInfo | null> {
    const [row] = await this.deps.ctx.db
      .select({
        id: aiRuns.id,
        startedAt: aiRuns.startedAt,
        userId: users.id,
        username: users.username,
      })
      .from(aiRuns)
      .leftJoin(users, eq(users.id, aiRuns.userId))
      .where(and(eq(aiRuns.siteId, siteId), eq(aiRuns.status, 'running')))
      .limit(1);
    if (!row) return null;
    return {
      runId: row.id,
      startedAt: row.startedAt.toISOString(),
      user: row.userId ? { id: row.userId, username: row.username! } : null,
    };
  }

  async chat(siteId: string, limit = 100): Promise<ChatMessageDto[]> {
    const rows = await this.deps.ctx.db
      .select({ m: chatMessages, username: users.username })
      .from(chatMessages)
      .leftJoin(users, eq(users.id, chatMessages.userId))
      .where(eq(chatMessages.siteId, siteId))
      .orderBy(desc(chatMessages.createdAt))
      .limit(limit);
    return rows.reverse().map(({ m, username }) => toDto(m, username));
  }

  /** Starts a run; the work continues in the background and reports via events. */
  async start(
    user: SessionUser,
    target: SiteForRun,
    input: {
      prompt?: string;
      quickActionId?: string;
      media?: string[];
      /** A run the platform writes itself (adding or removing languages). */
      task?: {
        kind: 'languages' | 'design';
        prompt: string;
        display: string;
        /**
         * Called when the run ends; `commit` is null when nothing was saved,
         * `completed` whether the run finished without error.
         */
        onDone?: (commit: string | null, completed: boolean) => Promise<void>;
        /** Work done by the platform instead of the AI (no tokens are used). */
        work?: ScriptedWork;
      };
    },
  ): Promise<{ ok: true; runId: string } | { ok: false; error: StartError }> {
    const { ctx, provider, prompts } = this.deps;
    const work = input.task?.work;
    if (!provider && !work) return { ok: false, error: { code: 'not_configured' } };
    const siteId = target.site.id;

    let prompt: string;
    let display: string;
    let kind: RunKind = 'prompt';
    let quickAction: string | null = null;
    if (input.task) {
      prompt = input.task.prompt;
      display = input.task.display;
      kind = input.task.kind;
    } else if (input.quickActionId) {
      const qa = prompts.quickAction(input.quickActionId);
      if (!qa) return { ok: false, error: { code: 'unknown_action' } };
      prompt = qa.prompt;
      display = qa.title;
      kind = 'quick_action';
      quickAction = qa.id;
    } else {
      prompt = (input.prompt ?? '').trim();
      if (!prompt || prompt.length > PROMPT_MAX_CHARS)
        return { ok: false, error: { code: 'invalid_prompt' } };
      display = prompt;
      // AI-9: prompts are checked before they reach the AI.
      if (await checkBanned(ctx.db, prompt, { context: 'ai.prompt', userId: user.id, siteId }))
        return { ok: false, error: { code: 'banned' } };
    }

    // ED-5: attached images must be approved images of this site.
    const ids = [...new Set(input.media ?? [])];
    let attachments: { id: string; name: string }[] = [];
    if (ids.length) {
      if (ids.length > PROMPT_MAX_ATTACHMENTS)
        return { ok: false, error: { code: 'invalid_media' } };
      const rows = await approvedMedia(ctx.db, siteId, ids);
      if (rows.length !== ids.length) return { ok: false, error: { code: 'invalid_media' } };
      attachments = rows.map((r) => ({ id: r.id, name: r.name }));
      prompt +=
        '\n\nAttached images from the media library (use get_media / view_media):\n' +
        rows
          .map(
            (r) =>
              `- ${r.id} (${r.name}, ${r.width ?? '?'}x${r.height ?? '?'}${r.alt ? `, alt: ${JSON.stringify(r.alt)}` : ''})`,
          )
          .join('\n');
    }

    if (!user.isSuperadmin) {
      const since = new Date(ctx.now().getTime() - 60 * 60 * 1000);
      const [row] = await ctx.db
        .select({ n: count() })
        .from(aiRuns)
        .where(and(eq(aiRuns.userId, user.id), gte(aiRuns.startedAt, since)));
      if ((row?.n ?? 0) >= ctx.config.AI_PROMPTS_PER_HOUR)
        return { ok: false, error: { code: 'rate_limited' } };
    }

    // Platform work uses no AI tokens.
    const blocked = work
      ? null
      : await aiBlockReason(ctx.db, ctx.config, siteId, {
          superadmin: user.isSuperadmin,
          now: ctx.now(),
        });
    if (blocked) return { ok: false, error: { code: blocked } };

    if (this.manual.has(siteId)) return { ok: false, error: { code: 'busy', running: null } };
    let runId: string;
    try {
      const [run] = await ctx.db
        .insert(aiRuns)
        .values({
          siteId,
          userId: user.id,
          kind,
          quickAction,
          prompt,
          provider: work ? work.engine : provider!.name,
          model: work ? work.engine : provider!.model,
          startedAt: ctx.now(),
        })
        .returning({ id: aiRuns.id });
      runId = run!.id;
    } catch (err) {
      if (uniqueViolation(err))
        return { ok: false, error: { code: 'busy', running: await this.running(siteId) } };
      throw err;
    }

    const [userMsg] = await ctx.db
      .insert(chatMessages)
      .values({
        siteId,
        runId,
        userId: user.id,
        role: 'user',
        content: display,
        meta:
          quickAction || attachments.length
            ? {
                ...(quickAction ? { quickAction } : {}),
                ...(attachments.length ? { attachments } : {}),
              }
            : null,
        createdAt: ctx.now(),
      })
      .returning();
    const info: RunningInfo = {
      runId,
      startedAt: ctx.now().toISOString(),
      user: { id: user.id, username: user.username },
    };
    this.deps.events.emit(siteId, { type: 'run.started', run: info, kind });
    this.deps.events.emit(siteId, {
      type: 'chat.message',
      message: toDto(userMsg!, user.username),
    });

    const controller = new AbortController();
    const onDone = input.task?.onDone;
    const done = this.execute({
      user,
      target,
      runId,
      prompt,
      display,
      kind,
      controller,
      onDone,
      work,
    }).catch((err: unknown) => {
      ctx.log.error({ err, runId }, 'agent run crashed');
    });
    this.active.set(siteId, { runId, controller, done });
    void done.finally(() => {
      if (this.active.get(siteId)?.runId === runId) this.active.delete(siteId);
    });
    return { ok: true, runId };
  }

  /** Stops a running run (ED-4 stop button). */
  cancel(siteId: string, runId: string): boolean {
    const run = this.active.get(siteId);
    if (!run || run.runId !== runId) return false;
    run.controller.abort(new Error('cancelled'));
    return true;
  }

  /** Waits for a site's current run (tests, shutdown). */
  async settle(siteId: string): Promise<void> {
    await this.active.get(siteId)?.done;
  }

  async shutdown(): Promise<void> {
    for (const run of this.active.values()) run.controller.abort(new Error('shutdown'));
    await Promise.all([...this.active.values()].map((r) => r.done));
    await this.viewPage?.close();
  }

  /** After a crash or restart: fail runs that were still marked running and roll back their files. */
  async recover(): Promise<number> {
    const { ctx } = this.deps;
    const stale = await ctx.db
      .select({ id: aiRuns.id, siteId: aiRuns.siteId })
      .from(aiRuns)
      .where(eq(aiRuns.status, 'running'));
    const mine = new Set([...this.active.values()].map((r) => r.runId));
    const orphaned = stale.filter((r) => !mine.has(r.id));
    for (const run of orphaned) {
      await discardChanges(siteRepoDir(ctx.config.DATA_DIR, run.siteId)).catch(() => {});
    }
    if (orphaned.length) {
      await ctx.db
        .update(aiRuns)
        .set({ status: 'failed', error: 'interrupted by a restart', finishedAt: ctx.now() })
        .where(
          inArray(
            aiRuns.id,
            orphaned.map((r) => r.id),
          ),
        );
    }
    return orphaned.length;
  }

  /**
   * Undo or restore (ED-7). Refused while an AI run is in progress, and serialized
   * with runs through the same lock.
   */
  async changeHistory(
    user: SessionUser,
    target: SiteForRun,
    action: { type: 'undo' } | { type: 'restore'; commit: string },
  ): Promise<
    { ok: true; commit: string | null } | { ok: false; error: 'busy' | 'unknown_version' }
  > {
    const siteId = target.site.id;
    if (this.manual.has(siteId) || this.active.has(siteId) || (await this.running(siteId)))
      return { ok: false, error: 'busy' };
    this.manual.add(siteId);
    try {
      const dir = siteRepoDir(this.deps.ctx.config.DATA_DIR, siteId);
      const author = gitAuthor(this.deps.ctx, user);
      let commit: string | null;
      if (action.type === 'undo') {
        commit = await undoLast(dir, author);
      } else {
        const versions = await listVersions(dir, 500);
        const v = versions.find((x) => x.commit === action.commit);
        if (!v) return { ok: false, error: 'unknown_version' };
        commit = await restoreVersion(
          dir,
          v.commit,
          commitMessage(`Restore: ${v.summary}`, {
            'Kotoba-Kind': 'restore',
            'Kotoba-Restored': v.commit,
          }),
          author,
        );
      }
      this.deps.events.emit(siteId, { type: 'history.changed', commit, reason: action.type });
      return { ok: true, commit };
    } finally {
      this.manual.delete(siteId);
    }
  }

  private async history(siteId: string, beforeRunId: string): Promise<HistoryMessage[]> {
    const rows = await this.deps.ctx.db
      .select({ role: chatMessages.role, content: chatMessages.content, runId: chatMessages.runId })
      .from(chatMessages)
      .where(eq(chatMessages.siteId, siteId))
      .orderBy(desc(chatMessages.createdAt))
      .limit(HISTORY_MESSAGES + 1);
    const messages = rows
      .filter((r) => r.runId !== beforeRunId && r.role !== 'system')
      .reverse()
      .map((r) => ({
        role: r.role as 'user' | 'assistant',
        text:
          r.content.length > HISTORY_CHARS ? `${r.content.slice(0, HISTORY_CHARS)}…` : r.content,
      }));
    while (messages[0]?.role === 'assistant') messages.shift();
    return messages;
  }

  private siteContext(target: SiteForRun): string {
    const { site, hostname } = target;
    const profilePrompt = this.deps.prompts.profilePrompt(site.profile);
    if (site.templateId) {
      return [
        '# This is a starter template, not a site',
        `You are editing the "${site.name}" template (id: ${site.templateId}). New sites are`,
        'created as a copy of these files. Write it for any future owner of such a site.',
        'Keep these placeholders where the real values belong; they are replaced when a',
        'site is created: {{site.name}}, {{site.description}}, {{site.lang}}, {{year}}.',
        'Never replace them with example values. Use sample content that the owner will',
        'obviously change. Uploaded images are not available in templates.',
        '`assets/theme.css` is generated from the palette for every site; style with its',
        '`--color-*` custom properties instead of editing it.',
        profilePrompt
          ? `\n# Instructions for sites made from this template\n${profilePrompt}`
          : null,
      ]
        .filter(Boolean)
        .join('\n');
    }
    return [
      '# This site',
      `Name: ${site.name}`,
      `Address: ${hostname ? `https://${hostname}` : '(none yet)'}`,
      `Starter profile: ${site.profile}`,
      `Content language: ${site.contentLanguage}`,
      site.description ? `Description: ${site.description}` : null,
      profilePrompt ? `\n${profilePrompt}` : null,
      site.extraLanguages.length
        ? `\n${languageRules(site.contentLanguage, site.extraLanguages)}`
        : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async runWork(
    work: ScriptedWork,
    dir: string,
    siteId: string,
    runId: string,
    signal: AbortSignal,
  ): Promise<{ result: RunResult; characters: number }> {
    const activities: Activity[] = [];
    const result: RunResult = {
      outcome: 'completed',
      text: '',
      activities,
      usage: { inputTokens: 0, outputTokens: 0 },
      steps: 0,
      wrote: false,
      model: work.engine,
    };
    let characters = 0;
    try {
      const r = await work.run({
        signal,
        activity: (a) => {
          activities.push(a);
          result.steps++;
          this.deps.events.emit(siteId, { type: 'run.activity', runId, activity: a });
        },
      });
      result.text = r.text;
      characters = r.characters;
    } catch (err) {
      result.outcome = signal.aborted ? 'cancelled' : 'error';
      result.error = err instanceof Error ? err : new Error(String(err));
    }
    return { result, characters };
  }

  private async execute(args: {
    user: SessionUser;
    target: SiteForRun;
    runId: string;
    prompt: string;
    display: string;
    kind: RunKind;
    controller: AbortController;
    onDone?: (commit: string | null, completed: boolean) => Promise<void>;
    work?: ScriptedWork;
  }): Promise<void> {
    const { ctx, provider, prompts, events } = this.deps;
    const { user, target, runId, controller } = args;
    const siteId = target.site.id;
    const dir = siteRepoDir(ctx.config.DATA_DIR, siteId);
    // Translating a whole site writes every page again: give it more room.
    const budget = args.kind === 'languages' ? LANGUAGE_RUN_FACTOR : 1;
    const timeout = setTimeout(
      () => controller.abort(new Error('timeout')),
      ctx.config.AI_RUN_TIMEOUT_SECONDS * 1000 * budget,
    );
    const started = Date.now();

    let result: RunResult;
    let characters = 0;
    try {
      // Never start from leftovers of an earlier crash.
      await discardChanges(dir);
      if (args.work) {
        const r = await this.runWork(args.work, dir, siteId, runId, controller.signal);
        result = r.result;
        characters = r.characters;
      } else
        result = await runAgent({
          provider: provider!,
          system: [prompts.system, this.siteContext(target)],
          history: await this.history(siteId, runId),
          prompt: args.prompt,
          maxSteps: ctx.config.AI_MAX_STEPS * budget,
          signal: controller.signal,
          tools: {
            root: dir,
            limits: {
              maxFileBytes: ctx.config.SITE_MAX_FILE_BYTES,
              maxSiteBytes: ctx.config.SITE_MAX_BYTES,
              maxFiles: ctx.config.SITE_MAX_FILES,
            },
            media: createMediaAccess({ db: ctx.db, dataDir: ctx.config.DATA_DIR }, siteId),
            // Only addresses from this run's own prompt (not the quick-action text).
            web: ctx.config.AI_WEB_FETCH
              ? createWebAccess({
                  fetcher: this.fetchPage,
                  viewer: this.viewPage,
                  prompt: args.kind === 'prompt' ? args.display : '',
                  maxPerRun: WEB_READS_PER_RUN,
                  allowRead: () => this.takeWebRead(user),
                  signal: controller.signal,
                })
              : null,
            site: {
              name: target.site.name,
              hostnames: target.hostname ? [target.hostname] : [],
              profile: target.site.profile,
              contentLanguage: target.site.contentLanguage,
              extraLanguages: target.site.extraLanguages,
              description: target.site.description,
              palette: target.site.palette,
              today: ctx.now().toISOString().slice(0, 10),
              platform: ctx.config.BASE_DOMAIN,
              services: (this.deps.services ?? []).map((svc) => ({
                ...svc,
                action: svc.action
                  .replaceAll('{forms}', ctx.config.hosts.forms)
                  .replaceAll('{siteId}', siteId),
              })),
            },
          },
          onEvent: (e) =>
            events.emit(
              siteId,
              e.type === 'text'
                ? { type: 'run.text', runId, delta: e.delta }
                : { type: 'run.activity', runId, activity: e.activity },
            ),
        });
    } finally {
      clearTimeout(timeout);
    }
    const workMessage =
      args.work && result.error && result.outcome === 'error'
        ? `${args.kind === 'design' ? 'The color change' : 'The translation'} failed: ${result.error.message} Nothing was changed.`
        : null;

    // One version per completed run (AI-8); anything else is rolled back (AI-7).
    let commit: string | null = null;
    let outcome = result.outcome;
    try {
      if (outcome === 'completed' && (await hasChanges(dir))) {
        commit = await gitCommitAll(
          dir,
          commitMessage(args.display, { 'Kotoba-Kind': args.kind, 'Kotoba-Run': runId }),
          gitAuthor(ctx, user),
        );
      } else {
        await discardChanges(dir);
      }
    } catch (err) {
      ctx.log.error({ err, runId }, 'saving the run failed');
      await discardChanges(dir).catch(() => {});
      outcome = 'error';
      commit = null;
    }

    const status =
      outcome === 'completed' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'failed';
    const reason =
      controller.signal.reason instanceof Error ? controller.signal.reason.message : null;
    const content =
      outcome === 'completed'
        ? result.text.trim() || (commit ? 'Done.' : 'No changes were needed.')
        : outcome === 'cancelled' && reason === 'timeout'
          ? 'The request took too long and was stopped. Nothing was changed.'
          : (workMessage ?? providerMessage(result.error) ?? OUTCOME_TEXT[outcome]);
    if (result.error && outcome === 'error')
      ctx.log.warn({ err: result.error, runId }, 'agent run failed');

    await ctx.db
      .update(aiRuns)
      .set({
        status,
        steps: result.steps,
        model: result.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        characters,
        toolLog: result.activities,
        commit,
        error:
          outcome === 'completed'
            ? null
            : `${outcome}${result.error ? `: ${result.error.message}` : ''}`.slice(0, 1000),
        finishedAt: ctx.now(),
      })
      .where(eq(aiRuns.id, runId));
    await args.onDone?.(commit, status === 'completed').catch((err: unknown) => {
      ctx.log.error({ err, runId }, 'run follow-up failed');
    });
    if (!args.work)
      await recordUsage(
        { db: ctx.db, config: ctx.config, mailer: ctx.mailer, log: ctx.log, now: ctx.now() },
        {
          siteId,
          userId: user.id,
          runId,
          kind: args.kind,
          provider: provider!.name,
          model: result.model,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
        },
      );
    const changed = commit ? ((await listVersions(dir, 1))[0]?.files ?? []) : [];
    const [msg] = await ctx.db
      .insert(chatMessages)
      .values({
        siteId,
        runId,
        userId: null,
        role: 'assistant',
        content,
        meta: {
          status,
          outcome,
          commit,
          activities: result.activities,
          changed,
          durationMs: Date.now() - started,
          ...(result.featureSuggestion ? { featureSuggestion: result.featureSuggestion } : {}),
        },
        createdAt: ctx.now(),
      })
      .returning();
    events.emit(siteId, { type: 'chat.message', message: toDto(msg!, null) });
    events.emit(siteId, { type: 'run.finished', runId, status, outcome, commit });
  }
}

/** Work the platform does itself in a run (translating with DeepL, language folders). */
export interface ScriptedWork {
  /** Shown as the run's provider and model (`deepl`, `platform`). */
  engine: string;
  run(io: {
    signal: AbortSignal;
    activity: (a: Activity) => void;
  }): Promise<{ text: string; characters: number }>;
}

function toDto(m: typeof chatMessages.$inferSelect, username: string | null): ChatMessageDto {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    author: m.userId && username ? { id: m.userId, username } : null,
    runId: m.runId,
    meta: m.meta ?? null,
    createdAt: m.createdAt.toISOString(),
  };
}
