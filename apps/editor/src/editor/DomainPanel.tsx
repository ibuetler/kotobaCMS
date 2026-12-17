import { useCallback, useEffect, useId, useState } from 'react';
import { t, type MessageKey } from '@kotoba/shared';
import { api } from '../api';
import { Button, Notice, errorText, formatDate } from '../ui';
import type { Subscribe } from './events';

interface DnsRecord {
  type: 'TXT' | 'A' | 'AAAA' | 'CNAME';
  name: string;
  value: string;
  alternative?: boolean;
}

interface Domain {
  id: string;
  hostname: string;
  kind: 'platform' | 'custom' | 'apex_redirect';
  status: 'reserved' | 'pending_dns' | 'active' | 'inactive';
  certStatus: string | null;
  primary: boolean;
  dnsError: string | null;
  dnsCheckedAt: string | null;
  checkUntil: string | null;
  records: DnsRecord[];
}

interface DomainState {
  entitlement: {
    status: 'requested' | 'enabled' | 'declined' | 'ended';
    message: string | null;
    requestedAt: string;
    decidedAt: string | null;
    reason: string | null;
  } | null;
  published: boolean;
  configured: boolean;
  domains: Domain[];
}

const ready = (d: Domain) => d.status === 'active' && d.certStatus === 'valid';

/** One status word per address, as the owner needs it. */
function statusOf(d: Domain): { key: MessageKey; kind: 'ok' | 'warn' | 'off' } {
  if (d.status === 'inactive') return { key: 'domain.state.stopped', kind: 'off' };
  if (d.status === 'reserved') return { key: 'domain.state.unpublished', kind: 'off' };
  if (d.status === 'pending_dns') return { key: 'domain.state.waitingDns', kind: 'warn' };
  if (d.certStatus !== 'valid') return { key: 'domain.state.waitingCert', kind: 'warn' };
  if (d.kind === 'apex_redirect' || !d.primary) return { key: 'domain.state.forwards', kind: 'ok' };
  return { key: 'domain.state.live', kind: 'ok' };
}

const DNS_ERRORS = new Set([
  'txt_missing',
  'txt_wrong',
  'no_records',
  'wrong_address',
  'no_public_ip_configured',
  'verification_timeout',
  'dns_changed',
]);
/** The reasons of the last check, in words. */
function dnsProblems(error: string | null): string[] {
  if (!error) return [];
  return error
    .split(',')
    .map((code) =>
      DNS_ERRORS.has(code)
        ? t(`domain.error.${code}` as MessageKey)
        : t('domain.error.lookup', { code }),
    );
}

/**
 * Custom domain of a site (REQUIREMENT.md §4.13): request the add-on, add the
 * domain, copy the DNS records, follow the verification, choose the primary
 * address. Editors see the state; owners act.
 */
