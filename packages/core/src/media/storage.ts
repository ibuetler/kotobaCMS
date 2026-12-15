import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** UUIDs only: media ids end up in paths and URLs. */
export const MEDIA_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Variant file names the worker writes, e.g. `w640.webp`, `image.svg`. */
export const VARIANT_FILE_RE = /^(w\d{2,4}\.(avif|webp|jpg|png)|image\.svg)$/;

function check(siteId: string, mediaId?: string) {
  if (!MEDIA_ID_RE.test(siteId)) throw new Error('invalid site id');
  if (mediaId !== undefined && !MEDIA_ID_RE.test(mediaId)) throw new Error('invalid media id');
}

/**
 * Layout under DATA_DIR (REQUIREMENT.md §6.4):
 *   media/<siteId>/originals/<id>   private upload as received
 *   media/<siteId>/staging/<id>/    processed variants awaiting moderation (private)
 *   media/<siteId>/variants/<id>/   approved variants, served publicly
 * Only approved images exist under variants/, so servers need no database lookup.
 */
export function mediaSiteDir(dataDir: string, siteId: string): string {
  check(siteId);
  return path.join(dataDir, 'media', siteId);
}
export function mediaOriginalPath(dataDir: string, siteId: string, mediaId: string): string {
  check(siteId, mediaId);
  return path.join(dataDir, 'media', siteId, 'originals', mediaId);
}
export function mediaStagingDir(dataDir: string, siteId: string, mediaId: string): string {
  check(siteId, mediaId);
  return path.join(dataDir, 'media', siteId, 'staging', mediaId);
}
export function mediaVariantsRoot(dataDir: string, siteId: string): string {
  check(siteId);
  return path.join(dataDir, 'media', siteId, 'variants');
}
export function mediaVariantDir(dataDir: string, siteId: string, mediaId: string): string {
  check(siteId, mediaId);
  return path.join(mediaVariantsRoot(dataDir, siteId), mediaId);
}

/** Makes processed variants public (approval). */
export async function promoteMedia(dataDir: string, siteId: string, mediaId: string) {
  const from = mediaStagingDir(dataDir, siteId, mediaId);
  const to = mediaVariantDir(dataDir, siteId, mediaId);
  await mkdir(path.dirname(to), { recursive: true });
  await rm(to, { recursive: true, force: true });
  await rename(from, to);
}

/** Removes every file of one image (original, staging, variants). */
export async function removeMediaFiles(dataDir: string, siteId: string, mediaId: string) {
  await Promise.all([
    rm(mediaOriginalPath(dataDir, siteId, mediaId), { force: true }),
    rm(mediaStagingDir(dataDir, siteId, mediaId), { recursive: true, force: true }),
    rm(mediaVariantDir(dataDir, siteId, mediaId), { recursive: true, force: true }),
  ]);
}

/** Reads one variant of an approved (or, with `staging`, a held) image. */
export async function readMediaVariant(
  dataDir: string,
  siteId: string,
  mediaId: string,
  file: string,
  opts: { staging?: boolean } = {},
): Promise<Buffer | null> {
  if (!VARIANT_FILE_RE.test(file)) return null;
  const dir = opts.staging
    ? mediaStagingDir(dataDir, siteId, mediaId)
    : mediaVariantDir(dataDir, siteId, mediaId);
  try {
    return await readFile(path.join(dir, file));
  } catch {
    return null;
  }
}

const MEDIA_REF_RE = /media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//g;
const SCAN_EXT = /\.(html?|css|js|mjs|json|xml|svg|webmanifest|txt)$/i;
const SCAN_MAX_BYTES = 2 * 1024 * 1024;

/** Which draft files reference which media ids (MED-4 usage info). */
export async function findMediaUsage(repoDir: string): Promise<Map<string, string[]>> {
  const usage = new Map<string, string[]>();
  const walk = async (dir: string, prefix: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs, rel);
      else if (e.isFile() && SCAN_EXT.test(e.name)) {
        const buf = await readFile(abs).catch(() => null);
        if (!buf || buf.length > SCAN_MAX_BYTES) continue;
        for (const m of buf.toString('utf8').matchAll(MEDIA_REF_RE)) {
          const list = usage.get(m[1]!) ?? [];
          if (!list.includes(rel)) list.push(rel);
          usage.set(m[1]!, list);
        }
      }
    }
  };
  await walk(repoDir, '');
  return usage;
}
