import sharp from 'sharp';
import { chromium, type Browser } from 'playwright-core';
import {
  contentTypeFor,
  currentDir,
  mediaVariantsRoot,
  resolveFile,
  safeSegments,
  thumbnailPath,
} from '@kotoba/core';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Origin the snapshot is rendered under; never resolvable, every request is intercepted. */
const ORIGIN = 'http://site.invalid';
const VIEWPORT = { width: 1280, height: 800 };
export const THUMBNAIL_WIDTH = 640;
/** The tile scrolls through the top of the page on hover: at most 2.5 screens. */
const MAX_PAGE_HEIGHT = 2000;

/**
 * Serves a request of the headless browser from the site's live snapshot (and its
 * approved media). Anything else, including every other host, is refused: the
 * screenshot never touches the network.
 */
export async function snapshotResponse(
  dataDir: string,
  siteId: string,
  url: string,
): Promise<{ body: Buffer; contentType: string; status: number } | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== ORIGIN) return null;
  const segments = safeSegments(parsed.pathname);
  if (!segments) return null;
  const found =
    segments[0] === 'media'
      ? segments.length === 3
        ? await resolveFile(mediaVariantsRoot(dataDir, siteId), segments.slice(1))
        : null
      : await resolveFile(currentDir(dataDir, siteId), segments);
  if (!found) return null;
  return { body: await readFile(found.file), contentType: contentTypeFor(found.file), status: 200 };
}

export interface Thumbnailer {
  /** Renders the live snapshot and writes `thumbnails/<siteId>.webp`. */
  render(siteId: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Screenshots with the system Chromium (LAND-6). Defence in depth for rendering
 * untrusted pages: JavaScript is off, every request is served from disk or
 * aborted, and the page gets a hard timeout.
 */
export function createThumbnailer(opts: { chromiumPath: string; dataDir: string }): Thumbnailer {
  let browser: Promise<Browser> | null = null;
  const getBrowser = () => {
    browser ??= chromium
      .launch({
        executablePath: opts.chromiumPath,
        // The container drops all capabilities, so Chromium's own sandbox cannot start.
        chromiumSandbox: false,
        args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--mute-audio'],
        // The root file system is read-only; newer Chromium versions crash at start
        // when they cannot create their config, cache and crash-report folders.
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

  return {
    async render(siteId) {
      const b = await getBrowser();
      const context = await b.newContext({
        viewport: VIEWPORT,
        javaScriptEnabled: false,
        serviceWorkers: 'block',
        acceptDownloads: false,
      });
      try {
        await context.route('**/*', async (route) => {
          const res = await snapshotResponse(opts.dataDir, siteId, route.request().url()).catch(
            () => null,
          );
          if (!res) return route.abort('blockedbyclient');
          return route.fulfill({
            status: res.status,
            contentType: res.contentType,
            body: res.body,
          });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(15_000);
        await page.goto(`${ORIGIN}/`, { waitUntil: 'load', timeout: 15_000 });
        const png = await page.screenshot({ type: 'png', fullPage: true, timeout: 10_000 });
        const { width = VIEWPORT.width, height = VIEWPORT.height } = await sharp(png).metadata();
        const webp = await sharp(png)
          .extract({ left: 0, top: 0, width, height: Math.min(height, MAX_PAGE_HEIGHT) })
          .resize(THUMBNAIL_WIDTH)
          .webp({ quality: 72 })
          .toBuffer();
        const file = thumbnailPath(opts.dataDir, siteId);
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, webp);
        await rename(tmp, file);
      } finally {
        await context.close().catch(() => {});
      }
    },
    async close() {
      if (browser) await (await browser.catch(() => null))?.close();
      browser = null;
    },
  };
}
