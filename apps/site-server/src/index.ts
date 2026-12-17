import type { FastifyRequest } from 'fastify';
import { aliasedTable, and, eq, isNull, ne } from 'drizzle-orm';
import { ConfigError, createDatabase, loadConfig, schema, StatsRecorder } from '@kotoba/core';
import { openCountryLookup } from './geoip.js';
import { buildSiteServer } from './server.js';
import { cachedLookup } from './live.js';

const { hostnames, sites } = schema;

async function main() {
  const config = loadConfig();
  const database = createDatabase(config.DATABASE_URL, 4);
  const primary = aliasedTable(hostnames, 'primary_host');
  const lookupSite = cachedLookup(async (host) => {
    const [row] = await database.db
      .select({
        siteId: sites.id,
        status: sites.status,
        livePublishN: sites.livePublishN,
        primary: primary.hostname,
      })
      .from(hostnames)
      .innerJoin(sites, eq(sites.id, hostnames.siteId))
      // The address every other hostname redirects to (DOM-4), when it is served.
      .leftJoin(
        primary,
        and(
          eq(primary.siteId, sites.id),
          eq(primary.isPrimary, true),
          eq(primary.status, 'active'),
        ),
      )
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
  const log = (msg: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ level: 'info', service: 'site-server', msg, ...extra }));
  const geo = await openCountryLookup(config.GEOIP_DB, log);
  const stats = new StatsRecorder({
    db: database.db,
    now: () => new Date(),
    country: geo.lookup,
    log: (msg, err) => log(msg, { err: (err as Error).message }),
  });
  const stopStats = stats.start();
  const app = await buildSiteServer({
    recordHit: (hit) => stats.record(hit),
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
    await stopStats();
    geo.close();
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
