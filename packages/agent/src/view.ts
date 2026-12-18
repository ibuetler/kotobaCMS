import sharp from 'sharp';
import { chromium, type Browser, type Request } from 'playwright-core';
import { fetchResource, WebFetchError, type FetcherOptions } from './web.js';

/**
 * Looking at public web pages for the agent (`view_page`): a screenshot and the
 * page's main colors and fonts, so a member can say "style my site like this one".
 *
 * Chromium never touches the network. Every request it makes is intercepted and
 * fetched by the server through the same guard as `fetch_page` (`fetchResource`:
 * public addresses only, every redirect checked, size and time limits); anything the
 * guard refuses is aborted. JavaScript is off, so the page cannot open sockets,
 * WebRTC or workers, and a dead proxy catches any request that slips past the
 * interception. Only the main document, style sheets, images and fonts are loaded.
 */

export interface ViewedPage {
  url: string;
  finalUrl: string;
  title: string;
  /** JPEG of the top of the page (desktop width), scaled for the model. */
  screenshot: Buffer;
  width: number;
  height: number;
  /** Colors and fonts the page actually uses, as readable lines. */
  styles: string;
  /** Requests refused or failed (style sheets, images, fonts). */
  missing: number;
}

export interface PageViewer {
  view(url: string, signal?: AbortSignal): Promise<ViewedPage>;
  close(): Promise<void>;
}

export interface ViewerOptions extends FetcherOptions {
  chromiumPath: string;
  /** Whole render, from the first request to the screenshot. */
  timeoutMs?: number;
  /** Per request. */
  maxBytes?: number;
  /** All requests of one page together. */
  maxTotalBytes?: number;
  maxRequests?: number;
}

const VIEWPORT = { width: 1280, height: 800 };
/** The top 2.5 screens: header, hero and the first sections carry the design. */
const MAX_PAGE_HEIGHT = 2000;
/** Long side of the image sent to the model. */
const MAX_IMAGE_SIDE = 1568;
const LOADED_TYPES = new Set(['document', 'stylesheet', 'image', 'font']);
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const REFUSED = 'blockedbyclient';

/**
 * Runs in the page through Playwright (the page's own JavaScript is off). Plain
 * JavaScript in a string, since this package is not compiled against the DOM.
 */
const COLLECT_STYLES = `(() => {
  const area = new Map(), ink = new Map(), fonts = new Map();
  const add = (m, k, n) => m.set(k, (m.get(k) || 0) + n);
  const visible = (c) => c && c !== 'transparent' && !/rgba\\(.*,\\s*0\\)$/.test(c);
  const els = Array.from(document.querySelectorAll('body, body *')).slice(0, 4000);
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.top > 2000) continue;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none') continue;
    if (visible(s.backgroundColor))
      add(area, s.backgroundColor, Math.min(r.width, 1280) * Math.min(r.height, 2000));
    let own = 0;
    for (const n of el.childNodes) if (n.nodeType === 3) own += (n.textContent || '').trim().length;
    if (own > 0) {
      add(ink, s.color, own);
      add(fonts, s.fontFamily.split(',')[0].replace(/["']/g, '').trim(), own);
    }
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k).join('; ');
  const describe = (sel, label) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const s = getComputedStyle(el);
    const bg = visible(s.backgroundColor) ? ', background ' + s.backgroundColor : '';
    return label + ': ' + s.fontFamily + ', ' + s.fontSize + ', weight ' + s.fontWeight + ', color ' + s.color + bg;
  };
  return [
    describe('body', 'Body'),
    describe('h1', 'Heading 1'),
    describe('h2', 'Heading 2'),
    describe('header, [role=banner], nav', 'Header'),
    describe('main a, article a, p a, a', 'Link'),
    describe('button, .button, .btn, a[class*=button], a[class*=btn]', 'Button'),
    describe('footer, [role=contentinfo]', 'Footer'),
    'Background colors by area: ' + top(area, 6),
    'Text colors by amount of text: ' + top(ink, 5),
    'Fonts by amount of text: ' + top(fonts, 4),
  ].filter(Boolean).join('\\n');
})()`;

