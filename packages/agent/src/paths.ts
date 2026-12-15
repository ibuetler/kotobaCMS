import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isHiddenSegment, WELL_KNOWN_DIR } from '@kotoba/core';

/** File types an AI-written site may contain (REQUIREMENT.md AI-4). */
export const ALLOWED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.json',
  '.txt',
  '.xml',
  '.svg',
  '.webmanifest',
  '.ico',
  '.woff',
  '.woff2',
]);

/** Text types the agent may read and write as UTF-8. */
export const TEXT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.json',
  '.txt',
  '.xml',
  '.svg',
  '.webmanifest',
]);

export class PathError extends Error {
  override name = 'PathError';
}

const MAX_PATH = 200;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Validates a model-supplied site path and returns it normalized ("a/b.html").
 * Rejects absolute paths, `..`, hidden or system segments (`.git`, `.kotoba`;
 * only a root `.well-known` folder is allowed),
 * backslashes and unusual characters. `''` means the site root (for listing).
 */
export function normalizeSitePath(input: unknown, opts: { allowRoot?: boolean } = {}): string {
  if (typeof input !== 'string') throw new PathError('path must be a string');
  let p = input.trim();
  if (p.length > MAX_PATH) throw new PathError('path is too long');
  if (p.includes('\\') || p.includes('\0')) throw new PathError('invalid characters in path');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p))
    throw new PathError('absolute paths are not allowed; use paths relative to the site root');
  p = p.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (p === '' || p === '.') {
    if (opts.allowRoot) return '';
    throw new PathError('a file path is required');
  }
  const segments = p.split('/');
  for (const [i, seg] of segments.entries()) {
    if (seg === '') throw new PathError('empty path segment');
    if (seg === '..' || seg === '.') throw new PathError('".." and "." are not allowed in paths');
    if (isHiddenSegment(seg, i))
      throw new PathError(
        `hidden and system paths are not allowed (only a root "${WELL_KNOWN_DIR}" folder)`,
      );
    if (seg !== WELL_KNOWN_DIR && !SEGMENT_RE.test(seg))
      throw new PathError(`invalid file name "${seg}": use letters, digits, ".", "_" and "-"`);
  }
  if (segments.length > 12) throw new PathError('path is nested too deeply');
  return segments.join('/');
}

export function checkExtension(p: string): void {
  const ext = path.extname(p).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext))
    throw new PathError(
      `file type "${ext || '(none)'}" is not allowed; allowed: ${[...ALLOWED_EXTENSIONS].join(' ')}`,
    );
}

export const isTextPath = (p: string) => TEXT_EXTENSIONS.has(path.extname(p).toLowerCase());

/**
 * Resolves a normalized site path inside `root`. No existing component may be a
 * symlink, and the result must stay inside the real root.
 */
export async function resolveInRoot(root: string, sitePath: string): Promise<string> {
  const realRoot = await realpath(root);
  const target = path.join(realRoot, ...(sitePath ? sitePath.split('/') : []));
  const rel = path.relative(realRoot, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new PathError('path escapes the site');
  let cur = realRoot;
  for (const seg of rel ? rel.split(path.sep) : []) {
    cur = path.join(cur, seg);
    try {
      const info = await lstat(cur);
      if (info.isSymbolicLink()) throw new PathError('symbolic links are not allowed');
    } catch (err) {
      if (err instanceof PathError) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break; // rest does not exist yet
      throw err;
    }
  }
  return target;
}
