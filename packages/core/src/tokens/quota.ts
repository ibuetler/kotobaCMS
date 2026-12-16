import { and, eq, gte, or, sql } from 'drizzle-orm';
import type { Config } from '../config.js';
import type { Db, DbOrTx } from '../db/client.js';
import {
  aiRuns,
  quotaNotices,
  siteMembers,
  sites,
  tokenCredits,
  tokenLedger,
  users,
} from '../db/schema.js';
import type { Mailer } from '../mailer.js';
import { emails } from '../auth/emails.js';
import { getMarker, loadSettings, setMarker, type Settings } from '../settings.js';

/**
 * Tokens (REQUIREMENT.md §4.10): every AI call is charged to its site. A site has a
 * monthly allowance (reset on the 1st, UTC); beyond it, prepaid credits are used; with
 * neither left, AI calls are blocked. Sites with a free owner are never blocked. A
 * global monthly cap pauses everything but superadmins.
 */

/** `YYYY-MM` of `now` in UTC. */
export const periodOf = (now: Date) => now.toISOString().slice(0, 7);
export const monthStart = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export interface SiteQuota {
  period: string;
  /** Tokens included this month. */
  allowance: number;
  /** Whether the allowance is the site's own (set by a superadmin). */
  customAllowance: boolean;
  /** Tokens used this month (all kinds). */
  used: number;
  /** Prepaid tokens left (negative only after a correction). */
  credits: number;
  /** An owner is free (or a superadmin): never blocked (TOK-5). */
  free: boolean;
  /** Allowance and credits are both used up. */
  blocked: boolean;
}

export interface GlobalUsage {
  period: string;
  used: number;
  cap: number | null;
  reached: boolean;
}

const tokens = sql<number>`coalesce(sum(${tokenLedger.inputTokens} + ${tokenLedger.outputTokens}), 0)::bigint`;

async function usedSince(db: DbOrTx, from: Date, siteId?: string): Promise<number> {
  const [row] = await db
    .select({ n: tokens })
    .from(tokenLedger)
    .where(
      and(gte(tokenLedger.createdAt, from), siteId ? eq(tokenLedger.siteId, siteId) : undefined),
    );
  return Number(row?.n ?? 0);
}

export async function creditBalance(db: DbOrTx, siteId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`coalesce(sum(${tokenCredits.amount}), 0)::bigint` })
    .from(tokenCredits)
    .where(eq(tokenCredits.siteId, siteId));
  return Number(row?.n ?? 0);
}

