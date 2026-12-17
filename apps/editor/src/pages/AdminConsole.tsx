import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { ApiError, api } from '../api';
import { Button, Notice, errorText, formatDate } from '../ui';

/** Superadmin console, M6 part: overview, users, tokens, audit log, settings (ADM-1..7). */

const n = (v: number) => v.toLocaleString();
const shortDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '—');

export function useLoad<T>(path: string | null, version = 0) {
  const [data, setData] = useState<{ path: string; value: T } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>(path)
      .then((value) => {
        if (!live) return;
        setData({ path, value });
        setError(null);
      })
      .catch((err: unknown) => live && setError(errorText(err)));
    return () => {
      live = false;
    };
  }, [path, version]);
  return { data: data?.path === path ? data.value : null, error };
}

// ---- Overview -----------------------------------------------------------------------

interface Overview {
  tokens: { period: string; used: number; cap: number | null; reached: boolean };
  users: number;
  sites: number;
  live: number;
  certificatesLastWeek: number;
  pendingApprovals: number;
  dnsQueue: number;
  openModeration: number;
  openRequests: number;
  topSites: { id: string; name: string; tokens: number }[];
}

function Stat({ label, value, to }: { label: string; value: ReactNode; to?: string }) {
  const body = (
    <>
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </>
  );
  return to ? (
    <Link className="stat" to={to}>
      {body}
    </Link>
  ) : (
    <div className="stat">{body}</div>
  );
}

