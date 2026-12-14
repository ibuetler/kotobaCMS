import { ConfigError, loadConfig } from '@kotoba/core';
import { buildSiteServer } from './server.js';

async function main() {
  const config = loadConfig();
  const app = buildSiteServer({
    baseDomain: config.BASE_DOMAIN,
    logger: { level: config.LOG_LEVEL },
  });
  const stop = async () => {
    await app.close();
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
