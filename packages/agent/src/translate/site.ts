import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isHiddenSegment } from '@kotoba/core';
import { SITE_LANGUAGES, languageName } from '@kotoba/shared';
import type { Activity } from '../tools.js';
import { TranslatorError, type Translator } from './deepl.js';
import {
  applyStructure,
  countCharacters,
  LANGUAGES_CSS,
  LANGUAGES_CSS_PATH,
  relocate,
  translateDocument,
} from './page.js';

const LANGUAGE_DIRS = new Set<string>(SITE_LANGUAGES.map((l) => l.code));
/** Folders that are never pages of the main language. */
const SHARED_DIRS = new Set(['assets', 'media']);

async function walk(root: string, dir = ''): Promise<{ path: string; size: number }[]> {
  const out: { path: string; size: number }[] = [];
  let entries;
  try {
    entries = await readdir(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (isHiddenSegment(e.name, rel.split('/').length - 1)) continue;
    if (e.isDirectory()) out.push(...(await walk(root, rel)));
    else if (e.isFile()) out.push({ path: rel, size: (await stat(path.join(root, rel))).size });
  }
  return out;
}

/** The pages of the main language: HTML files outside language and asset folders. */
export async function mainPages(root: string): Promise<string[]> {
  const files = await walk(root);
  return files
    .map((f) => f.path)
    .filter((p) => /\.html?$/i.test(p))
    .filter((p) => {
      const top = p.split('/')[0]!;
      return !(p.includes('/') && (LANGUAGE_DIRS.has(top) || SHARED_DIRS.has(top)));
    })
    .sort();
}

/** How many characters translating the site into one language sends (an estimate). */
export async function estimateTranslation(
  root: string,
): Promise<{ pages: number; characters: number }> {
  const pages = await mainPages(root);
  let characters = 0;
  for (const p of pages) {
    characters += await countCharacters(await readFile(path.join(root, p), 'utf8')).catch(() => 0);
  }
  return { pages: pages.length, characters };
}

export interface LanguageChange {
  root: string;
  main: string;
  added: string[];
  removed: string[];
  /** The further languages after the change. */
  extra: string[];
  /** Needed when languages are added. */
  translator: Translator | null;
  limits: { maxFileBytes: number; maxSiteBytes: number; maxFiles: number };
  signal: AbortSignal;
  onActivity: (a: Activity) => void;
}

export interface LanguageChangeResult {
  text: string;
  characters: number;
}

/**
 * Adds and removes language versions without the AI: removed folders are deleted,
 * added languages are translated page by page, and every page gets the current
 * language switcher and hreflang links.
 */
export async function changeLanguages(c: LanguageChange): Promise<LanguageChangeResult> {
  const { root, main } = c;
  let characters = 0;
  const report: string[] = [];

  for (const code of c.removed) {
    await rm(path.join(root, code), { recursive: true, force: true });
    c.onActivity({ tool: 'delete_file', path: `${code}/`, ok: true });
  }

  const pages = await mainPages(root);
  const pageSet = new Set(pages);
  const written = new Map<string, string>();
  const untranslated: string[] = [];

  if (c.added.length) {
    if (!c.translator) throw new Error('no translator configured');
    const translator = c.translator;
    for (const code of c.added) {
      for (const page of pages) {
        c.signal.throwIfAborted();
        const source = await readFile(path.join(root, page), 'utf8');
        let html: string;
        try {
          html = await translateDocument(
            source,
            async (texts, isHtml, context) => {
              const r = await translator.translate(texts, {
                source: main,
                target: code,
                html: isHtml,
                context,
                signal: c.signal,
              });
              characters += r.characters;
              return r.texts;
            },
            { source: main, target: code },
          );
          c.onActivity({ tool: 'translate_page', path: page, to: code, ok: true });
        } catch (err) {
          // The service itself failed (key, quota, outage): stop, nothing is saved.
          if (c.signal.aborted) throw err;
          if (err instanceof TranslatorError && err.kind !== 'too_large') throw err;
          html = source;
          untranslated.push(`${code}/${page}`);
          c.onActivity({
            tool: 'translate_page',
            path: page,
            to: code,
            ok: false,
            error: (err as Error).message,
          });
        }
        written.set(`${code}/${page}`, relocate(html, { page, lang: code, pages: pageSet }));
      }
    }
  }

  // Every page of every language gets the current switcher and hreflang links.
  const languages = [main, ...c.extra];
  for (const lang of languages) {
    for (const page of pages) {
      const file = lang === main ? page : `${lang}/${page}`;
      let html = written.get(file);
      if (html === undefined) {
        try {
          html = await readFile(path.join(root, file), 'utf8');
        } catch {
          continue; // a page that has no copy in this language yet
        }
      }
      written.set(file, applyStructure(html, { page, lang, main, extra: c.extra }));
    }
  }
  if (c.extra.length) {
    try {
      await stat(path.join(root, LANGUAGES_CSS_PATH));
    } catch {
      written.set(LANGUAGES_CSS_PATH, LANGUAGES_CSS);
    }
  }

  await checkLimits(root, written, c.limits);
  let changed = 0;
  for (const [file, html] of written) {
    const abs = path.join(root, file);
    let before: string | null = null;
    try {
      before = await readFile(abs, 'utf8');
    } catch {
      // new file
    }
    if (before === html) continue;
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, html);
    changed++;
  }
  if (changed) c.onActivity({ tool: 'update_languages', path: String(changed), ok: true });

  if (c.added.length) {
    const names = c.added.map(languageName).join(', ');
    report.push(
      `Translated ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} into ${names} with DeepL (${characters.toLocaleString('en')} characters).`,
    );
  }
  if (c.removed.length) {
    report.push(`Removed ${c.removed.map(languageName).join(', ')}.`);
  }
  report.push(
    c.extra.length
      ? 'Every page has a language switcher and links to its other language versions.'
      : 'The language switcher was removed.',
  );
  if (untranslated.length) {
    report.push(
      `These pages could not be translated and are copies of the ${languageName(main)} page for now: ${untranslated.join(', ')}. "Check translations" lets the AI complete them.`,
    );
  }
  return { text: report.join(' '), characters };
}

async function checkLimits(
  root: string,
  written: Map<string, string>,
  limits: LanguageChange['limits'],
) {
  const files = new Map((await walk(root)).map((f) => [f.path, f.size]));
  for (const [file, html] of written) {
    const size = Buffer.byteLength(html);
    if (size > limits.maxFileBytes) throw new Error(`${file} would be larger than allowed`);
    files.set(file, size);
  }
  if (files.size > limits.maxFiles)
    throw new Error(`the site would have more than ${limits.maxFiles} files`);
  const bytes = [...files.values()].reduce((s, n) => s + n, 0);
  if (bytes > limits.maxSiteBytes) throw new Error('the site would exceed its size limit');
}
