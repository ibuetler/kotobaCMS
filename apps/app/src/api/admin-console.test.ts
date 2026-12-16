import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { loadConfig, MemoryMailer, schema, totpCode, totpStep, type Database } from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = 'tangerine-violin-42';

describe.skipIf(!url)('admin console (integration)', () => {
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
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-console-'));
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
  const newSite = (c: Client, label: string) =>
    c.post('/api/sites', {
      name: label,
      label,
      profile: 'blog',
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });

  it('is for superadmins only', async () => {
    const alice = await member('alice');
    for (const p of ['overview', 'users', 'tokens', 'audit', 'settings'])
      expect((await alice.get(`/api/admin/${p}`)).statusCode).toBe(403);
  });

  it('shows the overview and lets superadmins manage users, tokens and settings', async () => {
    const root = await superadmin();
    const alice = await member('alice');
    await member('bob');
    const siteId = (await newSite(alice, 'alice')).json().site.id as string;
    const aliceId = (
      await database.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.username, 'alice'))
    )[0]!.id;
    await database.db.insert(schema.tokenLedger).values({
      siteId,
      userId: aliceId,
      kind: 'agent',
      provider: 'openai',
      model: 'm',
      inputTokens: 1200,
      outputTokens: 34,
    });

    const overview = (await root.get('/api/admin/overview')).json();
    expect(overview).toMatchObject({
      users: 3,
      sites: 1,
      tokens: { used: 1234, cap: null, reached: false },
      topSites: [{ id: siteId, name: 'alice', tokens: 1234 }],
      openRequests: 0,
    });

    // users: search and the free flag
    const found = (await root.get('/api/admin/users?q=ALI')).json().users;
    expect(found).toEqual([
      expect.objectContaining({ username: 'alice', sites: 1, isFree: false }),
    ]);
    expect((await root.get('/api/admin/users?q=%25')).json().users).toEqual([]);
    expect((await root.post(`/api/admin/users/${aliceId}/free`, { free: true })).json()).toEqual({
      isFree: true,
    });
    let row = (await root.get('/api/admin/tokens')).json().sites[0];
    expect(row).toMatchObject({ id: siteId, owner: 'alice', free: true, used: 1234 });
    await root.post(`/api/admin/users/${aliceId}/free`, { free: false });

    // per-site allowance and credits
    expect(
      (await root.post(`/api/admin/sites/${siteId}/allowance`, { allowance: 1000 })).statusCode,
    ).toBe(200);
    row = (await root.get('/api/admin/tokens')).json().sites[0];
    expect(row).toMatchObject({ allowance: 1000, customAllowance: true, blocked: true });
    expect((await root.post(`/api/admin/sites/${siteId}/credits`, { amount: 0 })).statusCode).toBe(
      400,
    );
    const credit = await root.post(`/api/admin/sites/${siteId}/credits`, {
      amount: 5000,
      reference: 'INV-7',
      note: 'Bank transfer',
    });
    expect(credit.statusCode).toBe(201);
    const detail = (await root.get(`/api/admin/sites/${siteId}/tokens`)).json();
    expect(detail.quota).toMatchObject({ credits: 5000, blocked: false, allowance: 1000 });
    expect(detail.credits[0]).toMatchObject({
      kind: 'topup',
      amount: 5000,
      reference: 'INV-7',
      createdBy: 'zoe',
    });
    // back to the default
    await root.post(`/api/admin/sites/${siteId}/allowance`, { allowance: null });
    expect((await root.get(`/api/admin/sites/${siteId}/tokens`)).json().quota).toMatchObject({
      allowance: 500_000,
      customAllowance: false,
    });

    // settings: validated, and reserved names stop new sites
    const current = (await root.get('/api/admin/settings')).json();
    expect(current.settings['translation.monthlyCharacters']).toBe(500_000);
    expect(current.translation).toMatchObject({ deepl: false, used: 0, limit: 500_000 });
    const bad = await root.req('PUT', '/api/admin/settings', { 'tokens.warnPercent': 10 });
    expect(bad.statusCode).toBe(400);
    const saved = await root.req('PUT', '/api/admin/settings', {
      'tokens.freePerMonth': 2000,
      'hostnames.reserved': ['shop', 'news'],
    });
    expect(saved.json().settings).toMatchObject({
      'tokens.freePerMonth': 2000,
      'hostnames.reserved': ['shop', 'news'],
    });
    expect((await alice.get('/api/sites/label-check?label=shop')).json()).toMatchObject({
      available: false,
    });
    expect((await newSite(alice, 'shop')).statusCode).toBe(400);
    expect((await alice.get(`/api/sites/${siteId}/tokens`)).json().allowance).toBe(2000);
    // a cap, then no cap again
    await root.req('PUT', '/api/admin/settings', { 'tokens.globalCap': 5_000_000 });
    const uncapped = await root.req('PUT', '/api/admin/settings', { 'tokens.globalCap': null });
    expect(uncapped.statusCode).toBe(200);
    expect(uncapped.json().settings['tokens.globalCap']).toBeNull();

    // everything above is in the audit log, newest first, with filters and paging
    const audit = (await root.get('/api/admin/audit')).json();
    expect(audit.entries.map((e: { action: string }) => e.action).slice(0, 8)).toEqual([
      'settings.update',
      'settings.update',
      'settings.update',
      'site.allowance',
      'site.credits',
      'site.allowance',
      'user.unfree',
      'user.free',
    ]);
    expect(audit.entries[0]).toMatchObject({ actor: 'zoe', targetType: 'settings' });
    const credits = (await root.get('/api/admin/audit?action=site.cred')).json().entries;
    expect(credits).toHaveLength(1);
    expect(credits[0].details).toEqual({ amount: 5000, reference: 'INV-7' });
    expect((await root.get('/api/admin/audit?actor=nobody')).json().entries).toEqual([]);
    const older = (await root.get(`/api/admin/audit?before=${audit.entries[3].id}`)).json();
    expect(older.entries[0].id).toBe(audit.entries[4].id);
  });
});
