import { existsSync } from 'node:fs';
import path from 'node:path';
import type { FastifyPluginAsync, RouteShorthandOptions } from 'fastify';
import type { Config } from '@kotoba/core';

interface Opts {
  config: Config;
  editorDist: string;
  constraints: NonNullable<RouteShorthandOptions['constraints']>;
}

/** Serves the React editor SPA on app.BASE_DOMAIN with an index.html fallback. */
export const editorRoutes: FastifyPluginAsync<Opts> = async (app, opts) => {
  const { constraints, editorDist } = opts;

  app.get('/api/health', { constraints }, async () => ({ status: 'ok', milestone: 'M0' }));

  app.get('/*', { constraints }, async (req, reply) => {
    let urlPath: string;
    try {
      urlPath = decodeURIComponent((req.params as { '*': string })['*'] ?? '');
    } catch {
      return reply.callNotFound();
    }
    if (urlPath.startsWith('api/')) return reply.callNotFound();

    const candidate = path.resolve(editorDist, urlPath);
    const inside = candidate.startsWith(editorDist + path.sep);
    if (urlPath && inside && existsSync(candidate) && !candidate.endsWith(path.sep)) {
      // Vite emits content-hashed files under assets/.
      const immutable = urlPath.startsWith('assets/');
      return reply
        .header(
          'Cache-Control',
          immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
        )
        .sendFile(path.relative(editorDist, candidate));
    }
    if (!existsSync(path.join(editorDist, 'index.html'))) return reply.callNotFound();
    return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
  });
};
