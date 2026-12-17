import { and, count, desc, eq, gte, inArray, isNull, lt } from 'drizzle-orm';
import { normalizeHost } from '@kotoba/shared';
import type { Db } from '../db/client.js';
import { formSubmissions, hostnames, siteMembers, sites, users } from '../db/schema.js';
import { emails } from '../auth/emails.js';
import type { Mailer } from '../mailer.js';

/** Form names in the address `forms.…/f/<siteId>/<formId>`. */
export const FORM_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const FORM_MAX_FIELDS = 20;
export const FORM_MAX_VALUE = 5000;
export const FORM_MAX_TOTAL = 20_000;
/** Per site and 24 hours: messages kept, and of those, emailed to the owners. */
export const FORM_DAILY_LIMIT = 300;
export const FORM_DAILY_EMAILS = 50;
/** Messages are deleted after this long (privacy policy). */
export const FORM_KEEP_DAYS = 365;
/** The anti-spam field: hidden from people, filled in by many bots. */
export const HONEYPOT_FIELD = '_gotcha';
const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[a-z]{2,}$/i;

export type SubmissionResult =
  | { ok: true; stored: boolean; next: string | null; back: string | null }
  | { ok: false; error: 'not_found' | 'empty' | 'too_large' | 'limit' };

export interface SubmissionInput {
  siteId: string;
  formId: string;
  /** Parsed form body: repeated names arrive as arrays. */
  body: Record<string, unknown>;
  referer?: string;
}

/** The site's addresses, if it is published and online (forms work on live sites only). */
async function liveSite(db: Db, siteId: string) {
  if (!/^[0-9a-f-]{36}$/.test(siteId)) return null;
  const [site] = await db
    .select({ id: sites.id, name: sites.name, status: sites.status, live: sites.livePublishN })
    .from(sites)
    .where(and(eq(sites.id, siteId), isNull(sites.templateId)))
    .limit(1);
  if (!site || site.status !== 'live' || site.live === null) return null;
  const hosts = await db
    .select({ hostname: hostnames.hostname })
    .from(hostnames)
    .where(eq(hostnames.siteId, siteId));
  return { ...site, hosts: hosts.map((h) => h.hostname) };
}

/** A same-site https URL (`_next`, Referer), or null. */
function siteUrl(value: unknown, hosts: string[]): string | null {
  if (typeof value !== 'string' || value.length > 500) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return hosts.includes(normalizeHost(u.host)) ? u.href : null;
  } catch {
    return null;
  }
}

const text = (v: unknown): string =>
  Array.isArray(v) ? v.map(text).filter(Boolean).join(', ') : typeof v === 'string' ? v : '';

/**
 * Stores a contact form message for a live site (SRV-1) and emails the owners. Field
 * names starting with "_" control the form and are not stored. Visitor text is kept
 * as given and only ever shown escaped (SRV-3).
 */
