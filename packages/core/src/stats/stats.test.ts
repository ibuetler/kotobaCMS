import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import { siteStats, siteVisitorHashes, sites, statsSalts, users } from '../db/schema.js';
import { createTestDatabase, truncateAll } from '../testing.js';
import { classifyUserAgent, pageKey, referrerHost } from './agent.js';
import { cleanupStats, statsReport, StatsRecorder, type Hit } from './recorder.js';

const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

describe('visitor details', () => {
  it('keeps browser, system and device families and leaves bots out', () => {
    expect(classifyUserAgent(FIREFOX)).toEqual({
      bot: false,
      browser: 'Firefox',
      os: 'Windows',
      device: 'desktop',
    });
    expect(classifyUserAgent(IPHONE)).toMatchObject({
      browser: 'Safari',
      os: 'iOS',
      device: 'mobile',
    });
    expect(
      classifyUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      ),
    ).toMatchObject({ browser: 'Edge', os: 'macOS' });
    for (const bot of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'curl/8.7.1',
      undefined,
    ])
      expect(classifyUserAgent(bot).bot).toBe(true);
  });

  it('names pages and referring sites without their details', () => {
    expect(pageKey('/about.html?x=1')).toBe('/about');
    expect(pageKey('/blog/index.html')).toBe('/blog/');
    expect(pageKey('/de/%C3%BCber')).toBe('/de/über');
    expect(referrerHost('https://www.google.com/search?q=secret', 'shop.example')).toBe(
      'google.com',
    );
    expect(referrerHost('https://shop.example/about', 'shop.example')).toBe('');
    expect(referrerHost('not a url', 'shop.example')).toBe('');
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('visitor statistics (integration)', () => {
  let database: Database;
  let site: string;
  let now: Date;
  let recorder: StatsRecorder;
  const hit = (over: Partial<Hit> = {}): Hit => ({
    siteId: site,
    host: 'shop.example',
    url: '/',
    status: 200,
    ip: '203.0.113.7',
    userAgent: FIREFOX,
    referer: undefined,
    ...over,
  });

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(() => database?.close());
  beforeEach(async () => {
    await truncateAll(database);
    now = new Date('2026-12-16T10:00:00Z');
    const [user] = await database.db
      .insert(users)
      .values({ username: 'olga', email: 'olga@example.com' })
      .returning({ id: users.id });
    [{ id: site }] = (await database.db
      .insert(sites)
      .values({ name: 'Shop', profile: 'blog', palette: {} as never, createdBy: user!.id })
      .returning({ id: sites.id })) as [{ id: string }];
    recorder = new StatsRecorder({
      db: database.db,
      now: () => now,
      country: (ip) => (ip.startsWith('203.') ? 'CH' : ''),
    });
  });

  it('counts views per page and each visitor once a day, with their details', async () => {
    await recorder.record(hit({ referer: 'https://www.google.com/' }));
    await recorder.record(hit({ url: '/about.html' }));
    await recorder.record(hit({ url: '/about' }));
    await recorder.record(hit({ ip: '198.51.100.1', userAgent: IPHONE }));
    await recorder.record(hit({ url: '/gone', status: 404 }));
    await recorder.record(hit({ userAgent: 'Googlebot/2.1' }));
    await recorder.flush();
    // The same visitor again after the flush: not a new visitor.
    await recorder.record(hit());
    await recorder.flush();
    // A new recorder (a restart) still knows today's visitors.
    const again = new StatsRecorder({ db: database.db, now: () => now, country: () => 'CH' });
    await again.record(hit());
    await again.flush();

    const report = await statsReport(database.db, site, 7, now);
    expect(report.totals).toEqual({ views: 6, visitors: 2 });
    expect(report.days.at(-1)).toEqual({ day: '2026-12-16', views: 6, visitors: 2 });
    expect(report.days).toHaveLength(7);
    expect(report.top.page).toEqual([
      { key: '/', count: 4 },
      { key: '/about', count: 2 },
    ]);
    expect(report.top.notfound).toEqual([{ key: '/gone', count: 1 }]);
    expect(report.top.country).toEqual(
      expect.arrayContaining([
        { key: 'CH', count: 1 },
        { key: '', count: 1 },
      ]),
    );
    expect(report.top.referrer).toEqual(
      expect.arrayContaining([
        { key: 'google.com', count: 1 },
        { key: '', count: 1 },
      ]),
    );
    expect(report.top.device).toEqual(
      expect.arrayContaining([
        { key: 'desktop', count: 1 },
        { key: 'mobile', count: 1 },
      ]),
    );
    // Nothing that identifies a visitor is stored.
    const stored = JSON.stringify(await database.db.select().from(siteStats));
    expect(stored).not.toContain('203.0.113.7');
    expect(stored).not.toContain('Firefox/133');
  });

  it('caps the pages counted per day so random paths cannot flood the table', async () => {
    for (let i = 0; i < 310; i++) await recorder.record(hit({ url: `/p${i}`, status: 404 }));
    await recorder.flush();
    const report = await statsReport(database.db, site, 1, now);
    expect(report.top.notfound).toHaveLength(50);
    const rows = await database.db.select().from(siteStats);
    expect(rows.filter((r) => r.metric === 'notfound')).toHaveLength(301);
    expect(rows.find((r) => r.key === '(other)')?.count).toBe(10);
  });

  it("forgets yesterday's salt and visitor hashes, and old statistics", async () => {
    await recorder.record(hit());
    await recorder.flush();
    now = new Date('2026-12-17T00:05:00Z');
    await database.db
      .insert(siteStats)
      .values({ siteId: site, day: '2025-01-01', metric: 'views', key: '', count: 5 });
    await cleanupStats({ db: database.db, now: () => now });
    expect(await database.db.select().from(statsSalts)).toEqual([]);
    expect(await database.db.select().from(siteVisitorHashes)).toEqual([]);
    const rows = await database.db.select().from(siteStats);
    expect(rows.map((r) => r.day)).not.toContain('2025-01-01');
    expect(rows.some((r) => r.day === '2026-12-16')).toBe(true);
  });
});
