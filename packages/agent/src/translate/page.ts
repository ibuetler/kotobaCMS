import path from 'node:path';
import { languageInfo } from '@kotoba/shared';
import {
  attr,
  decodeEntities,
  elementEnd,
  encodeText,
  findClose,
  findOpen,
  hasAttr,
  renderOpen,
  serialize,
  setAttrs,
  tokenize,
  VOID_ELEMENTS,
  type OpenToken,
  type Token,
} from './html.js';
import { DEEPL_MAX_REQUEST_BYTES } from './deepl.js';

/** Translates texts; `html` texts are HTML fragments; `context` describes them. */
export type TranslateFn = (texts: string[], html: boolean, context?: string) => Promise<string[]>;

/** What an element is, for the context of its label. */
const ELEMENT_WORDS: Record<string, string> = {
  nav: 'a navigation menu',
  a: 'a link',
  button: 'a button',
  input: 'a form field',
  textarea: 'a form field',
  select: 'a selection field',
  form: 'a form',
  img: 'an image',
  section: 'a page section',
  header: 'the page header',
  footer: 'the page footer',
  aside: 'a sidebar',
  ul: 'a list',
  ol: 'a list',
};

/** "Main navigation" in each site language: one-word labels confuse translators. */
const MAIN_NAVIGATION: Record<string, string> = {
  en: 'Main navigation',
  de: 'Hauptnavigation',
  fr: 'Navigation principale',
  it: 'Navigazione principale',
  rm: 'Navigaziun principala',
  es: 'Navegación principal',
  pt: 'Navegação principal',
  nl: 'Hoofdnavigatie',
  pl: 'Nawigacja główna',
  sv: 'Huvudnavigering',
  ja: 'メインナビゲーション',
};
const MAIN_NAVIGATION_EN = new Set([
  'main',
  'main navigation',
  'main menu',
  'primary',
  'primary navigation',
  'site navigation',
  'navigation',
]);

/** A fixed name for the main navigation menu, or null. */
function navigationName(label: string, source: string, target: string): string | null {
  const known =
    source === 'en'
      ? MAIN_NAVIGATION_EN.has(label.trim().toLowerCase())
      : label.trim() === MAIN_NAVIGATION[source];
  return known ? (MAIN_NAVIGATION[target] ?? null) : null;
}

function describe(tag: string, name: string): string {
  if (name === 'alt') return 'Text alternative (alt text) of an image on a web page.';
  const what = ELEMENT_WORDS[tag] ?? `a <${tag}> element`;
  if (name === 'value') return `Caption of ${what} on a web page.`;
  if (name === 'placeholder') return `Placeholder text of ${what} on a web page.`;
  if (name === 'title') return `Tooltip of ${what} on a web page.`;
  return `Accessible name read by screen readers (${name}) of ${what} on a web page; translate it as the usual label for such an element.`;
}

/** Elements whose content is never sent for translation. */
const PROTECTED = new Set([
  'script',
  'style',
  'svg',
  'math',
  'pre',
  'code',
  'kbd',
  'samp',
  'textarea',
  'template',
  'iframe',
  'object',
  'video',
  'audio',
  'canvas',
]);
/** Attributes a visitor reads (or hears). */
const TEXT_ATTRS = ['alt', 'title', 'aria-label', 'aria-description', 'placeholder'];
const META_NAMES = new Set([
  'description',
  'og:title',
  'og:description',
  'og:image:alt',
  'og:site_name',
  'twitter:title',
  'twitter:description',
  'twitter:image:alt',
]);
const URL_ATTRS = ['href', 'src', 'poster', 'action', 'data', 'formaction'];
const MARK = 'data-kt';
const HOLDER_RE = /<kt-k i="(\d+)"\s*(?:\/>|>\s*<\/kt-k>)/g;

const hasLetters = (s: string) => /\p{L}/u.test(s);

/**
 * The characters a translation of the page sends (text without markup). DeepL bills
 * somewhat less, as it does not count all whitespace: an upper bound.
 */
