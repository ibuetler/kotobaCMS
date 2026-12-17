import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  loadConfig,
  MemoryMailer,
  purgeDeletedSites,
  schema,
  siteRepoDir,
  StatsRecorder,
  verifyPreviewToken,
  type Database,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('sites API (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;
  const clock = new Date('2026-12-14T12:00:00Z');
  const config = () =>
    loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
    });

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await app?.close();
    await database?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await app?.close();
    await truncateAll(database);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-sites-'));
    mailer = new MemoryMailer();
    app = await buildServer({
      config: config(),
      database,
      editorDist: '/nonexistent',
      mailer,
      now: () => clock,
    });
  });

  async function user(name: string, verify = true) {
    const c = await new Client(app).boot();
    await c.post('/api/auth/register', {
      username: name,
      email: `${name}@example.com`,
      password: 'tangerine-violin-42',
      acceptTerms: true,
    });
    if (verify) {
      await flush();
      const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
      await c.post('/api/auth/verify-email', { token });
    }
    return c;
  }

  const site = {
    name: 'Alice writes',
    label: 'alice',
    profile: 'company',
    palette: { presetId: 'teal' },
    contentLanguage: 'en',
  };

  it('requires a session everywhere', async () => {
    const c = await new Client(app).boot();
    for (const p of [
      '/api/catalog',
      '/api/sites',
      '/api/sites/label-check?label=x',
      '/api/profiles/blog/preview.svg',
    ]) {
      expect((await c.get(p)).statusCode, p).toBe(401);
    }
    expect((await c.post('/api/sites', site)).statusCode).toBe(401);
  });

  it('serves the wizard catalog, colored thumbnails', async () => {
    const c = await user('alice');
    const cat = (await c.get('/api/catalog')).json();
    expect(cat.profiles.map((p: { id: string }) => p.id)).toEqual([
      'blog',
      'product',
      'company',
      'portfolio',
    ]);
    expect(cat.presets[0]).toMatchObject({ id: 'ember', name: 'Ember', presetId: 'ember' });
    expect(cat.presets[0].light.primary).toMatch(/^#[0-9a-f]{6}$/);
    expect(cat.baseDomain).toBe('kotobacms.test');

    const svg = await c.get('/api/profiles/blog/preview.svg?primary=%23ff0000');
    expect(svg.headers['content-type']).toBe('image/svg+xml');
    expect(svg.body).toContain('<svg');
    expect(svg.body).not.toContain('{{');
    expect((await c.get('/api/profiles/nope/preview.svg')).statusCode).toBe(404);
  });

  it('creates a site, lists it and mints preview URLs', async () => {
    const c = await user('alice');
    expect((await c.get('/api/sites/label-check?label=Alice')).json()).toEqual({ available: true });
    const res = await c.post('/api/sites', site);
    expect(res.statusCode).toBe(201);
    const created = res.json().site;
    expect(created).toMatchObject({
      name: 'Alice writes',
      status: 'draft',
      role: 'owner',
      hostname: 'alice.kotobacms.test',
    });
    expect(existsSync(path.join(siteRepoDir(dataDir, created.id), 'services.html'))).toBe(true);

    expect((await c.get('/api/sites/label-check?label=alice')).json()).toEqual({
      available: false,
      reason: 'taken',
    });
    expect((await c.get('/api/sites')).json()).toMatchObject({
      sites: [{ id: created.id, hostname: 'alice.kotobacms.test' }],
      limit: 10,
    });
    const detail = (await c.get(`/api/sites/${created.id}`)).json().site;
    expect(detail.palette.presetId).toBe('teal');
    const thumb = await c.get(`/api/sites/${created.id}/thumbnail.svg`);
    expect(thumb.headers['content-type']).toBe('image/svg+xml');
    expect(thumb.body).toContain(detail.palette.light.primary);

    const prev = (await c.post(`/api/sites/${created.id}/preview-token`)).json();
    const m = /^https:\/\/preview\.kotobacms\.test\/s\/([\w-]+\.[\w-]+)\/$/.exec(prev.url);
    expect(m).not.toBeNull();
    expect(verifyPreviewToken(m![1]!, 'p'.repeat(32), clock)).toMatchObject({ siteId: created.id });
  });

  it('maps validation errors to fields', async () => {
    const c = await user('alice');
    const taken = await c.post('/api/sites', site);
    expect(taken.statusCode).toBe(201);
    expect((await c.post('/api/sites', site)).json()).toEqual({
      error: 'site_taken',
      field: 'label',
    });
    expect((await c.post('/api/sites', { ...site, label: 'app' })).json()).toEqual({
      error: 'site_reserved',
      field: 'label',
    });
    expect(
      (await c.post('/api/sites', { ...site, label: 'shop', profile: 'shop' })).json(),
    ).toEqual({ error: 'site_invalid', field: 'profile' });
    expect(
      (await c.post('/api/sites', { ...site, palette: { presetId: 'a', primary: '#000000' } }))
        .statusCode,
    ).toBe(400);
  });

  it('requires a verified email', async () => {
    const c = await user('bob', false);
    const res = await c.post('/api/sites', site);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'email_unverified' });
  });

  it('keeps sites private to their members', async () => {
    const alice = await user('alice');
    const id = (await alice.post('/api/sites', site)).json().site.id;
    const bob = await user('bob');
    expect((await bob.get(`/api/sites/${id}`)).statusCode).toBe(404);
    expect((await bob.get(`/api/sites/${id}/thumbnail.svg`)).statusCode).toBe(404);
    expect((await bob.post(`/api/sites/${id}/preview-token`)).statusCode).toBe(404);
    expect((await bob.get('/api/sites')).json().sites).toEqual([]);
  });

  it('deletes a site, restores it within 30 days and removes it after', async () => {
    const alice = await user('alice');
    const id = (await alice.post('/api/sites', site)).json().site.id as string;
    const bob = await user('bob');
    const confirm = { confirm: 'alice.kotobacms.test' };
    expect((await bob.req('DELETE', `/api/sites/${id}`, confirm)).statusCode).toBe(404);
    expect((await alice.req('DELETE', `/api/sites/${id}`, { confirm: 'alice' })).json()).toEqual({
      error: 'site_delete_confirm',
      field: 'confirm',
    });

    expect((await alice.req('DELETE', `/api/sites/${id}`, confirm)).statusCode).toBe(200);
    expect((await alice.get(`/api/sites/${id}`)).statusCode).toBe(404);
    expect((await alice.get('/api/sites')).json().sites).toEqual([]);
    expect((await alice.get('/api/sites/deleted')).json().sites).toEqual([
      {
        id,
        name: 'Alice writes',
        hostname: 'alice.kotobacms.test',
        deletedAt: clock.toISOString(),
        purgeAt: '2027-01-13T12:00:00.000Z',
      },
    ]);
    expect((await bob.get('/api/sites/deleted')).json().sites).toEqual([]);
    // The address stays reserved while the site can come back.
    expect((await alice.get('/api/sites/label-check?label=alice')).json().available).toBe(false);

    expect((await bob.post(`/api/sites/${id}/restore`)).statusCode).toBe(404);
    expect((await alice.post(`/api/sites/${id}/restore`)).statusCode).toBe(200);
    expect((await alice.get(`/api/sites/${id}`)).json().site.status).toBe('draft');
    expect((await alice.get('/api/sites/deleted')).json().sites).toEqual([]);

    await alice.req('DELETE', `/api/sites/${id}`, confirm);
    const deps = (days: number) => ({
      db: database.db,
      config: { DATA_DIR: dataDir },
      now: () => new Date(clock.getTime() + days * 24 * 60 * 60 * 1000),
    });
    expect(await purgeDeletedSites(deps(29))).toEqual([]);
    expect(existsSync(siteRepoDir(dataDir, id))).toBe(true);
    expect(await purgeDeletedSites(deps(31))).toEqual([id]);
    expect(existsSync(siteRepoDir(dataDir, id))).toBe(false);
    expect((await alice.post(`/api/sites/${id}/restore`)).statusCode).toBe(404);
    expect((await alice.get('/api/sites/label-check?label=alice')).json()).toEqual({
      available: true,
    });
  });
  it('shows visitor statistics to members only', async () => {
    const alice = await user('alice');
    const id = (await alice.post('/api/sites', site)).json().site.id as string;
    const stats = new StatsRecorder({ db: database.db, now: () => clock, country: () => 'CH' });
    await stats.record({
      siteId: id,
      host: 'alice.kotobacms.test',
      url: '/about',
      status: 200,
      ip: '203.0.113.9',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      referer: undefined,
    });
    await stats.flush();

    const res = (await alice.get(`/api/sites/${id}/stats?days=7`)).json();
    expect(res.published).toBe(false);
    expect(res.stats.days).toHaveLength(7);
    expect(res.stats.totals).toEqual({ views: 1, visitors: 1 });
    expect(res.stats.top.page).toEqual([{ key: '/about', count: 1 }]);
    expect(res.stats.top.country).toEqual([{ key: 'CH', count: 1 }]);
    expect((await alice.get(`/api/sites/${id}/stats`)).json().stats.days).toHaveLength(30);
    expect((await alice.get(`/api/sites/${id}/stats?days=5`)).json().stats.days).toHaveLength(30);
    const bob = await user('bob');
    expect((await bob.get(`/api/sites/${id}/stats`)).statusCode).toBe(404);
  });
  it('deletes the own account and takes alone-owned sites offline', async () => {
    const alice = await user('alice');
    const id = (await alice.post('/api/sites', site)).json().site.id as string;
    const wrong = await alice.post('/api/account/delete', { password: 'nope-nope-nope' });
    expect(wrong.statusCode).toBe(403);
    const res = await alice.post('/api/account/delete', { password: 'tangerine-violin-42' });
    expect(res.statusCode).toBe(200);
    expect(res.json().purgeAt).toBe('2027-01-13T12:00:00.000Z');
    expect((await alice.get('/api/sites')).statusCode).toBe(401);
    const [row] = await database.db.select().from(schema.sites).where(eq(schema.sites.id, id));
    expect(row!.status).toBe('deleted');
    await flush();
    expect(mailer.last('alice@example.com')!.subject).toBe('Your kotobaCMS account was deleted');
  });
});
