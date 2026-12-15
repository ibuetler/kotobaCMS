import { t, type MessageKey } from '@kotoba/shared';
import { PLATFORM_CSS_URL, THEME_JS_URL } from './routes/assets.js';

const entities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for HTML element and attribute contexts. */
export function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => entities[c]!);
}

/** Marker for already-escaped HTML fragments. */
export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

/** Tagged template that escapes interpolations unless they are Html (or arrays of Html). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0]!;
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1]!;
  });
  return new Html(out);
}

function render(v: unknown): string {
  if (v instanceof Html) return v.value;
  if (Array.isArray(v)) return v.map(render).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}

export const tx = (key: MessageKey, params?: Record<string, string | number>) => t(key, params);

export function page(opts: { title: string; body: Html; lang?: string }): string {
  return html`<!doctype html>
    <html lang="${opts.lang ?? 'en'}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${opts.title}</title>
        <script src="${THEME_JS_URL}"></script>
        <link rel="stylesheet" href="${PLATFORM_CSS_URL}" />
      </head>
      <body>
        ${opts.body}
      </body>
    </html>`.value;
}

/** Dark/light switch for the platform pages; theme.js wires it up (dark is the default). */
export function themeToggle(): Html {
  return html`<button
    type="button"
    class="theme-toggle"
    aria-label="${tx('theme.toLight')}"
    title="${tx('theme.toLight')}"
    data-to-light="${tx('theme.toLight')}"
    data-to-dark="${tx('theme.toDark')}"
  >
    <svg
      class="sun"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path
        d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"
      />
    </svg>
    <svg
      class="moon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
    </svg>
  </button>`;
}
