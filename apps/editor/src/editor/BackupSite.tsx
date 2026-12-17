import { useCallback, useEffect, useId, useState } from 'react';
import { t } from '@kotoba/shared';
import { api, formatBytes } from '../api';
import { Button, Notice, errorText, formatDate } from '../ui';

interface Backup {
  id: string;
  status: 'pending' | 'ready' | 'failed';
  includeChat: boolean;
  bytes: number | null;
  createdAt: string;
  expiresAt: string;
}

/**
 * Backups of a site (REQUIREMENT.md EXP-1): the worker builds a `.kotoba` file, which
 * owners can download for 24 hours and import as a new site anywhere.
 */
export function BackupSite({ siteId }: { siteId: string }) {
  const [backups, setBackups] = useState<Backup[] | null>(null);
  const [includeChat, setIncludeChat] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chatId = useId();
  const base = `/api/sites/${encodeURIComponent(siteId)}/exports`;

  const load = useCallback(() => {
    api<{ exports: Backup[] }>(base)
      .then((d) => setBackups(d.exports))
      .catch((err: unknown) => setError(errorText(err)));
  }, [base]);
  useEffect(load, [load]);
  const pending = backups?.some((b) => b.status === 'pending') ?? false;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(load, 3000);
    return () => window.clearInterval(timer);
  }, [pending, load]);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      await api(base, { includeChat });
      load();
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  }

  return (
    <section className="card backup-site">
      <h3>{t('backup.title')}</h3>
      <p className="hint">{t('backup.explain')}</p>
      <label className="check" htmlFor={chatId}>
        <input
          id={chatId}
          type="checkbox"
          checked={includeChat}
          onChange={(e) => setIncludeChat(e.target.checked)}
        />{' '}
        {t('backup.includeChat')}
      </label>
      <div className="row">
        <Button onClick={() => void start()} busy={busy} disabled={pending}>
          {t('backup.create')}
        </Button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {backups && backups.length > 0 && (
        <ul className="backup-list">
          {backups.map((b) => (
            <li key={b.id}>
              <span>
                {formatDate(b.createdAt)}
                {b.includeChat ? ` · ${t('backup.withChat')}` : ''}
              </span>
              {b.status === 'pending' && <span className="muted">{t('backup.pending')}</span>}
              {b.status === 'failed' && <span className="failed">{t('backup.failed')}</span>}
              {b.status === 'ready' && (
                <span>
                  <a className="btn small" href={`${base}/${b.id}/download`} download>
                    {t('backup.download', { size: formatBytes(b.bytes ?? 0) })}
                  </a>{' '}
                  <small className="muted">
                    {t('backup.until', { date: formatDate(b.expiresAt) })}
                  </small>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
