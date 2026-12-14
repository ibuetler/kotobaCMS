import type { FastifyPluginAsync } from 'fastify';
import type { Database } from '@kotoba/core';

/** Host-independent probes for Docker health checks. */
export const healthRoutes: FastifyPluginAsync<{ database: Database }> = async (app, opts) => {
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    const db = await opts.database.ping();
    return reply.code(db ? 200 : 503).send({ status: db ? 'ok' : 'unavailable', db });
  });
};
