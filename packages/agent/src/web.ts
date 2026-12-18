import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import zlib from 'node:zlib';
import type { PageViewer, ViewedPage } from './view.js';

/**
 * Reading public web pages for the agent (`fetch_page`).
 *
 * The server fetches on the member's behalf, so every request is checked against
 * server-side request forgery: only http(s) on ports 80/443, only public unicast
 * addresses (checked on the resolved IP the socket connects to, so a changing DNS
 * answer cannot slip through), never the platform's own hosts, redirects followed
 * by hand and checked hop by hop, and hard limits on time and size.
 */

/** A refused or failed fetch; the message is shown to the model. */
export class WebFetchError extends Error {
  override name = 'WebFetchError';
}

export interface FetchedPage {
  /** The address that was asked for. */
  url: string;
  /** Where the content came from after redirects. */
  finalUrl: string;
  title: string;
  description: string;
  text: string;
  /** Whether `text` was cut to the length limit. */
  truncated: boolean;
}

export type PageFetcher = (url: string, signal?: AbortSignal) => Promise<FetchedPage>;

export interface FetcherOptions {
  /** Hosts never fetched, with their subdomains (the platform's own domain). */
  blockedDomains?: string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxChars?: number;
  maxRedirects?: number;
  /** Test hooks: which resolved addresses and ports may be used. */
  allowAddress?: (ip: string) => boolean;
  allowPort?: (port: number) => boolean;
  /** Test hook: DNS resolution (defaults to the system resolver). */
  resolve?: typeof dnsLookup;
}

const USER_AGENT = 'kotobaCMS-fetch/1.0 (+reads a page a site owner linked in the editor)';
const TEXT_TYPES = new Set(['text/html', 'application/xhtml+xml', 'text/plain']);

// Everything that is not public unicast address space.
const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  BLOCKED.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
] as const)
  BLOCKED.addSubnet(net, prefix, 'ipv6');
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');

/** Whether an IP address is public unicast (the only kind the fetcher connects to). */
export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return !BLOCKED.check(ip, 'ipv4');
  if (kind !== 6) return false;
  // IPv4-mapped (::ffff:a.b.c.d): judge the IPv4 address.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPublicAddress(mapped[1]!);
  return GLOBAL_V6.check(ip, 'ipv6') && !BLOCKED.check(ip, 'ipv6');
}

