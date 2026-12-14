import { createServer } from 'node:http';
import { PgBoss } from 'pg-boss';
import { ConfigError, loadConfig } from '@kotoba/core';

/**
 * Background job runner (REQUIREMENT.md §6.2). M0 only starts the queue and a
 * health endpoint; jobs (media, moderation, DNS, Traefik config, ...) follow in later milestones.
 */
async function main() {
  const config = loadConfig();
  const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ level, time: Date.now(), service: 'worker', msg, ...extra }));

  const boss = new PgBoss({ connectionString: config.DATABASE_URL, schema: 'pgboss' });
  boss.on('error', (err: Error) => log('error', 'pg-boss error', { err: err.message }));
  await boss.start();
  log('info', 'job queue started');

  let healthy = true;
  const health = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: healthy ? 'ok' : 'stopping' }));
      return;
    }
    res.writeHead(404).end();
  });
  health.listen(config.PORT, '0.0.0.0');

  const stop = async (signal: string) => {
    healthy = false;
    log('info', 'shutting down', { signal });
    await boss.stop({ graceful: true, timeout: 20_000 });
    health.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});
