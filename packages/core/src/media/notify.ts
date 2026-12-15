import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';

/**
 * Cross-process site events (worker → app): Postgres NOTIFY on this channel with
 * `{ siteId, event }`. The app re-emits them to the editors of that site.
 */
export const SITE_EVENTS_CHANNEL = 'kotoba_site_events';

export interface MediaChangedEvent {
  type: 'media.changed';
  mediaId: string;
  status: string;
}

/** Publishing state of a site changed (publish, approval, DNS, certificate). */
export interface SiteChangedEvent {
  type: 'site.changed';
}

export type CrossProcessSiteEvent = MediaChangedEvent | SiteChangedEvent;

export async function notifySiteEvent(db: DbOrTx, siteId: string, event: CrossProcessSiteEvent) {
  await db.execute(
    sql`select pg_notify(${SITE_EVENTS_CHANNEL}, ${JSON.stringify({ siteId, event })})`,
  );
}
