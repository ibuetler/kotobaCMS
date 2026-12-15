import { randomUUID } from 'node:crypto';
import { constants as zlib } from 'node:zlib';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyServerOptions,
} from 'fastify';
import compress from '@fastify/compress';
import {
  classifyHost,
  ERROR_PAGE_CSP,
  errorPage,
  errorStatus,
  normalizeHost,
  t,
} from '@kotoba/shared';
import { registerPreview } from './preview.js';
import { liveHeaders, serveLive, type SiteLookup } from './live.js';

function sendErrorPage(reply: FastifyReply, page: Parameters<typeof errorPage>[0]) {
  return reply
    .code(page.status)
    .header('Content-Security-Policy', ERROR_PAGE_CSP)
    .header('Cache-Control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(errorPage(page));
}

/**
 * Serves published sites (by Host header, PUB-6/PUB-7) and draft previews on
 * preview.BASE_DOMAIN (§3.4).
 */
export async function buildSiteServer(opts: {
  baseDomain: string;
  dataDir: string;
  previewTokenSecret: string;
  /** Host → live site; null = no live sites (every site host answers 404). */
  lookupSite?: SiteLookup | null;
  logger?: FastifyServerOptions['logger'];
  now?: () => Date;
}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    // Random request ids: error pages show one so a report can be found in the logs.
    genReqId: () => randomUUID(),
    trustProxy: 'loopback,linklocal,uniquelocal',
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  const previewHost = `preview.${opts.baseDomain}`;
  const previewCsp = `sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors https://app.${opts.baseDomain}`;

  await app.register(compress, {
    encodings: ['br', 'gzip'],
    threshold: 1024,
    brotliOptions: { params: { [zlib.BROTLI_PARAM_QUALITY]: 5 } },
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    if (!reply.hasHeader('Cache-Control') || reply.statusCode >= 500)
      reply.header('Cache-Control', 'no-store');
    if (classifyHost(req.headers.host, opts.baseDomain) === 'preview') {
      // Drafts always run in an opaque, sandboxed origin (REQUIREMENT.md §3.4).
      reply.header('Content-Security-Policy', previewCsp);
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('X-Robots-Tag', 'noindex, nofollow');
    }
  });

  registerPreview(app, {
    dataDir: opts.dataDir,
    secret: opts.previewTokenSecret,
    appOrigin: `https://app.${opts.baseDomain}`,
    previewHost,
    now: opts.now,
  });

  const lookupSite = opts.lookupSite ?? null;
  app.route({
    method: ['GET', 'HEAD'],
    url: '/*',
    handler: async (req, reply) => {
      if (!lookupSite || classifyHost(req.headers.host, opts.baseDomain) !== 'site')
        return reply.callNotFound();
      const site = await lookupSite(normalizeHost(req.headers.host!));
      if (!site) return reply.callNotFound();
      const outcome = await serveLive(req, reply, site, opts.dataDir);
      if (outcome === 'served') return reply;
      if (outcome === 'unavailable') {
        liveHeaders(reply);
        return sendErrorPage(reply, {
          status: 503,
          title: t('site.unavailable.title'),
          body: t('site.unavailable.body'),
          homeHref: null,
        });
      }
      // A published site without this page (and without its own 404.html).
      if (site.livePublishN !== null && site.status !== 'draft' && site.status !== 'deleted') {
        liveHeaders(reply);
        return sendErrorPage(reply, { status: 404 });
      }
      return reply.callNotFound();
    },
  });

  app.setNotFoundHandler(async (req, reply) => {
    const kind = classifyHost(req.headers.host, opts.baseDomain);
    if (kind === 'preview')
      return sendErrorPage(reply, {
        status: 404,
        title: t('error.notFound'),
        body: t('preview.unavailable'),
        homeHref: null,
      });
    return sendErrorPage(reply, {
      status: 404,
      title: t('site.notFound.title'),
      body: t('site.notFound.body'),
      homeHref: null,
    });
  });

  // Never Fastify's default JSON with the error message: a page with a reference only.
  app.setErrorHandler(async (err, req, reply) => {
    const status = errorStatus((err as { statusCode?: number }).statusCode);
    if (status >= 500) req.log.error({ err }, 'request failed');
    return sendErrorPage(reply, { status, reference: status >= 500 ? req.id : undefined });
  });

  return app;
}
