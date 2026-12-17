import { useCallback, useEffect, useRef, useState } from 'react';
import type { SiteEvent } from '../api';

// EventSource delivers named events only to listeners registered by name. A record
// keyed by every SiteEvent type makes TypeScript flag a type missing here.
const EVENT_TYPES = Object.keys({
  ready: true,
  'run.started': true,
  'run.text': true,
  'run.activity': true,
  'run.finished': true,
  'chat.message': true,
  'history.changed': true,
  'media.changed': true,
  'site.changed': true,
  'inbox.changed': true,
} satisfies Record<SiteEvent['type'], true>);

export type Subscribe = (fn: (event: SiteEvent) => void) => () => void;

/**
 * One EventSource per open editor; components subscribe to it. EventSource
 * reconnects by itself and each reconnect starts with a `ready` event.
 */
export function useSiteEvents(siteId: string): { subscribe: Subscribe; connected: boolean } {
  const listeners = useRef(new Set<(event: SiteEvent) => void>());
  const [connected, setConnected] = useState(true);

  useEffect(() => {
    const source = new EventSource(`/api/sites/${encodeURIComponent(siteId)}/events`);
    const dispatch = (e: MessageEvent<string>) => {
      let event: SiteEvent;
      try {
        event = JSON.parse(e.data) as SiteEvent;
      } catch {
        return;
      }
      if (event.type === 'ready') setConnected(true);
      for (const fn of listeners.current) fn(event);
    };
    for (const type of EVENT_TYPES) source.addEventListener(type, dispatch);
    source.onerror = () => setConnected(false);
    return () => source.close();
  }, [siteId]);

  const subscribe = useCallback<Subscribe>((fn) => {
    listeners.current.add(fn);
    return () => listeners.current.delete(fn);
  }, []);

  return { subscribe, connected };
}
