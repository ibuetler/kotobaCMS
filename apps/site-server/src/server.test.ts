import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPreviewToken } from '@kotoba/core';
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
let app: ReturnType<typeof buildSiteServer>;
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
  app = buildSiteServer({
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
    expect(res.headers['content-security-policy']).toBeUndefined();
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
  });
});
