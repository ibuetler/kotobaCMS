/**
 * A small, forgiving HTML tokenizer for the translation pipeline. It keeps every
 * token's original text, so a page that is only partly changed is written back
 * byte for byte everywhere else.
 */

export interface Attr {
  /** Lower-case name. */
  name: string;
  /** Raw (still entity-encoded) value; null for a bare attribute. */
  value: string | null;
}

export type Token =
  | { t: 'text'; raw: string }
  | { t: 'comment'; raw: string }
  | { t: 'doctype'; raw: string }
  /** Content of script, style, textarea and title, kept as is. */
  | { t: 'rawtext'; raw: string }
  | { t: 'open'; name: string; attrs: Attr[]; selfClosing: boolean; raw: string }
  | { t: 'close'; name: string; raw: string };

export type OpenToken = Extract<Token, { t: 'open' }>;

export const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title']);
const ATTR_RE = /^\s*([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/;

/** Splits a document into tokens; anything it cannot read stays text. */
export function tokenize(html: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let text = '';
  const flush = () => {
    if (text) out.push({ t: 'text', raw: text });
    text = '';
  };
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      text += html.slice(i);
      break;
    }
    text += html.slice(i, lt);
    i = lt;
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      const stop = end < 0 ? html.length : end + 3;
      flush();
      out.push({ t: 'comment', raw: html.slice(i, stop) });
      i = stop;
      continue;
    }
    if (html[i + 1] === '!' || html[i + 1] === '?') {
      const end = html.indexOf('>', i);
      const stop = end < 0 ? html.length : end + 1;
      flush();
      out.push({ t: 'doctype', raw: html.slice(i, stop) });
      i = stop;
      continue;
    }
    const close = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(html.slice(i, i + 200));
    if (close) {
      flush();
      out.push({ t: 'close', name: close[1]!.toLowerCase(), raw: close[0] });
      i += close[0].length;
      continue;
    }
    const open = readOpenTag(html, i);
    if (!open) {
      text += '<';
      i += 1;
      continue;
    }
    flush();
    out.push(open.token);
    i = open.end;
    if (RAW_TEXT.has(open.token.name) && !open.token.selfClosing) {
      const re = new RegExp(`</${open.token.name}\\s*>`, 'i');
      const m = re.exec(html.slice(i));
      const stop = m ? i + m.index : html.length;
      if (stop > i) out.push({ t: 'rawtext', raw: html.slice(i, stop) });
      i = stop;
    }
  }
  flush();
  return out;
}

function readOpenTag(html: string, start: number): { token: OpenToken; end: number } | null {
  const m = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(start, start + 100));
  if (!m) return null;
  let i = start + m[0].length;
  const attrs: Attr[] = [];
  for (;;) {
    const rest = html.slice(i, i + 20_000);
    const end = /^\s*(\/?)>/.exec(rest);
    if (end) {
      i += end[0].length;
      return {
        token: {
          t: 'open',
          name: m[1]!.toLowerCase(),
          attrs,
          selfClosing: end[1] === '/',
          raw: html.slice(start, i),
        },
        end: i,
      };
    }
    const a = ATTR_RE.exec(rest);
    if (!a || a[0].length === 0) return null;
    attrs.push({ name: a[1]!.toLowerCase(), value: a[2] ?? a[3] ?? a[4] ?? null });
    i += a[0].length;
  }
}

export function serialize(tokens: Token[]): string {
  return tokens.map((t) => t.raw).join('');
}

export function attr(token: OpenToken, name: string): string | null {
  const a = token.attrs.find((x) => x.name === name);
  return a ? decodeEntities(a.value ?? '') : null;
}

export function hasAttr(token: OpenToken, name: string): boolean {
  return token.attrs.some((x) => x.name === name);
}

/** Rewrites a tag from its attributes (values are given decoded; null removes). */
export function setAttrs(token: OpenToken, changes: Record<string, string | null>): OpenToken {
  const attrs = token.attrs
    .filter((a) => !(a.name in changes) || changes[a.name] !== null)
    .map((a) =>
      a.name in changes ? { name: a.name, value: encodeAttr(changes[a.name]!) } : { ...a },
    );
  for (const [name, value] of Object.entries(changes)) {
    if (value !== null && !attrs.some((a) => a.name === name))
      attrs.push({ name, value: encodeAttr(value) });
  }
  const tag = { ...token, attrs };
  return { ...tag, raw: renderOpen(tag) };
}

export function renderOpen(token: Omit<OpenToken, 'raw' | 't'>): string {
  const parts = token.attrs.map((a) =>
    a.value === null
      ? a.name
      : a.value.includes('"')
        ? `${a.name}='${a.value}'`
        : `${a.name}="${a.value}"`,
  );
  return `<${token.name}${parts.length ? ` ${parts.join(' ')}` : ''}${token.selfClosing ? ' /' : ''}>`;
}

/** Index of the close token matching the open token at `start` (or `start` itself). */
export function elementEnd(tokens: Token[], start: number): number {
  const open = tokens[start];
  if (!open || open.t !== 'open' || open.selfClosing || VOID_ELEMENTS.has(open.name)) return start;
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const tk = tokens[i]!;
    if (tk.t === 'open' && tk.name === open.name && !tk.selfClosing) depth++;
    else if (tk.t === 'close' && tk.name === open.name) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

export function findOpen(tokens: Token[], name: string, from = 0): number {
  for (let i = from; i < tokens.length; i++) {
    const tk = tokens[i]!;
    if (tk.t === 'open' && tk.name === name) return i;
  }
  return -1;
}

export function findClose(tokens: Token[], name: string, from = 0): number {
  for (let i = from; i < tokens.length; i++) {
    const tk = tokens[i]!;
    if (tk.t === 'close' && tk.name === name) return i;
  }
  return -1;
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

export function encodeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function encodeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
