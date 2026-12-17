import { promises as dns } from 'node:dns';
import { connect } from 'node:tls';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import {
  CERT_MAX_ATTEMPTS,
  cleanupStats,
  buildExport,
  cleanupExports,
  cleanupSubmissions,
  hostnamesNeedingCertCheck,
  JOBS,
  purgeDeletedAccounts,
  purgeDeletedSites,
  sendAccountPurgeNotices,
  runCertCheck,
  runCustomDomainChecks,
  runDnsChecks,
  schema,
  syncTraefikRoutes,
  type CertificateInfo,
  type PublishDeps,
  type TlsProbe,
} from '@kotoba/core';
import type { PgBoss } from 'pg-boss';
import type { Thumbnailer } from './thumbnail.js';

/** TLS handshake with full verification (SNI = hostname); resolves with the certificate. */
export const tlsProbe: TlsProbe = (hostname) =>
  new Promise<CertificateInfo>((resolve, reject) => {
    const socket = connect({ host: hostname, port: 443, servername: hostname, timeout: 10_000 });
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    socket.once('timeout', () => fail(new Error('TLS connection timed out')));
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      if (!socket.authorized || !cert?.valid_to) {
        reject(new Error(String(socket.authorizationError ?? 'certificate not trusted')));
        return;
      }
      resolve({
        validFrom: new Date(cert.valid_from),
        validTo: new Date(cert.valid_to),
        issuer: String(cert.issuer?.O ?? cert.issuer?.CN ?? ''),
      });
    });
  });

type Log = (level: string, msg: string, extra?: Record<string, unknown>) => void;

/** A missing screenshot is retried at most this often (LAND-6). */
export const THUMBNAIL_RETRY_MS = 60 * 60 * 1000;

/**
 * Showcased live sites without a screenshot: the publish-time job failed or ran
 * before thumbnails existed. Attempts are throttled per site in `attempts`.
 */
export async function thumbnailsToCatchUp(
  deps: Pick<PublishDeps, 'db' | 'now'>,
  attempts: Map<string, number>,
): Promise<string[]> {
  const { sites } = schema;
  const rows = await deps.db
    .select({ id: sites.id })
    .from(sites)
    .where(
      and(
        eq(sites.status, 'live'),
        isNotNull(sites.livePublishN),
        isNull(sites.deletedAt),
        isNull(sites.thumbnailAt),
        eq(sites.showcaseOptIn, true),
        eq(sites.showcaseHidden, false),
      ),
    );
  const now = deps.now().getTime();
  const due = rows
    .map((r) => r.id)
    .filter((id) => now - (attempts.get(id) ?? -Infinity) >= THUMBNAIL_RETRY_MS);
  for (const id of due) attempts.set(id, now);
  return due;
}

/**
 * Publishing jobs (M5, M8): Traefik routes, the DNS queue, custom domains,
 * certificate checks and thumbnails, plus their periodic schedules.
 */
