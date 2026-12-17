import { PgBoss } from 'pg-boss';

/** Job names shared by the app (producer) and the worker (consumer). */
export const JOBS = {
  /** Process and moderate one uploaded image: `{ mediaId }`. */
  mediaProcess: 'media-process',
  /** Regenerate the Traefik routes file from the database: `{}`. */
  traefikSync: 'traefik-sync',
  /** Verify DNS of hostnames in the DNS queue: `{ hostnameId? }` (all when omitted). */
  dnsCheck: 'dns-check',
  /** Check the certificate of an active hostname: `{ hostnameId, attempt? }`. */
  certCheck: 'cert-check',
  /** Screenshot the live site for its showcase tile: `{ siteId }`. */
  thumbnail: 'thumbnail',
  /** Every few minutes: DNS queue, route sync and certificate sweep: `{}`. */
  publishingTick: 'publishing-tick',
  /** Daily: remove sites deleted longer ago than the restore period (DEL-1): `{}`. */
  sitePurge: 'site-purge',
  /** Just after midnight UTC: drop yesterday's visitor salt and hashes, old statistics. */
  statsCleanup: 'stats-cleanup',
  accountPurge: 'account-purge',
  /** Build one site backup archive (EXP-1): `{ exportId }`. */
  siteExport: 'site-export',
} as const;

export interface JobOptions {
  /** Delay in seconds. */
  startAfter?: number;
  /** Only one queued job per key (e.g. one pending Traefik sync). */
  singletonKey?: string;
}

export interface JobQueue {
  send(name: string, data: Record<string, unknown>, opts?: JobOptions): Promise<void>;
  stop(): Promise<void>;
}

/** pg-boss on the platform database (REQUIREMENT.md §6.1). */
export async function createJobQueue(databaseUrl: string): Promise<JobQueue & { boss: PgBoss }> {
  const boss = new PgBoss({ connectionString: databaseUrl, schema: 'pgboss' });
  await boss.start();
  for (const name of Object.values(JOBS)) await boss.createQueue(name);
  return {
    boss,
    async send(name, data, opts) {
      await boss.send(name, data, {
        retryLimit: 2,
        retryDelay: 30,
        retryBackoff: true,
        ...(opts?.startAfter ? { startAfter: opts.startAfter } : {}),
        ...(opts?.singletonKey ? { singletonKey: opts.singletonKey } : {}),
      });
    },
    stop: () => boss.stop({ graceful: true, timeout: 20_000 }),
  };
}
