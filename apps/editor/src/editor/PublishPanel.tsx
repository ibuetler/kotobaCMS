import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { t, type MessageKey } from '@kotoba/shared';
import { api, type Publishing } from '../api';
import { Notice, errorText, formatDate } from '../ui';
import type { Subscribe } from './events';

/** Publishing state of a site, refreshed on site, history and run events. */
export function usePublishing(siteId: string, subscribe: Subscribe) {
  const [publishing, setPublishing] = useState<Publishing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const path = `/api/sites/${encodeURIComponent(siteId)}/publishing`;

  const reload = useCallback(
    () =>
      api<Publishing>(path)
        .then((p) => {
          setPublishing(p);
          setError(null);
        })
        .catch((err: unknown) => setError(errorText(err))),
    [path],
  );

  useEffect(() => {
    void reload();
    return subscribe((e) => {
      if (
        e.type === 'site.changed' ||
        e.type === 'history.changed' ||
        (e.type === 'run.finished' && e.commit)
      )
        void reload();
    });
  }, [reload, subscribe]);

  return { publishing, setPublishing, error, reload };
}

export type PublishingHook = ReturnType<typeof usePublishing>;

/** Short label for the toolbar badge (ED-8). */
export function publishLabel(p: Publishing): string {
  if (p.state === 'live' && p.changesPending) return t('publish.state.changes');
  return t(`publish.state.${p.state}` as MessageKey);
}

const shortCommit = (c: string) => c.slice(0, 7);

/**
 * Publish button, status and rollback (REQUIREMENT.md ED-8, PUB-2..5). Editors
 * see the status; owners publish and roll back.
 */
export function PublishPanel({
  siteId,
  canPublish,
  hook,
  children,
}: {
  siteId: string;
  canPublish: boolean;
  hook: PublishingHook;
  /** Shown below the publishing history (deleting the site). */
  children?: ReactNode;
}) {
  const { publishing: p, setPublishing, error: loadError } = hook;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showcase, setShowcase] = useState<boolean | null>(null);
  const base = `/api/sites/${encodeURIComponent(siteId)}`;

  if (!p) {
    return (
      <div className="messages">
        {loadError ? <Notice kind="error">{loadError}</Notice> : <p className="hint">…</p>}
      </div>
    );
  }

  async function publish() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await api<{ status: string; publishing: Publishing }>(`${base}/publish`, {
        showcaseOptIn: showcase ?? p!.showcaseOptIn,
      });
      setPublishing(r.publishing);
      setNotice(r.status === 'published' ? t('publish.done') : t('publish.requested'));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function rollback(n: number) {
    if (!window.confirm(t('publish.rollbackConfirm', { n }))) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await api<{ publishing: Publishing }>(`${base}/rollback`, { n });
      setPublishing(r.publishing);
      setNotice(t('publish.rolledBack', { n }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleShowcase(optIn: boolean) {
    setShowcase(optIn);
    // Before the first publish the choice is sent with the publish request.
    if (!p!.live) return;
    try {
      await api(`${base}/showcase`, { optIn }, 'PUT');
    } catch (err) {
      setShowcase(!optIn);
      setError(errorText(err));
    }
  }

  const canRequest =
    canPublish && p.state !== 'suspended' && (p.changesPending || (!p.live && !p.pending));
  const nothingNew = !p.changesPending && (p.live || p.pending);

  return (
    <div className="publish-panel">
      <section className="card">
        <div className="version-head">
          <strong>{t('publish.status')}</strong>
          <span className={`badge publish-${p.state}`}>{publishLabel(p)}</span>
        </div>
        <p className="hint">{t(`publish.explain.${p.state}` as MessageKey)}</p>
        {p.url && (p.state === 'live' || p.live) && (
          <p>
            <a href={p.url} target="_blank" rel="noopener noreferrer">
              {p.hostname}
            </a>
          </p>
        )}
        {p.live && (
          <p className="muted">
            {t('publish.liveVersion', { n: p.live.n, date: formatDate(p.live.at) })}
          </p>
        )}
        {p.pending && (
          <p className="muted">
            {t('publish.pendingVersion', { n: p.pending.n, date: formatDate(p.pending.at) })}
          </p>
        )}
      </section>

      {canPublish && (
        <section className="card">
          <label className="check">
            <input
              type="checkbox"
              checked={showcase ?? p.showcaseOptIn}
              onChange={(e) => void toggleShowcase(e.target.checked)}
            />
            {t('publish.showcase')}
          </label>
          {!p.live && !p.pending && <p className="hint">{t('publish.firstHint')}</p>}
          <button
            type="button"
            className="btn primary"
            disabled={busy || !canRequest}
            onClick={() => void publish()}
          >
            {p.pending ? t('publish.update') : t('publish.button')}
          </button>
          {nothingNew && <p className="hint">{t('publish.nothingNew')}</p>}
        </section>
      )}
      {!canPublish && <p className="hint">{t('publish.ownersOnly')}</p>}

      {error && <Notice kind="error">{error}</Notice>}
      {notice && <Notice kind="success">{notice}</Notice>}

      {p.publishes.length > 0 && (
        <section>
          <h3>{t('publish.history')}</h3>
          <ul className="versions">
            {p.publishes.map((e) => (
              <li key={e.n} className="version card">
                <div className="version-head">
                  <strong>#{e.n}</strong>
                  <code className="muted">{shortCommit(e.commit)}</code>
                  <span className={`badge publish-entry-${e.status}`}>
                    {e.live
                      ? t('publish.entry.live')
                      : t(`publish.entry.${e.status}` as MessageKey)}
                  </span>
                </div>
                <small className="muted">
                  {formatDate(e.at)}
                  {e.by ? ` · ${e.by}` : ''}
                </small>
                {e.rejectReason && <p>{t('publish.rejectReason', { reason: e.rejectReason })}</p>}
                {canPublish && e.status === 'published' && !e.live && p.state !== 'suspended' && (
                  <button
                    type="button"
                    className="btn small"
                    disabled={busy}
                    onClick={() => void rollback(e.n)}
                  >
                    {t('publish.rollback')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {children}
    </div>
  );
}