/** Creates the viewer for `view_page`, with the system Chromium started on first use. */
export function createPageViewer(options: ViewerOptions): PageViewer {
  const opts = {
    timeoutMs: 25_000,
    maxBytes: 5 * 1024 * 1024,
    maxTotalBytes: 25 * 1024 * 1024,
    maxRequests: 150,
    maxRedirects: 3,
    ...options,
  };
  let browser: Promise<Browser> | null = null;
  // One page at a time per process: Chromium is heavy and this runs in the app.
  let queue: Promise<unknown> = Promise.resolve();

  const getBrowser = () => {
    browser ??= chromium
      .launch({
        executablePath: opts.chromiumPath,
        // The container drops all capabilities, so Chromium's own sandbox cannot start.
        chromiumSandbox: false,
        args: [
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-first-run',
          '--mute-audio',
          // Every request is intercepted; anything that is not goes to a closed port.
          '--proxy-server=http://127.0.0.1:9',
          '--proxy-bypass-list=<-loopback>',
        ],
        env: {
          ...process.env,
          HOME: '/tmp/chromium',
          XDG_CONFIG_HOME: '/tmp/chromium/config',
          XDG_CACHE_HOME: '/tmp/chromium/cache',
          XDG_DATA_HOME: '/tmp/chromium/data',
        },
      })
      .catch((err: unknown) => {
        browser = null;
        throw err;
      });
    return browser;
  };

  async function render(raw: string, outer?: AbortSignal): Promise<ViewedPage> {
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    // The document first, so a refused or broken address fails with a clear message.
    const doc = await fetchResource(raw, {
      ...opts,
      types: HTML_TYPES,
      accept: 'text/html,application/xhtml+xml',
      signal,
    });

    const b = await getBrowser();
    const context = await b.newContext({
      viewport: VIEWPORT,
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: 'en-US',
    });
    let requests = 0;
    let total = 0;
    let missing = 0;
    let served = false;
    const refuse = (request: Request) => {
      if (request.resourceType() !== 'document') missing++;
      return REFUSED;
    };
    try {
      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = request.url();
        // The first navigation of the main frame is the document fetched above; a
        // later one (a meta refresh, a form) is refused.
        if (request.isNavigationRequest() && request.frame().parentFrame() === null) {
          if (served) return route.abort(REFUSED);
          served = true;
          return route.fulfill({ status: 200, contentType: doc.contentType, body: doc.body });
        }
        // Frames, media, scripts and everything else stay out.
        if (
          !LOADED_TYPES.has(request.resourceType()) ||
          request.resourceType() === 'document' ||
          request.method() !== 'GET' ||
          ++requests > opts.maxRequests ||
          signal.aborted
        )
          return route.abort(refuse(request));
        try {
          const res = await fetchResource(url, {
            ...opts,
            types: null,
            accept: request.headers()['accept'] ?? '*/*',
            signal,
          });
          total += res.body.length;
          if (total > opts.maxTotalBytes) return route.abort(refuse(request));
          return route.fulfill({
            status: res.status,
            contentType: res.contentType || 'application/octet-stream',
            body: res.body,
          });
        } catch {
          return route.abort(refuse(request)).catch(() => {});
        }
      });
      const page = await context.newPage();
      page.setDefaultTimeout(opts.timeoutMs);
      const started = Date.now();
      const remaining = () => Math.max(1000, opts.timeoutMs - 3000 - (Date.now() - started));
      // A slow image should not cost the whole view: take what has loaded by then.
      await page
        .goto(doc.finalUrl, { waitUntil: 'load', timeout: remaining() })
        .catch((err: unknown) => {
          if (!(err instanceof Error && err.name === 'TimeoutError')) throw err;
        });
      const title = await page.title().catch(() => '');
      const styles = await page.evaluate<string>(COLLECT_STYLES).catch(() => '');
      const png = await page.screenshot({
        type: 'png',
        fullPage: true,
        timeout: Math.max(3000, remaining()),
      });
      const meta = await sharp(png).metadata();
      const width = meta.width ?? VIEWPORT.width;
      const height = Math.min(meta.height ?? VIEWPORT.height, MAX_PAGE_HEIGHT);
      const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(width, height));
      const jpeg = await sharp(png)
        .extract({ left: 0, top: 0, width, height })
        .resize(Math.round(width * scale))
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 80 })
        .toBuffer();
      return {
        url: raw,
        finalUrl: doc.finalUrl,
        title,
        screenshot: jpeg,
        width: Math.round(width * scale),
        height: Math.round(height * scale),
        styles,
        missing,
      };
    } catch (err) {
      if (err instanceof WebFetchError) throw err;
      if (outer?.aborted) throw err;
      throw new WebFetchError('the page could not be shown');
    } finally {
      await context.close().catch(() => {});
    }
  }

  return {
    view(url, signal) {
      const run = queue.then(() => render(url, signal));
      queue = run.catch(() => {});
      return run;
    },
    async close() {
      if (browser) await (await browser.catch(() => null))?.close();
      browser = null;
    },
  };
}
