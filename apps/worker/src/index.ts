import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { ConfigError, createDatabase, createJobQueue, JOBS, loadConfig } from '@kotoba/core';
import { createModerator } from '@kotoba/agent';
import { handleMediaJob } from './media/job.js';
import { promptsDir } from './paths.js';

/**
 * Background job runner (REQUIREMENT.md §6.2): image processing and moderation
 * (M4); DNS, Traefik config, exports and the rest follow in later milestones.
 */
async function main() {
  const config = loadConfig();
  const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ level, time: Date.now(), service: 'worker', msg, ...extra }));

  const database = createDatabase(config.DATABASE_URL, 5);
  const queue = await createJobQueue(config.DATABASE_URL);
  queue.boss.on('error', (err: Error) => log('error', 'pg-boss error', { err: err.message }));
  log('info', 'job queue started');

  const moderationPrompt = readFileSync(path.join(promptsDir, 'moderation.md'), 'utf8').trim();
  const created = createModerator(config, moderationPrompt);
  if (!created.moderator)
    log('warn', 'image moderation disabled; uploads are held for review', {
      reason: created.reason,
    });

  const deps = {
    db: database.db,
    dataDir: config.DATA_DIR,
    maxPixels: config.MEDIA_MAX_PIXELS,
    moderator: created.moderator,
    log,
  };
  await queue.boss.work<{ mediaId?: unknown }>(
    JOBS.mediaProcess,
    { batchSize: 1, localConcurrency: 2 },
    async (jobs) => {
      for (const job of jobs) {
        const mediaId = job.data?.mediaId;
        if (typeof mediaId !== 'string') continue;
        const started = Date.now();
        const result = await handleMediaJob(deps, mediaId);
        log('info', 'media processed', { mediaId, result, ms: Date.now() - started });
      }
    },
  );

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
    await queue.stop();
    await database.close();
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
