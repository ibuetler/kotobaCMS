/** Which part of the platform a request host belongs to. */
export type HostKind = 'landing' | 'app' | 'preview' | 'forms' | 'site' | 'unknown';

export interface PlatformHosts {
  landing: string;
  app: string;
  preview: string;
  forms: string;
}

/** Derives the fixed platform hostnames from the base domain (REQUIREMENT.md §3.1). */
export function platformHosts(baseDomain: string): PlatformHosts {
  const base = normalizeHost(baseDomain);
  return {
    landing: base,
    app: `app.${base}`,
    preview: `preview.${base}`,
    forms: `forms.${base}`,
  };
}

/** Lower-cases a host and strips a port and trailing dot. */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    // IPv6 literal, e.g. [::1]:3000
    const end = h.indexOf(']');
    return end === -1 ? h : h.slice(0, end + 1);
  }
  const colon = h.indexOf(':');
  if (colon !== -1) h = h.slice(0, colon);
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** Classifies a request host. Anything that isn't a fixed platform host is treated as a site host. */
export function classifyHost(host: string | undefined, baseDomain: string): HostKind {
  if (!host) return 'unknown';
  const h = normalizeHost(host);
  const hosts = platformHosts(baseDomain);
  if (h === hosts.landing) return 'landing';
  if (h === hosts.app) return 'app';
  if (h === hosts.preview) return 'preview';
  if (h === hosts.forms) return 'forms';
  if (h.length > 0 && !h.startsWith('[') && /^[a-z0-9.-]+$/.test(h)) return 'site';
  return 'unknown';
}
