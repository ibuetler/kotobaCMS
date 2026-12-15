import { promises as dns } from 'node:dns';
import { connect } from 'node:tls';
import { eq } from 'drizzle-orm';
import {
  CERT_MAX_ATTEMPTS,
  hostnamesNeedingCertCheck,
  JOBS,
  runCertCheck,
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

/**
 * Publishing jobs (M5): Traefik routes, the DNS queue, certificate checks and
 * thumbnails, plus their periodic schedules.
 */
export async function registerPublishingJobs(opts: {
  boss: PgBoss;
  deps: PublishDeps;
  thumbnailer: Thumbnailer | null;
  log: Log;
}) {
  const { boss, deps, thumbnailer, log } = opts;
  const resolver = new dns.Resolver({ timeout: 5000, tries: 2 });

  await boss.work(JOBS.traefikSync, { batchSize: 1 }, async () => {
    await syncTraefikRoutes(deps);
  });

  await boss.work<{ hostnameId?: unknown }>(JOBS.dnsCheck, { batchSize: 1 }, async ([job]) => {
    const id = typeof job?.data?.hostnameId === 'string' ? job.data.hostnameId : undefined;
    const activated = await runDnsChecks(deps, resolver, id);
    if (activated.length) log('info', 'hostnames activated', { hostnames: activated });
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
    for (const hostnameId of await hostnamesNeedingCertCheck(deps)) {
      await deps.jobs.send(
        JOBS.certCheck,
        { hostnameId, attempt: CERT_MAX_ATTEMPTS - 1 },
        { singletonKey: `cert:${hostnameId}` },
      );
    }
  });
  await boss.schedule(JOBS.publishingTick, '*/5 * * * *', {});

  await boss.work<{ siteId?: unknown }>(JOBS.thumbnail, { batchSize: 1 }, async ([job]) => {
    const siteId = job?.data?.siteId;
    if (typeof siteId !== 'string' || !/^[0-9a-f-]{36}$/.test(siteId)) return;
    if (!thumbnailer) return;
    const started = Date.now();
    await thumbnailer.render(siteId);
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
