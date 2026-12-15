import { PgBoss } from 'pg-boss';

/** Job names shared by the app (producer) and the worker (consumer). */
export const JOBS = {
  /** Process and moderate one uploaded image: `{ mediaId }`. */
  mediaProcess: 'media-process',
} as const;

export interface JobQueue {
  send(name: string, data: Record<string, unknown>): Promise<void>;
  stop(): Promise<void>;
}

/** pg-boss on the platform database (REQUIREMENT.md §6.1). */
export async function createJobQueue(databaseUrl: string): Promise<JobQueue & { boss: PgBoss }> {
  const boss = new PgBoss({ connectionString: databaseUrl, schema: 'pgboss' });
  await boss.start();
  for (const name of Object.values(JOBS)) await boss.createQueue(name);
  return {
    boss,
    async send(name, data) {
      await boss.send(name, data, { retryLimit: 2, retryDelay: 30, retryBackoff: true });
    },
    stop: () => boss.stop({ graceful: true, timeout: 20_000 }),
  };
}
