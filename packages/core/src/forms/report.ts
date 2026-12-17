import { createHmac } from 'node:crypto';
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import { normalizeHost } from '@kotoba/shared';
import { audit } from '../audit.js';
import type { Db } from '../db/client.js';
import { hostnames, moderationEvents, siteMembers, sites, users } from '../db/schema.js';
import { emails } from '../auth/emails.js';
import type { Mailer } from '../mailer.js';

/** Why a visitor reports a site (SRV-2); labels in the platform's i18n. */
export const REPORT_REASONS = [
  'phishing',
  'malware',
  'spam',
  'illegal',
  'hate',
  'sexual',
  'violence',
  'copyright',
  'personal',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

const REASON_TEXT: Record<ReportReason, string> = {
  phishing: 'Phishing or fraud',
  malware: 'Malware or harmful downloads',
  spam: 'Spam',
  illegal: 'Illegal content',
  hate: 'Hate or harassment',
  sexual: 'Sexual content',
  violence: 'Violence or gore',
  copyright: 'Copyright infringement',
  personal: 'Private information about someone',
  other: 'Something else',
};
/** Reports older than this no longer count toward re-review. */
const REPORT_WINDOW_DAYS = 30;
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[a-z]{2,}$/i;

export interface ReportedSite {
  siteId: string;
  name: string;
  hostname: string;
}

/** The published site at a hostname, or null (reports are for live sites). */
export async function reportableSite(db: Db, host: string): Promise<ReportedSite | null> {
  let h: string;
  try {
    h = normalizeHost(host.includes('://') ? new URL(host).host : host);
  } catch {
    return null;
  }
  if (!h || h.length > 253) return null;
  const [row] = await db
    .select({ siteId: sites.id, name: sites.name, hostname: hostnames.hostname })
    .from(hostnames)
    .innerJoin(sites, eq(sites.id, hostnames.siteId))
    .where(and(eq(hostnames.hostname, h), eq(sites.status, 'live')))
    .limit(1);
  return row ?? null;
}

export type ReportResult =
  { ok: true; reReview: boolean } | { ok: false; error: 'not_found' | 'reason' | 'text' };

/**
 * Records a visitor's report in the moderation queue (SRV-2, MOD-5). Reporters are told
 * apart by a keyed hash of their IP address (the address itself is not stored); once
 * enough different visitors reported the site within 30 days, the site goes under
 * re-review: it stays online, but its next publish waits for a superadmin (PUB-4).
 */
export async function recordReport(
  deps: {
    db: Db;
    mailer: Mailer;
    config: { SESSION_SECRET: string; REPORT_REREVIEW_THRESHOLD: number; appOrigin: string };
    now: () => Date;
  },
  input: { host: string; reason: string; text: string; email?: string; ip: string },
): Promise<ReportResult> {
  const site = await reportableSite(deps.db, input.host);
  if (!site) return { ok: false, error: 'not_found' };
  if (!(REPORT_REASONS as readonly string[]).includes(input.reason))
    return { ok: false, error: 'reason' };
  const reason = input.reason as ReportReason;
  const text = input.text.replace(/\r\n?/g, '\n').trim();
  if (text.length > 4000) return { ok: false, error: 'text' };
  const email = input.email?.trim();
  const reporter = createHmac('sha256', deps.config.SESSION_SECRET)
    .update(`report\0${site.siteId}\0${input.ip}`)
    .digest('base64url')
    .slice(0, 22);
  const now = deps.now();
  await deps.db.insert(moderationEvents).values({
    at: now,
    kind: 'visitor_report',
    siteId: site.siteId,
    context: `Visitor report for ${site.hostname}`,
    details: {
      reason: `${REASON_TEXT[reason]}${email && EMAIL_RE.test(email) ? ` · reporter: ${email}` : ''}`,
      reasonCode: reason,
      text: text || undefined,
      host: site.hostname,
      reporter,
    },
  });

  // Different visitors with open reports in the window.
  const since = new Date(now.getTime() - REPORT_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [row] = await deps.db
    .select({
      n: sql<number>`count(distinct ${moderationEvents.details} ->> 'reporter')::int`,
    })
    .from(moderationEvents)
    .where(
      and(
        eq(moderationEvents.siteId, site.siteId),
        eq(moderationEvents.kind, 'visitor_report'),
        isNull(moderationEvents.resolvedAt),
        gte(moderationEvents.at, since),
      ),
    );
  if ((row?.n ?? 0) < deps.config.REPORT_REREVIEW_THRESHOLD) return { ok: true, reReview: false };
  const flagged = await deps.db
    .update(sites)
    .set({ reReview: true })
    .where(and(eq(sites.id, site.siteId), eq(sites.reReview, false)))
    .returning({ id: sites.id });
  if (!flagged.length) return { ok: true, reReview: false };
  await audit(deps.db, {
    action: 'site.rereview_reports',
    actorUserId: null,
    targetType: 'site',
    targetId: site.siteId,
    ip: null,
    details: { reports: row?.n ?? 0 },
  });
  const owners = await deps.db
    .select({ email: users.email, username: users.username })
    .from(siteMembers)
    .innerJoin(users, eq(users.id, siteMembers.userId))
    .where(
      and(
        eq(siteMembers.siteId, site.siteId),
        eq(siteMembers.role, 'owner'),
        eq(users.status, 'active'),
      ),
    );
  for (const o of owners) {
    await deps.mailer.send(
      emails.siteUnderReview(o.email, o.username, {
        siteName: site.name,
        url: `${deps.config.appOrigin}/sites/${site.siteId}`,
      }),
    );
  }
  return { ok: true, reReview: true };
}
