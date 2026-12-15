import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { loadConfig, type Database } from '@kotoba/core';
import { ERROR_PAGE_CSP } from '@kotoba/shared';
import { buildServer } from './server.js';

const config = loadConfig({
  BASE_DOMAIN: 'kotobacms.test',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  SESSION_SECRET: 's'.repeat(32),
  PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
});

let dbUp = true;
const fakeDatabase = {
  db: {} as Database['db'],
  pool: {} as Database['pool'],
  ping: async () => dbUp,
  close: async () => {},
} satisfies Database;

const editorDist = fileURLToPath(new URL('./__fixtures__/editor', import.meta.url));
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({ config, database: fakeDatabase, editorDist });
  app.get('/boom', async () => {
    throw new Error('secret detail at /data/sites/x');
  });
});
afterAll(() => app.close());

const get = (host: string, url: string) => app.inject({ method: 'GET', url, headers: { host } });

describe('host routing', () => {
  it('serves the landing page on the base domain only', async () => {
    const res = await get('kotobacms.test', '/');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Build your website by talking to it.');
    expect(res.body).toContain('https://app.kotobacms.test/register');
    // Hacking-Lab look with a theme switch: stylesheet and script by content hash.
    const css = /href="(\/assets\/platform\.css\?v=[0-9a-f]{10})"/.exec(res.body)![1]!;
    const js = /src="(\/assets\/theme\.js\?v=[0-9a-f]{10})"/.exec(res.body)![1]!;
    expect(res.body).toContain('class="theme-toggle"');
    const sheet = await get('kotobacms.test', css);
    expect(sheet.body).toContain('--bg: #0c1222');
    expect(sheet.headers['cache-control']).toContain('immutable');
    const script = await get('kotobacms.test', js);
    expect(script.headers['content-type']).toContain('text/javascript');
    expect(script.body).toContain("'kotoba.theme'");

    expect((await get('evil.example.com', '/')).statusCode).toBe(404);
    expect((await get('forms.kotobacms.test', '/')).statusCode).toBe(404);
  });

  it('serves the legal pages from the repository on the landing host', async () => {
    for (const [url, title] of [
      ['/imprint', 'Imprint'],
      ['/privacy', 'Privacy policy'],
      ['/terms', 'Terms of service'],
    ] as const) {
      const res = await get('kotobacms.test', url);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(`<h1>${title}</h1>`);
    }
    expect((await get('app.kotobacms.test', '/imprint')).body).not.toContain('<h1>Imprint</h1>');
  });

  it('matches hosts case-insensitively and with a port', async () => {
    expect((await get('KOTOBACMS.test:443', '/')).statusCode).toBe(200);
  });

  it('serves the editor SPA with fallback and hashed assets on the app host', async () => {
    const index = await get('app.kotobacms.test', '/sites/123');
    expect(index.statusCode).toBe(200);
    expect(index.body).toContain('<title>editor</title>');
    expect(index.headers['cache-control']).toBe('no-cache');

    const asset = await get('app.kotobacms.test', '/assets/app-abc.js');
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');

    expect((await get('app.kotobacms.test', '/api/health')).json()).toEqual({
      status: 'ok',
      milestone: 'M5',
    });
    expect((await get('app.kotobacms.test', '/api/nope')).statusCode).toBe(404);
  });

  it('does not serve files outside the editor build', async () => {
    const res = await get('app.kotobacms.test', '/..%2f..%2fpackage.json');
    expect(res.body).not.toContain('"name"');
    // Malformed percent-encoding is rejected by Fastify before routing.
    expect((await get('app.kotobacms.test', '/%E0%A4%A')).statusCode).toBe(400);
  });

  it('does not serve the editor on the landing host', async () => {
    expect((await get('kotobacms.test', '/sites/123')).statusCode).toBe(404);
  });
});

describe('error pages', () => {
  it('answers unknown pages with a styled 404 page', async () => {
    const res = await get('kotobacms.test', '/nope');
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Page not found');
    expect(res.headers['content-security-policy']).toBe(ERROR_PAGE_CSP);
  });

  it('never shows error messages or stack traces, only a reference', async () => {
    const res = await get('kotobacms.test', '/boom');
    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Something went wrong');
    expect(res.body).not.toMatch(/secret detail|\/data\/|at .*\.js|Error:/);
    expect(res.body).toMatch(/Reference <code>[0-9a-f-]{36}<\/code>/);
  });

  it('keeps JSON errors for the API', async () => {
    const res = await get('app.kotobacms.test', '/api/nope');
    expect(res.headers['content-type']).toContain('application/json');
  });
});

describe('security headers', () => {
  it('sets CSP, HSTS and related headers', async () => {
    const res = await get('kotobacms.test', '/');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['content-security-policy']).toContain(
      'frame-src https://preview.kotobacms.test',
    );
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('health', () => {
  it('reports liveness and readiness on any host', async () => {
    expect((await get('localhost:3000', '/healthz')).json()).toEqual({ status: 'ok' });
    dbUp = false;
    expect((await get('localhost:3000', '/readyz')).statusCode).toBe(503);
    dbUp = true;
    expect((await get('localhost:3000', '/readyz')).statusCode).toBe(200);
  });
});

describe('superadmin setup', () => {
  it('rejects malformed tokens without touching the database', async () => {
    const res = await get('app.kotobacms.test', '/setup/not-a-token');
    expect(res.statusCode).toBe(404);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('rejects cross-origin posts', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/setup/${'a'.repeat(43)}`,
      headers: {
        host: 'app.kotobacms.test',
        origin: 'https://evil.example.com',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: 'password=x&confirm=x',
    });
    expect(res.statusCode).toBe(403);
  });

  it('is only served on the app host', async () => {
    expect((await get('kotobacms.test', `/setup/${'a'.repeat(43)}`)).statusCode).toBe(404);
  });
});