/** Checks a URL before any connection; returns it parsed. */
export function checkUrl(raw: string, opts: FetcherOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebFetchError(`not a valid web address: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new WebFetchError('only http and https addresses can be read');
  if (url.username || url.password)
    throw new WebFetchError('addresses with a user name or password cannot be read');
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const allowPort = opts.allowPort ?? ((p) => p === 80 || p === 443);
  if (!allowPort(port)) throw new WebFetchError('only the standard ports 80 and 443 can be read');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) {
    if (!(opts.allowAddress ?? isPublicAddress)(host))
      throw new WebFetchError('this address is not a public website');
  } else {
    if (
      !host.includes('.') ||
      /\.(localhost|local|internal|lan|home|arpa)\.?$/.test(host) ||
      host === 'localhost'
    )
      throw new WebFetchError('this address is not a public website');
    for (const d of opts.blockedDomains ?? []) {
      const domain = d.toLowerCase();
      if (host === domain || host.endsWith(`.${domain}`))
        throw new WebFetchError(
          'pages of this platform are not read over the web; use the site files instead',
        );
    }
  }
  return url;
}

/** DNS lookup that refuses non-public answers, so the socket connects only to checked IPs. */
function guardedLookup(
  allow: (ip: string) => boolean,
  resolve: typeof dnsLookup = dnsLookup,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '', 0);
      const list = addresses as unknown as LookupAddress[];
      if (list.length === 0 || list.some((a) => !allow(a.address)))
        return callback(new WebFetchError('this address is not a public website'), '', 0);
      if ((options as { all?: boolean }).all)
        return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  };
}

interface RawResponse {
  status: number;
  location?: string;
  contentType: string;
  body: Buffer;
}

interface RequestOptions extends FetcherOptions {
  maxBytes: number;
  /** MIME types accepted; null accepts any. */
  types: ReadonlySet<string> | null;
  accept: string;
}

function request(url: URL, opts: RequestOptions, signal: AbortSignal): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'GET',
        signal,
        lookup: guardedLookup(opts.allowAddress ?? isPublicAddress, opts.resolve),
        agent: false,
        headers: {
          'user-agent': USER_AGENT,
          accept: opts.accept,
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en, de;q=0.8, *;q=0.5',
        },
      },
      (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] ?? '');
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({
            status,
            location: res.headers.location,
            contentType,
            body: Buffer.alloc(0),
          });
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return reject(new WebFetchError(`the website answered with HTTP ${status}`));
        }
        const mime = contentType.split(';')[0]!.trim().toLowerCase();
        if (opts.types && !opts.types.has(mime)) {
          res.resume();
          return reject(
            new WebFetchError(
              `this is not a web page (${mime || 'unknown type'}); only HTML and plain text can be read`,
            ),
          );
        }
        const declared = Number(res.headers['content-length'] ?? 0);
        if (declared > opts.maxBytes) {
          res.destroy();
          return reject(new WebFetchError('the page is too large to read'));
        }
        const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
        const stream =
          encoding === 'gzip' || encoding === 'x-gzip'
            ? res.pipe(zlib.createGunzip())
            : encoding === 'deflate'
              ? res.pipe(zlib.createInflate())
              : encoding === 'br'
                ? res.pipe(zlib.createBrotliDecompress())
                : res;
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          // Counted after decompression: no zip bombs.
          if (size > opts.maxBytes) {
            res.destroy();
            stream.destroy();
            reject(new WebFetchError('the page is too large to read'));
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', () => resolve({ status, contentType, body: Buffer.concat(chunks) }));
        stream.on('error', (err) => reject(err));
        res.on('error', (err) => reject(err));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function decode(body: Buffer, contentType: string): string {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = body.subarray(0, 2048).toString('latin1');
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  ccedil: 'ç',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code =
        e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED[e] ?? m;
  });
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<(br|hr)\b[^>]*>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(
        /<\/?(p|div|section|article|main|h[1-6]|ul|ol|table|tr|blockquote|pre|figure|figcaption|dl|dt|dd|address)\b[^>]*>/gi,
        '\n',
      )
      .replace(/<(td|th)\b[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Title, description and readable main text of an HTML page. */
export function htmlToText(html: string): { title: string; description: string; text: string } {
  const title = stripTags(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(
    /\s+/g,
    ' ',
  );
  const description = decodeEntities(
    /<meta\b(?=[^>]*\bname=["']description["'])[^>]*\bcontent=["']([^"']*)["']/i.exec(html)?.[1] ??
      /<meta\b(?=[^>]*\bproperty=["']og:description["'])[^>]*\bcontent=["']([^"']*)["']/i.exec(
        html,
      )?.[1] ??
      '',
  ).trim();
  let body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(
      /<(script|style|noscript|template|svg|iframe|object|canvas|head|select|button)\b[\s\S]*?<\/\1\s*>/gi,
      '',
    );
  // Prefer the main content; otherwise drop the page chrome around it.
  const main =
    /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(body)?.[1] ??
    /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(body)?.[1];
  if (main) body = main;
  body = body.replace(/<(nav|header|footer|aside|form|dialog)\b[\s\S]*?<\/\1\s*>/gi, '');
  return { title, description, text: stripTags(body) };
}

/** A response fetched through the guard, after redirects. */
export interface FetchedResource {
  finalUrl: string;
  status: number;
  contentType: string;
  body: Buffer;
}

/**
 * One guarded GET: the address and every redirect hop checked with `checkUrl`, the
 * connection made only to public addresses, the body limited to `maxBytes`. The
 * page reader and the page viewer (every request the headless browser makes) both
 * fetch through here.
 */
export async function fetchResource(
  raw: string,
  opts: FetcherOptions & {
    maxBytes: number;
    maxRedirects: number;
    types: ReadonlySet<string> | null;
    accept: string;
    signal: AbortSignal;
  },
): Promise<FetchedResource> {
  let url = checkUrl(raw, opts);
  for (let hops = 0; ; hops++) {
    let res: RawResponse;
    try {
      res = await request(url, opts, opts.signal);
    } catch (err) {
      if (err instanceof WebFetchError) throw err;
      if (opts.signal.aborted) {
        const reason: unknown = opts.signal.reason;
        if (reason instanceof DOMException && reason.name === 'TimeoutError')
          throw new WebFetchError('the website took too long to answer');
        throw err;
      }
      const code = (err as NodeJS.ErrnoException).code;
      throw new WebFetchError(
        code === 'ENOTFOUND' ? 'this website does not exist' : 'the website could not be reached',
      );
    }
    if (!res.location)
      return {
        finalUrl: url.toString(),
        status: res.status,
        contentType: res.contentType,
        body: res.body,
      };
    if (hops >= opts.maxRedirects) throw new WebFetchError('the page redirects too often');
    // Every hop is checked like the first address.
    url = checkUrl(new URL(res.location, url).toString(), opts);
  }
}

/** Creates the fetcher the agent's `fetch_page` tool uses. */
export function createPageFetcher(options: FetcherOptions = {}): PageFetcher {
  const opts = {
    timeoutMs: 10_000,
    maxBytes: 2 * 1024 * 1024,
    maxChars: 20_000,
    maxRedirects: 3,
    ...options,
  };
  return async (raw, outer) => {
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    const res = await fetchResource(raw, {
      ...opts,
      types: TEXT_TYPES,
      accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
      signal,
    });
    const source = decode(res.body, res.contentType);
    const page = res.contentType.toLowerCase().startsWith('text/plain')
      ? { title: '', description: '', text: source.replace(/\r\n?/g, '\n').trim() }
      : htmlToText(source);
    const truncated = page.text.length > opts.maxChars;
    return {
      url: raw,
      finalUrl: res.finalUrl,
      title: page.title,
      description: page.description,
      text: truncated ? page.text.slice(0, opts.maxChars) : page.text,
      truncated,
    };
  };
}

/** The web addresses a member wrote in a prompt (`https://…`, `http://…` or `www.…`). */
export function urlsInPrompt(prompt: string): string[] {
  const out: string[] = [];
  for (const m of prompt.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi)) {
    const raw = m[0].replace(/[.,;:!?)\]}’”»]+$/u, '');
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
      out.push(new URL(withScheme).toString());
    } catch {
      // not an address
    }
  }
  return out;
}

