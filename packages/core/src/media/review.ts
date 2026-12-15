import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { media, moderationEvents, type MediaModeration } from '../db/schema.js';
import { notifySiteEvent } from './notify.js';
import { promoteMedia, removeMediaFiles } from './storage.js';

export interface MediaDeps {
  db: DbOrTx;
  dataDir: string;
  now?: () => Date;
}

type Decidable = 'pending' | 'held';

async function load(db: DbOrTx, mediaId: string, from: Decidable[]) {
  const [row] = await db
    .select()
    .from(media)
    .where(and(eq(media.id, mediaId), inArray(media.status, from)))
    .limit(1);
  return row ?? null;
}

/** Closes the open moderation events about one image. */
async function resolveEvents(
  db: DbOrTx,
  mediaId: string,
  resolution: string,
  by: string | null,
  at: Date,
) {
  await db
    .update(moderationEvents)
    .set({ resolvedAt: at, resolvedBy: by, resolution })
    .where(
      and(
        isNull(moderationEvents.resolvedAt),
        eq(moderationEvents.kind, 'image_held'),
        sql`${moderationEvents.details}->>'mediaId' = ${mediaId}`,
      ),
    );
}

/** Makes an image usable: variants become public (MED-3). */
export async function approveMedia(
  deps: MediaDeps,
  mediaId: string,
  opts: { by?: string | null; alt?: string; altSource?: string } = {},
): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const row = await load(deps.db, mediaId, ['pending', 'held']);
  if (!row) return false;
  await promoteMedia(deps.dataDir, row.siteId, row.id);
  await deps.db
    .update(media)
    .set({
      status: 'approved',
      ...(opts.alt !== undefined && !row.alt ? { alt: opts.alt, altSource: opts.altSource } : {}),
      ...(opts.by ? { reviewedBy: opts.by, reviewedAt: now } : {}),
    })
    .where(eq(media.id, row.id));
  if (opts.by) await resolveEvents(deps.db, row.id, 'approved', opts.by, now);
  await notifySiteEvent(deps.db, row.siteId, {
    type: 'media.changed',
    mediaId: row.id,
    status: 'approved',
  });
  return true;
}

/**
 * Rejects an image: all its files are deleted and the uploader sees the reason
 * (MOD-4). An automatic rejection is flagged for the moderation queue.
 */
export async function rejectMedia(
  deps: MediaDeps,
  mediaId: string,
  opts: { by?: string | null; reason: string; moderation?: MediaModeration },
): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const row = await load(deps.db, mediaId, ['pending', 'held']);
  if (!row) return false;
  await removeMediaFiles(deps.dataDir, row.siteId, row.id);
  const moderation: MediaModeration = opts.moderation ?? {
    verdict: 'reject',
    categories: row.moderation?.categories ?? [],
    reason: opts.reason,
    model: null,
    at: now.toISOString(),
  };
  await deps.db
    .update(media)
    .set({
      status: 'rejected',
      moderation: { ...moderation, reason: opts.reason },
      variants: [],
      lqip: null,
      ...(opts.by ? { reviewedBy: opts.by, reviewedAt: now } : {}),
    })
    .where(eq(media.id, row.id));
  if (opts.by) {
    await resolveEvents(deps.db, row.id, 'rejected', opts.by, now);
  } else {
    await deps.db.insert(moderationEvents).values({
      kind: 'image_rejected',
      context: 'media.upload',
      userId: row.uploadedBy,
      siteId: row.siteId,
      at: now,
      details: {
        mediaId: row.id,
        name: row.name,
        categories: moderation.categories,
        reason: opts.reason,
      },
    });
  }
  await notifySiteEvent(deps.db, row.siteId, {
    type: 'media.changed',
    mediaId: row.id,
    status: 'rejected',
  });
  return true;
}

/** Moderation was uncertain or unavailable: wait for the superadmin (MOD-4, MOD-5). */
export async function holdMedia(
  deps: MediaDeps,
  mediaId: string,
  moderation: MediaModeration,
): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const row = await load(deps.db, mediaId, ['pending']);
  if (!row) return false;
  await deps.db.update(media).set({ status: 'held', moderation }).where(eq(media.id, row.id));
  await deps.db.insert(moderationEvents).values({
    kind: 'image_held',
    context: 'media.upload',
    userId: row.uploadedBy,
    siteId: row.siteId,
    at: now,
    details: {
      mediaId: row.id,
      name: row.name,
      categories: moderation.categories,
      reason: moderation.reason,
    },
  });
  await notifySiteEvent(deps.db, row.siteId, {
    type: 'media.changed',
    mediaId: row.id,
    status: 'held',
  });
  return true;
}
