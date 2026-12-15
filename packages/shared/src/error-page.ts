/**
 * Self-contained HTML error pages (no scripts, no external assets) shared by the
 * app, the site server and the static error container behind Traefik. They never
 * include error messages or stack traces: only the status, a fixed explanation
 * and, for server errors, a request reference that can be found in the logs.
 */

export interface ErrorCopy {
  title: string;
  body: string;
}

const COPY: Record<number, ErrorCopy> = {
  400: {
    title: 'Bad request',
    body: 'The request could not be understood. Check the address and try again.',
  },
  401: { title: 'Sign-in required', body: 'You need to sign in to open this page.' },
  403: { title: 'Access denied', body: 'You do not have permission to open this page.' },
  404: {
    title: 'Page not found',
    body: 'The page you are looking for does not exist or has moved.',
  },
  405: { title: 'Not allowed', body: 'This page cannot be used that way.' },
  408: {
    title: 'Request timed out',
    body: 'The request took too long to arrive. Please try again.',
  },
  413: { title: 'Too large', body: 'What you sent is larger than this server accepts.' },
  414: { title: 'Address too long', body: 'The web address is too long to be handled.' },
  415: { title: 'Unsupported format', body: 'The server cannot handle this kind of content.' },
  429: {
    title: 'Too many requests',
    body: 'You have made too many requests in a short time. Please wait a moment and try again.',
  },
  500: {
    title: 'Something went wrong',
    body: 'An unexpected error happened on our side. It has been logged. Please try again in a moment.',
  },
  501: { title: 'Not supported', body: 'The server does not support this request.' },
  502: {
    title: 'Service unreachable',
    body: 'The service behind this address is not answering right now. Please try again in a minute.',
  },
  503: {
    title: 'Back in a moment',
    body: 'This service is being updated or is briefly unavailable. Please try again in a minute.',
  },
  504: {
    title: 'Timed out',
    body: 'The service took too long to answer. Please try again in a minute.',
  },
};

/** Every status with its own wording (the static error container serves one file each). */
export const ERROR_PAGE_STATUSES = Object.keys(COPY).map(Number);

/** The fixed wording for an HTTP status; unknown codes fall back to their class. */
export function errorCopy(status: number): ErrorCopy {
  return COPY[status] ?? (status >= 500 ? COPY[500]! : COPY[400]!);
}

/** The status a response should carry: anything outside 400..599 is treated as 500. */
export function errorStatus(status: number | undefined): number {
  return status && status >= 400 && status <= 599 ? Math.trunc(status) : 500;
}

/** Inline styles only, nothing else may load. */
export const ERROR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `*{box-sizing:border-box}
html{color-scheme:dark;background:#0c1222}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:2rem 1.25rem;
background:radial-gradient(ellipse at 85% 13%,#7153aa33,transparent 45%),radial-gradient(ellipse at 10% 90%,#74e4cb14,transparent 40%),#0c1222;
color:#f2f5fc;font:17px/1.55 'Avenir Next','Segoe UI',system-ui,-apple-system,Roboto,sans-serif}
main{width:min(34rem,100%);text-align:center}
.code{margin:0;font-size:clamp(5rem,22vw,8.5rem);font-weight:800;line-height:1;letter-spacing:-.06em;
background:linear-gradient(120deg,#74e4cb,#b6a4ff);-webkit-background-clip:text;background-clip:text;color:transparent}
h1{margin:1.25rem 0 .5rem;font-size:1.6rem;font-weight:650;letter-spacing:-.02em}
p{margin:0 0 1.75rem;color:#b0bdd1}
a.btn{display:inline-block;padding:.6rem 1.2rem;border-radius:8px;background:#74e4cb;color:#082b28;font-weight:650;text-decoration:none}
a.btn:hover{background:#99efdc}
a.btn:focus-visible{outline:3px solid #a99aff;outline-offset:3px}
.ref{margin:2rem 0 0;font-size:.8rem;color:#7d8ba3}
.ref code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#b0bdd1}
footer{margin-top:2.5rem;font-size:.8rem;color:#7d8ba3}
footer b{color:#b0bdd1;font-weight:650}footer span{color:#74e4cb}`;

export interface ErrorPageOptions {
  status: number;
  /** Overrides the standard wording, e.g. "Site not found". */
  title?: string;
  body?: string;
  /** Request id for server errors, shown so a report can be matched with the logs. */
  reference?: string;
  /** Where the button leads; omitted = no button. */
  homeHref?: string | null;
  homeLabel?: string;
  lang?: string;
}

export function errorPage(opts: ErrorPageOptions): string {
  const status = errorStatus(opts.status);
  const copy = errorCopy(status);
  const title = opts.title ?? copy.title;
  const body = opts.body ?? copy.body;
  const home = opts.homeHref === undefined ? '/' : opts.homeHref;
  const ref =
    opts.reference && /^[\w.:-]{1,64}$/.test(opts.reference)
      ? `<p class="ref">Reference <code>${esc(opts.reference)}</code></p>`
      : '';
  return `<!doctype html>
<html lang="${esc(opts.lang ?? 'en')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${status} · ${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="code" aria-hidden="true">${status}</p>
<h1>${esc(title)}</h1>
<p>${esc(body)}</p>
${home ? `<a class="btn" href="${esc(home)}">${esc(opts.homeLabel ?? 'Go to the start page')}</a>` : ''}
${ref}
<footer><b>kotoba</b><span>CMS</span></footer>
</main>
</body>
</html>
`;
}

/**
 * The files of the static error container: one page per status, plus the page for
 * a host under the base domain that has no site.
 */
export function staticErrorPages(): Record<string, string> {
  const pages: Record<string, string> = {};
  for (const status of ERROR_PAGE_STATUSES) pages[`${status}.html`] = errorPage({ status });
  pages['site-not-found.html'] = errorPage({
    status: 404,
    title: 'Site not found',
    body: 'There is no published site at this address.',
    homeHref: null,
  });
  return pages;
}
