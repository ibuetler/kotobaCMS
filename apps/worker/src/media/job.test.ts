import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import {
  loadConfig,
  createDatabase,
  mediaOriginalPath,
  mediaStagingDir,
  mediaVariantDir,
  schema,
  SITE_EVENTS_CHANNEL,
  type Database,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { FakeModerator, ProviderError, type ModerationVerdict } from '@kotoba/agent';
import { handleMediaJob, type MediaJobDeps } from './job.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('media job (integration)', () => {
  let database: Database;
  let dataDir: string;
  let siteId: string;
  let userId: string;
  let notifications: string[];
  let listenDb: Database;
  let listener: import('pg').PoolClient;

  const testConfig = loadConfig({
    BASE_DOMAIN: 'kotobacms.test',
    DATABASE_URL: 'postgres://u:p@localhost/db',
    SESSION_SECRET: 's'.repeat(32),
    PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
    DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
  });
  const deps = (moderator: MediaJobDeps['moderator']): MediaJobDeps => ({
    db: database.db,
    dataDir,
    maxPixels: 80_000_000,
    moderator,
    config: testConfig,
    log: () => {},
  });

  async function upload(data: Buffer, name = 'photo.jpg') {
    const [row] = await database.db
      .insert(schema.media)
      .values({ siteId, uploadedBy: userId, name, format: 'jpeg', bytes: data.length })
      .returning();
    const file = mediaOriginalPath(dataDir, siteId, row!.id);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
    return row!.id;
  }
  const get = async (id: string) =>
    (await database.db.select().from(schema.media).where(eq(schema.media.id, id)))[0]!;
  const photo = () =>
    sharp({ create: { width: 700, height: 500, channels: 3, background: '#884422' } })
      .jpeg()
      .toBuffer();
  const verdict = (v: Partial<ModerationVerdict>): ModerationVerdict => ({
    verdict: 'allow',
    categories: [],
    reason: 'OK',
    alt: 'A brown square',
    ...v,
  });

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    listener?.release();
    await listenDb?.close();
    await database?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await truncateAll(database);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-media-'));
    const [u] = await database.db
      .insert(schema.users)
      .values({ username: 'alice', email: 'alice@example.com' })
      .returning();
    userId = u!.id;
    const [s] = await database.db
      .insert(schema.sites)
      .values({
        name: 'Test',
        profile: 'portfolio',
        contentLanguage: 'de',
        palette: { presetId: null, light: {}, dark: {} },
        createdBy: userId,
      })
      .returning();
    siteId = s!.id;
    notifications = [];
  });

  it('approves a clean photo: public variants, AI alt text, ledger entry, notification', async () => {
    // LISTEN needs its own connection (the test pool has a single one).
    listenDb ??= createDatabase(url!, 1);
    listener ??= await listenDb.pool.connect();
    await listener.query(`listen ${SITE_EVENTS_CHANNEL}`);
    listener.removeAllListeners('notification');
    listener.on('notification', (n) => notifications.push(n.payload ?? ''));

    const moderator = new FakeModerator(() => verdict({}));
    const id = await upload(await photo());
    expect(await handleMediaJob(deps(moderator), id)).toBe('approved');
    const row = await get(id);
    expect(row.status).toBe('approved');
    expect(row.alt).toBe('A brown square');
    expect(row.altSource).toBe('ai');
    expect([row.width, row.height]).toEqual([700, 500]);
    expect((await readdir(mediaVariantDir(dataDir, siteId, id))).sort()).toContain('w640.avif');
    expect(existsSync(mediaStagingDir(dataDir, siteId, id))).toBe(false);
    // The original stays, privately (MED-5).
    expect(existsSync(mediaOriginalPath(dataDir, siteId, id))).toBe(true);
    expect(moderator.calls[0]!.contentLanguage).toBe('de');
    const ledger = await database.db.select().from(schema.tokenLedger);
    expect(ledger).toMatchObject([{ siteId, userId, kind: 'image_moderation', inputTokens: 1000 }]);
    await new Promise((r) => setTimeout(r, 50));
    expect(notifications.map((n) => JSON.parse(n))).toContainEqual({
      siteId,
      event: { type: 'media.changed', mediaId: id, status: 'approved' },
    });
    // A second delivery of the same job does nothing.
    expect(await handleMediaJob(deps(moderator), id)).toBe('skipped');
  });

  it('rejects, deletes every file and flags the upload', async () => {
    const id = await upload(await photo());
    const moderator = new FakeModerator(() =>
      verdict({ verdict: 'reject', categories: ['gore'], reason: 'Shows gore.', alt: '' }),
    );
    expect(await handleMediaJob(deps(moderator), id)).toBe('rejected');
    const row = await get(id);
    expect(row.status).toBe('rejected');
    expect(row.moderation?.reason).toBe('Shows gore.');
    expect(existsSync(mediaOriginalPath(dataDir, siteId, id))).toBe(false);
    expect(existsSync(mediaStagingDir(dataDir, siteId, id))).toBe(false);
    expect(existsSync(mediaVariantDir(dataDir, siteId, id))).toBe(false);
    const events = await database.db.select().from(schema.moderationEvents);
    expect(events).toMatchObject([
      { kind: 'image_rejected', userId, siteId, resolvedAt: null, details: { mediaId: id } },
    ]);
  });

  it('holds uncertain images, and everything when moderation is off or failing', async () => {
    const a = await upload(await photo());
    expect(
      await handleMediaJob(
        deps(new FakeModerator(() => verdict({ verdict: 'uncertain', categories: ['nudity'] }))),
        a,
      ),
    ).toBe('held');
    const b = await upload(await photo());
    expect(await handleMediaJob(deps(null), b)).toBe('held');
    const c = await upload(await photo());
    expect(
      await handleMediaJob(
        deps(new FakeModerator(() => new ProviderError('overloaded', 'busy'))),
        c,
      ),
    ).toBe('held');
    for (const id of [a, b, c]) {
      expect((await get(id)).status).toBe('held');
      // Held images stay private: processed, but not published.
      expect(existsSync(mediaStagingDir(dataDir, siteId, id))).toBe(true);
      expect(existsSync(mediaVariantDir(dataDir, siteId, id))).toBe(false);
    }
    const events = await database.db.select().from(schema.moderationEvents);
    expect(events.map((e) => e.kind)).toEqual(['image_held', 'image_held', 'image_held']);
    expect(await database.db.select().from(schema.tokenLedger)).toHaveLength(1);
  });

  it('holds images without calling the AI when the site has no tokens left', async () => {
    await database.db
      .update(schema.sites)
      .set({ tokenAllowance: 0 })
      .where(eq(schema.sites.id, siteId));
    let called = false;
    const id = await upload(await photo());
    const moderator = new FakeModerator(() => {
      called = true;
      return verdict({});
    });
    expect(await handleMediaJob(deps(moderator), id)).toBe('held');
    expect(called).toBe(false);
    expect((await get(id)).status).toBe('held');
    expect(await database.db.select().from(schema.tokenLedger)).toHaveLength(0);
  });

  it('marks files that are not images as failed', async () => {
    const id = await upload(Buffer.from('#!/bin/sh\necho not an image\n'), 'x.sh');
    expect(await handleMediaJob(deps(new FakeModerator()), id)).toBe('failed');
    const row = await get(id);
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/not a supported image/);
    expect(existsSync(mediaOriginalPath(dataDir, siteId, id))).toBe(false);
  });

  it('drops an AI alt text that contains a banned word', async () => {
    await database.db.insert(schema.bannedWords).values({ term: 'badword', match: 'word' });
    const id = await upload(await photo());
    await handleMediaJob(deps(new FakeModerator(() => verdict({ alt: 'A badword here' }))), id);
    const row = await get(id);
    expect(row.status).toBe('approved');
    expect(row.alt).toBe('');
  });
});
