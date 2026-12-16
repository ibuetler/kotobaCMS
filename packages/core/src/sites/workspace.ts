import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { themeCss, type Palette } from '@kotoba/shared';

const TEXT_EXT = new Set([
  '.html',
  '.htm',
  '.xml',
  '.txt',
  '.css',
  '.js',
  '.json',
  '.svg',
  '.webmanifest',
]);

export function siteRoot(dataDir: string, siteId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(siteId)) throw new Error('invalid site id');
  return path.join(dataDir, 'sites', siteId);
}

/** The draft working tree (git repository) of a site. */
export function siteRepoDir(dataDir: string, siteId: string): string {
  return path.join(siteRoot(dataDir, siteId), 'repo');
}

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** Replaces `{{key}}` placeholders with HTML/XML-escaped values; unknown keys stay. */
export function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([\w.]+)\}\}/g, (m, key: string) =>
    key in vars ? escapeHtml(vars[key]!) : m,
  );
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

/**
 * Builds a site's starter files: the template's sources copied in order (built in:
 * `_base/` then the profile's `files/`), placeholders rendered, and
 * `assets/theme.css` generated from the palette. Without `vars` the placeholders
 * stay, for the workspace a superadmin edits the template in.
 */
export async function materializeProfile(opts: {
  sources: string[];
  dest: string;
  vars: Record<string, string> | null;
  palette: Palette;
}): Promise<void> {
  await mkdir(opts.dest, { recursive: true });
  for (const source of opts.sources) await cp(source, opts.dest, { recursive: true });
  for (const file of opts.vars ? await walk(opts.dest) : []) {
    if (!TEXT_EXT.has(path.extname(file))) continue;
    const text = await readFile(file, 'utf8');
    const rendered = renderTemplate(text, opts.vars!);
    if (rendered !== text) await writeFile(file, rendered);
  }
  await mkdir(path.join(opts.dest, 'assets'), { recursive: true });
  await writeFile(path.join(opts.dest, 'assets', 'theme.css'), themeCss(opts.palette));
}

export async function removeSiteFiles(dataDir: string, siteId: string): Promise<void> {
  await rm(siteRoot(dataDir, siteId), { recursive: true, force: true });
}
