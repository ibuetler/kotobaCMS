import { useEffect, useId, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { ApiError, api, type AdminFeatureRequest, type FeatureRequest } from '../api';
import { Button, Notice, errorText, formatDate } from '../ui';
import { RequestStatus } from './Requests';
import { RequestImageList } from '../requestImages';

const STATUSES: FeatureRequest['status'][] = ['open', 'planned', 'done', 'declined'];
const STATES = ['open', 'closed', 'all'] as const;
type State = (typeof STATES)[number];
const STATE_LABEL: Record<State, MessageKey> = {
  open: 'admin.open',
  closed: 'admin.resolved',
  all: 'requests.all',
};

const shortDate = (iso: string) => new Date(iso).toLocaleDateString();

/**
 * Superadmin feature requests: a list (`/admin?tab=requests&state=…`) and one request to
 * work on (`&request=<id>`, also the link in the notification email).
 */
export function AdminRequests() {
  const [params, setParams] = useSearchParams();
  const state: State = STATES.find((s) => s === params.get('state')) ?? 'open';
  const id = params.get('request');
  const go = (next: { state?: State; request?: string | null; saved?: string }) => {
    const p = new URLSearchParams({ tab: 'requests' });
    const s = next.state ?? state;
    if (s !== 'open') p.set('state', s);
    if (next.request) p.set('request', next.request);
    setParams(p, { state: next.saved ? { savedRequest: next.saved } : null });
  };
  return id ? (
    <RequestDetail
      key={id}
      id={id}
      onBack={() => go({ request: null })}
      // After saving, back to what still needs work.
      onSaved={(title) => go({ state: 'open', request: null, saved: title })}
    />
  ) : (
    <RequestList
      state={state}
      onState={(s) => go({ state: s })}
      onOpen={(r) => go({ request: r })}
    />
  );
}

function RequestList({
  state,
  onState,
  onOpen,
}: {
  state: State;
  onState: (s: State) => void;
  onOpen: (id: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ state: State; requests: AdminFeatureRequest[] } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const saved = (useLocation().state as { savedRequest?: string } | null)?.savedRequest;

  useEffect(() => {
    let live = true;
    api<{ requests: AdminFeatureRequest[] }>(
      `/api/admin/requests${state === 'open' ? '' : `?state=${state}`}`,
    )
      .then((d) => live && setLoaded({ state, requests: d.requests }))
      .catch((err: unknown) => live && setError(errorText(err)));
    return () => {
      live = false;
    };
  }, [state]);

  const requests = loaded?.state === state ? loaded.requests : null;
  const q = query.trim().toLowerCase();
  const shown = requests?.filter(
    (r) =>
      !q ||
      [r.title, r.body, r.username ?? '', r.siteName ?? ''].some((v) =>
        v.toLowerCase().includes(q),
      ),
  );

  return (
    <section>
      <div className="request-toolbar">
        <div className="segmented admin-filter">
          {STATES.map((s) => (
            <button
              key={s}
              type="button"
              className={`btn small ${state === s ? 'on' : ''}`}
              aria-pressed={state === s}
              onClick={() => s !== state && onState(s)}
            >
              {t(STATE_LABEL[s])}
            </button>
          ))}
        </div>
        <input
          type="search"
          className="request-search"
          placeholder={t('requests.filter')}
          aria-label={t('requests.filter')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {saved && <Notice kind="success">{t('requests.savedNamed', { title: saved })}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {!requests && !error && <p className="muted">{t('common.loading')}</p>}
      {shown && shown.length === 0 && <p className="muted">{t('requests.adminEmpty')}</p>}
      {shown && shown.length > 0 && (
        <div className="table-scroll">
          <table className="request-table">
            <thead>
              <tr>
                <th>{t('requests.col.title')}</th>
                <th>{t('requests.statusLabel')}</th>
                <th>{t('requests.col.from')}</th>
                <th>{t('requests.col.site')}</th>
                <th>{t('requests.col.sent')}</th>
                <th>{t('requests.col.updated')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} onClick={() => onOpen(r.id)}>
                  <td>
                    {/* The real link, for keyboard and middle-click; the row is a shortcut. */}
                    <Link
                      to={`/admin?tab=requests&request=${r.id}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {r.title}
                    </Link>
                    {r.images.length > 0 && (
                      <span className="muted small">
                        {' '}
                        · {t('requests.images.count', { n: String(r.images.length) })}
                      </span>
                    )}
                    {r.reply && <span className="muted small"> · {t('requests.answered')}</span>}
                  </td>
                  <td>
                    <RequestStatus status={r.status} />
                  </td>
                  <td>{r.username ?? '—'}</td>
                  <td>{r.siteName ?? '—'}</td>
                  <td>{shortDate(r.createdAt)}</td>
                  <td>{shortDate(r.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {requests && requests.length > 0 && (
        <p className="muted small">
          {t('requests.count', {
            shown: String(shown?.length ?? 0),
            total: String(requests.length),
          })}
        </p>
      )}
    </section>
  );
}

function RequestDetail({
  id,
  onBack,
  onSaved,
}: {
  id: string;
  onBack: () => void;
  onSaved: (title: string) => void;
}) {
  const [request, setRequest] = useState<AdminFeatureRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<FeatureRequest['status']>('open');
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: 'error'; text: string } | null>(null);
  const statusId = useId();
  const replyId = useId();
  const url = `/api/admin/requests/${encodeURIComponent(id)}`;

  useEffect(() => {
    let live = true;
    api<{ request: AdminFeatureRequest }>(url)
      .then((d) => {
        if (!live) return;
        setRequest(d.request);
        setStatus(d.request.status);
        setReply(d.request.reply ?? '');
      })
      .catch((err: unknown) => {
        if (!live) return;
        setError(
          err instanceof ApiError && err.status === 404 ? t('requests.notFound') : errorText(err),
        );
      });
    return () => {
      live = false;
    };
  }, [url]);

  const changed =
    request !== null && (status !== request.status || reply.trim() !== (request.reply ?? ''));

  async function save() {
    setBusy(true);
    setNote(null);
    try {
      await api(url, { status, reply: reply.trim() || null });
      onSaved(request!.title);
    } catch (err) {
      setNote({ kind: 'error', text: errorText(err) });
      setBusy(false);
    }
  }

  return (
    <section className="request-detail">
      <button type="button" className="btn small request-back" onClick={onBack}>
        ← {t('requests.back')}
      </button>
      {error && <Notice kind="error">{error}</Notice>}
      {!request && !error && <p className="muted">{t('common.loading')}</p>}
      {request && (
        <div className="request-detail-grid">
          <article className="card">
            <div className="request-head">
              <h2>{request.title}</h2>
              <RequestStatus status={request.status} />
            </div>
            <dl className="request-meta">
              <dt>{t('requests.col.from')}</dt>
              <dd>{request.username ?? '—'}</dd>
              <dt>{t('requests.col.sent')}</dt>
              <dd>{formatDate(request.createdAt)}</dd>
              {request.siteName && (
                <>
                  <dt>{t('requests.col.site')}</dt>
                  <dd>
                    {request.siteName}
                    {request.siteId && (
                      <>
                        {' · '}
                        <Link to={`/sites/${request.siteId}`}>{t('requests.openSite')}</Link>
                      </>
                    )}
                  </dd>
                </>
              )}
              <dt>{t('requests.col.updated')}</dt>
              <dd>
                {formatDate(request.updatedAt)}
                {request.updatedBy && <> · {request.updatedBy}</>}
              </dd>
            </dl>
            <p className="request-body">{request.body}</p>
            <RequestImageList images={request.images} title={request.title} />
          </article>

          <aside className="card request-admin">
            <h3>{t('requests.work')}</h3>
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
                rows={8}
                maxLength={2000}
                value={reply}
                onChange={(e) => setReply(e.target.value)}
              />
            </div>
            <Button variant="primary" busy={busy} disabled={!changed} onClick={() => void save()}>
              {t('requests.save')}
            </Button>
            {note && <Notice kind={note.kind}>{note.text}</Notice>}
          </aside>
        </div>
      )}
    </section>
  );
}