/** Compares addresses the way a member means them: scheme, `#fragment` and a final `/` aside. */
export function sameAddress(a: string, b: string): boolean {
  const key = (s: string) => {
    try {
      const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
      return `${u.hostname.replace(/^www\./, '')}${u.port ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    } catch {
      return null;
    }
  };
  const ka = key(a);
  return ka !== null && ka === key(b);
}

/** What the `fetch_page` and `view_page` tools may read during one run. */
export interface WebAccess {
  read(url: string): Promise<FetchedPage>;
  /** Null when the server cannot show pages (no Chromium configured). */
  view: ((url: string) => Promise<ViewedPage>) | null;
}

/**
 * The rules of one run: only addresses the member wrote in this run's prompt, at most
 * `maxPerRun` reads or views together, and `allowRead` (the per-member hourly budget)
 * before each one.
 */
export function createWebAccess(opts: {
  fetcher: PageFetcher;
  viewer?: PageViewer | null;
  prompt: string;
  maxPerRun: number;
  allowRead?: () => boolean;
  signal?: AbortSignal;
}): WebAccess {
  const allowed = urlsInPrompt(opts.prompt);
  let reads = 0;
  const take = (url: string) => {
    if (!allowed.some((a) => sameAddress(a, url)))
      throw new WebFetchError(
        allowed.length === 0
          ? 'only pages whose address the member wrote in their current message can be read, and this message has none; ask the member to paste the link or the text'
          : `only these addresses from the member's current message can be read: ${allowed.join(', ')}`,
      );
    if (reads >= opts.maxPerRun)
      throw new WebFetchError(`at most ${opts.maxPerRun} pages can be read per request`);
    if (opts.allowRead && !opts.allowRead())
      throw new WebFetchError(
        'the member has read too many web pages in the last hour; ask them to paste the text or try later',
      );
    reads++;
  };
  const viewer = opts.viewer;
  return {
    async read(url) {
      take(url);
      return opts.fetcher(url, opts.signal);
    },
    view: viewer
      ? async (url) => {
          take(url);
          return viewer.view(url, opts.signal);
        }
      : null,
  };
}