export async function countCharacters(html: string): Promise<number> {
  let n = 0;
  await translateDocument(html, async (texts, isHtml) => {
    for (const t of texts) n += decodeEntities(isHtml ? t.replace(/<[^>]*>/g, '') : t).length;
    return texts;
  });
  return n;
}

function metaName(tk: OpenToken): string {
  return (attr(tk, 'name') ?? attr(tk, 'property') ?? '').toLowerCase();
}

function isNoTranslate(tk: OpenToken): boolean {
  return (
    attr(tk, 'translate')?.toLowerCase() === 'no' ||
    (attr(tk, 'class') ?? '').split(/\s+/).includes('notranslate')
  );
}

/**
 * Translates one page: the body as HTML (code, scripts and embeds stay out of it),
 * the title, meta descriptions and readable attributes as separate texts.
 * Returns the translated document; links and structure are not touched here.
 */
export async function translateDocument(
  html: string,
  translate: TranslateFn,
  langs?: { source: string; target: string },
): Promise<string> {
  const tokens = tokenize(html);
  const texts: { text: string; kind: string; apply: (s: string) => void }[] = [];
  const PAGE_KIND = 'Title or description of a web page.';

  // Head: title and meta descriptions.
  const bodyOpen = findOpen(tokens, 'body');
  const headEnd = bodyOpen >= 0 ? bodyOpen : Math.max(findClose(tokens, 'head'), -1);
  for (let i = 0; i < headEnd; i++) {
    const tk = tokens[i]!;
    if (tk.t === 'rawtext' && tokens[i - 1]?.t === 'open') {
      const prev = tokens[i - 1] as OpenToken;
      if (prev.name === 'title' && hasLetters(tk.raw)) {
        const idx = i;
        texts.push({
          text: decodeEntities(tk.raw.trim()),
          kind: PAGE_KIND,
          apply: (s) => (tokens[idx] = { t: 'rawtext', raw: encodeText(s) }),
        });
      }
    }
    if (tk.t === 'open' && tk.name === 'meta' && META_NAMES.has(metaName(tk))) {
      const content = attr(tk, 'content');
      if (content && hasLetters(content)) {
        const idx = i;
        texts.push({
          text: content,
          kind: PAGE_KIND,
          apply: (s) => (tokens[idx] = setAttrs(tokens[idx] as OpenToken, { content: s })),
        });
      }
    }
  }

  // Body: one HTML text, with protected parts swapped for empty placeholders.
  const start = bodyOpen >= 0 ? bodyOpen + 1 : headEnd + 1;
  const bodyClose = findClose(tokens, 'body', start);
  const end = bodyClose >= 0 ? bodyClose : tokens.length;
  const held: string[] = [];
  const marked: { attrs: Record<string, string> }[] = [];
  const pieces: { html: string; depth: number }[] = [];
  let depth = 0;
  for (let i = start; i < end; i++) {
    const tk = tokens[i]!;
    if (tk.t === 'open' && (PROTECTED.has(tk.name) || isNoTranslate(tk))) {
      const stop = Math.min(elementEnd(tokens, i), end - 1);
      held.push(serialize(tokens.slice(i, stop + 1)));
      pieces.push({ html: `<kt-k i="${held.length - 1}"></kt-k>`, depth });
      i = stop;
      continue;
    }
    if (tk.t === 'comment' || tk.t === 'doctype' || tk.t === 'rawtext') {
      held.push(tk.raw);
      pieces.push({ html: `<kt-k i="${held.length - 1}"></kt-k>`, depth });
      continue;
    }
    if (tk.t === 'open') {
      const readable = TEXT_ATTRS.filter((name) => hasLetters(attr(tk, name) ?? ''));
      const button =
        tk.name === 'input' &&
        ['submit', 'button', 'reset'].includes((attr(tk, 'type') ?? '').toLowerCase()) &&
        hasLetters(attr(tk, 'value') ?? '');
      if (button) readable.push('value');
      let raw = tk.raw;
      if (readable.length) {
        const n = marked.length;
        marked.push({ attrs: {} });
        for (const name of readable) {
          const fixed =
            tk.name === 'nav' && name === 'aria-label' && langs
              ? navigationName(attr(tk, name)!, langs.source, langs.target)
              : null;
          if (fixed) {
            marked[n]!.attrs[name] = fixed;
            continue;
          }
          texts.push({
            text: attr(tk, name)!,
            kind: describe(tk.name, name),
            apply: (s) => (marked[n]!.attrs[name] = s),
          });
        }
        raw = renderOpen({ ...tk, attrs: [...tk.attrs, { name: MARK, value: String(n) }] });
      }
      pieces.push({ html: raw, depth });
      if (!tk.selfClosing && !VOID_ELEMENTS.has(tk.name)) depth++;
      continue;
    }
    if (tk.t === 'close') depth = Math.max(0, depth - 1);
    pieces.push({ html: tk.raw, depth });
  }

  // Send the body in chunks that end between top-level elements.
  const chunks: string[] = [];
  let chunk = '';
  for (const p of pieces) {
    if (
      chunk &&
      p.depth === 0 &&
      Buffer.byteLength(chunk) + Buffer.byteLength(p.html) > DEEPL_MAX_REQUEST_BYTES
    ) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += p.html;
  }
  if (chunk) chunks.push(chunk);

  const sendable = chunks.map((c, i) => ({ i, c })).filter(({ c }) => hasLetters(stripTags(c)));
  const translatedChunks = [...chunks];
  if (sendable.length) {
    const result = await translate(
      sendable.map((s) => s.c),
      true,
    );
    sendable.forEach((s, k) => (translatedChunks[s.i] = result[k] ?? s.c));
  }
  if (texts.length) {
    // Short texts get context: what they are, and what the page is about.
    const about = stripTags(chunks.join(' ').replace(HOLDER_RE, ' '))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1500);
    const kinds = [...new Set(texts.map((x) => x.kind))];
    for (const kind of kinds) {
      const group = texts.filter((x) => x.kind === kind);
      const result = await translate(
        group.map((x) => x.text),
        false,
        about ? `${kind} The page reads: ${about}` : kind,
      );
      group.forEach((x, k) => x.apply(result[k] ?? x.text));
    }
  }

  // Put the protected parts back; every one must come back exactly once.
  const seen = new Set<number>();
  let body = translatedChunks.join('').replace(HOLDER_RE, (_m, n: string) => {
    const i = Number(n);
    seen.add(i);
    return held[i] ?? '';
  });
  if (seen.size !== held.length) throw new Error('the translation lost parts of the page');

  // Readable attributes, found again by their marker.
  const bodyTokens = tokenize(body).map((tk) => {
    if (tk.t !== 'open' || !hasAttr(tk, MARK)) return tk;
    const n = Number(attr(tk, MARK));
    return setAttrs(tk, { ...(marked[n]?.attrs ?? {}), [MARK]: null });
  });
  body = serialize(bodyTokens);

  return serialize(tokens.slice(0, start)) + body + serialize(tokens.slice(end));
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, ' '));
}

