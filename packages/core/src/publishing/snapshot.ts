import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { git } from '../sites/git.js';

const run = promisify(execFile);

const SITE_ID_RE = /^[0-9a-f-]{36}$/;

/** `published/<siteId>/`: immutable publish snapshots plus the `current` link (§6.4). */
export function publishedRoot(dataDir: string, siteId: string): string {
  if (!SITE_ID_RE.test(siteId)) throw new Error('invalid site id');
  return path.join(dataDir, 'published', siteId);
}

export function snapshotDir(dataDir: string, siteId: string, n: number): string {
  if (!Number.isInteger(n) || n < 1) throw new Error('invalid publish number');
  return path.join(publishedRoot(dataDir, siteId), String(n));
}

/** The live tree of a site: a symlink to the active snapshot. */
export function currentDir(dataDir: string, siteId: string): string {
  return path.join(publishedRoot(dataDir, siteId), 'current');
}

/** `thumbnails/<siteId>.webp` (LAND-6). */
export function thumbnailPath(dataDir: string, siteId: string): string {
  if (!SITE_ID_RE.test(siteId)) throw new Error('invalid site id');
  return path.join(dataDir, 'thumbnails', `${siteId}.webp`);
}

/**
 * Removes everything that is not a regular file or directory (symlinks above all),
 * so a snapshot can never point outside itself. Returns the regular files.
 */
async function sanitizeTree(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sanitizeTree(p)));
    else if (entry.isFile()) files.push(p);
    else await rm(p, { force: true });
  }
  return files;
}

/**
 * Exports `commit` of the site repository into `dest` (which must not exist),
 * via `git archive` so uncommitted work of a running AI session is never included.
 * Returns the exported files.
 */
export async function exportCommit(repoDir: string, commit: string, dest: string) {
  await mkdir(dest, { recursive: true });
  const tarFile = `${dest}.tar`;
  try {
    await git(repoDir, ['archive', '--format=tar', '-o', tarFile, commit]);
    await run('tar', ['-x', '-f', tarFile, '-C', dest, '--no-same-owner', '--no-same-permissions']);
  } finally {
    await rm(tarFile, { force: true });
  }
  return sanitizeTree(dest);
}

/** Points `current` at snapshot `n` atomically (temporary link + rename). */
export async function switchCurrent(dataDir: string, siteId: string, n: number): Promise<void> {
  snapshotDir(dataDir, siteId, n); // validates n
  const link = currentDir(dataDir, siteId);
  const tmp = `${link}.${process.pid}.${Date.now()}`;
  await symlink(String(n), tmp);
  try {
    await rename(tmp, link);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** The snapshot `current` points at, or null. */
export async function currentSnapshot(dataDir: string, siteId: string): Promise<number | null> {
  try {
    const info = await lstat(currentDir(dataDir, siteId));
    if (!info.isSymbolicLink()) return null;
    const n = Number(await readlink(currentDir(dataDir, siteId)));
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export async function removeSnapshot(dataDir: string, siteId: string, n: number): Promise<void> {
  await rm(snapshotDir(dataDir, siteId, n), { recursive: true, force: true });
}

// ---- Visible text for the publish-time banned-word scan (MOD-2) ---------------

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const ATTR_RE = (name: string) =>
  new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');

function attr(tag: string, name: string): string | null {
  const m = ATTR_RE(name).exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : null;
}

/**
 * Text a visitor can read in an HTML document: visible text, title, meta
 * description/keywords/og:* content, and alt/title/aria-label/placeholder attributes.
 */
export function visibleText(html: string): string {
  const parts: string[] = [];
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  for (const m of cleaned.matchAll(/<([a-z][a-z0-9-]*)\b[^>]*>/gi)) {
    const tag = m[0];
    if (/^<meta\b/i.test(tag)) {
      const key = (attr(tag, 'name') ?? attr(tag, 'property') ?? '').toLowerCase();
      if (
        key === 'description' ||
        key === 'keywords' ||
        key.startsWith('og:') ||
        key.startsWith('twitter:')
      ) {
        const content = attr(tag, 'content');
        if (content) parts.push(content);
      }
      continue;
    }
    for (const name of ['alt', 'title', 'aria-label', 'placeholder', 'value']) {
      const v = attr(tag, name);
      if (v) parts.push(v);
    }
  }
  parts.push(cleaned.replace(/<[^>]*>/g, ' '));
  return decodeEntities(parts.join(' \n ')).replace(/\s+/g, ' ').trim();
}

const TEXT_FILES = /\.(html?|xml|txt|svg|json|webmanifest)$/i;

/** All readable text of a snapshot, HTML through visibleText, other text files as-is. */
export async function snapshotText(files: string[], maxBytes = 20 * 1024 * 1024): Promise<string> {
  const out: string[] = [];
  let total = 0;
  for (const file of files) {
    if (!TEXT_FILES.test(file)) continue;
    const raw = await readFile(file, 'utf8');
    total += raw.length;
    if (total > maxBytes) break;
    out.push(/\.html?$/i.test(file) || /\.svg$/i.test(file) ? visibleText(raw) : raw);
  }
  return out.join('\n');
}
