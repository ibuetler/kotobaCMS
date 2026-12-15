import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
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
import { presetsFile, profilesDir, promptsDir, quickActionsDir } from './paths.js';
import {
  AgentService,
  createProvider,
  PromptLibrary,
  SiteEvents,
  type AgentProvider,
} from '@kotoba/agent';
import { apiPlugin } from './api/plugin.js';
import { healthRoutes } from './routes/health.js';
import { landingRoutes } from './routes/landing.js';
import { setupRoutes } from './routes/setup.js';
import { editorRoutes } from './routes/editor.js';
import { platformCss } from './routes/assets.js';
import { page, html, tx } from './html.js';

export interface ServerDeps {
  config: Config;
  database: Database;
  editorDist: string;
  mailer?: Mailer;
  catalog?: ProfileCatalog;
  /** AI provider; undefined = from config, null = AI off. */
  agentProvider?: AgentProvider | null;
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

  for (const constraints of [landing, appHost]) {
    app.get('/assets/platform.css', { constraints }, async (_req, reply) =>
      reply
        .type('text/css; charset=utf-8')
        .header('Cache-Control', 'public, max-age=3600')
        .send(platformCss),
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
  let provider = deps.agentProvider;
  if (provider === undefined) {
    const created = createProvider(config);
    provider = created.provider;
    if (!created.provider) app.log.warn({ reason: created.reason }, 'AI editing is disabled');
  }
  const events = new SiteEvents();
  const agent = new AgentService({
    ctx: authCtx,
    provider,
    events,
    prompts: new PromptLibrary({ promptsDir, quickActionsDir, profilesDir }),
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
    constraints: appHost,
  });
  await app.register(setupRoutes, { config, database: deps.database, constraints: appHost });
  await app.register(editorRoutes, { config, editorDist: deps.editorDist, constraints: appHost });

  app.setNotFoundHandler(async (_request, reply) =>
    reply
      .code(404)
      .type('text/html; charset=utf-8')
      .send(
        page({
          title: tx('error.notFound'),
          body: html`<main class="narrow"><h1>${tx('error.notFound')}</h1></main>`,
        }),
      ),
  );

  app.setErrorHandler(async (err, request, reply) => {
    const error = err as Error & { statusCode?: number };
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'request failed');
    return reply
      .code(status)
      .type('application/json')
      .send({ error: status >= 500 ? 'Internal Server Error' : error.message });
  });

  return app;
}
