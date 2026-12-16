import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  loadConfig,
  MemoryMailer,
  schema,
  siteRepoDir,
  templateFilesDir,
  totpCode,
  totpStep,
  type Database,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = 'tangerine-violin-42';

describe.skipIf(!url)('admin templates (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;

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
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-templates-'));
    mailer = new MemoryMailer();
    const config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
    });
    app = await buildServer({ config, database, editorDist: '/nonexistent', mailer });
  });

  async function member(name: string) {
    const c = await new Client(app).boot();
    await c.post('/api/auth/register', {
      username: name,
      email: `${name}@example.com`,
      password: PASSWORD,
      acceptTerms: true,
    });
    await flush();
    const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
    await c.post('/api/auth/verify-email', { token });
    return c;
  }
  async function superadmin() {
    const c = await member('zoe');
    await database.db
      .update(schema.users)
      .set({ isSuperadmin: true })
      .where(eq(schema.users.username, 'zoe'));
    const setup = await c.post('/api/account/totp/setup', { password: PASSWORD });
    const secret = setup.json().secret as string;
    await c.post('/api/account/totp/confirm', { code: totpCode(secret, totpStep(new Date())) });
    return c;
  }
  const newSite = (c: Client, label: string, profile = 'blog') =>
    c.post('/api/sites', {
      name: label,
      label,
      profile,
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });

  const exists = async (p: string) => Boolean(await stat(p).catch(() => null));
  type Tpl = {
    id: string;
    name: string;
    hidden: boolean;
    changed: boolean;
    sites: number;
    draftSiteId: string | null;
  };
  const list = async (c: Client) => (await c.get('/api/admin/templates')).json().templates as Tpl[];
  const wizard = async (c: Client) =>
    ((await c.get('/api/catalog')).json().profiles as { id: string; name: string }[]).map(
      (p) => p.id,
    );

  it('is for superadmins only', async () => {
    const alice = await member('alice');
    expect((await alice.get('/api/admin/templates')).statusCode).toBe(403);
    expect((await alice.post('/api/admin/templates/blog/draft', {})).statusCode).toBe(403);
  });

  it('edits a template in a draft site, saves it for new sites, duplicates and resets', async () => {
    const root = await superadmin();
    const alice = await member('alice');

    const builtins = await list(root);
    expect(builtins.map((x) => x.id)).toEqual(['blog', 'product', 'company', 'portfolio']);
    expect(builtins[0]).toMatchObject({ name: 'Blog', changed: false, hidden: false, sites: 0 });

    // Details: the wizard shows the new name at once.
    expect(
      (
        await root.req('PUT', '/api/admin/templates/blog', {
          name: 'Journal',
          prompt: 'Keep posts short.',
        })
      ).statusCode,
    ).toBe(200);
    const profiles = (await alice.get('/api/catalog')).json().profiles as { name: string }[];
    expect(profiles[0]!.name).toBe('Journal');
    expect(
      (await root.req('PUT', '/api/admin/templates/blog', { previewSvg: '<b>no</b>' })).json(),
    ).toMatchObject({ error: 'template_invalid_svg' });

    // A draft site: placeholders stay, nobody else sees it, it cannot be published.
    const opened = await root.post('/api/admin/templates/blog/draft', {});
    expect(opened.statusCode).toBe(201);
    const draftId = opened.json().siteId as string;
    expect((await root.post('/api/admin/templates/blog/draft', {})).json().siteId).toBe(draftId);
    expect((await root.get(`/api/sites/${draftId}`)).json().site.template).toEqual({
      id: 'blog',
      name: 'Journal',
    });
    expect((await alice.get(`/api/sites/${draftId}`)).statusCode).toBe(404);
    expect((await root.get('/api/sites')).json().sites).toEqual([]);
    expect((await root.post(`/api/sites/${draftId}/publish`, {})).json()).toMatchObject({
      error: 'template_site',
    });
    const repo = siteRepoDir(dataDir, draftId);
    expect(await readFile(path.join(repo, 'index.html'), 'utf8')).toContain('{{site.name}}');

    // What the AI would do: change the home page and add a page, then save.
    await writeFile(
      path.join(repo, 'index.html'),
      '<!doctype html><title>{{site.name}}</title><h1>Fresh start for {{site.name}}</h1>',
    );
    await writeFile(path.join(repo, 'now.html'), '<h1>Now</h1>');
    expect((await root.post('/api/admin/templates/blog/save', {})).statusCode).toBe(200);
    const saved = templateFilesDir(dataDir, 'blog');
    expect(await exists(path.join(saved, 'now.html'))).toBe(true);
    expect(await exists(path.join(saved, 'assets', 'site.css'))).toBe(true);
    expect(await exists(path.join(saved, 'assets', 'theme.css'))).toBe(false);
    expect(await exists(path.join(saved, '.git'))).toBe(false);

    // New sites start from the saved version, with the placeholders filled in.
    const siteId = (await newSite(alice, 'alice')).json().site.id as string;
    const home = await readFile(path.join(siteRepoDir(dataDir, siteId), 'index.html'), 'utf8');
    expect(home).toContain('Fresh start for alice');
    expect(await exists(path.join(siteRepoDir(dataDir, siteId), 'now.html'))).toBe(true);
    expect((await list(root))[0]).toMatchObject({ changed: true, sites: 1, draftSiteId: draftId });

    // A copy starts hidden; once visible, members can use it.
    const copy = await root.post('/api/admin/templates/blog/duplicate', { name: 'Shop News' });
    expect(copy.statusCode).toBe(201);
    expect(copy.json().id).toBe('shop-news');
    expect(await wizard(alice)).not.toContain('shop-news');
    expect((await newSite(alice, 'alice2', 'shop-news')).statusCode).toBe(400);
    await root.req('PUT', '/api/admin/templates/shop-news', { hidden: false });
    expect(await wizard(alice)).toContain('shop-news');
    expect((await root.get('/api/profiles/shop-news/preview.svg')).statusCode).toBe(200);
    expect((await newSite(alice, 'alice2', 'shop-news')).statusCode).toBe(201);
    expect((await root.req('DELETE', '/api/admin/templates/shop-news')).json()).toMatchObject({
      error: 'template_in_use',
    });
    expect((await root.req('DELETE', '/api/admin/templates/blog')).json()).toMatchObject({
      error: 'template_builtin',
    });

    // Reset: back to the repository version, and the draft is gone.
    expect((await root.post('/api/admin/templates/blog/reset', {})).statusCode).toBe(200);
    const blog = (await list(root))[0]!;
    expect(blog).toMatchObject({ name: 'Blog', changed: false, draftSiteId: null });
    expect((await root.get(`/api/sites/${draftId}`)).statusCode).toBe(404);
    const bob = await member('bob');
    const bobSite = (await newSite(bob, 'bob')).json().site.id as string;
    expect(await exists(path.join(siteRepoDir(dataDir, bobSite), 'now.html'))).toBe(false);

    // An unused custom template can be deleted.
    await root.post('/api/admin/templates/shop-news/duplicate', { name: 'Spare' });
    expect((await root.req('DELETE', '/api/admin/templates/spare')).statusCode).toBe(200);
    expect((await list(root)).map((x) => x.id)).not.toContain('spare');

    const actions = (
      await database.db.select({ action: schema.auditLog.action }).from(schema.auditLog)
    ).map((r) => r.action);
    for (const a of [
      'template.update',
      'template.edit',
      'template.save',
      'template.duplicate',
      'template.reset',
      'template.delete',
    ])
      expect(actions).toContain(a);
  });

  it('keeps the last visible template in the wizard', async () => {
    const root = await superadmin();
    for (const id of ['blog', 'portfolio', 'company'])
      expect(
        (await root.req('PUT', `/api/admin/templates/${id}`, { hidden: true })).statusCode,
      ).toBe(200);
    expect(
      (await root.req('PUT', '/api/admin/templates/product', { hidden: true })).json(),
    ).toMatchObject({
      error: 'template_last_visible',
    });
  });
});
