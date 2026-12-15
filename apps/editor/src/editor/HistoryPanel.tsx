import { useEffect, useState } from 'react';
import { t, type MessageKey } from '@kotoba/shared';
import { api, type SiteVersion } from '../api';
import { Notice, errorText, formatDate } from '../ui';
import type { Subscribe } from './events';

/** Version list with undo, restore and diff (ED-7). */
export function HistoryPanel({ siteId, subscribe }: { siteId: string; subscribe: Subscribe }) {
  const [versions, setVersions] = useState<SiteVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [diff, setDiff] = useState<{ commit: string; text: string; truncated: boolean } | null>(
    null,
  );
  const base = `/api/sites/${encodeURIComponent(siteId)}`;

  useEffect(() => {
    let active = true;
    const load = () =>
      api<{ versions: SiteVersion[] }>(`${base}/versions`)
        .then((r) => active && setVersions(r.versions))
        .catch((err: unknown) => active && setError(errorText(err)));
    void load();
    const unsubscribe = subscribe((e) => {
      if (e.type === 'history.changed' || (e.type === 'run.finished' && e.commit)) void load();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [base, subscribe]);

  async function act(path: string) {
    setBusy(true);
    setError(null);
    try {
      await api(path, {});
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleDiff(commit: string) {
    if (diff?.commit === commit) return setDiff(null);
    try {
      const r = await api<{ diff: string; truncated: boolean }>(`${base}/versions/${commit}/diff`);
      setDiff({ commit, text: r.diff, truncated: r.truncated });
    } catch (err) {
      setError(errorText(err));
    }
  }

  if (!versions) {
    return (
      <div className="messages">
        {error ? (
          <Notice kind="error">{error}</Notice>
        ) : (
          <p className="hint">{t('common.loading')}</p>
        )}
      </div>
    );
  }

  return (
    <div className="messages history">
      <div className="row history-head">
        <h2>{t('editor.history.title')}</h2>
        <button
          type="button"
          className="btn small"
          disabled={busy || versions.length < 2}
          onClick={() => void act(`${base}/undo`)}
        >
          {t('editor.history.undo')}
        </button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {versions.length === 0 && <p className="hint">{t('editor.history.empty')}</p>}
      <ol className="versions">
        {versions.map((v, i) => (
          <li key={v.commit}>
            <div className="version-head">
              <strong>{v.summary}</strong>
              {i === 0 && <span className="badge on">{t('editor.history.current')}</span>}
              {v.kind && v.kind !== 'prompt' && (
                <span className="badge">{t(`editor.history.kind.${v.kind}` as MessageKey)}</span>
              )}
            </div>
            <small className="muted">
              {v.author} · {formatDate(v.date)} · {v.files.length}{' '}
              {v.files.length === 1 ? 'file' : 'files'}
            </small>
            <div className="row">
              <button
                type="button"
                className="btn link small"
                onClick={() => void toggleDiff(v.commit)}
              >
                {diff?.commit === v.commit
                  ? t('editor.history.hideDiff')
                  : t('editor.history.diff')}
              </button>
              {i > 0 && (
                <button
                  type="button"
                  className="btn link small"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t('editor.history.restoreConfirm')))
                      void act(`${base}/versions/${v.commit}/restore`);
                  }}
                >
                  {t('editor.history.restore')}
                </button>
              )}
            </div>
            {diff?.commit === v.commit && (
              <>
                {diff.truncated && <p className="hint">{t('editor.history.truncated')}</p>}
                <pre className="diff">
                  {diff.text.split('\n').map((line, n) => (
                    <span
                      key={n}
                      className={
                        line.startsWith('+') && !line.startsWith('+++')
                          ? 'add'
                          : line.startsWith('-') && !line.startsWith('---')
                            ? 'del'
                            : undefined
                      }
                    >
                      {line}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
