import { useEffect, useRef, useState, type DragEvent } from 'react';
import { t, type MessageKey } from '@kotoba/shared';
import { ApiError, api, formatBytes, thumbnailFile, uploadFile, type MediaItem } from '../api';
import { Notice, errorText } from '../ui';
import { imageFiles } from './attachments';
import type { Subscribe } from './events';

function MediaCard({
  m,
  base,
  onChanged,
  onAttach,
}: {
  m: MediaItem;
  base: string;
  onChanged: () => void;
  onAttach: (m: MediaItem) => void;
}) {
  const [alt, setAlt] = useState(m.alt);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const thumb = thumbnailFile(m);
  const altId = `alt-${m.id}`;

  async function saveAlt() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const r = await api<{ media: MediaItem }>(`${base}/${m.id}`, { alt }, 'PATCH');
      setAlt(r.media.alt);
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!window.confirm(t('editor.media.deleteConfirm', { name: m.name }))) return;
    try {
      await api(`${base}/${m.id}`, undefined, 'DELETE');
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'media_in_use') {
        const files = Array.isArray(err.data.files) ? err.data.files.join(', ') : '';
        if (window.confirm(t('editor.media.deleteInUse', { name: m.name, files }))) {
          await api(`${base}/${m.id}?force=1`, undefined, 'DELETE').catch((e: unknown) =>
            setError(errorText(e)),
          );
          onChanged();
        }
      } else setError(errorText(err));
    }
  }

  return (
    <li className={`media-card status-${m.status}`}>
      <div
        className="media-thumb"
        style={m.lqip ? { backgroundImage: `url("${m.lqip}")` } : undefined}
      >
        {thumb && m.status === 'approved' ? (
          <img src={`${base}/${m.id}/${thumb}`} alt="" loading="lazy" />
        ) : (
          <span className="media-state">{t(`editor.media.status.${m.status}` as MessageKey)}</span>
        )}
      </div>
      <div className="media-info">
        <strong title={m.name}>{m.name}</strong>
        <small className="muted">
          {m.width && m.height ? `${m.width}×${m.height} · ` : ''}
          {m.format.toUpperCase()} · {formatBytes(m.bytes)}
        </small>
        <span
          className={`badge ${m.status === 'approved' ? 'on' : m.status === 'pending' ? '' : 'warn'}`}
        >
          {t(`editor.media.status.${m.status}` as MessageKey)}
        </span>
        {m.reason && <small className="muted">{m.reason}</small>}
        {m.status === 'approved' && (
          <>
            <label htmlFor={altId} className="small-label">
              {t('editor.media.alt')}
            </label>
            <div className="row">
              <input
                id={altId}
                value={alt}
                maxLength={300}
                onChange={(e) => {
                  setAlt(e.target.value);
                  setSaved(false);
                }}
                aria-describedby={`${altId}-hint`}
              />
              <button
                type="button"
                className="btn small"
                disabled={saving || alt === m.alt}
                onClick={() => void saveAlt()}
              >
                {saved ? t('editor.media.saved') : t('editor.media.saveAlt')}
              </button>
            </div>
            <small id={`${altId}-hint`} className="hint">
              {t('editor.media.altHint')}
            </small>
            <small className="muted">
              {m.usedIn.length
                ? t('editor.media.usedIn', { files: m.usedIn.join(', ') })
                : t('editor.media.unused')}
            </small>
          </>
        )}
        {error && <Notice kind="error">{error}</Notice>}
        <div className="row">
          {m.status === 'approved' && (
            <button type="button" className="btn link small" onClick={() => onAttach(m)}>
              {t('editor.media.useInChat')}
            </button>
          )}
          <button type="button" className="btn link small" onClick={() => void remove()}>
            {t('editor.media.delete')}
          </button>
        </div>
      </div>
    </li>
  );
}

/** Media library (MED-4): upload, status, alt text, usage, delete. */
export function MediaPanel({
  siteId,
  subscribe,
  onAttach,
}: {
  siteId: string;
  subscribe: Subscribe;
  onAttach: (m: MediaItem) => void;
}) {
  const base = `/api/sites/${encodeURIComponent(siteId)}/media`;
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [maxUpload, setMaxUpload] = useState(0);
  const [uploading, setUploading] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);

  useEffect(() => {
    let active = true;
    api<{ media: MediaItem[]; limits: { maxUploadBytes: number } }>(base)
      .then((r) => {
        if (!active) return;
        setItems(r.media);
        setMaxUpload(r.limits.maxUploadBytes);
      })
      .catch((err: unknown) => active && setError(errorText(err)));
    return () => {
      active = false;
    };
  }, [base, version]);

  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === 'media.changed' || e.type === 'run.finished' || e.type === 'history.changed')
          setVersion((v) => v + 1);
      }),
    [subscribe],
  );

  async function upload(files: File[]) {
    setError(null);
    for (const file of files) {
      setUploading((u) => [...u, file.name]);
      try {
        await uploadFile(base, file, file.name);
      } catch (err) {
        setError(`${file.name}: ${errorText(err)}`);
      } finally {
        setUploading((u) => u.filter((n) => n !== file.name));
        reload();
      }
    }
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void upload(imageFiles(e.dataTransfer));
  };

  return (
    <div
      className={`messages media-panel ${over ? 'drop-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <div className="row history-head">
        <h2>{t('editor.media.title')}</h2>
        <button type="button" className="btn small primary" onClick={() => input.current?.click()}>
          {t('editor.media.upload')}
        </button>
        <input
          ref={input}
          type="file"
          accept="image/*,.heic,.heif,.svg"
          multiple
          hidden
          onChange={(e) => {
            void upload(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      </div>
      <p className="hint">{t('editor.media.drop', { size: formatBytes(maxUpload || 0) })}</p>
      {uploading.map((n) => (
        <p key={n} className="hint" aria-live="polite">
          <span className="spinner" aria-hidden="true" /> {t('editor.media.uploading', { name: n })}
        </p>
      ))}
      {error && <Notice kind="error">{error}</Notice>}
      {items && items.length === 0 && <p className="hint">{t('editor.media.empty')}</p>}
      {items && (
        <ul className="media-grid">
          {items.map((m) => (
            <MediaCard
              key={`${m.id}-${m.status}-${m.alt}`}
              m={m}
              base={base}
              onChanged={reload}
              onAttach={onAttach}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
