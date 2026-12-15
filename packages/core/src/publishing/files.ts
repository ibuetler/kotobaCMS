import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
};

export const contentTypeFor = (file: string) =>
  CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

/**
 * The one dot folder a site may contain, and only at its root (RFC 8615):
 * `/.well-known/security.txt` and friends. Every other dot path stays hidden.
 */
export const WELL_KNOWN_DIR = '.well-known';

/** Whether segment `seg` at position `index` is hidden (a dot name other than root `.well-known`). */
export const isHiddenSegment = (seg: string, index: number) =>
  seg.startsWith('.') && !(index === 0 && seg === WELL_KNOWN_DIR);

/**
 * Splits a URL path below a site root into safe segments, or null when it could
 * escape the root or touch hidden files (`.git`, `.env`, …). Accepts the raw
 * (still percent-encoded) path.
 */
export function safeSegments(rawPath: string): string[] | null {
  const segments: string[] = [];
  for (const raw of rawPath.split('/')) {
    if (raw === '') continue;
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (isHiddenSegment(seg, segments.length) || /[\\/\0]/.test(seg) || seg.length > 255)
      return null;
    segments.push(seg);
  }
  return segments.length > 32 ? null : segments;
}

export interface ResolvedFile {
  file: string;
  size: number;
}

/**
 * Finds the file for `segments` inside `root`: exact file, directory index,
 * or `<path>.html` for extension-less paths. Symlinks leaving the root are ignored.
 */
export async function resolveFile(root: string, segments: string[]): Promise<ResolvedFile | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return null;
  }
  const base = path.join(realRoot, ...segments);
  const candidates = [base, path.join(base, 'index.html')];
  if (segments.length && !path.extname(base)) candidates.push(`${base}.html`);
  for (const candidate of candidates) {
    try {
      const real = await realpath(candidate);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) continue;
      const info = await stat(real);
      if (info.isFile()) return { file: real, size: info.size };
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export async function readFileLimited(file: string, max: number): Promise<Buffer | null> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size > max) return null;
    const buf = Buffer.alloc(size);
    await handle.read(buf, 0, size, 0);
    return buf;
  } finally {
    await handle.close();
  }
}
