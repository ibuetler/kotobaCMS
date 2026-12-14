import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { classifyHost, t } from '@kotoba/shared';
import { registerPreview } from './preview.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function notFoundPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center"><h1>${esc(title)}</h1><p>${esc(body)}</p></body></html>`;
}

/**
 * Serves published sites (by Host header) and draft previews on preview.BASE_DOMAIN.
 * Publishing arrives in M5; until then every non-preview host answers "not found".
 */
export function buildSiteServer(opts: {
  baseDomain: string;
  dataDir: string;
  previewTokenSecret: string;
  logger?: FastifyServerOptions['logger'];
  now?: () => Date;
}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: 'loopback,linklocal,uniquelocal',
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  const previewHost = `preview.${opts.baseDomain}`;
  const previewCsp = `sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors https://app.${opts.baseDomain}`;

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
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