export interface LinkContext {
  /** The page's path in the main language (`blog/post.html`). */
  page: string;
  /** The folder of the language version (`de`). */
  lang: string;
  /** All pages of the main language. */
  pages: Set<string>;
}

/** Resolves a site path to one of the pages, or null. */
function pageOf(target: string, dirLike: boolean, pages: Set<string>): string | null {
  const p = target.replace(/^\.\/?/, '').replace(/\/+$/, '');
  const candidates =
    p === '' || p === '.'
      ? ['index.html']
      : dirLike
        ? [`${p}/index.html`]
        : [p, `${p}.html`, `${p}/index.html`];
  return candidates.find((c) => pages.has(c)) ?? null;
}

/**
 * A URL as seen from the copy of the page in the language folder: links to pages
 * stay inside the language, everything else (assets, images, files) points back
 * to the shared original.
 */
export function rewriteUrl(url: string, ctx: LinkContext, origin?: string): string {
  const u = url.trim();
  if (!u || u.startsWith('#') || u.startsWith('{{')) return url;
  if (origin && u.startsWith(origin + '/')) {
    const rest = u.slice(origin.length);
    const local = rewriteUrl(rest, ctx);
    return local === rest ? url : origin + local;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//')) return url;
  const cut = u.search(/[?#]/);
  const pathPart = cut < 0 ? u : u.slice(0, cut);
  const suffix = cut < 0 ? '' : u.slice(cut);
  const dirLike = pathPart.endsWith('/') || pathPart === '';
  if (u.startsWith('/')) {
    return pageOf(pathPart.slice(1), dirLike, ctx.pages) ? `/${ctx.lang}${pathPart}${suffix}` : url;
  }
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(ctx.page), pathPart));
  if (resolved.startsWith('..')) return url;
  if (pageOf(resolved, dirLike || pathPart === '.', ctx.pages)) return url;
  return `../${u}`;
}

function rewriteCss(css: string, ctx: LinkContext): string {
  return css
    .replace(
      /url\(\s*(['"]?)([^'")]+)\1\s*\)/g,
      (_m, q: string, u: string) => `url(${q}${rewriteUrl(u, ctx)}${q})`,
    )
    .replace(
      /@import\s+(['"])([^'"]+)\1/g,
      (_m, q: string, u: string) => `@import ${q}${rewriteUrl(u, ctx)}${q}`,
    );
}

/** Makes a translated copy work inside its language folder (links, `lang`, canonical). */
export function relocate(html: string, ctx: LinkContext): string {
  const tokens = tokenize(html);
  let origin: string | undefined;
  for (const tk of tokens) {
    if (tk.t !== 'open') continue;
    const isCanonical =
      (tk.name === 'link' && (attr(tk, 'rel') ?? '').toLowerCase() === 'canonical') ||
      (tk.name === 'meta' && metaName(tk) === 'og:url');
    if (isCanonical) {
      const value = attr(tk, tk.name === 'link' ? 'href' : 'content') ?? '';
      const m = /^(https?:\/\/[^/]+)\//.exec(value);
      if (m) origin = m[1];
    }
  }
  const out = tokens.map((tk, i): Token => {
    if (tk.t === 'rawtext' && tokens[i - 1]?.t === 'open') {
      const prev = tokens[i - 1] as OpenToken;
      if (prev.name === 'style') return { t: 'rawtext', raw: rewriteCss(tk.raw, ctx) };
      return tk;
    }
    if (tk.t !== 'open') return tk;
    const changes: Record<string, string> = {};
    if (tk.name === 'html') changes.lang = ctx.lang;
    for (const name of URL_ATTRS) {
      const v = attr(tk, name);
      if (v === null) continue;
      const next = rewriteUrl(v, ctx, origin);
      if (next !== v) changes[name] = next;
    }
    for (const name of ['srcset', 'imagesrcset']) {
      const v = attr(tk, name);
      if (v === null) continue;
      const next = v
        .split(',')
        .map((part) => {
          const m = /^(\s*)(\S+)(.*)$/s.exec(part);
          return m ? `${m[1]}${rewriteUrl(m[2]!, ctx)}${m[3]}` : part;
        })
        .join(',');
      if (next !== v) changes[name] = next;
    }
    const style = attr(tk, 'style');
    if (style && style.includes('url(')) {
      const next = rewriteCss(style, ctx);
      if (next !== style) changes.style = next;
    }
    if (tk.name === 'meta' && metaName(tk) === 'og:url') {
      const v = attr(tk, 'content') ?? '';
      const next = rewriteUrl(v, ctx, origin);
      if (next !== v) changes.content = next;
    }
    return Object.keys(changes).length ? setAttrs(tk, changes) : tk;
  });
  return serialize(out);
}

/** The words for "Language" in each site language (the switcher's accessible name). */
const LANGUAGE_WORD: Record<string, string> = {
  en: 'Language',
  de: 'Sprache',
  fr: 'Langue',
  it: 'Lingua',
  rm: 'Lingua',
  es: 'Idioma',
  pt: 'Idioma',
  nl: 'Taal',
  pl: 'Język',
  sv: 'Språk',
  ja: '言語',
};

export const LANGUAGES_CSS_PATH = 'assets/languages.css';
export const LANGUAGES_CSS = `/* Language switcher, kept by kotobaCMS: change the look here. */
.kotoba-languages ul {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.875rem;
}
.kotoba-languages a {
  display: inline-block;
  padding: 0.125rem 0.375rem;
  border-radius: 0.25rem;
  color: inherit;
  text-decoration: none;
  opacity: 0.75;
}
.kotoba-languages a:hover,
.kotoba-languages a:focus-visible {
  opacity: 1;
  text-decoration: underline;
}
.kotoba-languages a[aria-current] {
  opacity: 1;
  font-weight: 600;
  outline: 1px solid currentColor;
}
`;

export interface StructureContext {
  /** The page's path in the main language. */
  page: string;
  /** The language of this copy. */
  lang: string;
  main: string;
  /** Further languages; empty removes the switcher and hreflang links. */
  extra: string[];
}

const fileOf = (page: string, lang: string, main: string) =>
  lang === main ? page : `${lang}/${page}`;

/**
 * Writes the language switcher, the hreflang links and the switcher's stylesheet
 * link into a page, replacing earlier ones (also a switcher the AI built before).
 */
export function applyStructure(html: string, ctx: StructureContext): string {
  let tokens = tokenize(html);
  const self = fileOf(ctx.page, ctx.lang, ctx.main);
  const from = path.posix.dirname(self);
  const rel = (target: string) => path.posix.relative(from, target) || path.posix.basename(target);

  // Remove what an earlier run (or the AI) wrote.
  const drop = new Set<number>();
  tokens.forEach((tk, i) => {
    if (tk.t !== 'open') return;
    const isAlternate =
      tk.name === 'link' &&
      hasAttr(tk, 'hreflang') &&
      (attr(tk, 'rel') ?? '').toLowerCase().split(/\s+/).includes('alternate');
    const ours = attr(tk, 'data-kotoba') === 'languages';
    if (isAlternate || (ours && tk.name === 'link')) {
      drop.add(i);
      if (tokens[i - 1]?.t === 'text' && !/\S/.test(tokens[i - 1]!.raw)) drop.add(i - 1);
    } else if (ours) {
      for (let k = i; k <= elementEnd(tokens, i); k++) drop.add(k);
    }
  });
  tokens = tokens.filter((_, i) => !drop.has(i));
  let at = -1;
  const legacy = legacySwitcher(tokens);
  if (legacy) {
    tokens.splice(legacy.start, legacy.end - legacy.start + 1);
    at = legacy.start;
  }

  // `<html lang>`.
  const htmlIdx = findOpen(tokens, 'html');
  if (htmlIdx >= 0 && attr(tokens[htmlIdx] as OpenToken, 'lang') !== ctx.lang)
    tokens[htmlIdx] = setAttrs(tokens[htmlIdx] as OpenToken, { lang: ctx.lang });

  if (!ctx.extra.length) return serialize(tokens);
  const all = [ctx.main, ...ctx.extra];

  // The switcher: where the old one was, else at the end of the page header.
  const word = LANGUAGE_WORD[ctx.lang] ?? 'Language';
  const items = all
    .map((code) => {
      const info = languageInfo(code);
      const current = code === ctx.lang ? ' aria-current="true"' : '';
      return `<li><a href="${rel(fileOf(ctx.page, code, ctx.main))}" lang="${code}" hreflang="${code}" title="${info?.name ?? code}"${current}>${code.toUpperCase()}</a></li>`;
    })
    .join('');
  const nav: Token = {
    t: 'text',
    raw: `<nav class="kotoba-languages" data-kotoba="languages" aria-label="${word}"><ul>${items}</ul></nav>`,
  };
  if (at < 0) {
    const bodyIdx = findOpen(tokens, 'body');
    const header = findOpen(tokens, 'header', Math.max(bodyIdx, 0));
    if (header >= 0) at = headerSlot(tokens, header);
    else if (bodyIdx >= 0) at = bodyIdx + 1;
    else at = tokens.length;
  }
  tokens.splice(at, 0, nav);

  // hreflang links and the stylesheet, at the end of the head.
  const head = [
    ...all.map(
      (code) =>
        `<link rel="alternate" hreflang="${code}" href="${rel(fileOf(ctx.page, code, ctx.main))}">`,
    ),
    `<link rel="alternate" hreflang="x-default" href="${rel(ctx.page)}">`,
    `<link rel="stylesheet" href="${rel(LANGUAGES_CSS_PATH)}" data-kotoba="languages">`,
  ]
    .map((l) => `\n    ${l}`)
    .join('');
  const headClose = findClose(tokens, 'head');
  const headAt = headClose >= 0 ? headClose : Math.max(findOpen(tokens, 'body'), 0);
  const before = tokens[headAt - 1];
  const indentEnd = before?.t === 'text' && !/\S/.test(before.raw) ? headAt - 1 : headAt;
  tokens.splice(indentEnd, 0, { t: 'text', raw: head });
  return serialize(tokens);
}

/** The end of the page header, or of its single wrapper (`<header><div class="container">`). */
function headerSlot(tokens: Token[], header: number): number {
  const end = elementEnd(tokens, header);
  const children: number[] = [];
  for (let i = header + 1; i < end; i++) {
    const tk = tokens[i]!;
    if (tk.t === 'open') {
      children.push(i);
      i = elementEnd(tokens, i);
    } else if (tk.t === 'text' && /\S/.test(tk.raw)) return end;
  }
  const only = children.length === 1 ? (tokens[children[0]!] as OpenToken) : null;
  return only && only.name === 'div' ? elementEnd(tokens, children[0]!) : end;
}

/**
 * A language switcher written by the AI before: the smallest element around all
 * links with `hreflang` that holds no other links.
 */
function legacySwitcher(tokens: Token[]): { start: number; end: number } | null {
  const stack: number[] = [];
  const chains: number[][] = [];
  let otherLinks: number[][] = [];
  const bodyIdx = findOpen(tokens, 'body');
  for (let i = Math.max(bodyIdx, 0); i < tokens.length; i++) {
    const tk = tokens[i]!;
    if (tk.t === 'open') {
      if (tk.name === 'a') {
        if (hasAttr(tk, 'hreflang')) chains.push([...stack]);
        else otherLinks.push([...stack, i]);
      }
      if (!tk.selfClosing && !VOID_ELEMENTS.has(tk.name)) stack.push(i);
    } else if (tk.t === 'close') {
      const k = stack.map((s) => (tokens[s] as OpenToken).name).lastIndexOf(tk.name);
      if (k >= 0) stack.length = k;
    }
  }
  if (!chains.length) return null;
  let common = chains[0]!;
  for (const c of chains.slice(1)) {
    let n = 0;
    while (n < common.length && n < c.length && common[n] === c[n]) n++;
    common = common.slice(0, n);
  }
  const allowed = new Set(['nav', 'ul', 'ol', 'div', 'p', 'span', 'menu', 'li', 'details']);
  for (let k = common.length - 1; k >= 0; k--) {
    const idx = common[k]!;
    const tk = tokens[idx] as OpenToken;
    if (!allowed.has(tk.name)) return null;
    const end = elementEnd(tokens, idx);
    otherLinks = otherLinks.filter((chain) => chain.includes(idx));
    if (otherLinks.length) return null;
    // Prefer the list's wrapper (a nav or div around just the list).
    const parentIdx = common[k - 1];
    if (parentIdx !== undefined) {
      const parent = tokens[parentIdx] as OpenToken;
      const pEnd = elementEnd(tokens, parentIdx);
      const onlyChild = tokens
        .slice(parentIdx + 1, pEnd)
        .every((t, j) => parentIdx + 1 + j >= idx || (t.t === 'text' && !/\S/.test(t.raw)));
      const after = tokens.slice(end + 1, pEnd).every((t) => t.t === 'text' && !/\S/.test(t.raw));
      if (onlyChild && after && ['nav', 'div', 'li'].includes(parent.name)) {
        if (parent.name === 'li') return { start: idx, end };
        return { start: parentIdx, end: pEnd };
      }
    }
    return { start: idx, end };
  }
  return null;
}
