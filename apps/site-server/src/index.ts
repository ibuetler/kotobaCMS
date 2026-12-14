import { ConfigError, loadConfig } from '@kotoba/core';
import { buildSiteServer } from './server.js';

async function main() {
  const config = loadConfig();
  const app = buildSiteServer({
    baseDomain: config.BASE_DOMAIN,
    dataDir: config.DATA_DIR,
    previewTokenSecret: config.PREVIEW_TOKEN_SECRET,
    logger: {
      level: config.LOG_LEVEL,
      serializers: {
        // Preview URLs carry a bearer token: never write it to the logs.
        req: (req: { method: string; url: string; headers: Record<string, unknown> }) => ({
          method: req.method,
          url: req.url.replace(/^\/s\/[^/?]+/, '/s/[token]'),
          host: req.headers.host,
        }),
      },
    },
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
