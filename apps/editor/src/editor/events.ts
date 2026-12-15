import { useCallback, useEffect, useRef, useState } from 'react';
import type { SiteEvent } from '../api';

const EVENT_TYPES: SiteEvent['type'][] = [
  'ready',
  'run.started',
  'run.text',
  'run.activity',
  'run.finished',
  'chat.message',
  'history.changed',
];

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
