import { useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { api, type AdminFeatureRequest, type FeatureRequest } from '../api';
import { Button, Notice, errorText, formatDate } from '../ui';
import { RequestStatus } from './Requests';

const STATUSES: FeatureRequest['status'][] = ['open', 'planned', 'done', 'declined'];

function RequestCard({ request, onSaved }: { request: AdminFeatureRequest; onSaved: () => void }) {
  const [status, setStatus] = useState(request.status);
  const [reply, setReply] = useState(request.reply ?? '');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const statusId = useId();
  const replyId = useId();
  const changed = status !== request.status || reply.trim() !== (request.reply ?? '');

  async function save() {
    setBusy(true);
    setNote(null);
    try {
      await api(`/api/admin/requests/${request.id}`, { status, reply: reply.trim() || null });
      setNote({ kind: 'success', text: t('requests.saved') });
      onSaved();
    } catch (err) {
      setNote({ kind: 'error', text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="card">
      <div className="request-head">
        <strong>{request.title}</strong>
        <RequestStatus status={request.status} />
      </div>
      <p className="muted small">
        {t('requests.from', { user: request.username ?? '—' })} · {formatDate(request.createdAt)}
        {request.siteName && request.siteId && (
          <>
            {' · '}
            {t('requests.fromSite', { site: request.siteName })}{' '}
            <Link to={`/sites/${request.siteId}`}>{t('requests.openSite')}</Link>
          </>
        )}
      </p>
      <p className="request-body">{request.body}</p>
      <div className="request-admin">
        <div className="field">
          <label htmlFor={statusId}>{t('requests.statusLabel')}</label>
          <select
            id={statusId}
            value={status}
            onChange={(e) => setStatus(e.target.value as FeatureRequest['status'])}
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`requests.status.${s}` as MessageKey)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={replyId}>{t('requests.adminReply')}</label>
          <textarea
            id={replyId}
            rows={3}
            maxLength={2000}
            value={reply}
            onChange={(e) => setReply(e.target.value)}
          />
        </div>
        <Button busy={busy} disabled={!changed} onClick={() => void save()}>
          {t('requests.save')}
        </Button>
        {note && <Notice kind={note.kind}>{note.text}</Notice>}
      </div>
    </li>
  );
}

/** Superadmin view of feature requests: open (open, planned) or closed (done, declined). */
export function AdminRequests() {
  const [closed, setClosed] = useState(false);
  const [requests, setRequests] = useState<AdminFeatureRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<{ requests: AdminFeatureRequest[] }>(`/api/admin/requests${closed ? '?state=closed' : ''}`)
      .then((d) => setRequests(d.requests))
      .catch((err: unknown) => setError(errorText(err)));
  }, [closed]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section>
      <div className="segmented admin-filter">
        {[false, true].map((c) => (
          <button
            key={String(c)}
            type="button"
            className={`btn small ${closed === c ? 'on' : ''}`}
            aria-pressed={closed === c}
            onClick={() => {
              if (c === closed) return;
              setRequests(null);
              setClosed(c);
            }}
          >
            {t(c ? 'admin.resolved' : 'admin.open')}
          </button>
        ))}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!requests && !error && <p className="muted">{t('common.loading')}</p>}
      {requests && requests.length === 0 && <p className="muted">{t('requests.adminEmpty')}</p>}
      {requests && requests.length > 0 && (
        <ul className="request-list">
          {requests.map((r) => (
            <RequestCard key={r.id} request={r} onSaved={load} />
          ))}
        </ul>
      )}
    </section>
  );
}