export async function recordSubmission(
  deps: { db: Db; mailer: Mailer; appOrigin: string; now: () => Date },
  input: SubmissionInput,
): Promise<SubmissionResult> {
  if (!FORM_ID_RE.test(input.formId)) return { ok: false, error: 'not_found' };
  const site = await liveSite(deps.db, input.siteId);
  if (!site) return { ok: false, error: 'not_found' };
  const next = siteUrl(input.body._next, site.hosts);
  const back = siteUrl(input.referer, site.hosts);
  // A filled-in honeypot looks like success to the bot, but nothing is kept.
  if (text(input.body[HONEYPOT_FIELD]).trim()) return { ok: true, stored: false, next, back };

  const fields: [string, string][] = [];
  let total = 0;
  for (const [name, raw] of Object.entries(input.body)) {
    if (name.startsWith('_')) continue;
    const value = text(raw).replace(/\r\n?/g, '\n').trim();
    if (!value) continue;
    if (name.length > 60 || value.length > FORM_MAX_VALUE) return { ok: false, error: 'too_large' };
    total += name.length + value.length;
    fields.push([name, value]);
  }
  if (!fields.length) return { ok: false, error: 'empty' };
  if (fields.length > FORM_MAX_FIELDS || total > FORM_MAX_TOTAL)
    return { ok: false, error: 'too_large' };

  const now = deps.now();
  const [recent] = await deps.db
    .select({ n: count() })
    .from(formSubmissions)
    .where(
      and(
        eq(formSubmissions.siteId, site.id),
        gte(formSubmissions.createdAt, new Date(now.getTime() - DAY_MS)),
      ),
    );
  const today = recent?.n ?? 0;
  if (today >= FORM_DAILY_LIMIT) return { ok: false, error: 'limit' };

  const emailField = fields.find(([n]) => n.toLowerCase() === 'email')?.[1];
  const email = emailField && EMAIL_RE.test(emailField) ? emailField : null;
  await deps.db.insert(formSubmissions).values({
    siteId: site.id,
    formId: input.formId,
    fields,
    email,
    page: back,
    createdAt: now,
  });

  if (today < FORM_DAILY_EMAILS) {
    const owners = await deps.db
      .select({ email: users.email, username: users.username })
      .from(siteMembers)
      .innerJoin(users, eq(users.id, siteMembers.userId))
      .where(
        and(
          eq(siteMembers.siteId, site.id),
          eq(siteMembers.role, 'owner'),
          eq(users.status, 'active'),
        ),
      );
    const url = `${deps.appOrigin}/sites/${site.id}?panel=inbox`;
    for (const o of owners) {
      await deps.mailer.send(
        emails.formSubmission(o.email, o.username, {
          siteName: site.name,
          formId: input.formId,
          fields,
          url,
          lastToday: today === FORM_DAILY_EMAILS - 1,
        }),
      );
    }
  }
  return { ok: true, stored: true, next, back };
}

export interface InboxMessage {
  id: string;
  formId: string;
  fields: [string, string][];
  email: string | null;
  page: string | null;
  readAt: Date | null;
  createdAt: Date;
}

/** The newest messages of a site's inbox. */
export async function listInbox(db: Db, siteId: string, limit = 200): Promise<InboxMessage[]> {
  return db
    .select({
      id: formSubmissions.id,
      formId: formSubmissions.formId,
      fields: formSubmissions.fields,
      email: formSubmissions.email,
      page: formSubmissions.page,
      readAt: formSubmissions.readAt,
      createdAt: formSubmissions.createdAt,
    })
    .from(formSubmissions)
    .where(eq(formSubmissions.siteId, siteId))
    .orderBy(desc(formSubmissions.createdAt))
    .limit(limit);
}

export async function unreadCount(db: Db, siteId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(formSubmissions)
    .where(and(eq(formSubmissions.siteId, siteId), isNull(formSubmissions.readAt)));
  return row?.n ?? 0;
}

/** Marks messages read or unread; returns how many changed. */
export async function markInbox(
  db: Db,
  siteId: string,
  ids: string[],
  read: boolean,
  now: Date,
): Promise<number> {
  if (!ids.length) return 0;
  const rows = await db
    .update(formSubmissions)
    .set({ readAt: read ? now : null })
    .where(and(eq(formSubmissions.siteId, siteId), inArray(formSubmissions.id, ids)))
    .returning({ id: formSubmissions.id });
  return rows.length;
}

export async function deleteInboxMessage(db: Db, siteId: string, id: string): Promise<boolean> {
  const rows = await db
    .delete(formSubmissions)
    .where(and(eq(formSubmissions.siteId, siteId), eq(formSubmissions.id, id)))
    .returning({ id: formSubmissions.id });
  return rows.length > 0;
}

/** Deletes messages older than the retention period (daily job). */
export async function cleanupSubmissions(deps: { db: Db; now: () => Date }): Promise<number> {
  const before = new Date(deps.now().getTime() - FORM_KEEP_DAYS * DAY_MS);
  const rows = await deps.db
    .delete(formSubmissions)
    .where(lt(formSubmissions.createdAt, before))
    .returning({ id: formSubmissions.id });
  return rows.length;
}
