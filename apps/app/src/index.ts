import {
  createDatabase,
  createJobQueue,
  ensureSuperadmin,
  loadConfig,
  ConfigError,
} from '@kotoba/core';
import { buildServer } from './server.js';
import { startSiteEventBridge } from './event-bridge.js';
import { editorDist } from './paths.js';

async function main() {
  const config = loadConfig();
  const database = createDatabase(config.DATABASE_URL);
  const jobs = await createJobQueue(config.DATABASE_URL);
  const app = await buildServer({
    config,
    database,
    jobs,
    editorDist,
    logger: {
      level: config.LOG_LEVEL,
      redact: ['req.headers.cookie', 'req.headers.authorization', 'req.url'],
    },
  });

  const stopBridge = startSiteEventBridge(database, app.siteEvents, app.log);
  const recovered = await app.agent.recover();
  if (recovered) app.log.warn({ recovered }, 'rolled back AI runs interrupted by a restart');

  const boot = await ensureSuperadmin(database.db, {
    username: config.SUPERADMIN_USERNAME,
    email: config.SUPERADMIN_EMAIL,
    appOrigin: config.appOrigin,
  });
  switch (boot.status) {
    case 'setup_required':
      app.log.warn({ expiresAt: boot.expiresAt }, 'superadmin has no password yet');
      // Printed on its own line so it is easy to find with `docker compose logs app`.
      console.log(`\n  Superadmin setup link (valid 24 h, single use):\n  ${boot.setupUrl}\n`);
      break;
    case 'not_configured':
      app.log.warn('SUPERADMIN_USERNAME / SUPERADMIN_EMAIL not set: no superadmin exists');
      break;
    case 'conflict':
      app.log.error(boot.reason);
      break;
    case 'ready':
      app.log.info('superadmin ready');
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    stopBridge();
    await jobs.stop();
    await database.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: '0.0.0.0', port: config.PORT });
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});
