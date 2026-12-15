import { constants as zlib } from 'node:zlib';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import compress from '@fastify/compress';
import { classifyHost, normalizeHost, t } from '@kotoba/shared';
import { registerPreview } from './preview.js';
import { liveHeaders, serveLive, type SiteLookup } from './live.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function notFoundPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center"><h1>${esc(title)}</h1><p>${esc(body)}</p></body></html>`;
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
        return reply
          .code(503)
          .header('Cache-Control', 'no-store')
          .type('text/html; charset=utf-8')
          .send(notFoundPage(t('site.unavailable.title'), t('site.unavailable.body')));
      }
      return reply.callNotFound();
    },
  });

  app.setNotFoundHandler(async (req, reply) => {
    const kind = classifyHost(req.headers.host, opts.baseDomain);
    const [title, body] =
      kind === 'preview'
        ? [t('error.notFound'), t('preview.unavailable')]
        : [t('site.notFound.title'), t('site.notFound.body')];
    return reply.code(404).type('text/html; charset=utf-8').send(notFoundPage(title, body));
  });

  return app;
}