export function DomainPanel({
  siteId,
  canEdit,
  subscribe,
}: {
  siteId: string;
  canEdit: boolean;
  subscribe: Subscribe;
}) {
  const [state, setState] = useState<DomainState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [domain, setDomain] = useState('');
  const [apex, setApex] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const ids = { message: useId(), domain: useId(), apex: useId() };
  const base = `/api/sites/${encodeURIComponent(siteId)}/domain`;

  const load = useCallback(
    () =>
      api<DomainState>(base)
        .then((s) => {
          setState(s);
          setError(null);
        })
        .catch((err: unknown) => setError(errorText(err))),
    [base],
  );
  useEffect(() => {
    void load();
    return subscribe((e) => {
      if (e.type === 'site.changed') void load();
    });
  }, [load, subscribe]);
  // The worker checks pending domains in the background; follow along.
  const pending = state?.domains.some((d) => d.kind !== 'platform' && d.status === 'pending_dns');
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(timer);
  }, [pending, load]);

  async function act(key: string, path: string, body?: unknown, method?: string) {
    setBusy(key);
    setError(null);
    try {
      setState(await api<DomainState>(path, body, method));
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
      window.setTimeout(() => setCopied((c) => (c === value ? null : c)), 1500);
    } catch {
      // Clipboard blocked: the value is selectable text anyway.
    }
  }

  if (!state)
    return (
      <div className="domain-panel">
        {error ? <Notice kind="error">{error}</Notice> : <p className="hint">…</p>}
      </div>
    );

  const ent = state.entitlement;
  const enabled = ent?.status === 'enabled';
  const custom = state.domains.filter((d) => d.kind !== 'platform');
  const main = custom.find((d) => d.kind === 'custom') ?? null;
  // The same clean-up the server does: scheme, path, case and a trailing dot go.
  const typed = domain
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .split(/[/?#]/)[0]!
    .replace(/\.$/, '');
  const apexName = typed.startsWith('www.') && typed.slice(4).includes('.') ? typed.slice(4) : null;

  return (
    <div className="domain-panel">
      <section className="card">
        <h3>{t('domain.addresses')}</h3>
        <ul className="domain-list">
          {state.domains.map((d) => {
            const s = statusOf(d);
            return (
              <li key={d.id}>
                <div className="domain-name">
                  {ready(d) ? (
                    <a href={`https://${d.hostname}/`} target="_blank" rel="noopener noreferrer">
                      {d.hostname}
                    </a>
                  ) : (
                    <span>{d.hostname}</span>
                  )}
                  {d.primary && <span className="badge on">{t('domain.primary')}</span>}
                  <span className={`badge domain-${s.kind}`}>{t(s.key)}</span>
                </div>
                <small className="muted">
                  {d.kind === 'platform'
                    ? t('domain.kind.platform')
                    : d.kind === 'custom'
                      ? t('domain.kind.custom')
                      : t('domain.kind.apex', { to: main?.hostname ?? '' })}
                </small>
                {canEdit && d.kind !== 'apex_redirect' && !d.primary && ready(d) && (
                  <button
                    type="button"
                    className="btn small"
                    disabled={!!busy}
                    aria-busy={busy === d.id || undefined}
                    onClick={() => void act(d.id, `${base}/primary`, { hostnameId: d.id })}
                  >
                    {t('domain.makePrimary')}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        <p className="hint">{t('domain.primaryHint')}</p>
      </section>

      {error && <Notice kind="error">{error}</Notice>}

      {!enabled && (
        <section className="card">
          <h3>{t('domain.ownTitle')}</h3>
          <p className="hint">{t('domain.ownExplain')}</p>
          {ent?.status === 'requested' ? (
            <Notice kind="info">
              {t('domain.requested', { date: formatDate(ent.requestedAt) })}
            </Notice>
          ) : (
            <>
              {ent?.status === 'declined' && (
                <Notice kind="error">{t('domain.declined', { reason: ent.reason ?? '—' })}</Notice>
              )}
              {ent?.status === 'ended' && (
                <Notice kind="info">{t('domain.ended', { reason: ent.reason ?? '—' })}</Notice>
              )}
              {canEdit ? (
                <>
                  <div className="field">
                    <label htmlFor={ids.message}>{t('domain.requestNote')}</label>
                    <textarea
                      id={ids.message}
                      rows={3}
                      maxLength={500}
                      value={message}
                      placeholder={t('domain.requestPlaceholder')}
                      onChange={(e) => setMessage(e.target.value)}
                    />
                  </div>
                  <div className="row">
                    <Button
                      variant="primary"
                      busy={busy === 'request'}
                      disabled={!!busy}
                      onClick={() =>
                        void act('request', `${base}/request`, {
                          message: message.trim() || undefined,
                        })
                      }
                    >
                      {t('domain.request')}
                    </Button>
                  </div>
                </>
              ) : (
                <p className="hint">{t('publish.ownersOnly')}</p>
              )}
            </>
          )}
        </section>
      )}

      {enabled && !main && (
        <section className="card">
          <h3>{t('domain.addTitle')}</h3>
          {!state.published ? (
            <p className="hint">{t('domain.publishFirst')}</p>
          ) : !canEdit ? (
            <p className="hint">{t('publish.ownersOnly')}</p>
          ) : (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void act('add', base, {
                  domain: domain.trim(),
                  includeApex: !!apexName && apex,
                }).then((ok) => ok && setDomain(''));
              }}
            >
              <p className="hint">{t('domain.addExplain')}</p>
              <div className="field">
                <label htmlFor={ids.domain}>{t('domain.domain')}</label>
                <input
                  id={ids.domain}
                  value={domain}
                  placeholder="www.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setDomain(e.target.value)}
                />
              </div>
              {apexName && (
                <label className="check" htmlFor={ids.apex}>
                  <input
                    id={ids.apex}
                    type="checkbox"
                    checked={apex}
                    onChange={(e) => setApex(e.target.checked)}
                  />{' '}
                  {t('domain.includeApex', { apex: apexName })}
                </label>
              )}
              <div className="row">
                <Button
                  type="submit"
                  variant="primary"
                  busy={busy === 'add'}
                  disabled={!!busy || !domain.trim()}
                >
                  {t('domain.add')}
                </Button>
              </div>
            </form>
          )}
        </section>
      )}

      {custom.length > 0 && (
        <section className="card">
          <h3>{t('domain.dnsTitle')}</h3>
          <p className="hint">{t('domain.dnsExplain')}</p>
          {!state.configured && <Notice kind="error">{t('domain.notConfigured')}</Notice>}
          {custom.map((d) => (
            <div key={d.id} className="domain-dns">
              <strong>{d.hostname}</strong>
              <table className="dns-records">
                <thead>
                  <tr>
                    <th>{t('domain.recordType')}</th>
                    <th>{t('domain.recordName')}</th>
                    <th>{t('domain.recordValue')}</th>
                  </tr>
                </thead>
                <tbody>
                  {d.records.map((r) => (
                    <tr key={`${r.type}-${r.name}`} className={r.alternative ? 'alternative' : ''}>
                      <td>{r.alternative ? t('domain.orCname') : r.type}</td>
                      <td>
                        <code>{r.name}</code>
                      </td>
                      <td>
                        <code>{r.value}</code>{' '}
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => void copy(r.value)}
                        >
                          {copied === r.value ? t('domain.copied') : t('domain.copy')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {d.status === 'pending_dns' && (
                <p className="hint">
                  {t('domain.checking', {
                    checked: formatDate(d.dnsCheckedAt),
                    until: formatDate(d.checkUntil),
                  })}
                </p>
              )}
              {d.status !== 'active' &&
                dnsProblems(d.dnsError).map((p) => (
                  <p key={p} className="domain-problem">
                    {p}
                  </p>
                ))}
            </div>
          ))}
          <p className="hint">{t('domain.dnsWait')}</p>
          {canEdit && (
            <div className="row">
              <Button
                busy={busy === 'check'}
                disabled={!!busy}
                onClick={() => void act('check', `${base}/check`, {})}
              >
                {t('domain.checkNow')}
              </Button>
              <Button
                variant="danger"
                busy={busy === 'remove'}
                disabled={!!busy}
                onClick={() => {
                  if (window.confirm(t('domain.removeConfirm', { domain: main?.hostname ?? '' })))
                    void act('remove', base, undefined, 'DELETE');
                }}
              >
                {t('domain.remove')}
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
