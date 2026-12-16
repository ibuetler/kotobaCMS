import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema, type Database } from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { THUMBNAIL_RETRY_MS, thumbnailsToCatchUp } from './jobs.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('thumbnail catch-up (integration)', () => {
  let database: Database;

  beforeAll(async () => {
    database = await createTestDatabase(url!);
    await truncateAll(database);
  });
  afterAll(async () => {
    await database.close();
  });

  const site = async (name: string, values: Partial<typeof schema.sites.$inferInsert>) => {
    const [row] = await database.db
      .insert(schema.sites)
      .values({
        name,
        profile: 'portfolio',
        palette: { presetId: null, light: {}, dark: {} },
        status: 'live',
        livePublishN: 1,
        showcaseOptIn: true,
        ...values,
      })
      .returning({ id: schema.sites.id });
    return row!.id;
  };

  it('queues showcased live sites without a screenshot, at most once an hour', async () => {
    const missing = await site('Missing', {});
    await site('Has one', { thumbnailAt: new Date() });
    await site('Not opted in', { showcaseOptIn: false });
    await site('Hidden', { showcaseHidden: true });
    await site('Draft', { status: 'draft', livePublishN: null });

    let now = new Date('2026-12-01T10:00:00Z');
    const deps = { db: database.db, now: () => now };
    const attempts = new Map<string, number>();
    expect(await thumbnailsToCatchUp(deps, attempts)).toEqual([missing]);
    expect(await thumbnailsToCatchUp(deps, attempts)).toEqual([]);
    now = new Date(now.getTime() + THUMBNAIL_RETRY_MS);
    expect(await thumbnailsToCatchUp(deps, attempts)).toEqual([missing]);
  });
});
