import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { classifyHost, t } from '@kotoba/shared';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function notFoundPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center"><h1>${esc(title)}</h1><p>${esc(body)}</p></body></html>`;
}

/**
 * Serves published sites (by Host header) and draft previews on preview.BASE_DOMAIN.
 * M0: placeholder responses only; publishing arrives in M5, previews in M2.
 */
export function buildSiteServer(opts: {
  baseDomain: string;
  logger?: FastifyServerOptions['logger'];
}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: 'loopback,linklocal,uniquelocal',
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
  });

  app.setNotFoundHandler(async (req, reply) => {
    const kind = classifyHost(req.headers.host, opts.baseDomain);
    const [title, body] =
      kind === 'preview'
        ? [t('error.notFound'), t('preview.unavailable')]
        : [t('site.notFound.title'), t('site.notFound.body')];
    if (kind === 'preview') {
      // Drafts always run in an opaque, sandboxed origin (REQUIREMENT.md §3.4).
      reply.header(
        'Content-Security-Policy',
        `sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors https://app.${opts.baseDomain}`,
      );
    }
    return reply.code(404).type('text/html; charset=utf-8').send(notFoundPage(title, body));
  });

  return app;
}
