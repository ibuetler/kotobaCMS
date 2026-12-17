import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPreviewToken, type Hit } from '@kotoba/core';
import { ERROR_PAGE_CSP } from '@kotoba/shared';
import { buildSiteServer } from './server.js';
import { injectBeforeBodyEnd, navScript } from './preview.js';
import { safeSegments } from './files.js';

const SECRET = 'p'.repeat(32);
const SITE = '11111111-2222-3333-4444-555555555555';
const OTHER = '66666666-2222-3333-4444-555555555555';
const NOW = new Date('2030-01-01T00:00:00Z');
const CSP =
  'sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors https://app.kotobacms.test';

let dataDir: string;
let app: Awaited<ReturnType<typeof buildSiteServer>>;
const token = (siteId = SITE, minutes = 30) =>
  createPreviewToken(
    { siteId, userId: 'u1', expiresAt: new Date(NOW.getTime() + minutes * 60_000) },
    SECRET,
  );
const preview = (url: string) => app.inject({ url, headers: { host: 'preview.kotobacms.test' } });

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-preview-'));
  const repo = path.join(dataDir, 'sites', SITE, 'repo');
  await mkdir(path.join(repo, 'posts'), { recursive: true });
  await mkdir(path.join(repo, 'assets'), { recursive: true });
  await mkdir(path.join(repo, '.git'), { recursive: true });
  await writeFile(path.join(repo, 'index.html'), '<html><body><h1>Home</h1></body></html>');
  await writeFile(path.join(repo, 'posts.html'), '<html><body>Posts</body></html>');
  await writeFile(path.join(repo, 'posts', 'welcome.html'), '<html><body>Welcome</body></html>');
  await writeFile(path.join(repo, '404.html'), '<html><body>Custom 404</body></html>');
  await writeFile(path.join(repo, 'assets', 'site.css'), 'body{}');
  await writeFile(path.join(repo, '.git', 'config'), 'secret');
  await writeFile(path.join(repo, '.env'), 'secret');
  await mkdir(path.join(dataDir, 'sites', OTHER, 'repo'), { recursive: true });
  await writeFile(path.join(dataDir, 'sites', OTHER, 'repo', 'private.html'), 'other site');
  await symlink(
    path.join(dataDir, 'sites', OTHER, 'repo', 'private.html'),
    path.join(repo, 'leak.html'),
  );
  const MEDIA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const variants = path.join(dataDir, 'media', SITE, 'variants', MEDIA);
  await mkdir(variants, { recursive: true });
  await writeFile(path.join(variants, 'w320.webp'), 'RIFFxxxxWEBP');
  // Staged (unapproved) and other sites' media must never be reachable.
  await mkdir(path.join(dataDir, 'media', SITE, 'staging', MEDIA), { recursive: true });
  await writeFile(path.join(dataDir, 'media', SITE, 'staging', MEDIA, 'w640.webp'), 'held');
  await mkdir(path.join(dataDir, 'media', OTHER, 'variants', MEDIA), { recursive: true });
  await writeFile(path.join(dataDir, 'media', OTHER, 'variants', MEDIA, 'w640.webp'), 'other');
  app = await buildSiteServer({
    baseDomain: 'kotobacms.test',
    dataDir,
    previewTokenSecret: SECRET,
    now: () => NOW,
  });
});

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('site-server', () => {
  it('answers health checks', async () => {
    const res = await app.inject({ url: '/healthz', headers: { host: 'localhost' } });
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('returns a site-not-found page for unknown sites', async () => {
    const res = await app.inject({ url: '/', headers: { host: 'mysite.kotobacms.test' } });
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('Site not found');
    // The error page's own policy, not the preview sandbox.
    expect(res.headers['content-security-policy']).toBe(ERROR_PAGE_CSP);
  });

  it('does not serve previews on other hosts', async () => {
    const res = await app.inject({
      url: `/s/${token()}/`,
      headers: { host: 'mysite.kotobacms.test' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('Home');
  });
});

describe('draft preview', () => {
  it('serves the draft in a sandbox and reports the location to the editor', async () => {
    const res = await preview(`/s/${token()}/`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-security-policy']).toBe(CSP);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.body).toContain('<h1>Home</h1>');
    expect(res.body).toContain('"https://app.kotobacms.test"');
    expect(res.body.indexOf('kotoba:preview-location')).toBeLessThan(res.body.indexOf('</body>'));
  });

  it('redirects the bare token and directories to a trailing slash', async () => {
    const t = token();
    expect((await preview(`/s/${t}`)).headers.location).toBe(`/s/${t}/`);
    const res = await preview(`/s/${t}/posts/welcome`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Welcome');
  });

  it('serves extension-less pages, assets and the custom 404', async () => {
    const t = token();
    expect((await preview(`/s/${t}/posts`)).body).toContain('Posts');
    const css = await preview(`/s/${t}/assets/site.css?v=1`);
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
    expect(css.body).toBe('body{}');
    const missing = await preview(`/s/${t}/nope.html`);
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toContain('Custom 404');
    expect(missing.headers['content-security-policy']).toBe(CSP);
  });

  it('never serves hidden files, traversal or symlinks out of the site', async () => {
    const t = token();
    for (const p of [
      '.git/config',
      '.env',
      '%2egit/config',
      '..%2f..%2f' + OTHER + '/repo/private.html',
      'leak.html',
      'assets/..%2f.env',
    ]) {
      const res = await preview(`/s/${t}/${p}`);
      expect(res.body, p).not.toContain('secret');
      expect(res.body, p).not.toContain('other site');
    }
  });

  it('serves approved media variants only', async () => {
    const MEDIA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const ok = await preview(`/s/${token()}/media/${MEDIA}/w320.webp`);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/webp');
    expect(ok.headers['content-security-policy']).toBe(CSP);
    for (const p of [
      `media/${MEDIA}/w640.webp`,
      `media/../staging/${MEDIA}/w640.webp`,
      `media/${MEDIA}/../../staging/${MEDIA}/w640.webp`,
      `media/${MEDIA}`,
      `media/${MEDIA}/x/w320.webp`,
    ])
      expect((await preview(`/s/${token()}/${p}`)).statusCode, p).toBe(404);
    expect((await preview(`/s/${token(OTHER)}/media/${MEDIA}/w320.webp`)).statusCode).toBe(404);
  });

  it('rejects expired, forged and foreign tokens', async () => {
    for (const t of [token(SITE, -1), token(SITE).slice(0, -2) + 'xx', 'abc.def']) {
      const res = await preview(`/s/${t}/`);
      expect(res.statusCode).toBe(404);
      expect(res.body).toContain('invalid or has expired');
      expect(res.headers['content-security-policy']).toBe(CSP);
    }
    const other = await preview(`/s/${token(OTHER)}/private.html`);
    expect(other.body).toContain('other site'); // a token only ever opens its own site
  });
});

describe('helpers', () => {
  it('injects before the last </body>', () => {
    expect(injectBeforeBodyEnd('<body>a</BODY>', 'X')).toBe('<body>aX</BODY>');
    expect(injectBeforeBodyEnd('plain', 'X')).toBe('plainX');
  });

  it('escapes values in the nav script', () => {
    const script = navScript('https://a', '/s/x</script>');
    expect(script).toContain('"/s/x\\u003c/script>"');
    expect(script.match(/<\/script>/g)).toHaveLength(1);
  });

  it('splits safe paths', () => {
    expect(safeSegments('/a/b%20c/')).toEqual(['a', 'b c']);
    expect(safeSegments('/a/..')).toBeNull();
    expect(safeSegments('/a%2fb')).toBeNull();
    expect(safeSegments('/%E0%A4%A')).toBeNull();
    // Only a root .well-known folder is served (RFC 8615); other dot paths stay hidden.
    expect(safeSegments('/.well-known/security.txt')).toEqual(['.well-known', 'security.txt']);
    expect(safeSegments('/%2Ewell-known/security.txt')).toEqual(['.well-known', 'security.txt']);
    expect(safeSegments('/a/.well-known/x.txt')).toBeNull();
    expect(safeSegments('/.well-known/.env')).toBeNull();
    expect(safeSegments('/.git/config')).toBeNull();
  });
});

describe('live sites', () => {
  const LIVE = '77777777-2222-3333-4444-555555555555';
  const MEDIA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  let liveDir: string;
  let server: Awaited<ReturnType<typeof buildSiteServer>>;
  const sites: Record<
    string,
    { siteId: string; status: string; livePublishN: number | null; primary?: string | null }
  > = {
    'shop.kotobacms.test': { siteId: LIVE, status: 'live', livePublishN: 2 },
    // A site whose custom domain is primary (DOM-4).
    'www.shop.example': {
      siteId: LIVE,
      status: 'live',
      livePublishN: 2,
      primary: 'www.shop.example',
    },
    'shop.example': { siteId: LIVE, status: 'live', livePublishN: 2, primary: 'www.shop.example' },
    'moved.kotobacms.test': {
      siteId: LIVE,
      status: 'live',
      livePublishN: 2,
      primary: 'www.shop.example',
    },
    'down.kotobacms.test': { siteId: LIVE, status: 'suspended', livePublishN: 2 },
    'new.kotobacms.test': { siteId: LIVE, status: 'pending_approval', livePublishN: null },
  };
  const get = (host: string, url: string, headers: Record<string, string> = {}) =>
    server.inject({ url, headers: { host, ...headers } });
  const hits: Hit[] = [];

  beforeAll(async () => {
    liveDir = await mkdtemp(path.join(tmpdir(), 'kotoba-live-'));
    const root = path.join(liveDir, 'published', LIVE);
    const snap = path.join(root, '2');
    await mkdir(path.join(snap, 'blog'), { recursive: true });
    await mkdir(path.join(root, '1'), { recursive: true });
    await writeFile(path.join(root, '1', 'index.html'), 'old version');
    await writeFile(
      path.join(snap, 'index.html'),
      `<html><body>${'Live home '.repeat(300)}</body></html>`,
    );
    await writeFile(path.join(snap, 'about.html'), '<html><body>About</body></html>');
    await writeFile(path.join(snap, 'blog', 'index.html'), '<html><body>Blog</body></html>');
    await writeFile(path.join(snap, '404.html'), '<html><body>Lost?</body></html>');
    await writeFile(path.join(snap, 'style.css'), 'body{}');
    await symlink('2', path.join(root, 'current'));
    // The draft must never leak into the live site.
    await mkdir(path.join(liveDir, 'sites', LIVE, 'repo'), { recursive: true });
    await writeFile(path.join(liveDir, 'sites', LIVE, 'repo', 'draft.html'), 'draft');
    const variants = path.join(liveDir, 'media', LIVE, 'variants', MEDIA);
    await mkdir(variants, { recursive: true });
    await writeFile(path.join(variants, 'w640.webp'), 'RIFFxxxxWEBP');
    server = await buildSiteServer({
      baseDomain: 'kotobacms.test',
      dataDir: liveDir,
      previewTokenSecret: SECRET,
      lookupSite: async (host) => sites[host] ?? null,
      now: () => NOW,
      recordHit: async (hit) => {
        hits.push(hit);
      },
    });
  });
  afterAll(async () => {
    await server.close();
    await rm(liveDir, { recursive: true, force: true });
  });

  it('counts page views of live sites, not files, redirects or previews', async () => {
    hits.length = 0;
    const ua = { 'user-agent': 'Mozilla/5.0 Firefox/130.0', referer: 'https://example.org/x' };
    const home = await get('shop.kotobacms.test', '/?utm=1', ua);
    await get('shop.kotobacms.test', '/', { ...ua, 'if-none-match': home.headers.etag as string });
    await get('shop.kotobacms.test', '/about', ua);
    await get('shop.kotobacms.test', '/nope', ua);
    await get('shop.kotobacms.test', '/favicon.ico', ua);
    await get('shop.kotobacms.test', '/style.css', ua);
    await get('shop.kotobacms.test', `/media/${MEDIA}/w640.webp`, ua);
    await get('shop.kotobacms.test', '/blog', ua);
    await server.inject({
      method: 'HEAD',
      url: '/about',
      headers: { host: 'shop.kotobacms.test' },
    });
    await get('down.kotobacms.test', '/', ua);
    await get('preview.kotobacms.test', '/', ua);
    expect(hits.map((h) => [h.url, h.status])).toEqual([
      ['/?utm=1', 200],
      ['/', 200],
      ['/about', 200],
      ['/nope', 404],
    ]);
    expect(hits[0]).toMatchObject({
      siteId: LIVE,
      host: 'shop.kotobacms.test',
      userAgent: ua['user-agent'],
      referer: 'https://example.org/x',
    });
    expect(hits[0]!.ip).toBeTruthy();
  });

  it('redirects every other hostname to the primary one, path and query kept', async () => {
    hits.length = 0;
    const res = await get('moved.kotobacms.test', '/about?x=1');
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe('https://www.shop.example/about?x=1');
    const apex = await get('shop.example', '/');
    expect(apex.statusCode).toBe(301);
    expect(apex.headers.location).toBe('https://www.shop.example/');
    const primary = await get('www.shop.example', '/about');
    expect(primary.statusCode).toBe(200);
    expect(primary.body).toContain('About');
    // Redirects are not page views.
    expect(hits.map((h) => h.host)).toEqual(['www.shop.example']);
  });

  it('serves the current snapshot with static-site headers', async () => {
    const res = await get('SHOP.kotobacms.test:443', '/');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Live home');
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['cache-control']).toBe('public, max-age=0, must-revalidate');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['content-security-policy']).toBe("frame-ancestors 'self'");
    expect(res.body).not.toContain('kotoba:preview-location');

    const etag = res.headers.etag as string;
    expect((await get('shop.kotobacms.test', '/', { 'if-none-match': etag })).statusCode).toBe(304);
    expect((await get('shop.kotobacms.test', '/about')).body).toContain('About');
    // Stylesheets keep their name across publishes: always revalidated, cheaply.
    const css = await get('shop.kotobacms.test', '/style.css');
    expect(css.headers['cache-control']).toBe('public, max-age=0, must-revalidate');
    const cssTag = css.headers.etag as string;
    expect(
      (await get('shop.kotobacms.test', '/style.css', { 'if-none-match': cssTag })).statusCode,
    ).toBe(304);
  });

  it('compresses text responses', async () => {
    const res = await get('shop.kotobacms.test', '/', { 'accept-encoding': 'br, gzip' });
    expect(res.headers['content-encoding']).toBe('br');
  });

  it('redirects directories, serves 404.html and immutable media', async () => {
    const dir = await get('shop.kotobacms.test', '/blog?x=1');
    expect(dir.statusCode).toBe(301);
    expect(dir.headers.location).toBe('/blog/?x=1');
    const missing = await get('shop.kotobacms.test', '/nope');
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toContain('Lost?');
    const img = await get('shop.kotobacms.test', `/media/${MEDIA}/w640.webp`);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    expect(img.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('never serves drafts, hidden files or other snapshots by path', async () => {
    for (const url of ['/draft.html', '/../1/index.html', '/%2e%2e/1/index.html', '/.git/config']) {
      const res = await get('shop.kotobacms.test', url);
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('old version');
      expect(res.body).not.toContain('draft');
    }
  });

  it('gives the suspended-site page its own strict policy', async () => {
    const res = await get('down.kotobacms.test', '/');
    expect(res.statusCode).toBe(503);
    expect(res.headers['content-security-policy']).toBe(ERROR_PAGE_CSP);
  });

  it('shows a neutral page for suspended sites and 404 for unknown or unpublished ones', async () => {
    const down = await get('down.kotobacms.test', '/');
    expect(down.statusCode).toBe(503);
    expect(down.body).toContain('Site unavailable');
    expect(down.body).not.toContain('Live home');
    for (const host of ['new.kotobacms.test', 'unknown.kotobacms.test']) {
      const res = await get(host, '/');
      expect(res.statusCode).toBe(404);
      expect(res.body).toContain('Site not found');
    }
    // The preview host is not a site.
    expect((await get('preview.kotobacms.test', '/')).statusCode).toBe(404);
  });
});

describe('server errors', () => {
  it('answers with a page and a reference, never the error message', async () => {
    const app = await buildSiteServer({
      baseDomain: 'kotobacms.test',
      dataDir: '/nonexistent',
      previewTokenSecret: 'p'.repeat(32),
      lookupSite: async () => {
        throw new Error('connect ECONNREFUSED postgres:5432');
      },
    });
    const res = await app.inject({ url: '/', headers: { host: 'shop.kotobacms.test' } });
    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Something went wrong');
    expect(res.body).not.toMatch(/ECONNREFUSED|postgres|Error:/);
    expect(res.body).toMatch(/Reference <code>[0-9a-f-]{36}<\/code>/);
    await app.close();
  });
});
