import { createHash, randomBytes } from 'node:crypto';
import { and, eq, lt, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { siteStats, siteVisitorHashes, statsSalts } from '../db/schema.js';
import { classifyUserAgent, pageKey, referrerHost } from './agent.js';

/** Days of statistics kept (a bit over a year, for year-on-year comparisons). */
export const STATS_KEEP_DAYS = 400;
/** Distinct pages, referrers… counted per site, day and metric; the rest is "(other)". */
const MAX_KEYS = 300;
export const OTHER_KEY = '(other)';

/** IP address → ISO country code ('' when unknown). */
export type CountryLookup = (ip: string) => string;

export interface Hit {
  siteId: string;
  host: string;
  url: string;
  status: number;
  ip: string;
  userAgent: string | undefined;
  referer: string | undefined;
}

interface Visitor {
  siteId: string;
  day: string;
  hash: string;
  dims: Record<'referrer' | 'country' | 'browser' | 'os' | 'device', string>;
}

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Counts page views of published sites in memory and adds them to the daily totals
 * every few seconds. Only aggregates are stored: the IP address is used for the
 * country and, hashed with the day's secret salt, to count each visitor once a day.
 */
export class StatsRecorder {
  private counts = new Map<string, number>();
  private visitors = new Map<string, Visitor>();
  /** Keys seen per site/day/metric, to cap what bots probing random paths can add. */
  private keys = new Map<string, Set<string>>();
  /** Visitors already sent today (so a busy visitor costs one insert a day). */
  private seen = new Set<string>();
  private seenDay = '';
  private salts = new Map<string, string>();
  private flushing: Promise<void> | null = null;

  constructor(
    private deps: {
      db: Db;
      now: () => Date;
      country: CountryLookup;
      log?: (msg: string, err: unknown) => void;
    },
  ) {}

  /** Counts one response of a live site (HTML pages and their 404s only). */
  async record(hit: Hit): Promise<void> {
    const client = classifyUserAgent(hit.userAgent);
    if (client.bot) return;
    const day = dayOf(this.deps.now());
    if (day !== this.seenDay) {
      this.seen.clear();
      this.keys.clear();
      this.seenDay = day;
    }
    const page = pageKey(hit.url);
    if (hit.status === 404) {
      this.add(hit.siteId, day, 'notfound', page);
      return;
    }
    this.add(hit.siteId, day, 'views', '');
    this.add(hit.siteId, day, 'page', page);

    const salt = await this.salt(day);
    const hash = createHash('sha256')
      .update(`${salt}\0${hit.siteId}\0${hit.ip}\0${hit.userAgent ?? ''}`)
      .digest('base64url')
      .slice(0, 22);
    const id = `${hit.siteId}|${day}|${hash}`;
    if (this.seen.has(id) || this.visitors.has(id)) return;
    this.visitors.set(id, {
      siteId: hit.siteId,
      day,
      hash,
      dims: {
        referrer: referrerHost(hit.referer, hit.host),
        country: this.deps.country(hit.ip),
        browser: client.browser,
        os: client.os,
        device: client.device,
      },
    });
  }

  private add(siteId: string, day: string, metric: string, key: string, by = 1) {
    let k = key;
    if (k) {
      const bucket = `${siteId}|${day}|${metric}`;
      let set = this.keys.get(bucket);
      if (!set) this.keys.set(bucket, (set = new Set()));
      if (!set.has(k)) {
        if (set.size >= MAX_KEYS) k = OTHER_KEY;
        else set.add(k);
      }
    }
    const id = JSON.stringify([siteId, day, metric, k]);
    this.counts.set(id, (this.counts.get(id) ?? 0) + by);
  }

  /** The day's salt, shared by every server through the database. */
  private async salt(day: string): Promise<string> {
    const cached = this.salts.get(day);
    if (cached) return cached;
    await this.deps.db
      .insert(statsSalts)
      .values({ day, salt: randomBytes(32).toString('base64url') })
      .onConflictDoNothing();
    const [row] = await this.deps.db
      .select({ salt: statsSalts.salt })
      .from(statsSalts)
      .where(eq(statsSalts.day, day));
    this.salts.clear();
    this.salts.set(day, row!.salt);
    return row!.salt;
  }

  /** Writes what was counted since the last flush. */
  flush(): Promise<void> {
    this.flushing ??= this.write().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async write() {
    const visitors = [...this.visitors.entries()];
    this.visitors.clear();
    if (visitors.length) {
      const fresh = await this.deps.db
        .insert(siteVisitorHashes)
        .values(visitors.map(([, v]) => ({ siteId: v.siteId, day: v.day, hash: v.hash })))
        .onConflictDoNothing()
        .returning({ siteId: siteVisitorHashes.siteId, hash: siteVisitorHashes.hash });
      const isNew = new Set(fresh.map((r) => `${r.siteId}|${r.hash}`));
      for (const [id, v] of visitors) {
        if (v.day === this.seenDay) this.seen.add(id);
        if (!isNew.has(`${v.siteId}|${v.hash}`)) continue;
        this.add(v.siteId, v.day, 'visitors', '');
        for (const [metric, key] of Object.entries(v.dims)) this.add(v.siteId, v.day, metric, key);
      }
    }

    const rows = [...this.counts.entries()].map(([id, count]) => {
      const [siteId, day, metric, key] = JSON.parse(id) as string[];
      return { siteId: siteId!, day: day!, metric: metric!, key: key!, count };
    });
    this.counts.clear();
    for (let i = 0; i < rows.length; i += 500) {
      await this.deps.db
        .insert(siteStats)
        .values(rows.slice(i, i + 500))
        .onConflictDoUpdate({
          target: [siteStats.siteId, siteStats.day, siteStats.metric, siteStats.key],
          set: { count: sql`${siteStats.count} + excluded.count` },
        });
    }
  }

  /** Flushes on a timer until stopped; failures are logged and the counts dropped. */
  start(intervalMs = 15_000): () => Promise<void> {
    const timer = setInterval(() => {
      this.flush().catch((err: unknown) => this.deps.log?.('visitor statistics not saved', err));
    }, intervalMs);
    timer.unref();
    return async () => {
      clearInterval(timer);
      await this.flush().catch((err: unknown) =>
        this.deps.log?.('visitor statistics not saved', err),
      );
    };
  }
}

/** Daily: forget yesterday's salt and visitor hashes, and statistics past the keep time. */
export async function cleanupStats(deps: { db: Db; now: () => Date }): Promise<void> {
  const today = dayOf(deps.now());
  const oldest = dayOf(new Date(deps.now().getTime() - STATS_KEEP_DAYS * 86_400_000));
  await deps.db.delete(statsSalts).where(lt(statsSalts.day, today));
  await deps.db.delete(siteVisitorHashes).where(lt(siteVisitorHashes.day, today));
  await deps.db.delete(siteStats).where(lt(siteStats.day, oldest));
}

export interface StatsReport {
  from: string;
  to: string;
  days: { day: string; views: number; visitors: number }[];
  totals: { views: number; visitors: number };
  top: Record<
    'page' | 'referrer' | 'country' | 'browser' | 'os' | 'device' | 'notfound',
    { key: string; count: number }[]
  >;
}

/** A site's statistics for the last `days` days, today included. */
export async function statsReport(
  db: Db,
  siteId: string,
  days: number,
  now: Date,
): Promise<StatsReport> {
  const to = dayOf(now);
  const from = dayOf(new Date(now.getTime() - (days - 1) * 86_400_000));
  const range = and(eq(siteStats.siteId, siteId), sql`${siteStats.day} between ${from} and ${to}`);
  const daily = await db
    .select({ day: siteStats.day, metric: siteStats.metric, count: siteStats.count })
    .from(siteStats)
    .where(and(range, sql`${siteStats.metric} in ('views', 'visitors')`));
  const byDay = new Map<string, { views: number; visitors: number }>();
  for (const r of daily) {
    const d = byDay.get(r.day) ?? { views: 0, visitors: 0 };
    d[r.metric as 'views' | 'visitors'] += r.count;
    byDay.set(r.day, d);
  }
  const list: StatsReport['days'] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = dayOf(new Date(now.getTime() - i * 86_400_000));
    list.push({ day, ...(byDay.get(day) ?? { views: 0, visitors: 0 }) });
  }

  const tops = await db
    .select({
      metric: siteStats.metric,
      key: siteStats.key,
      count: sql<number>`sum(${siteStats.count})::int`,
    })
    .from(siteStats)
    .where(and(range, sql`${siteStats.metric} not in ('views', 'visitors')`))
    .groupBy(siteStats.metric, siteStats.key)
    .orderBy(sql`sum(${siteStats.count}) desc`);
  const top = {
    page: [],
    referrer: [],
    country: [],
    browser: [],
    os: [],
    device: [],
    notfound: [],
  } as StatsReport['top'];
  for (const r of tops) {
    const bucket = top[r.metric as keyof StatsReport['top']];
    if (bucket && bucket.length < 50) bucket.push({ key: r.key, count: r.count });
  }
  return {
    from,
    to,
    days: list,
    totals: {
      views: list.reduce((n, d) => n + d.views, 0),
      visitors: list.reduce((n, d) => n + d.visitors, 0),
    },
    top,
  };
}
