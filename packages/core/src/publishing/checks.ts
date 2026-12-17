import { and, eq, isNull, lt, ne, or } from 'drizzle-orm';
import { hostnames, sites } from '../db/schema.js';
import { JOBS } from '../media/jobs.js';
import { checkHostnameDns, renderRoutes, writeFileAtomic, type DnsResolver } from './routing.js';
import { onCertificateValid } from './domains.js';
import { afterHostnameActivated, refreshSiteStatus, type PublishDeps } from './service.js';

/**
 * DNS queue (§3.2, ADM-4): checks hostnames waiting for DNS and activates the
 * ones that resolve to the platform. Returns the hostnames that became active.
 */
export async function runDnsChecks(
  deps: PublishDeps,
  resolver: DnsResolver,
  hostnameId?: string,
): Promise<string[]> {
  const rows = await deps.db
    .select({ h: hostnames })
    .from(hostnames)
    .innerJoin(sites, eq(sites.id, hostnames.siteId))
    .where(
      and(
        eq(hostnames.status, 'pending_dns'),
        // Custom domains have their own checks (domains.ts): the customer sets their DNS.
        eq(hostnames.kind, 'platform'),
        ne(sites.status, 'deleted'),
        hostnameId ? eq(hostnames.id, hostnameId) : undefined,
      ),
    );
  const activated: string[] = [];
  for (const { h } of rows) {
    const result = await checkHostnameDns(resolver, h.hostname, {
      v4: deps.config.PUBLIC_IPV4,
      v6: deps.config.PUBLIC_IPV6,
    });
    const now = deps.now();
    if (!result.ok) {
      await deps.db
        .update(hostnames)
        .set({ dnsCheckedAt: now, dnsError: result.error })
        .where(eq(hostnames.id, h.id));
      continue;
    }
    const [updated] = await deps.db
      .update(hostnames)
      .set({
        status: 'active',
        dnsCheckedAt: now,
        dnsError: null,
        activatedAt: now,
        certStatus: 'pending',
        certError: null,
      })
      .where(and(eq(hostnames.id, h.id), eq(hostnames.status, 'pending_dns')))
      .returning({ id: hostnames.id });
    if (!updated) continue;
    deps.log.info({ hostname: h.hostname }, 'hostname DNS verified; activating route');
    activated.push(h.hostname);
    await afterHostnameActivated(deps, h.id);
    await refreshSiteStatus(deps, h.siteId);
  }
  return activated;
}

/** Hostnames Traefik should route: active ones of sites that are not deleted. */
export async function routedHostnames(deps: Pick<PublishDeps, 'db'>): Promise<string[]> {
  const rows = await deps.db
    .select({ hostname: hostnames.hostname })
    .from(hostnames)
    .innerJoin(sites, eq(sites.id, hostnames.siteId))
    .where(
      and(eq(hostnames.status, 'active'), ne(sites.status, 'deleted'), isNull(sites.deletedAt)),
    );
  return rows.map((r) => r.hostname);
}

/** Regenerates the Traefik routes file (§3.6). Returns whether it changed. */
export async function syncTraefikRoutes(deps: Pick<PublishDeps, 'db' | 'config' | 'log'>) {
  const file = deps.config.TRAEFIK_ROUTES_FILE;
  if (!file) return false;
  const content = renderRoutes(await routedHostnames(deps), {
    entrypoint: deps.config.TRAEFIK_ENTRYPOINT,
    certResolver: deps.config.TRAEFIK_CERT_RESOLVER,
    service: deps.config.TRAEFIK_SITES_SERVICE,
  });
  const changed = await writeFileAtomic(file, content);
  if (changed) deps.log.info({ file }, 'Traefik routes updated');
  return changed;
}

// ---- Certificates (§3.2) ----------------------------------------------------------

export interface CertificateInfo {
  validFrom: Date;
  validTo: Date;
  issuer: string;
}

/** Connects with TLS verification on; resolves with the peer certificate or throws. */
export type TlsProbe = (hostname: string) => Promise<CertificateInfo>;

/** Delay before the next certificate check: 30 s doubling to 30 min. */
export const certRetryDelay = (attempt: number) => Math.min(30 * 2 ** attempt, 1800);
/** Give up (status "error") after this many failed checks, roughly a day. */
export const CERT_MAX_ATTEMPTS = 60;

export async function runCertCheck(
  deps: PublishDeps,
  probe: TlsProbe,
  hostnameId: string,
  attempt = 0,
): Promise<'valid' | 'pending' | 'error' | 'skipped'> {
  const [h] = await deps.db.select().from(hostnames).where(eq(hostnames.id, hostnameId)).limit(1);
  if (!h || h.status !== 'active') return 'skipped';
  const now = deps.now();
  try {
    const cert = await probe(h.hostname);
    if (cert.validTo.getTime() <= now.getTime()) throw new Error('certificate expired');
    await deps.db
      .update(hostnames)
      .set({
        certStatus: 'valid',
        certCheckedAt: now,
        certError: null,
        certExpiresAt: cert.validTo,
        // A renewed certificate counts as newly issued (Let's Encrypt rate limits).
        certIssuedAt:
          h.certIssuedAt && h.certExpiresAt?.getTime() === cert.validTo.getTime()
            ? h.certIssuedAt
            : cert.validFrom,
      })
      .where(eq(hostnames.id, h.id));
    if (h.certStatus !== 'valid') {
      deps.log.info({ hostname: h.hostname }, 'certificate valid');
      await onCertificateValid(deps, h.id);
      await refreshSiteStatus(deps, h.siteId);
    }
    return 'valid';
  } catch (err) {
    const message = (err as Error).message.slice(0, 200);
    const giveUp = attempt + 1 >= CERT_MAX_ATTEMPTS;
    // A certificate that was valid stays usable until it expires; only report the error.
    const status = h.certStatus === 'valid' ? 'valid' : giveUp ? 'error' : 'pending';
    await deps.db
      .update(hostnames)
      .set({ certStatus: status, certCheckedAt: now, certError: message })
      .where(eq(hostnames.id, h.id));
    if (!giveUp && status !== 'valid') {
      await deps.jobs.send(
        JOBS.certCheck,
        { hostnameId: h.id, attempt: attempt + 1 },
        { startAfter: certRetryDelay(attempt) },
      );
    }
    if (status !== h.certStatus) await refreshSiteStatus(deps, h.siteId);
    return status === 'valid' ? 'valid' : status;
  }
}

/**
 * Periodic sweep (one check each, no retry chain: pass attempt CERT_MAX_ATTEMPTS - 1):
 * active hostnames whose certificate failed, was never checked, expires within
 * 14 days, or is pending without a check for an hour (its retry chain was lost).
 */
export async function hostnamesNeedingCertCheck(deps: Pick<PublishDeps, 'db' | 'now'>) {
  const now = deps.now().getTime();
  const soon = new Date(now + 14 * 24 * 3600 * 1000);
  const hourAgo = new Date(now - 3600 * 1000);
  const rows = await deps.db
    .select({ id: hostnames.id })
    .from(hostnames)
    .where(
      and(
        eq(hostnames.status, 'active'),
        or(
          isNull(hostnames.certStatus),
          eq(hostnames.certStatus, 'error'),
          lt(hostnames.certExpiresAt, soon),
          and(eq(hostnames.certStatus, 'pending'), lt(hostnames.certCheckedAt, hourAgo)),
        ),
      ),
    );
  return rows.map((r) => r.id);
}
