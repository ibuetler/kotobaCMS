import type { Database } from '@kotoba/core';
import { SITE_EVENTS_CHANNEL } from '@kotoba/core';
import type { SiteEvent, SiteEvents } from '@kotoba/agent';

interface Log {
  warn(obj: object, msg: string): void;
}

const RETRY_MS = 5000;

/**
 * Forwards site events from other processes (the worker, via Postgres NOTIFY)
 * to this instance's SSE subscribers. Reconnects if the connection drops.
 */
export function startSiteEventBridge(database: Database, events: SiteEvents, log: Log) {
  let stopped = false;
  let release: (() => void) | null = null;

  const connect = async () => {
    if (stopped) return;
    try {
      const client = await database.pool.connect();
      let done = false;
      const retry = (err?: Error) => {
        if (done) return;
        done = true;
        client.removeAllListeners('notification');
        client.release(err ?? true);
        release = null;
        if (!stopped) setTimeout(() => void connect(), RETRY_MS);
      };
      release = () => {
        done = true;
        client.release(true);
      };
      client.on('error', (err) => {
        log.warn({ err }, 'site event bridge connection lost');
        retry(err);
      });
      client.on('notification', (msg) => {
        if (msg.channel !== SITE_EVENTS_CHANNEL || !msg.payload) return;
        try {
          const { siteId, event } = JSON.parse(msg.payload) as { siteId: string; event: SiteEvent };
          if (
            typeof siteId === 'string' &&
            (event?.type === 'media.changed' || event?.type === 'site.changed')
          )
            events.emit(siteId, event);
        } catch {
          // ignore malformed payloads
        }
      });
      await client.query(`LISTEN ${SITE_EVENTS_CHANNEL}`);
    } catch (err) {
      log.warn({ err }, 'site event bridge could not connect');
      if (!stopped) setTimeout(() => void connect(), RETRY_MS);
    }
  };
  void connect();
  return () => {
    stopped = true;
    release?.();
  };
}
