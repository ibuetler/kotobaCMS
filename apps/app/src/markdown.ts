import { esc } from './html.js';

/**
 * A deliberately small Markdown subset for operator-maintained pages (legal texts,
 * LAND-5): `#`–`###` headings, paragraphs, `-`/`*` lists, `**bold**`, `*italic*`,
 * and links to https:, mailto: or site-relative URLs. Everything is escaped first,
 * so no raw HTML can get through.
 */
export function renderMarkdown(source: string): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      // A line ending in a backslash keeps its line break (addresses in the imprint).
      const html = paragraph
        .map((l, i) => {
          const hard = l.endsWith('\\') && i < paragraph.length - 1;
          return inline(hard ? l.slice(0, -1).trimEnd() : l) + (hard ? '<br>' : ' ');
        })
        .join('')
        .trimEnd();
      out.push(`<p>${html}</p>`);
    }
    paragraph = [];
  };
  const flushList = () => {
    if (list.length) out.push(`<ul>${list.map((i) => `<li>${inline(i)}</li>`).join('')}</ul>`);
    list = [];
  };

  for (const raw of source.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const item = /^\s*[-*]\s+(.+)$/.exec(line);
    if (!line.trim()) {
      flushParagraph();
      flushList();
    } else if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1]!.length;
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
    } else if (item) {
      flushParagraph();
      list.push(item[1]!);
    } else if (list.length && /^\s{2,}\S/.test(raw)) {
      list[list.length - 1] += ` ${line.trim()}`;
    } else {
      flushList();
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  flushList();
  return out.join('\n');
}

const SAFE_URL = /^(https:\/\/|mailto:|\/(?!\/))/i;

function inline(text: string): string {
  // Links first, on the raw text, so their parts are escaped individually.
  const parts: string[] = [];
  let last = 0;
  for (const m of text.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
    parts.push(emphasis(esc(text.slice(last, m.index))));
    const label = emphasis(esc(m[1]!));
    const url = m[2]!;
    parts.push(
      SAFE_URL.test(url)
        ? `<a href="${esc(url)}"${url.startsWith('https:') ? ' rel="noopener"' : ''}>${label}</a>`
        : label,
    );
    last = m.index + m[0].length;
  }
  parts.push(emphasis(esc(text.slice(last))));
  return parts.join('');
}

function emphasis(escaped: string): string {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
}
