import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { loadConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { siteMembers, sites, tokenCredits, users } from '../db/schema.js';
import { MemoryMailer } from '../mailer.js';
import { saveSettings } from '../settings.js';
import { createTestDatabase, truncateAll } from '../testing.js';
import { aiBlockReason, periodOf, recordUsage, siteQuota } from './quota.js';
import { loadSettings } from '../settings.js';

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({
  BASE_DOMAIN: 'kotobacms.test',
  DATABASE_URL: 'postgres://u:p@localhost/db',
  SESSION_SECRET: 's'.repeat(32),
  PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
  FREE_TOKENS_PER_MONTH: '1000',
});

describe('periodOf', () => {
  it('uses the UTC month', () => {
    expect(periodOf(new Date('2026-12-31T23:30:00-02:00'))).toBe('2027-01');
  });
});

describe.skipIf(!url)('token quota (integration)', () => {
  let database: Database;
  let mailer: MemoryMailer;
  let now: Date;
  let owner: string;
  let site: string;

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(() => database?.close());
  beforeEach(async () => {
    await truncateAll(database);
    mailer = new MemoryMailer();
    now = new Date('2026-12-14T12:00:00Z');
    const db = database.db;
    [{ id: owner }] = (await db
      .insert(users)
      .values({ username: 'olga', email: 'olga@example.com' })
      .returning({ id: users.id })) as [{ id: string }];
    await db.insert(users).values({
      username: 'root',
      email: 'root@example.com',
      isSuperadmin: true,
    });
    [{ id: site }] = (await db
      .insert(sites)
      .values({ name: 'Bakery', profile: 'business', palette: {} as never, createdBy: owner })
      .returning({ id: sites.id })) as [{ id: string }];
    await db.insert(siteMembers).values({ siteId: site, userId: owner, role: 'owner' });
  });

  const use = (tokens: number, at = now) =>
    recordUsage(
      { db: database.db, config, mailer, now: at },
      {
        siteId: site,
        userId: owner,
        kind: 'agent',
        provider: 'openai',
        model: 'test',
        inputTokens: tokens,
        outputTokens: 0,
      },
    );
  const quota = async (at = now) =>
    siteQuota(database.db, await loadSettings(database.db, config), site, at);
  const block = (superadmin = false, at = now) =>
    aiBlockReason(database.db, config, site, { superadmin, now: at });

  it('blocks a site once its allowance is used and resets on the 1st', async () => {
    await use(600);
    expect(await quota()).toMatchObject({ used: 600, allowance: 1000, blocked: false });
    expect(await block()).toBeNull();
    await use(500);
    expect(await quota()).toMatchObject({ used: 1100, credits: 0, blocked: true });
    expect(await block()).toBe('tokens_exhausted');
    // superadmins are never stopped
    expect(await block(true)).toBeNull();
    // next month: a fresh allowance
    const january = new Date('2027-01-01T00:00:01Z');
    expect(await quota(january)).toMatchObject({ used: 0, blocked: false, period: '2027-01' });
  });

  it('takes what goes beyond the allowance from the credits', async () => {
    await database.db
      .insert(tokenCredits)
      .values({ siteId: site, kind: 'topup', amount: 300, reference: 'INV-1' });
    await use(900);
    expect((await quota()).credits).toBe(300);
    await use(250); // 100 from the allowance, 150 from credits
    expect(await quota()).toMatchObject({ used: 1150, credits: 150, blocked: false });
    await use(400); // more than is left: the rest is used, no debt, then it blocks
    expect(await quota()).toMatchObject({ credits: 0, blocked: true });
    await database.db.insert(tokenCredits).values({ siteId: site, kind: 'topup', amount: 100 });
    expect(await quota()).toMatchObject({ credits: 100, blocked: false });
  });

  it('honours a site allowance and never blocks free sites', async () => {
    await database.db.update(sites).set({ tokenAllowance: 5000 }).where(eq(sites.id, site));
    await use(2000);
    expect(await quota()).toMatchObject({ allowance: 5000, customAllowance: true, blocked: false });
    await database.db.update(sites).set({ tokenAllowance: 100 }).where(eq(sites.id, site));
    expect(await block()).toBe('tokens_exhausted');
    await database.db.update(users).set({ isFree: true }).where(eq(users.id, owner));
    expect(await quota()).toMatchObject({ free: true, blocked: false });
    await use(1000);
    // free sites use no credits
    expect((await quota()).credits).toBe(0);
  });

  it('emails the owner at the warning level and at 100 %, once each per month', async () => {
    await use(500);
    expect(mailer.sent).toHaveLength(0);
    await use(300);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.last()!.to).toBe('olga@example.com');
    expect(mailer.last()!.subject).toMatch(/80/);
    await use(50);
    expect(mailer.sent).toHaveLength(1);
    await use(200);
    expect(mailer.sent).toHaveLength(2);
    expect(mailer.last()!.text).toContain('Bakery');
    await use(200);
    expect(mailer.sent).toHaveLength(2);
    // a new month warns again
    await use(900, new Date('2027-01-10T00:00:00Z'));
    expect(mailer.sent).toHaveLength(3);
  });

  it('pauses AI for members at the global cap and tells superadmins once', async () => {
    await saveSettings(database.db, config, { 'tokens.globalCap': 700 }, now);
    await use(600);
    expect(await block()).toBeNull();
    await use(200);
    expect(await block()).toBe('paused');
    expect(await block(true)).toBeNull();
    const capMails = () => mailer.sent.filter((m) => m.to === 'root@example.com');
    expect(capMails()).toHaveLength(1);
    await use(10);
    expect(capMails()).toHaveLength(1);
  });
});
