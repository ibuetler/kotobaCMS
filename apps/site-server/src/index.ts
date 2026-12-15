import type { FastifyRequest } from 'fastify';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { ConfigError, createDatabase, loadConfig, schema } from '@kotoba/core';
import { buildSiteServer } from './server.js';
import { cachedLookup } from './live.js';

const { hostnames, sites } = schema;

async function main() {
  const config = loadConfig();
  const database = createDatabase(config.DATABASE_URL, 4);
  const lookupSite = cachedLookup(async (host) => {
    const [row] = await database.db
      .select({ siteId: sites.id, status: sites.status, livePublishN: sites.livePublishN })
      .from(hostnames)
      .innerJoin(sites, eq(sites.id, hostnames.siteId))
      .where(
        and(
          eq(hostnames.hostname, host),
          eq(hostnames.status, 'active'),
          ne(sites.status, 'deleted'),
          isNull(sites.deletedAt),
        ),
      )
      .limit(1);
    return row ?? null;
  });
  const app = await buildSiteServer({
    baseDomain: config.BASE_DOMAIN,
    dataDir: config.DATA_DIR,
    previewTokenSecret: config.PREVIEW_TOKEN_SECRET,
    lookupSite,
    logger: {
      level: config.LOG_LEVEL,
      serializers: {
        // Preview URLs carry a bearer token: never write it to the logs.
        req: (req: FastifyRequest) => ({
          method: req.method,
          url: req.url.replace(/^\/s\/[^/?]+/, '/s/[token]'),
          host: req.headers.host,
        }),
      },
    },
  });
  const stop = async () => {
    await app.close();
    await database.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
  await app.listen({ host: '0.0.0.0', port: config.PORT });
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});
