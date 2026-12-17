import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyServerOptions,
} from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import {
  createAuthContext,
  createMailer,
  type Config,
  type Database,
  type JobQueue,
  type Mailer,
  ProfileCatalog,
} from '@kotoba/core';
import { presetsFile, profilesDir, promptsDir, quickActionsDir, servicesFile } from './paths.js';
import {
  AgentService,
  createDeepL,
  type Translator,
  createProvider,
  PromptLibrary,
  SiteEvents,
  type AgentProvider,
  type ServiceInfo,
} from '@kotoba/agent';
import { apiPlugin } from './api/plugin.js';
import { healthRoutes } from './routes/health.js';
import { landingRoutes } from './routes/landing.js';
import { setupRoutes } from './routes/setup.js';
import { formsRoutes } from './routes/forms.js';
import { editorRoutes } from './routes/editor.js';
import { platformCss, themeJs } from './routes/assets.js';
import { errorPage, errorStatus, ERROR_PAGE_CSP } from '@kotoba/shared';

export interface ServerDeps {
  config: Config;
  database: Database;
  editorDist: string;
  mailer?: Mailer;
  catalog?: ProfileCatalog;
  /** AI provider; undefined = from config, null = AI off. */
  agentProvider?: AgentProvider | null;
  /** DeepL; undefined = from config (DEEPL_API_KEY), null = off. */
  translator?: Translator | null;
  /** Background jobs (pg-boss in production; a recorder in tests). */
  jobs?: JobQueue;
  now?: () => Date;
  logger?: FastifyServerOptions['logger'];
}

declare module 'fastify' {
  interface FastifyInstance {
    agent: AgentService;
    siteEvents: SiteEvents;
  }
}

export function hostPattern(host: string): RegExp {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}(:\\d+)?$`, 'i');
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { config } = deps;
  const app = Fastify({
    logger: deps.logger ?? false,
    // Only Traefik (on a private Docker network) may set X-Forwarded-*.
    // Random request ids: error pages show one so a report can be found in the logs.
    genReqId: () => randomUUID(),
    trustProxy: 'loopback,linklocal,uniquelocal',
    bodyLimit: 1024 * 1024,
    disableRequestLogging: false,
    // Server-Sent Event streams must not keep a shutdown waiting.
    forceCloseConnections: true,
  });

  app.addHook('onSend', async (request, reply) => {
    const set = (name: string, value: string) => {
      if (!reply.hasHeader(name)) reply.header(name, value);
    };
    set(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self'",
        `frame-src https://${config.hosts.preview}`,
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "object-src 'none'",
      ].join('; '),
    );
    set('Strict-Transport-Security', 'max-age=31536000');
    set('X-Content-Type-Options', 'nosniff');
    set('Cross-Origin-Opener-Policy', 'same-origin');
    set('Cross-Origin-Resource-Policy', 'same-origin');
    set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (request.method !== 'GET' || reply.statusCode >= 400) set('Cache-Control', 'no-store');
  });

  await app.register(cookie);
  await app.register(formbody);
  await app.register(rateLimit, { global: false });
  await app.register(fastifyStatic, { root: deps.editorDist, serve: false, cacheControl: false });

  await app.register(healthRoutes, { database: deps.database });

  const landing = { host: hostPattern(config.hosts.landing) };
  const appHost = { host: hostPattern(config.hosts.app) };
  const formsHost = { host: hostPattern(config.hosts.forms) };

  for (const constraints of [landing, appHost, formsHost]) {
    // Linked with a content hash (?v=…), so a long cache never serves a stale file.
    app.get('/assets/platform.css', { constraints }, async (_req, reply) =>
      reply
        .type('text/css; charset=utf-8')
        .header('Cache-Control', 'public, max-age=31536000, immutable')
        .send(platformCss),
    );
    app.get('/assets/theme.js', { constraints }, async (_req, reply) =>
      reply
        .type('text/javascript; charset=utf-8')
        .header('Cache-Control', 'public, max-age=31536000, immutable')
        .send(themeJs),
    );
  }

  await app.register(landingRoutes, { config, db: deps.database.db, constraints: landing });
  const authCtx = createAuthContext({
    db: deps.database.db,
    config,
    mailer: deps.mailer ?? createMailer(config, app.log),
    log: app.log,
    now: deps.now,
  });
  const catalog = deps.catalog ?? new ProfileCatalog(profilesDir, presetsFile);
  // Templates changed in the admin console (TPL); the built-in ones work without them.
  await catalog.refresh(deps.database.db, config.DATA_DIR).catch((err: unknown) => {
    app.log.error({ err }, 'templates could not be loaded; using the built-in ones');
  });
  let provider = deps.agentProvider;
  if (provider === undefined) {
    const created = createProvider(config);
    provider = created.provider;
    if (!created.provider) app.log.warn({ reason: created.reason }, 'AI editing is disabled');
  }
  const events = new SiteEvents();
  const services = await readFile(servicesFile, 'utf8')
    .then((text) => (JSON.parse(text) as { services: ServiceInfo[] }).services)
    .catch((err: unknown) => {
      app.log.error({ err }, 'services/catalog.json could not be read');
      return [];
    });
  const agent = new AgentService({
    ctx: authCtx,
    provider,
    events,
    services,
    prompts: new PromptLibrary({
      promptsDir,
      quickActionsDir,
      profilePrompt: (id) => catalog.prompt(id),
    }),
  });
  app.decorate('agent', agent);
  app.decorate('siteEvents', events);
  const jobs: JobQueue = deps.jobs ?? {
    async send(name) {
      app.log.error({ job: name }, 'no job queue configured; job dropped');
    },
    async stop() {},
  };
  app.addHook('onClose', async () => agent.shutdown());
  await app.register(apiPlugin, {
    ctx: authCtx,
    catalog,
    agent,
    events,
    jobs,
    translator:
      deps.translator === undefined
        ? config.DEEPL_API_KEY
          ? createDeepL({ apiKey: config.DEEPL_API_KEY })
          : null
        : deps.translator,
    constraints: appHost,
  });
  await app.register(setupRoutes, { config, database: deps.database, constraints: appHost });
  await app.register(formsRoutes, {
    config,
    db: deps.database.db,
    mailer: authCtx.mailer,
    events,
    now: authCtx.now,
    constraints: formsHost,
  });
  await app.register(editorRoutes, { config, editorDist: deps.editorDist, constraints: appHost });

  // Pages outside /api: a styled HTML page, never an error message or stack trace.
  const sendErrorPage = (reply: FastifyReply, status: number, reference?: string) =>
    reply
      .code(status)
      .header('Content-Security-Policy', ERROR_PAGE_CSP)
      .header('Cache-Control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(errorPage({ status, reference }));

  app.setNotFoundHandler(async (_request, reply) => sendErrorPage(reply, 404));

  app.setErrorHandler(async (err, request, reply) => {
    const status = errorStatus((err as { statusCode?: number }).statusCode);
    if (status >= 500) request.log.error({ err }, 'request failed');
    return sendErrorPage(reply, status, status >= 500 ? request.id : undefined);
  });

  return app;
}