/** A site is free when any owner is a free-flagged user or a superadmin (TOK-5). */
export async function isSiteFree(db: DbOrTx, siteId: string): Promise<boolean> {
  // Template workspaces belong to the platform (TPL).
  const [site] = await db
    .select({ templateId: sites.templateId })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  if (site?.templateId) return true;
  const [row] = await db
    .select({ id: users.id })
    .from(siteMembers)
    .innerJoin(users, eq(users.id, siteMembers.userId))
    .where(
      and(
        eq(siteMembers.siteId, siteId),
        eq(siteMembers.role, 'owner'),
        or(eq(users.isFree, true), eq(users.isSuperadmin, true)),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function siteQuota(
  db: DbOrTx,
  settings: Settings,
  siteId: string,
  now: Date,
): Promise<SiteQuota> {
  const [site] = await db
    .select({ allowance: sites.tokenAllowance })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  const allowance = site?.allowance ?? settings['tokens.freePerMonth'];
  const [used, credits, free] = await Promise.all([
    usedSince(db, monthStart(now), siteId),
    creditBalance(db, siteId),
    isSiteFree(db, siteId),
  ]);
  return {
    period: periodOf(now),
    allowance,
    customAllowance: site?.allowance !== null && site?.allowance !== undefined,
    used,
    credits,
    free,
    blocked: !free && used >= allowance && credits <= 0,
  };
}

export async function globalUsage(db: DbOrTx, settings: Settings, now: Date): Promise<GlobalUsage> {
  const used = await usedSince(db, monthStart(now));
  const cap = settings['tokens.globalCap'];
  return { period: periodOf(now), used, cap, reached: cap !== null && used >= cap };
}

export interface TranslationUsage {
  period: string;
  /** Characters the translation service (DeepL) billed this month, all sites. */
  used: number;
  limit: number;
}

export async function translationUsage(
  db: DbOrTx,
  settings: Settings,
  now: Date,
): Promise<TranslationUsage> {
  const [row] = await db
    .select({ n: sql<number>`coalesce(sum(${aiRuns.characters}), 0)::bigint` })
    .from(aiRuns)
    .where(gte(aiRuns.startedAt, monthStart(now)));
  return {
    period: periodOf(now),
    used: Number(row?.n ?? 0),
    limit: settings['translation.monthlyCharacters'],
  };
}

/** Why an AI call may not run now, or null. Superadmins are only stopped by nothing. */
export async function aiBlockReason(
  db: DbOrTx,
  config: Config,
  siteId: string,
  opts: { superadmin?: boolean; now: Date },
): Promise<'paused' | 'tokens_exhausted' | null> {
  if (opts.superadmin) return null;
  const settings = await loadSettings(db, config);
  if ((await globalUsage(db, settings, opts.now)).reached) return 'paused';
  if ((await siteQuota(db, settings, siteId, opts.now)).blocked) return 'tokens_exhausted';
  return null;
}

export interface UsageEntry {
  siteId: string | null;
  userId: string | null;
  runId?: string | null;
  kind: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageDeps {
  db: Db;
  config: Config;
  /** Without a mailer no quota emails are sent (they are tried again on the next call). */
  mailer?: Mailer;
  log?: { warn(obj: object, msg?: string): void; error(obj: object, msg?: string): void };
  now: Date;
}

/**
 * Records one AI call (TOK-2), takes what goes beyond the allowance from the credits
 * (TOK-4) and sends the quota emails that became due (80 %, 100 %, global cap).
 */
export async function recordUsage(deps: UsageDeps, entry: UsageEntry): Promise<void> {
  const { db, config, now } = deps;
  const spent = entry.inputTokens + entry.outputTokens;
  if (spent <= 0) return;
  const settings = await loadSettings(db, config);

  await db.transaction(async (tx) => {
    await tx.insert(tokenLedger).values({ ...entry, runId: entry.runId ?? null, createdAt: now });
    if (!entry.siteId) return;
    // One charge at a time per site, so two calls never use the same credits twice.
    const [site] = await tx
      .select({ allowance: sites.tokenAllowance })
      .from(sites)
      .where(eq(sites.id, entry.siteId))
      .for('update');
    if (!site || (await isSiteFree(tx, entry.siteId))) return;
    const allowance = site.allowance ?? settings['tokens.freePerMonth'];
    const after = await usedSince(tx, monthStart(now), entry.siteId);
    const over = (n: number) => Math.max(0, n - allowance);
    // Only what is there: a run that overshoots leaves no debt for the next top-up.
    const fromCredits = Math.min(
      over(after) - over(after - spent),
      Math.max(0, await creditBalance(tx, entry.siteId)),
    );
    if (fromCredits > 0)
      await tx.insert(tokenCredits).values({
        siteId: entry.siteId,
        kind: 'usage',
        amount: -fromCredits,
        note: entry.kind,
        createdAt: now,
      });
  });

  if (!deps.mailer) return;
  try {
    if (entry.siteId) await sendSiteNotices(deps, settings, entry.siteId);
    await sendCapNotice(deps, settings);
  } catch (err) {
    deps.log?.error({ err }, 'quota email failed');
  }
}

async function sendSiteNotices(deps: UsageDeps, settings: Settings, siteId: string) {
  const { db, now } = deps;
  const quota = await siteQuota(db, settings, siteId, now);
  if (quota.free || quota.allowance <= 0) return;
  const percent = (quota.used / quota.allowance) * 100;
  const due = [100, settings['tokens.warnPercent']].filter((l) => percent >= l);
  if (!due.length) return;
  // The highest level reached; lower ones count as sent with it.
  const level = due[0]!;
  const inserted = await db
    .insert(quotaNotices)
    .values(due.map((l) => ({ siteId, period: quota.period, level: l, sentAt: now })))
    .onConflictDoNothing()
    .returning({ level: quotaNotices.level });
  if (!inserted.some((r) => r.level === level)) return;

  const [site] = await db.select({ name: sites.name }).from(sites).where(eq(sites.id, siteId));
  const owners = await db
    .select({ email: users.email, username: users.username })
    .from(siteMembers)
    .innerJoin(users, eq(users.id, siteMembers.userId))
    .where(
      and(
        eq(siteMembers.siteId, siteId),
        eq(siteMembers.role, 'owner'),
        eq(users.status, 'active'),
      ),
    );
  const url = `${deps.config.appOrigin}/sites/${siteId}`;
  for (const o of owners) {
    await deps.mailer!.send(
      level === 100
        ? emails.quotaReached(o.email, o.username, {
            site: site?.name ?? 'your site',
            credits: Math.max(0, quota.credits),
            contact: settings['tokens.contact'],
            url,
          })
        : emails.quotaWarning(o.email, o.username, {
            site: site?.name ?? 'your site',
            percent: level,
            used: quota.used,
            allowance: quota.allowance,
            url,
          }),
    );
  }
}

const CAP_MARKER = 'tokens.capNotifiedPeriod';

async function sendCapNotice(deps: UsageDeps, settings: Settings) {
  const { db, now } = deps;
  const usage = await globalUsage(db, settings, now);
  if (!usage.reached || (await getMarker(db, CAP_MARKER)) === usage.period) return;
  await setMarker(db, CAP_MARKER, usage.period, now);
  const admins = await db
    .select({ email: users.email, username: users.username })
    .from(users)
    .where(and(eq(users.isSuperadmin, true), eq(users.status, 'active')));
  for (const a of admins)
    await deps.mailer!.send(
      emails.globalCapReached(a.email, a.username, {
        used: usage.used,
        cap: usage.cap!,
        url: `${deps.config.appOrigin}/admin?tab=settings`,
      }),
    );
}
