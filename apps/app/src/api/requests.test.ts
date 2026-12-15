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

describe.skipIf(!url)('feature requests (integration)', () => {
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
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-requests-'));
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

  it('lets members send requests that superadmins see, answer and close', async () => {
    const root = await superadmin();
    const alice = await member('alice');
    const site = await alice.post('/api/sites', {
      name: 'Alice',
      label: 'alice',
      profile: 'blog',
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });
    const siteId = site.json().site.id as string;

    const sent = await alice.post('/api/requests', {
      title: 'Read external pages',
      body: 'Let the AI read my bio from another website.',
      siteId,
    });
    expect(sent.statusCode).toBe(201);
    expect(sent.json().request).toMatchObject({ status: 'open', siteName: 'Alice' });
    const id = sent.json().request.id as string;
    // Superadmins are told by email.
    const notice = mailer.last('zoe@example.com')!;
    expect(notice.subject).toBe('Feature request: Read external pages');
    expect(notice.text).toContain('alice sent a feature request while editing "Alice"');
    expect(notice.text).toContain(`https://app.kotobacms.test/admin?tab=requests&request=${id}`);

    const open = (await root.get('/api/admin/requests')).json().requests;
    expect(open).toEqual([
      expect.objectContaining({ id, username: 'alice', siteName: 'Alice', siteId }),
    ]);

    const update = await root.post(`/api/admin/requests/${id}`, {
      status: 'planned',
      reply: 'Good idea, we are on it.',
    });
    expect(update.statusCode).toBe(200);
    const told = mailer.last('alice@example.com')!;
    expect(told.subject).toBe('Your feature request: Planned');
    expect(told.text).toContain('Good idea, we are on it.');
    expect((await alice.get('/api/requests')).json().requests[0]).toMatchObject({
      status: 'planned',
      reply: 'Good idea, we are on it.',
    });

    // Done requests move to the closed list; an unchanged save sends no email.
    await root.post(`/api/admin/requests/${id}`, { status: 'done' });
    expect((await root.get('/api/admin/requests')).json().requests).toEqual([]);
    expect((await root.get('/api/admin/requests?state=closed')).json().requests).toHaveLength(1);
    expect((await root.get('/api/admin/requests?state=all')).json().requests).toHaveLength(1);
    expect((await root.get(`/api/admin/requests/${id}`)).json().request).toMatchObject({
      id,
      status: 'done',
      username: 'alice',
      updatedBy: 'zoe',
      reply: 'Good idea, we are on it.',
    });
    expect((await root.get(`/api/admin/requests/${crypto.randomUUID()}`)).statusCode).toBe(404);
    expect((await alice.get(`/api/admin/requests/${id}`)).statusCode).toBe(403);
    const count = mailer.sent.length;
    await root.post(`/api/admin/requests/${id}`, { status: 'done' });
    expect(mailer.sent.length).toBe(count);
  });

  it('keeps requests private and ignores sites the member cannot open', async () => {
    const alice = await member('alice');
    const bob = await member('bob');
    const site = await alice.post('/api/sites', {
      name: 'Alice',
      label: 'alice',
      profile: 'blog',
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });
    const sent = await bob.post('/api/requests', {
      title: 'Dark mode',
      body: 'Please add a dark mode to the editor.',
      siteId: site.json().site.id,
    });
    expect(sent.json().request.siteName).toBeNull();
    expect((await alice.get('/api/requests')).json().requests).toEqual([]);
    expect((await bob.get('/api/admin/requests')).statusCode).toBe(403);
    expect(
      (await bob.post(`/api/admin/requests/${sent.json().request.id}`, { status: 'done' }))
        .statusCode,
    ).toBe(403);
    expect((await bob.post('/api/requests', { title: 'x', body: 'short' })).statusCode).toBe(400);
  });
});