export async function registerPublishingJobs(opts: {
  boss: PgBoss;
  deps: PublishDeps;
  thumbnailer: Thumbnailer | null;
  log: Log;
}) {
  const { boss, deps, thumbnailer, log } = opts;
  const resolver = new dns.Resolver({ timeout: 5000, tries: 2 });
  const thumbnailAttempts = new Map<string, number>();

  /** Custom domains (DOM-3, DOM-6): verification with back-off and re-checks. */
  const checkDomains = async (hostnameId?: string) => {
    const r = await runCustomDomainChecks(deps, resolver, hostnameId);
    if (r.activated.length || r.deactivated.length || r.gaveUp.length)
      log('info', 'custom domains checked', { ...r });
  };

  await boss.work(JOBS.traefikSync, { batchSize: 1 }, async () => {
    await syncTraefikRoutes(deps);
  });

  await boss.work<{ hostnameId?: unknown }>(JOBS.dnsCheck, { batchSize: 1 }, async ([job]) => {
    const id = typeof job?.data?.hostnameId === 'string' ? job.data.hostnameId : undefined;
    const activated = await runDnsChecks(deps, resolver, id);
    if (activated.length) log('info', 'hostnames activated', { hostnames: activated });
    await checkDomains(id);
  });

  await boss.work<{ hostnameId?: unknown; attempt?: unknown }>(
    JOBS.certCheck,
    { batchSize: 1, localConcurrency: 2 },
    async ([job]) => {
      const id = job?.data?.hostnameId;
      if (typeof id !== 'string') return;
      const attempt = typeof job?.data?.attempt === 'number' ? job.data.attempt : 0;
      await runCertCheck(deps, tlsProbe, id, attempt);
    },
  );

  // A periodic tick re-checks the DNS queue, rewrites routes and sweeps certificates.
  await boss.work(JOBS.publishingTick, { batchSize: 1 }, async () => {
    await syncTraefikRoutes(deps);
    await runDnsChecks(deps, resolver);
    await checkDomains();
    for (const hostnameId of await hostnamesNeedingCertCheck(deps)) {
      await deps.jobs.send(
        JOBS.certCheck,
        { hostnameId, attempt: CERT_MAX_ATTEMPTS - 1 },
        { singletonKey: `cert:${hostnameId}` },
      );
    }
    if (thumbnailer) {
      for (const siteId of await thumbnailsToCatchUp(deps, thumbnailAttempts)) {
        await deps.jobs.send(JOBS.thumbnail, { siteId }, { singletonKey: `thumb:${siteId}` });
      }
    }
  });
  await boss.schedule(JOBS.publishingTick, '*/5 * * * *', {});

  // Deleted sites past their 30 days are removed for good, files and all.
  await boss.work(JOBS.sitePurge, { batchSize: 1 }, async () => {
    const removed = await purgeDeletedSites(deps);
    if (removed.length) log('info', 'deleted sites removed', { sites: removed });
  });
  await boss.schedule(JOBS.sitePurge, '17 3 * * *', {});

  // Deleted accounts (DEL-2/3): a reminder a few days before, then removed for good.
  await boss.work(JOBS.accountPurge, { batchSize: 1 }, async () => {
    const reminded = await sendAccountPurgeNotices(deps);
    const removed = await purgeDeletedAccounts(deps);
    if (reminded || removed.length) log('info', 'deleted accounts', { reminded, removed });
  });
  await boss.schedule(JOBS.accountPurge, '27 3 * * *', {});

  // Visitor statistics: yesterday's salt goes, so nobody can match the hashes to anyone.
  await boss.work(JOBS.statsCleanup, { batchSize: 1 }, async () => {
    await cleanupStats(deps);
    // Contact form messages are kept for a year (privacy policy).
    const removed = await cleanupSubmissions(deps);
    if (removed) log('info', 'old form messages removed', { removed });
    // Backup archives can be downloaded for 24 hours (EXP-1).
    const exports = await cleanupExports(deps);
    if (exports) log('info', 'expired backups removed', { exports });
  });

  // Site backups (EXP-1), one at a time.
  await boss.work<{ exportId?: unknown }>(JOBS.siteExport, { batchSize: 1 }, async ([job]) => {
    const exportId = job?.data?.exportId;
    if (typeof exportId !== 'string' || !/^[0-9a-f-]{36}$/.test(exportId)) return;
    await buildExport(deps, exportId);
  });
  await boss.schedule(JOBS.statsCleanup, '2 0 * * *', {});

  await boss.work<{ siteId?: unknown }>(JOBS.thumbnail, { batchSize: 1 }, async ([job]) => {
    const siteId = job?.data?.siteId;
    if (typeof siteId !== 'string' || !/^[0-9a-f-]{36}$/.test(siteId)) return;
    if (!thumbnailer) return;
    const started = Date.now();
    try {
      await thumbnailer.render(siteId);
    } catch (err) {
      log('error', 'thumbnail failed', { siteId, err: (err as Error).message });
      throw err;
    }
    await deps.db
      .update(schema.sites)
      .set({ thumbnailAt: deps.now() })
      .where(eq(schema.sites.id, siteId));
    log('info', 'thumbnail rendered', { siteId, ms: Date.now() - started });
  });

  // Routes are derived state: write them once at start-up.
  await syncTraefikRoutes(deps).catch((err: Error) =>
    log('error', 'Traefik routes could not be written', { err: err.message }),
  );
}
