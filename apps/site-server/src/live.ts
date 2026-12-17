import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentDir, mediaVariantsRoot } from '@kotoba/core';
import { contentTypeFor, resolveFile, safeSegments } from './files.js';

export interface LiveSite {
  siteId: string;
  /** Site status; only live-ish sites with a current snapshot are served. */
  status: string;
  livePublishN: number | null;
  /** The primary hostname when it is served; other hostnames redirect there (DOM-4). */
  primary?: string | null;
}

/** Host → site lookup (database in production, cached). */
export type SiteLookup = (hostname: string) => Promise<LiveSite | null>;

const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'public, max-age=0, must-revalidate';

/** Security headers for static sites (PUB-6); CSP beyond framing is left to the site. */
export function liveHeaders(reply: FastifyReply): void {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  reply.header('Content-Security-Policy', "frame-ancestors 'self'");
}

/**
 * Media variants are content-addressed and never change. Everything else keeps its
 * name across publishes (assets/site.css), so browsers must revalidate every time:
 * otherwise a new page is shown with last hour's stylesheet. ETags keep that a 304.
 */
function cacheControl(isMedia: boolean): string {
  return isMedia ? IMMUTABLE : REVALIDATE;
}

export type LiveOutcome = 'served' | 'not_found' | 'unavailable';

/**
 * Serves `rawUrl` of a live site from `published/<siteId>/current` (PUB-2, PUB-6):
 * directory indexes, extension-less `.html`, `404.html`, weak ETags, and media
 * variants under `media/<id>/<file>` (content-addressed, so immutable).
 */
export async function serveLive(
  req: FastifyRequest,
  reply: FastifyReply,
  site: LiveSite,
  dataDir: string,
): Promise<LiveOutcome> {
  if (site.status === 'suspended') return 'unavailable';
  if (site.livePublishN === null || site.status === 'deleted' || site.status === 'draft')
    return 'not_found';
  const rawPath = (req.raw.url ?? '/').split('?')[0]!;
  const segments = safeSegments(rawPath);
  if (!segments) return 'not_found';
  const head = req.method === 'HEAD';

  let file: string;
  let size: number;
  let status = 200;
  const isMedia = segments[0] === 'media';
  if (isMedia) {
    if (segments.length !== 3) return 'not_found';
    const found = await resolveFile(mediaVariantsRoot(dataDir, site.siteId), segments.slice(1));
    if (!found) return 'not_found';
    ({ file, size } = found);
  } else {
    const root = currentDir(dataDir, site.siteId);
    let found = await resolveFile(root, segments);
    if (
      found &&
      segments.length &&
      !rawPath.endsWith('/') &&
      found.file.endsWith('/index.html') &&
      !segments.at(-1)!.endsWith('index.html')
    ) {
      const query = (req.raw.url ?? '').includes('?')
        ? (req.raw.url ?? '').slice((req.raw.url ?? '').indexOf('?'))
        : '';
      liveHeaders(reply);
      void reply.redirect(`${rawPath}/${query}`, 301);
      return 'served';
    }
    if (!found) {
      found = await resolveFile(root, ['404.html']);
      if (!found) return 'not_found';
      status = 404;
    }
    ({ file, size } = found);
  }

  const type = contentTypeFor(file);
  const info = await stat(file);
  const etag = `W/"${size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  liveHeaders(reply);
  reply.header('Cache-Control', status === 404 ? 'no-cache' : cacheControl(isMedia));
  if (status === 200) {
    reply.header('ETag', etag);
    reply.header('Last-Modified', info.mtime.toUTCString());
    if (req.headers['if-none-match'] === etag) {
      void reply.code(304).send();
      return 'served';
    }
  }
  reply.code(status).type(type);
  if (head) {
    void reply.header('Content-Length', size).send();
  } else {
    void reply.send(createReadStream(file));
  }
  return 'served';
}

/** A small TTL cache in front of the host lookup (suspensions apply within `ttlMs`). */
export function cachedLookup(lookup: SiteLookup, ttlMs = 15_000, maxEntries = 10_000): SiteLookup {
  const cache = new Map<string, { value: LiveSite | null; expires: number }>();
  return async (host) => {
    const now = Date.now();
    const hit = cache.get(host);
    if (hit && hit.expires > now) return hit.value;
    const value = await lookup(host);
    if (cache.size >= maxEntries) cache.clear();
    cache.set(host, { value, expires: now + ttlMs });
    return value;
  };
}