export function AdminOverview() {
  const { data: o, error } = useLoad<Overview>('/api/admin/overview');
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!o) return <p className="muted">{t('common.loading')}</p>;
  return (
    <section className="admin-overview">
      {o.tokens.reached && <Notice kind="error">{t('admin.overview.capReached')}</Notice>}
      <div className="stats">
        <Stat
          label={t('admin.overview.tokens', { period: o.tokens.period })}
          value={
            o.tokens.cap === null
              ? n(o.tokens.used)
              : t('admin.overview.ofCap', { used: n(o.tokens.used), cap: n(o.tokens.cap) })
          }
          to="/admin?tab=tokens"
        />
        <Stat label={t('admin.overview.users')} value={n(o.users)} to="/admin?tab=users" />
        <Stat label={t('admin.overview.sites')} value={n(o.sites)} to="/admin?tab=tokens" />
        <Stat label={t('admin.overview.live')} value={n(o.live)} />
        <Stat label={t('admin.overview.certs')} value={n(o.certificatesLastWeek)} />
        <Stat
          label={t('admin.overview.approvals')}
          value={n(o.pendingApprovals)}
          to="/admin?tab=publishing"
        />
        <Stat label={t('admin.overview.dns')} value={n(o.dnsQueue)} to="/admin?tab=publishing" />
        <Stat
          label={t('admin.overview.moderation')}
          value={n(o.openModeration)}
          to="/admin?tab=queue"
        />
        <Stat
          label={t('admin.overview.requests')}
          value={n(o.openRequests)}
          to="/admin?tab=requests"
        />
      </div>
      <h2>{t('admin.overview.topSites')}</h2>
      {o.topSites.length === 0 ? (
        <p className="muted">{t('admin.overview.noUsage')}</p>
      ) : (
        <ol className="top-sites">
          {o.topSites.map((s) => (
            <li key={s.id}>
              <Link to={`/admin?tab=tokens&site=${s.id}`}>{s.name}</Link>{' '}
              <span className="muted">{n(s.tokens)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// ---- Users --------------------------------------------------------------------------

interface AdminUser {
  id: string;
  username: string;
  email: string;
  status: 'active' | 'suspended' | 'deleted';
  isFree: boolean;
  isSuperadmin: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  sites: number;
}

export function AdminUsers() {
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [version, setVersion] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  // Search as you type, a moment after the last key.
  useEffect(() => {
    const timer = setTimeout(() => setQ(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const { data, error } = useLoad<{ users: AdminUser[] }>(
    `/api/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    version,
  );

  async function act(u: AdminUser, path: string, body: Record<string, unknown>) {
    setNote(null);
    try {
      await api(`/api/admin/users/${u.id}/${path}`, body);
      setVersion((v) => v + 1);
    } catch (err) {
      setNote(errorText(err));
    }
  }

  return (
    <section>
      <div className="request-toolbar">
        <input
          type="search"
          className="request-search"
          placeholder={t('admin.users.search')}
          aria-label={t('admin.users.search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {(error || note) && <Notice kind="error">{error ?? note}</Notice>}
      {!data && !error && <p className="muted">{t('common.loading')}</p>}
      {data?.users.length === 0 && <p className="muted">{t('admin.users.none')}</p>}
      {data && data.users.length > 0 && (
        <div className="table-scroll">
          <table className="request-table plain">
            <thead>
              <tr>
                <th>{t('admin.users.user')}</th>
                <th>{t('admin.users.sites')}</th>
                <th>{t('admin.users.joined')}</th>
                <th>{t('admin.users.lastLogin')}</th>
                <th>{t('admin.users.flags')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <strong>{u.username}</strong>
                    <br />
                    <span className="muted small">{u.email}</span>
                  </td>
                  <td>{u.sites}</td>
                  <td>{shortDate(u.createdAt)}</td>
                  <td>{shortDate(u.lastLoginAt)}</td>
                  <td className="flags">
                    {u.isSuperadmin && <span className="badge">{t('admin.users.superadmin')}</span>}
                    {u.isFree && <span className="badge ok">{t('admin.users.free')}</span>}
                    {u.status === 'suspended' && (
                      <span className="badge warn">{t('admin.users.suspended')}</span>
                    )}
                  </td>
                  <td className="actions">
                    {!u.isSuperadmin && (
                      <>
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => void act(u, 'free', { free: !u.isFree })}
                        >
                          {t(u.isFree ? 'admin.users.unfree' : 'admin.users.makeFree')}
                        </button>
                        <button
                          type="button"
                          className={`btn small ${u.status === 'suspended' ? '' : 'danger'}`}
                          onClick={() =>
                            void act(u, u.status === 'suspended' ? 'unsuspend' : 'suspend', {})
                          }
                        >
                          {t(
                            u.status === 'suspended' ? 'admin.unsuspendUser' : 'admin.suspendUser',
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn small danger"
                          onClick={() => {
                            if (
                              window.confirm(t('admin.users.deleteConfirm', { name: u.username }))
                            )
                              void act(u, 'delete', {});
                          }}
                        >
                          {t('admin.users.delete')}
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <DeletedAccounts version={version} onRestored={() => setVersion((v) => v + 1)} />
    </section>
  );
}

interface DeletedAccount {
  id: string;
  username: string;
  email: string;
  deletedAt: string;
  purgeAt: string;
}

/** Accounts deleted in the last 30 days; a superadmin can bring them back (DEL-2). */
function DeletedAccounts({ version, onRestored }: { version: number; onRestored: () => void }) {
  const { data } = useLoad<{ users: DeletedAccount[] }>('/api/admin/users/deleted', version);
  const [note, setNote] = useState<string | null>(null);
  if (!data?.users.length) return null;
  async function restore(u: DeletedAccount) {
    setNote(null);
    try {
      await api(`/api/admin/users/${u.id}/restore`, {});
      onRestored();
    } catch (err) {
      setNote(errorText(err));
    }
  }
  return (
    <div className="subsection">
      <h3>{t('admin.users.deleted.title')}</h3>
      <p className="muted small">{t('admin.users.deleted.hint')}</p>
      {note && <Notice kind="error">{note}</Notice>}
      <ul className="list">
        {data.users.map((u) => (
          <li key={u.id}>
            <div>
              <strong>{u.username}</strong> <span className="muted small">{u.email}</span>
              <br />
              <small className="muted">
                {t('admin.users.deleted.when', {
                  date: shortDate(u.deletedAt),
                  purge: shortDate(u.purgeAt),
                })}
              </small>
            </div>
            <button type="button" className="btn small" onClick={() => void restore(u)}>
              {t('admin.users.restore')}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- Tokens per site ---------------------------------------------------------------------

interface TokenRow {
  id: string;
  name: string;
  status: string;
  hostname: string | null;
  owner: string | null;
  free: boolean;
  allowance: number;
  customAllowance: boolean;
  used: number;
  credits: number;
  blocked: boolean;
}

interface SiteTokens {
  site: { id: string; name: string };
  quota: Omit<TokenRow, 'id' | 'name' | 'status' | 'hostname' | 'owner'> & { period: string };
  defaultAllowance: number;
  credits: {
    id: string;
    kind: 'topup' | 'usage' | 'adjustment';
    amount: number;
    note: string | null;
    reference: string | null;
    createdAt: string;
    createdBy: string | null;
  }[];
}

export function AdminTokens() {
  const [params, setParams] = useSearchParams();
  const site = params.get('site');
  return site ? (
    <SiteTokensDetail key={site} id={site} onBack={() => setParams({ tab: 'tokens' })} />
  ) : (
    <TokenList onOpen={(id) => setParams({ tab: 'tokens', site: id })} />
  );
}

function Usage({ used, allowance }: { used: number; allowance: number }) {
  return (
    <span className="usage">
      <meter
        min={0}
        max={1}
        low={0.8}
        high={0.99}
        optimum={0}
        value={allowance ? Math.min(1, used / allowance) : 1}
      />
      <small>
        {n(used)} / {n(allowance)}
      </small>
    </span>
  );
}

function TokenList({ onOpen }: { onOpen: (id: string) => void }) {
  const { data, error } = useLoad<{ period: string; defaultAllowance: number; sites: TokenRow[] }>(
    '/api/admin/tokens',
  );
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = data?.sites.filter(
    (s) => !q || [s.name, s.hostname ?? '', s.owner ?? ''].some((v) => v.toLowerCase().includes(q)),
  );
  return (
    <section>
      <div className="request-toolbar">
        <input
          type="search"
          className="request-search"
          placeholder={t('admin.tokens.search')}
          aria-label={t('admin.tokens.search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {data && (
          <span className="muted small">
            {t('admin.tokens.period', {
              period: data.period,
              allowance: n(data.defaultAllowance),
            })}
          </span>
        )}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!data && !error && <p className="muted">{t('common.loading')}</p>}
      {shown && shown.length > 0 && (
        <div className="table-scroll">
          <table className="request-table">
            <thead>
              <tr>
                <th>{t('admin.tokens.site')}</th>
                <th>{t('admin.tokens.owner')}</th>
                <th>{t('admin.tokens.used')}</th>
                <th>{t('admin.tokens.credits')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.id} onClick={() => onOpen(s.id)}>
                  <td>
                    <Link
                      to={`/admin?tab=tokens&site=${s.id}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {s.name}
                    </Link>
                    <br />
                    <span className="muted small">{s.hostname ?? '—'}</span>
                  </td>
                  <td>{s.owner ?? '—'}</td>
                  <td>
                    <Usage used={s.used} allowance={s.allowance} />
                  </td>
                  <td>{n(s.credits)}</td>
                  <td className="flags">
                    {s.free && <span className="badge ok">{t('admin.users.free')}</span>}
                    {s.customAllowance && <span className="badge">{t('admin.tokens.custom')}</span>}
                    {s.blocked && <span className="badge warn">{t('admin.tokens.blocked')}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const CREDIT_KIND: Record<SiteTokens['credits'][number]['kind'], MessageKey> = {
  topup: 'admin.tokens.kind.topup',
  usage: 'admin.tokens.kind.usage',
  adjustment: 'admin.tokens.kind.adjustment',
};

function SiteTokensDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const [version, setVersion] = useState(0);
  const { data, error } = useLoad<SiteTokens>(`/api/admin/sites/${id}/tokens`, version);
  const [allowance, setAllowance] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const ids = { allowance: useId(), amount: useId(), note: useId(), ref: useId() };

  if (error)
    return (
      <section>
        <Button variant="link" onClick={onBack}>
          ← {t('admin.tokens.back')}
        </Button>
        <Notice kind="error">{error}</Notice>
      </section>
    );
  if (!data) return <p className="muted">{t('common.loading')}</p>;
  const q = data.quota;
  const allowanceValue = allowance ?? (q.customAllowance ? String(q.allowance) : '');

  async function send(path: string, body: unknown, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await api(`/api/admin/sites/${id}/${path}`, body);
      setMessage({ kind: 'success', text: done });
      setVersion((v) => v + 1);
      return true;
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof ApiError && err.field ? t('admin.tokens.invalid') : errorText(err),
      });
      return false;
    } finally {
      setBusy(false);
    }
  }

  function saveAllowance(e: FormEvent) {
    e.preventDefault();
    const v = allowanceValue.replace(/[\s,'’]/g, '');
    void send(
      'allowance',
      { allowance: v === '' ? null : Number(v) },
      t('admin.tokens.allowanceSaved'),
    ).then((ok) => ok && setAllowance(null));
  }

  function addCredits(e: FormEvent) {
    e.preventDefault();
    const v = Number(amount.replace(/[\s,'’]/g, ''));
    if (!Number.isInteger(v) || v === 0) {
      setMessage({ kind: 'error', text: t('admin.tokens.invalid') });
      return;
    }
    void send(
      'credits',
      {
        amount: v,
        ...(note.trim() && { note: note.trim() }),
        ...(reference.trim() && { reference: reference.trim() }),
      },
      t('admin.tokens.creditsAdded', { amount: n(v) }),
    ).then((ok) => {
      if (!ok) return;
      setAmount('');
      setNote('');
      setReference('');
    });
  }

  return (
    <section className="site-tokens">
      <Button variant="link" onClick={onBack}>
        ← {t('admin.tokens.back')}
      </Button>
      <h2>{data.site.name}</h2>
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      <div className="stats">
        <Stat
          label={t('admin.tokens.usedIn', { period: q.period })}
          value={<Usage used={q.used} allowance={q.allowance} />}
        />
        <Stat label={t('admin.tokens.credits')} value={n(q.credits)} />
        <Stat
          label={t('admin.tokens.state')}
          value={t(
            q.free ? 'admin.users.free' : q.blocked ? 'admin.tokens.blocked' : 'admin.tokens.ok',
          )}
        />
      </div>
      <div className="token-forms">
        <form className="card" onSubmit={saveAllowance}>
          <h3>{t('admin.tokens.allowance')}</h3>
          <div className="field">
            <label htmlFor={ids.allowance}>{t('admin.tokens.allowancePerMonth')}</label>
            <input
              id={ids.allowance}
              inputMode="numeric"
              placeholder={n(data.defaultAllowance)}
              value={allowanceValue}
              onChange={(e) => setAllowance(e.target.value)}
            />
            <small className="hint">
              {t('admin.tokens.allowanceHint', { allowance: n(data.defaultAllowance) })}
            </small>
          </div>
          <Button type="submit" variant="primary" busy={busy}>
            {t('common.save')}
          </Button>
        </form>
        <form className="card" onSubmit={addCredits}>
          <h3>{t('admin.tokens.addCredits')}</h3>
          <div className="field">
            <label htmlFor={ids.amount}>{t('admin.tokens.amount')}</label>
            <input
              id={ids.amount}
              inputMode="numeric"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <small className="hint">{t('admin.tokens.amountHint')}</small>
          </div>
          <div className="field">
            <label htmlFor={ids.ref}>{t('admin.tokens.reference')}</label>
            <input
              id={ids.ref}
              maxLength={100}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.note}>{t('admin.tokens.note')}</label>
            <input
              id={ids.note}
              maxLength={300}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <Button type="submit" variant="primary" busy={busy}>
            {t('admin.tokens.add')}
          </Button>
        </form>
      </div>
      <h3>{t('admin.tokens.history')}</h3>
      {data.credits.length === 0 ? (
        <p className="muted">{t('admin.tokens.noHistory')}</p>
      ) : (
        <div className="table-scroll">
          <table className="request-table plain">
            <thead>
              <tr>
                <th>{t('admin.audit.when')}</th>
                <th>{t('admin.tokens.kind')}</th>
                <th>{t('admin.tokens.amount')}</th>
                <th>{t('admin.tokens.reference')}</th>
                <th>{t('admin.tokens.note')}</th>
                <th>{t('admin.audit.actor')}</th>
              </tr>
            </thead>
            <tbody>
              {data.credits.map((c) => (
                <tr key={c.id}>
                  <td>{formatDate(c.createdAt)}</td>
                  <td>{t(CREDIT_KIND[c.kind])}</td>
                  <td className={c.amount < 0 ? 'negative' : undefined}>{n(c.amount)}</td>
                  <td>{c.reference ?? '—'}</td>
                  <td>{c.note ?? '—'}</td>
                  <td>{c.createdBy ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ---- Audit log ------------------------------------------------------------------------

interface AuditEntry {
  id: number;
  at: string;
  action: string;
  actor: string | null;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  details: Record<string, unknown> | null;
}

export function AdminAudit() {
  const [action, setAction] = useState('');
  const [actor, setActor] = useState('');
  const [filter, setFilter] = useState({ action: '', actor: '' });
  const [pages, setPages] = useState<AuditEntry[][]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = (before: number | null, reset: boolean) => {
    const p = new URLSearchParams();
    if (filter.action) p.set('action', filter.action);
    if (filter.actor) p.set('actor', filter.actor);
    if (before) p.set('before', String(before));
    return api<{ entries: AuditEntry[]; more: boolean }>(`/api/admin/audit?${p}`)
      .then((r) => {
        setPages((old) => (reset ? [r.entries] : [...old, r.entries]));
        setMore(r.more);
        setError(null);
      })
      .catch((err: unknown) => setError(errorText(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    void load(null, true);
    // load reads the filter that changed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  const entries = pages.flat();
  return (
    <section>
      <form
        className="request-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          setLoading(true);
          setFilter({ action: action.trim(), actor: actor.trim() });
        }}
      >
        <input
          type="search"
          className="request-search"
          placeholder={t('admin.audit.action')}
          aria-label={t('admin.audit.action')}
          value={action}
          onChange={(e) => setAction(e.target.value)}
        />
        <input
          type="search"
          className="request-search"
          placeholder={t('admin.audit.actor')}
          aria-label={t('admin.audit.actor')}
          value={actor}
          onChange={(e) => setActor(e.target.value)}
        />
        <button type="submit" className="btn small">
          {t('admin.audit.filter')}
        </button>
      </form>
      {error && <Notice kind="error">{error}</Notice>}
      {!loading && entries.length === 0 && <p className="muted">{t('admin.audit.none')}</p>}
      {entries.length > 0 && (
        <div className="table-scroll">
          <table className="request-table plain audit-table">
            <thead>
              <tr>
                <th>{t('admin.audit.when')}</th>
                <th>{t('admin.audit.action')}</th>
                <th>{t('admin.audit.actor')}</th>
                <th>{t('admin.audit.target')}</th>
                <th>{t('admin.audit.ip')}</th>
                <th>{t('admin.audit.details')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td>{formatDate(e.at)}</td>
                  <td>
                    <code>{e.action}</code>
                  </td>
                  <td>{e.actor ?? '—'}</td>
                  <td>
                    {e.targetType ? (
                      <span title={e.targetId ?? undefined}>
                        {e.targetType}
                        {e.targetId && <span className="muted"> {e.targetId.slice(0, 8)}</span>}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td>{e.ip ?? '—'}</td>
                  <td>
                    {e.details && Object.keys(e.details).length ? (
                      <AuditDetails details={e.details} />
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {loading && <p className="muted">{t('common.loading')}</p>}
      {more && !loading && (
        <Button
          onClick={() => {
            setLoading(true);
            void load(entries[entries.length - 1]?.id ?? null, false);
          }}
        >
          {t('admin.audit.more')}
        </Button>
      )}
    </section>
  );
}

// ---- Settings --------------------------------------------------------------------------

interface RuntimeSettings {
  'tokens.freePerMonth': number;
  'tokens.globalCap': number | null;
  'tokens.warnPercent': number;
  'tokens.contact': string;
  'translation.monthlyCharacters': number;
  'hostnames.reserved': string[];
}

interface TranslationInfo {
  deepl: boolean;
  used: number;
  limit: number;
}

export function AdminSettings() {
  const [form, setForm] = useState<Record<keyof RuntimeSettings, string> | null>(null);
  const [translation, setTranslation] = useState<TranslationInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = {
    free: useId(),
    cap: useId(),
    warn: useId(),
    contact: useId(),
    reserved: useId(),
    characters: useId(),
  };

  const fill = (s: RuntimeSettings) =>
    setForm({
      'tokens.freePerMonth': String(s['tokens.freePerMonth']),
      'tokens.globalCap': s['tokens.globalCap'] === null ? '' : String(s['tokens.globalCap']),
      'tokens.warnPercent': String(s['tokens.warnPercent']),
      'tokens.contact': s['tokens.contact'],
      'translation.monthlyCharacters': String(s['translation.monthlyCharacters']),
      'hostnames.reserved': s['hostnames.reserved'].join('\n'),
    });

  useEffect(() => {
    api<{ settings: RuntimeSettings; translation: TranslationInfo }>('/api/admin/settings')
      .then((r) => {
        fill(r.settings);
        setTranslation(r.translation);
      })
      .catch((err: unknown) => setError(errorText(err)));
  }, []);

  if (error) return <Notice kind="error">{error}</Notice>;
  if (!form) return <p className="muted">{t('common.loading')}</p>;
  const set = (k: keyof RuntimeSettings) => (v: string) => setForm({ ...form, [k]: v });
  const int = (v: string) => Number(v.replace(/[\s,'’]/g, ''));

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ settings: RuntimeSettings; translation: TranslationInfo }>(
        '/api/admin/settings',
        {
          'tokens.freePerMonth': int(form['tokens.freePerMonth']),
          'tokens.globalCap':
            form['tokens.globalCap'].trim() === '' ? null : int(form['tokens.globalCap']),
          'tokens.warnPercent': int(form['tokens.warnPercent']),
          'tokens.contact': form['tokens.contact'],
          'translation.monthlyCharacters': int(form['translation.monthlyCharacters']),
          'hostnames.reserved': form['hostnames.reserved']
            .split(/[\s,]+/)
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        },
        'PUT',
      );
      fill(r.settings);
      setTranslation(r.translation);
      setMessage({ kind: 'success', text: t('admin.settings.saved') });
    } catch (err) {
      setMessage({
        kind: 'error',
        text:
          err instanceof ApiError && err.code === 'invalid_input'
            ? t('admin.settings.invalid')
            : errorText(err),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="admin-settings" onSubmit={(e) => void save(e)}>
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      <h2>{t('admin.settings.tokens')}</h2>
      <div className="field">
        <label htmlFor={ids.free}>{t('admin.settings.freePerMonth')}</label>
        <input
          id={ids.free}
          inputMode="numeric"
          required
          value={form['tokens.freePerMonth']}
          onChange={(e) => set('tokens.freePerMonth')(e.target.value)}
        />
        <small className="hint">{t('admin.settings.freePerMonthHint')}</small>
      </div>
      <div className="field">
        <label htmlFor={ids.cap}>{t('admin.settings.globalCap')}</label>
        <input
          id={ids.cap}
          inputMode="numeric"
          value={form['tokens.globalCap']}
          onChange={(e) => set('tokens.globalCap')(e.target.value)}
        />
        <small className="hint">{t('admin.settings.globalCapHint')}</small>
      </div>
      <div className="field">
        <label htmlFor={ids.warn}>{t('admin.settings.warnPercent')}</label>
        <input
          id={ids.warn}
          type="number"
          min={50}
          max={99}
          required
          value={form['tokens.warnPercent']}
          onChange={(e) => set('tokens.warnPercent')(e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={ids.contact}>{t('admin.settings.contact')}</label>
        <textarea
          id={ids.contact}
          rows={2}
          maxLength={500}
          required
          value={form['tokens.contact']}
          onChange={(e) => set('tokens.contact')(e.target.value)}
        />
        <small className="hint">{t('admin.settings.contactHint')}</small>
      </div>
      <h2>{t('admin.settings.translation')}</h2>
      <div className="field">
        <label htmlFor={ids.characters}>{t('admin.settings.characters')}</label>
        <input
          id={ids.characters}
          inputMode="numeric"
          required
          aria-describedby={`${ids.characters}-hint`}
          value={form['translation.monthlyCharacters']}
          onChange={(e) => set('translation.monthlyCharacters')(e.target.value)}
        />
        <small className="hint" id={`${ids.characters}-hint`}>
          {translation &&
            (translation.deepl
              ? t('admin.settings.charactersUsed', {
                  used: translation.used.toLocaleString(),
                  limit: translation.limit.toLocaleString(),
                })
              : t('admin.settings.noDeepl'))}
        </small>
      </div>
      <h2>{t('admin.settings.hostnames')}</h2>
      <div className="field">
        <label htmlFor={ids.reserved}>{t('admin.settings.reserved')}</label>
        <textarea
          id={ids.reserved}
          rows={4}
          value={form['hostnames.reserved']}
          onChange={(e) => set('hostnames.reserved')(e.target.value)}
        />
        <small className="hint">{t('admin.settings.reservedHint')}</small>
      </div>
      <Button type="submit" variant="primary" busy={busy}>
        {t('common.save')}
      </Button>
    </form>
  );
}

const HEX_ID = /^([0-9a-f]{8})(-[0-9a-f]{4}){3}-[0-9a-f]{12}$|^[0-9a-f]{40,64}$/;

/** One detail value as short text, with the full value for the tooltip. */
function detailValue(v: unknown): { text: string; full: string; kind?: 'yes' | 'no' | 'none' } {
  if (v === null || v === undefined) return { text: '—', full: '—', kind: 'none' };
  if (typeof v === 'boolean')
    return { text: v ? 'yes' : 'no', full: String(v), kind: v ? 'yes' : 'no' };
  if (typeof v === 'number') return { text: v.toLocaleString(), full: String(v) };
  if (typeof v === 'string') {
    if (HEX_ID.test(v)) return { text: v.slice(0, 8), full: v };
    return { text: v.length > 48 ? `${v.slice(0, 47)}…` : v, full: v };
  }
  if (Array.isArray(v)) {
    if (!v.length) return { text: 'none', full: '[]', kind: 'none' };
    const items = v.map((x) => detailValue(x).text);
    const text =
      items.length > 3 ? `${items.slice(0, 3).join(', ')} +${items.length - 3}` : items.join(', ');
    return { text, full: v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n') };
  }
  const json = JSON.stringify(v);
  return { text: json.length > 48 ? `${json.slice(0, 47)}…` : json, full: json };
}

/** Audit details as key/value badges instead of raw JSON. */
function AuditDetails({ details }: { details: Record<string, unknown> }) {
  return (
    <ul className="audit-details">
      {Object.entries(details).map(([key, value]) => {
        const v = detailValue(value);
        return (
          <li key={key} className={`detail-badge ${v.kind ?? ''}`} title={`${key}: ${v.full}`}>
            <span className="k">{key}</span>
            <span className="v">{v.text}</span>
          </li>
        );
      })}
    </ul>
  );
}
