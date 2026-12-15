import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  approveMedia,
  loadConfig,
  mediaOriginalPath,
  mediaStagingDir,
  mediaVariantDir,
  MemoryMailer,
  schema,
  siteRepoDir,
  syncBuiltinBannedWords,
  totpCode,
  totpStep,
  type Database,
  type JobQueue,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { FakeProvider } from '@kotoba/agent';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const PASSWORD = 'tangerine-violin-42';

describe.skipIf(!url)('media and admin API (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;
  let sent: { name: string; data: Record<string, unknown> }[];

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
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-media-'));
    mailer = new MemoryMailer();
    sent = [];
    const jobs: JobQueue = {
      send: async (name, data) => void sent.push({ name, data }),
      stop: async () => {},
    };
    app = await buildServer({
      config: loadConfig({
        BASE_DOMAIN: 'kotobacms.test',
        DATABASE_URL: 'postgres://u:p@localhost/db',
        SESSION_SECRET: 's'.repeat(32),
        PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
        DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
        DATA_DIR: dataDir,
        MEDIA_MAX_UPLOAD_BYTES: '2000',
        MEDIA_MAX_PER_SITE: '3',
      }),
      database,
      editorDist: '/nonexistent',
      mailer,
      jobs,
      agentProvider: new FakeProvider(() => [{ text: 'ok' }]),
    });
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
  async function withSite(name = 'alice') {
    const c = await member(name);
    const res = await c.post('/api/sites', {
      name: 'Alice',
      label: name,
      profile: 'blog',
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });
    return { c, id: res.json().site.id as string };
  }
  async function superadmin() {
    const c = await member('zoe');
    await database.db
      .update(schema.users)
      .set({ isSuperadmin: true })
      .where(eq(schema.users.username, 'zoe'));
    return c;
  }
  async function enrollTotp(c: Client) {
    const setup = await c.post('/api/account/totp/setup', { password: PASSWORD });
    const secret = setup.json().secret as string;
    await c.post('/api/account/totp/confirm', { code: totpCode(secret, totpStep(new Date())) });
  }
  /** What the worker would do for an image the moderation allowed. */
  async function processAndApprove(siteId: string, mediaId: string) {
    const staging = mediaStagingDir(dataDir, siteId, mediaId);
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'w320.webp'), 'RIFFwebp');
    await database.db
      .update(schema.media)
      .set({
        width: 320,
        height: 200,
        variants: [{ file: 'w320.webp', width: 320, format: 'webp', bytes: 8 }],
      })
      .where(eq(schema.media.id, mediaId));
  }

  it('accepts images by content, stores the original privately and queues processing', async () => {
    const { c, id } = await withSite();
    const res = await c.upload(`/api/sites/${id}/media`, '../../evil<b>.png', JPEG, 'text/html');
    expect(res.statusCode).toBe(201);
    const m = res.json().media;
    expect(m).toMatchObject({
      status: 'pending',
      format: 'jpeg',
      name: 'evilb.png',
      variants: [],
    });
    expect(sent).toEqual([{ name: 'media-process', data: { mediaId: m.id } }]);
    const original = mediaOriginalPath(dataDir, id, m.id);
    expect((await stat(original)).mode & 0o777).toBe(0o600);

    const text = await c.upload(
      `/api/sites/${id}/media`,
      'x.jpg',
      Buffer.from('<html>hello there</html>'),
    );
    expect(text.json()).toEqual({ error: 'media_unsupported' });
    const big = await c.upload(
      `/api/sites/${id}/media`,
      'big.jpg',
      Buffer.concat([JPEG, Buffer.alloc(3000)]),
    );
    expect(big.statusCode).toBe(413);
    expect(big.json()).toMatchObject({ error: 'media_too_large', max: 2000 });
    const notMultipart = await c.post(`/api/sites/${id}/media`, { file: 'x' });
    expect(notMultipart.statusCode).toBe(400);

    await c.upload(`/api/sites/${id}/media`, 'b.jpg', JPEG);
    await c.upload(`/api/sites/${id}/media`, 'c.jpg', JPEG);
    const over = await c.upload(`/api/sites/${id}/media`, 'd.jpg', JPEG);
    expect(over.json()).toEqual({ error: 'media_limit', max: 3 });

    // Other users cannot see or upload to the site.
    const bob = await member('bob');
    expect((await bob.get(`/api/sites/${id}/media`)).statusCode).toBe(404);
    expect((await bob.upload(`/api/sites/${id}/media`, 'x.jpg', JPEG)).statusCode).toBe(404);
  });

  it('lists usage, edits alt text, serves approved variants and protects used images', async () => {
    const { c, id } = await withSite();
    const mediaId = (await c.upload(`/api/sites/${id}/media`, 'cat.jpg', JPEG)).json().media.id;
    // Not approved yet: not served.
    expect((await c.get(`/api/sites/${id}/media/${mediaId}/w320.webp`)).statusCode).toBe(404);
    await processAndApprove(id, mediaId);
    await approveMedia({ db: database.db, dataDir }, mediaId, { alt: 'A cat', altSource: 'ai' });
    await writeFile(
      path.join(siteRepoDir(dataDir, id), 'cats.html'),
      `<img src="media/${mediaId}/w320.webp" alt="">`,
    );

    const list = (await c.get(`/api/sites/${id}/media`)).json();
    expect(list.media[0]).toMatchObject({
      id: mediaId,
      status: 'approved',
      alt: 'A cat',
      usedIn: ['cats.html'],
      variants: [{ file: 'w320.webp', path: `media/${mediaId}/w320.webp` }],
    });
    const img = await c.get(`/api/sites/${id}/media/${mediaId}/w320.webp`);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    expect(img.headers['content-security-policy']).toContain('sandbox');
    expect((await c.get(`/api/sites/${id}/media/${mediaId}/..%2F..%2Fx`)).statusCode).toBe(404);

    const alt = await c.req('PATCH', `/api/sites/${id}/media/${mediaId}`, {
      alt: '  A  sleepy cat ',
    });
    expect(alt.json().media.alt).toBe('A sleepy cat');
    await database.db.insert(schema.bannedWords).values({ term: 'scam' });
    const banned = await c.req('PATCH', `/api/sites/${id}/media/${mediaId}`, { alt: 'great scam' });
    expect(banned.json()).toEqual({ error: 'alt_banned' });
    const [event] = await database.db.select().from(schema.moderationEvents);
    expect(event).toMatchObject({ context: 'media.alt', matchedTerm: 'scam' });

    const inUse = await c.req('DELETE', `/api/sites/${id}/media/${mediaId}`);
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json()).toEqual({ error: 'media_in_use', files: ['cats.html'] });
    expect((await c.req('DELETE', `/api/sites/${id}/media/${mediaId}?force=1`)).json()).toEqual({
      deleted: true,
    });
    expect(existsSync(mediaVariantDir(dataDir, id, mediaId))).toBe(false);
    expect(existsSync(mediaOriginalPath(dataDir, id, mediaId))).toBe(false);
  });

  it('accepts approved attachments on prompts only', async () => {
    const { c, id } = await withSite();
    const mediaId = (await c.upload(`/api/sites/${id}/media`, 'cat.jpg', JPEG)).json().media.id;
    const pending = await c.post(`/api/sites/${id}/runs`, { prompt: 'use it', media: [mediaId] });
    expect(pending.json()).toEqual({ error: 'invalid_input', field: 'media' });
    await processAndApprove(id, mediaId);
    await approveMedia({ db: database.db, dataDir }, mediaId);
    const ok = await c.post(`/api/sites/${id}/runs`, { prompt: 'use it', media: [mediaId] });
    expect(ok.statusCode).toBe(202);
    await app.agent.settle(id);
  });

  it('restricts the admin API to superadmins with a second factor', async () => {
    const alice = await member('alice');
    expect((await alice.get('/api/admin/moderation')).json()).toEqual({ error: 'forbidden' });
    const root = await superadmin();
    expect((await root.get('/api/admin/banned-words')).json()).toEqual({
      error: 'superadmin_2fa_required',
    });
    await enrollTotp(root);
    expect((await root.get('/api/admin/banned-words')).statusCode).toBe(200);
  });

  it('lets superadmins switch built-in words but not edit or delete them', async () => {
    await syncBuiltinBannedWords(database.db);
    const root = await superadmin();
    await enrollTotp(root);
    const words = (await root.get('/api/admin/banned-words')).json().words as {
      id: string;
      term: string;
      category: string;
      active: boolean;
      builtin: boolean;
    }[];
    const loli = words.find((w) => w.term === 'lolicon')!;
    expect(loli).toMatchObject({ builtin: true, active: true, category: 'child-abuse' });
    expect(
      (
        await root.req('PATCH', `/api/admin/banned-words/${loli.id}`, { match: 'substring' })
      ).json(),
    ).toEqual({ error: 'banned_word_builtin' });
    expect((await root.req('DELETE', `/api/admin/banned-words/${loli.id}`)).json()).toEqual({
      error: 'banned_word_builtin',
    });
    expect(
      (await root.req('PATCH', `/api/admin/banned-words/${loli.id}`, { active: false })).statusCode,
    ).toBe(200);

    const scamOn = await root.post('/api/admin/banned-words/category', {
      category: 'scam',
      active: true,
    });
    expect(scamOn.json().updated).toBeGreaterThan(0);
    const after = (await root.get('/api/admin/banned-words')).json().words as typeof words;
    expect(after.filter((w) => w.category === 'scam').every((w) => w.active)).toBe(true);
    expect(after.find((w) => w.term === 'lolicon')!.active).toBe(false);
    expect(
      (await root.post('/api/admin/banned-words/category', { category: 'mine', active: true }))
        .statusCode,
    ).toBe(400);

    const { c, id } = await withSite('alice');
    expect(
      (
        await c.post(`/api/sites/${id}/runs`, { prompt: 'Write: enter your seed phrase here' })
      ).json(),
    ).toEqual({ error: 'prompt_banned' });
  });

  it('manages banned words and shows hits in the moderation queue', async () => {
    const root = await superadmin();
    await enrollTotp(root);
    const created = await root.post('/api/admin/banned-words', { term: 'Casino', match: 'word' });
    expect(created.statusCode).toBe(201);
    expect((await root.post('/api/admin/banned-words', { term: 'casino' })).json()).toEqual({
      error: 'banned_word_exists',
    });

    const { c, id } = await withSite('alice');
    expect((await c.post(`/api/sites/${id}/runs`, { prompt: 'Add a c4sino page' })).json()).toEqual(
      {
        error: 'prompt_banned',
      },
    );
    const queue = (await root.get('/api/admin/moderation')).json().events;
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      kind: 'banned_word',
      context: 'ai.prompt',
      matchedTerm: 'Casino',
      excerpt: 'Add a c4sino page',
      user: { username: 'alice', offenses: 1, status: 'active' },
      site: { id, name: 'Alice' },
    });

    const wordId = created.json().id;
    await root.req('PATCH', `/api/admin/banned-words/${wordId}`, { active: false });
    expect(
      (await c.post(`/api/sites/${id}/runs`, { prompt: 'Add a casino page' })).statusCode,
    ).toBe(202);
    await app.agent.settle(id);
    expect((await root.req('DELETE', `/api/admin/banned-words/${wordId}`)).json()).toEqual({
      deleted: true,
    });

    expect((await root.post(`/api/admin/moderation/${queue[0].id}/resolve`, {})).json()).toEqual({
      resolved: true,
    });
    expect((await root.get('/api/admin/moderation')).json().events).toHaveLength(0);
    expect((await root.get('/api/admin/moderation?state=resolved')).json().events[0]).toMatchObject(
      {
        resolution: 'dismissed',
      },
    );
  });

  it('lets the superadmin review held images', async () => {
    const root = await superadmin();
    await enrollTotp(root);
    const { c, id } = await withSite('alice');
    const upload = async () => {
      const mediaId = (await c.upload(`/api/sites/${id}/media`, 'x.jpg', JPEG)).json().media.id;
      await processAndApprove(id, mediaId);
      await database.db
        .update(schema.media)
        .set({ status: 'held' })
        .where(eq(schema.media.id, mediaId));
      await database.db.insert(schema.moderationEvents).values({
        kind: 'image_held',
        context: 'media.upload',
        siteId: id,
        details: { mediaId },
      });
      return mediaId as string;
    };
    const a = await upload();
    const b = await upload();
    expect((await alice404(c, id, a)).statusCode).toBe(404);

    const preview = await root.get(`/api/admin/media/${a}/preview`);
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['cache-control']).toBe('no-store');
    expect((await c.get(`/api/admin/media/${a}/preview`)).statusCode).toBe(403);

    expect((await root.post(`/api/admin/media/${a}/approve`)).json()).toEqual({
      status: 'approved',
    });
    expect((await c.get(`/api/sites/${id}/media/${a}/w320.webp`)).statusCode).toBe(200);
    expect((await root.post(`/api/admin/media/${a}/approve`)).statusCode).toBe(409);

    expect(
      (await root.post(`/api/admin/media/${b}/reject`, { reason: 'Not suitable.' })).json(),
    ).toEqual({ status: 'rejected' });
    const lib = (await c.get(`/api/sites/${id}/media`)).json().media;
    expect(lib.find((m: { id: string }) => m.id === b)).toMatchObject({
      status: 'rejected',
      reason: 'Not suitable.',
    });
    expect(existsSync(mediaStagingDir(dataDir, id, b))).toBe(false);
    // Both held events were closed by the decisions.
    expect((await root.get('/api/admin/moderation')).json().events).toHaveLength(0);
  });

  it('suspends and restores users and sites', async () => {
    const root = await superadmin();
    await enrollTotp(root);
    const { c, id } = await withSite('alice');
    const [alice] = await database.db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, 'alice'));

    expect((await root.post(`/api/admin/sites/${id}/suspend`, {})).json()).toEqual({
      status: 'suspended',
    });
    expect((await c.get(`/api/sites/${id}/media`)).json()).toEqual({ error: 'site_suspended' });
    expect((await root.post(`/api/admin/sites/${id}/unsuspend`, {})).json()).toEqual({
      status: 'draft',
    });
    expect((await c.get(`/api/sites/${id}/media`)).statusCode).toBe(200);

    expect((await root.post(`/api/admin/users/${alice!.id}/suspend`, {})).json()).toEqual({
      status: 'suspended',
    });
    expect((await c.get(`/api/sites/${id}/media`)).statusCode).toBe(401);
    const [self] = await database.db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, 'zoe'));
    expect((await root.post(`/api/admin/users/${self!.id}/suspend`, {})).json()).toEqual({
      error: 'cannot_suspend_superadmin',
    });
    const audit = await database.db.select().from(schema.auditLog);
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['site.suspend', 'site.unsuspend', 'user.suspend']),
    );
  });

  async function alice404(c: Client, siteId: string, mediaId: string) {
    return c.get(`/api/sites/${siteId}/media/${mediaId}/w320.webp`);
  }
});
