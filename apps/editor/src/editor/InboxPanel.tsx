import { useCallback, useEffect, useState } from 'react';
import { t } from '@kotoba/shared';
import { api } from '../api';
import { Notice, errorText, formatDate } from '../ui';
import type { Subscribe } from './events';

interface Message {
  id: string;
  formId: string;
  fields: [string, string][];
  email: string | null;
  page: string | null;
  readAt: string | null;
  createdAt: string;
}

/** Unread contact form messages, for the tab label; follows new messages live. */
export function useInboxUnread(siteId: string, subscribe: Subscribe, enabled: boolean): number {
  const [unread, setUnread] = useState(0);
  const load = useCallback(() => {
    api<{ unread: number }>(`/api/sites/${encodeURIComponent(siteId)}/inbox/unread`)
      .then((r) => setUnread(r.unread))
      .catch(() => {});
  }, [siteId]);
  useEffect(() => {
    if (!enabled) return;
    load();
    return subscribe((e) => {
      if (e.type === 'inbox.changed' || e.type === 'ready') load();
    });
  }, [enabled, load, subscribe]);
  return unread;
}

/**
 * Messages visitors sent through the site's contact forms (REQUIREMENT.md SRV-1).
 * Visitor text is untrusted (SRV-3): React renders it as text; links are not linked.
 */
export function InboxPanel({
  siteId,
  subscribe,
  active,
}: {
  siteId: string;
  subscribe: Subscribe;
  active: boolean;
}) {
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/sites/${encodeURIComponent(siteId)}/inbox`;

  const load = useCallback(() => {
    api<{ messages: Message[] }>(base)
      .then((r) => setMessages(r.messages))
      .catch((err: unknown) => setError(errorText(err)));
  }, [base]);

  useEffect(() => {
    if (!active) return;
    load();
    return subscribe((e) => {
      if (e.type === 'inbox.changed') load();
    });
  }, [active, load, subscribe]);

  async function toggle(m: Message) {
    const next = open === m.id ? null : m.id;
    setOpen(next);
    if (next && !m.readAt) await mark([m.id], true);
  }
  async function mark(ids: string[], read: boolean) {
    setError(null);
    try {
      await api(`${base}/read`, { ids, read });
      load();
    } catch (err) {
      setError(errorText(err));
    }
  }
  async function remove(m: Message) {
    if (!window.confirm(t('inbox.deleteConfirm'))) return;
    setError(null);
    try {
      await api(`${base}/${m.id}`, undefined, 'DELETE');
      load();
    } catch (err) {
      setError(errorText(err));
    }
  }

  const unread = messages?.filter((m) => !m.readAt) ?? [];
  return (
    <div className="inbox-panel">
      <div className="inbox-head">
        <h2>{t('inbox.title')}</h2>
        {unread.length > 1 && (
          <button
            type="button"
            className="btn small"
            onClick={() =>
              void mark(
                unread.map((m) => m.id),
                true,
              )
            }
          >
            {t('inbox.markAllRead')}
          </button>
        )}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!messages && !error && <p className="muted">{t('common.loading')}</p>}
      {messages?.length === 0 && <p className="muted">{t('inbox.empty')}</p>}
      {messages && messages.length > 0 && (
        <ul className="inbox-list">
          {messages.map((m) => {
            const name =
              m.fields.find(([k]) => /^(name|full.?name|your.?name)$/i.test(k))?.[1] ??
              m.email ??
              t('inbox.anonymous');
            const preview =
              m.fields.find(([k]) => /^message$/i.test(k))?.[1] ?? m.fields[0]?.[1] ?? '';
            const expanded = open === m.id;
            return (
              <li key={m.id} className={`inbox-item ${m.readAt ? '' : 'unread'}`}>
                <button
                  type="button"
                  className="inbox-summary"
                  aria-expanded={expanded}
                  onClick={() => void toggle(m)}
                >
                  <span className="inbox-from">
                    {!m.readAt && <span className="dot" aria-label={t('inbox.unread')} />}
                    {name}
                  </span>
                  <span className="inbox-date">{formatDate(m.createdAt)}</span>
                  {!expanded && <span className="inbox-preview">{preview}</span>}
                </button>
                {expanded && (
                  <div className="inbox-body">
                    <dl>
                      {m.fields.map(([k, v], i) => (
                        <div key={i}>
                          <dt>{k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ))}
                    </dl>
                    <p className="muted small">
                      {t('inbox.meta', { form: m.formId })}
                      {m.page && <> · {m.page}</>}
                    </p>
                    <div className="row">
                      {m.email && (
                        <a
                          className="btn small primary"
                          href={`mailto:${encodeURIComponent(m.email).replace(/%40/g, '@')}`}
                        >
                          {t('inbox.reply')}
                        </a>
                      )}
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => {
                          setOpen(null);
                          void mark([m.id], false);
                        }}
                      >
                        {t('inbox.markUnread')}
                      </button>
                      <button
                        type="button"
                        className="btn small danger"
                        onClick={() => void remove(m)}
                      >
                        {t('inbox.delete')}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="hint">{t('inbox.how')}</p>
    </div>
  );
}
