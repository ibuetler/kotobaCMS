import { useEffect, useId, useRef, useState } from 'react';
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
  const go = (next: {
    state?: State;
    request?: string | null;
    done?: { kind: 'saved' | 'deleted'; title: string };
  }) => {
    const p = new URLSearchParams({ tab: 'requests' });
    const s = next.state ?? state;
    if (s !== 'open') p.set('state', s);
    if (next.request) p.set('request', next.request);
    setParams(p, { state: next.done ? { done: next.done } : null });
  };
  return id ? (
    <RequestDetail
      key={id}
      id={id}
      onBack={() => go({ request: null })}
      // After saving, back to what still needs work.
      onSaved={(title) => go({ state: 'open', request: null, done: { kind: 'saved', title } })}
      onDeleted={(title) => go({ request: null, done: { kind: 'deleted', title } })}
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
  const done = (
    useLocation().state as { done?: { kind: 'saved' | 'deleted'; title: string } } | null
  )?.done;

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
      {done && (
        <Notice kind="success">
          {t(done.kind === 'saved' ? 'requests.savedNamed' : 'requests.deletedNamed', {
            title: done.title,
          })}
        </Notice>
      )}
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
  onDeleted,
}: {
  id: string;
  onBack: () => void;
  onSaved: (title: string) => void;
  onDeleted: (title: string) => void;
}) {
  const [request, setRequest] = useState<AdminFeatureRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<FeatureRequest['status']>('open');
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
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

  async function act(kind: 'save' | 'delete') {
    setBusy(kind);
    setNote(null);
    try {
      if (kind === 'save') {
        await api(url, { status, reply: reply.trim() || null });
        onSaved(request!.title);
      } else {
        await api(url, undefined, 'DELETE');
        onDeleted(request!.title);
      }
    } catch (err) {
      setNote({ kind: 'error', text: errorText(err) });
      setBusy(null);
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
              <label id={statusId}>{t('requests.statusLabel')}</label>
              <StatusPicker labelledBy={statusId} value={status} onChange={setStatus} />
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
            <div className="request-actions">
              <Button
                variant="primary"
                busy={busy === 'save'}
                disabled={!changed || busy !== null}
                onClick={() => void act('save')}
              >
                {t('requests.save')}
              </Button>
              <Button
                variant="danger"
                busy={busy === 'delete'}
                disabled={busy !== null}
                onClick={() => {
                  if (window.confirm(t('requests.deleteConfirm', { title: request.title })))
                    void act('delete');
                }}
              >
                {t('requests.delete')}
              </Button>
            </div>
            {note && <Notice kind={note.kind}>{note.text}</Notice>}
          </aside>
        </div>
      )}
    </section>
  );
}

/** The status as a styled menu (a native select's list cannot be styled): an ARIA listbox. */
function StatusPicker({
  value,
  onChange,
  labelledBy,
}: {
  value: FeatureRequest['status'];
  onChange: (s: FeatureRequest['status']) => void;
  labelledBy: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const label = (s: FeatureRequest['status']) => t(`requests.status.${s}` as MessageKey);

  useEffect(() => {
    if (!open) return;
    list.current?.focus();
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);

  const show = () => {
    setActive(STATUSES.indexOf(value));
    setOpen(true);
  };
  const pick = (s: FeatureRequest['status']) => {
    onChange(s);
    setOpen(false);
    button.current?.focus();
  };
  const onListKey = (e: React.KeyboardEvent) => {
    const last = STATUSES.length - 1;
    const moves: Record<string, number> = {
      ArrowDown: Math.min(active + 1, last),
      ArrowUp: Math.max(active - 1, 0),
      Home: 0,
      End: last,
    };
    if (e.key in moves) setActive(moves[e.key]!);
    else if (e.key === 'Enter' || e.key === ' ') pick(STATUSES[active]!);
    else if (e.key === 'Escape' || e.key === 'Tab') {
      setOpen(false);
      if (e.key === 'Escape') button.current?.focus();
      if (e.key === 'Tab') return;
    } else return;
    e.preventDefault();
  };

  return (
    <div ref={root} className="status-picker">
      <button
        ref={button}
        type="button"
        className="status-picker-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-labelledby={`${labelledBy} ${listId}-value`}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            show();
          }
        }}
      >
        <span id={`${listId}-value`} className={`status-dot request-${value}`}>
          {label(value)}
        </span>
        <span className="chevron" aria-hidden="true">
          ⌄
        </span>
      </button>
      {open && (
        <ul
          ref={list}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-labelledby={labelledBy}
          aria-activedescendant={`${listId}-${STATUSES[active]}`}
          className="status-picker-list"
          onKeyDown={onListKey}
        >
          {STATUSES.map((s, i) => (
            <li
              key={s}
              id={`${listId}-${s}`}
              role="option"
              aria-selected={s === value}
              className={i === active ? 'active' : undefined}
              onPointerEnter={() => setActive(i)}
              onClick={() => pick(s)}
            >
              <span className={`status-dot request-${s}`}>{label(s)}</span>
              {s === value && (
                <span className="check" aria-hidden="true">
                  ✓
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
