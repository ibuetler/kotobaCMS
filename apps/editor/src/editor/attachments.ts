import { useCallback, useEffect, useRef, useState } from 'react';
import { api, uploadFile, type MediaItem, type MediaStatus } from '../api';
import { errorText } from '../ui';
import type { Subscribe } from './events';

export interface Attachment {
  key: string;
  id: string | null;
  name: string;
  status: MediaStatus | 'uploading' | 'error';
  error: string | null;
}

export interface Attachments {
  items: Attachment[];
  /** Upload files to the media library and attach them (ED-5). */
  addFiles(files: Iterable<File>): void;
  /** Attach an image that is already in the library. */
  addMedia(item: MediaItem): void;
  remove(key: string): void;
  clear(): void;
  /** Ids of attached images that are ready to send. */
  readyIds: string[];
  /** Some attachments are still uploading or being checked. */
  waiting: boolean;
}

export const MAX_ATTACHMENTS = 6;
let seq = 0;

export function useAttachments(siteId: string, subscribe: Subscribe): Attachments {
  const [items, setItems] = useState<Attachment[]>([]);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const base = `/api/sites/${encodeURIComponent(siteId)}/media`;

  const patch = useCallback(
    (key: string, change: Partial<Attachment>) =>
      setItems((list) => list.map((a) => (a.key === key ? { ...a, ...change } : a))),
    [],
  );

  // Processing and moderation finish in the worker; refresh the affected items.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type !== 'media.changed') return;
        if (!itemsRef.current.some((a) => a.id === event.mediaId)) return;
        void api<{ media: MediaItem[] }>(base).then(({ media }) => {
          const m = media.find((x) => x.id === event.mediaId);
          setItems((list) =>
            list.map((a) =>
              a.id === event.mediaId
                ? { ...a, status: m?.status ?? 'error', error: m?.reason ?? null }
                : a,
            ),
          );
        });
      }),
    [subscribe, base],
  );

  const addFiles = useCallback(
    (files: Iterable<File>) => {
      for (const file of files) {
        if (itemsRef.current.length >= MAX_ATTACHMENTS) break;
        const key = `a${++seq}`;
        const entry: Attachment = {
          key,
          id: null,
          name: file.name || 'image',
          status: 'uploading',
          error: null,
        };
        itemsRef.current = [...itemsRef.current, entry];
        setItems(itemsRef.current);
        uploadFile<{ media: MediaItem }>(base, file, entry.name)
          .then(({ media }) =>
            patch(key, { id: media.id, status: media.status, error: media.reason }),
          )
          .catch((err: unknown) => patch(key, { status: 'error', error: errorText(err) }));
      }
    },
    [base, patch],
  );

  const addMedia = useCallback((m: MediaItem) => {
    setItems((list) =>
      list.some((a) => a.id === m.id) || list.length >= MAX_ATTACHMENTS
        ? list
        : [
            ...list,
            { key: `a${++seq}`, id: m.id, name: m.name, status: m.status, error: m.reason },
          ],
    );
  }, []);

  return {
    items,
    addFiles,
    addMedia,
    remove: (key) => setItems((list) => list.filter((a) => a.key !== key)),
    clear: () => setItems([]),
    readyIds: items.filter((a) => a.status === 'approved' && a.id).map((a) => a.id!),
    waiting: items.some((a) => a.status === 'uploading' || a.status === 'pending'),
  };
}

/** Image files from a drop or paste event. */
export function imageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  return Array.from(data.files).filter(
    (f) => f.type.startsWith('image/') || /\.(heic|heif|svg)$/i.test(f.name),
  );
}
