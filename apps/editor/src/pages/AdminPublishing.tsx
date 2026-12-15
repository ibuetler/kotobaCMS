import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { t } from '@kotoba/shared';
import { api } from '../api';
import { Notice, errorText, formatDate } from '../ui';

interface Approval {
  id: string;
  n: number;
  createdAt: string;
  reReview: boolean;
  siteId: string;
  siteName: string;
  siteStatus: string;
  approvedAt: string | null;
  hostname: string | null;
  requestedBy: string | null;
}

interface DnsEntry {
  id: string;
  hostname: string;
  status: 'pending_dns' | 'active';
  dnsCheckedAt: string | null;
  dnsError: string | null;
  certStatus: string | null;
  certError: string | null;
  certCheckedAt: string | null;
  certExpiresAt: string | null;
  siteId: string;
  siteName: string;
  siteStatus: string;
  approvedAt: string | null;
}

interface LiveSite {
  id: string;
  name: string;
  status: string;
  hostname: string | null;
  certStatus: string | null;
  certExpiresAt: string | null;
  showcaseOptIn: boolean;
  showcaseHidden: boolean;
  reReview: boolean;
  livePublishN: number | null;
  approvedAt: string | null;
}

interface Overview {
  approvals: Approval[];
  dns: DnsEntry[];
  sites: LiveSite[];
  certificatesLast7Days: number;
  records: { a: string | null; aaaa: string | null };
  wildcardDns: boolean;
}

/**
 * Publishing in the superadmin console (REQUIREMENT.md MOD-5, ADM-1, ADM-4):
 * first-publish and re-review approvals, the DNS queue, live sites.
 */
export function AdminPublishing() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    () =>
      api<Overview>('/api/admin/publishing')
        .then(setData)
        .catch((err: unknown) => setError(errorText(err))),
    [],
  );

  useEffect(() => {
    void load();
    // DNS and certificate checks run in the background: keep the queue fresh.
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  async function act(key: string, path: string, body: unknown = {}, method?: string) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await api(path, body, method);
      await load();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function reject(a: Approval) {
    const reason = window.prompt(t('admin.publish.rejectReason'));
    if (!reason?.trim()) return;
    await act(a.id, `/api/admin/publishes/${a.id}/reject`, { reason: reason.trim() });
  }

  if (!data) return error ? <Notice kind="error">{error}</Notice> : <p className="hint">…</p>;

  const record = (h: string) =>
    [
      data.records.a && `${h}. A ${data.records.a}`,
      data.records.aaaa && `${h}. AAAA ${data.records.aaaa}`,
    ].filter(Boolean) as string[];

  return (
    <section className="admin-publishing">
      {error && <Notice kind="error">{error}</Notice>}
      {notice && <Notice kind="success">{notice}</Notice>}

      <h2>{t('admin.publish.approvals')}</h2>
      {data.approvals.length === 0 && <p className="hint">{t('admin.publish.noApprovals')}</p>}
      <ul className="queue">
        {data.approvals.map((a) => (
          <li key={a.id} className="queue-item card">
            <div className="version-head">
              <strong>{a.siteName}</strong>
              <span className="badge warn">
                {a.reReview ? t('admin.publish.reReview') : t('admin.publish.first')}
              </span>
              <small className="muted">{formatDate(a.createdAt)}</small>
            </div>
            <p className="muted">
              {a.hostname ?? '—'} · #{a.n}
              {a.requestedBy ? ` · ${a.requestedBy}` : ''}
            </p>
            <div className="actions">
              <Link className="btn small" to={`/sites/${a.siteId}`}>
                {t('admin.publish.open')}
              </Link>
              <button
                type="button"
                className="btn small primary"
                disabled={!!busy}
                onClick={() =>
                  void act(a.id, `/api/admin/publishes/${a.id}/approve`).then(
                    (ok) => ok && setNotice(t('admin.publish.approved', { site: a.siteName })),
                  )
                }
              >
                {t('admin.publish.approve')}
              </button>
              <button
                type="button"
                className="btn small"
                disabled={!!busy}
                onClick={() => void reject(a)}
              >
                {t('admin.publish.reject')}
              </button>
            </div>
          </li>
        ))}
      </ul>

      <h2>{t('admin.publish.dns')}</h2>
      <p className="hint">
        {data.wildcardDns
          ? t('admin.publish.wildcard')
          : data.records.a || data.records.aaaa
            ? t('admin.publish.dnsHint')
            : t('admin.publish.noIp')}{' '}
        {t('admin.publish.certs7d', { n: data.certificatesLast7Days })}
      </p>
      {data.dns.length === 0 && <p className="hint">{t('admin.publish.noDns')}</p>}
      {data.dns.length > 0 && (
        <table className="words dns">
          <thead>
            <tr>
              <th>{t('admin.publish.hostname')}</th>
              <th>{t('admin.publish.record')}</th>
              <th>{t('admin.publish.dnsStatus')}</th>
              <th>{t('admin.publish.cert')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.dns.map((h) => (
              <tr key={h.id}>
                <td>
                  <strong>{h.hostname}</strong>
                  <br />
                  <small className="muted">
                    {h.siteName}
                    {!h.approvedAt ? ` · ${t('admin.publish.notApproved')}` : ''}
                  </small>
                </td>
                <td>
                  {record(h.hostname).map((r) => (
                    <code key={r} className="record">
                      {r}
                    </code>
                  ))}
                </td>
                <td>
                  {h.status === 'active' ? t('admin.publish.dnsOk') : t('admin.publish.dnsWaiting')}
                  {h.dnsError && h.status !== 'active' && (
                    <>
                      <br />
                      <small className="muted">{h.dnsError}</small>
                    </>
                  )}
                  <br />
                  <small className="muted">{formatDate(h.dnsCheckedAt)}</small>
                </td>
                <td>
                  {h.certStatus ?? '—'}
                  {h.certError && (
                    <>
                      <br />
                      <small className="muted">{h.certError}</small>
                    </>
                  )}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn small"
                    disabled={!!busy}
                    onClick={() =>
                      void act(h.id, `/api/admin/hostnames/${h.id}/verify`).then(
                        (ok) => ok && setNotice(t('admin.publish.verifyQueued')),
                      )
                    }
                  >
                    {t('admin.publish.verify')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>{t('admin.publish.sites')}</h2>
      {data.sites.length === 0 && <p className="hint">{t('admin.publish.noSites')}</p>}
      {data.sites.length > 0 && (
        <table className="words">
          <thead>
            <tr>
              <th>{t('admin.publish.site')}</th>
              <th>{t('admin.publish.siteStatus')}</th>
              <th>{t('admin.publish.showcase')}</th>
              <th>{t('admin.publish.reReview')}</th>
            </tr>
          </thead>
          <tbody>
            {data.sites.map((s) => (
              <tr key={s.id}>
                <td>
                  <strong>{s.name}</strong>
                  <br />
                  {s.hostname && s.status === 'live' ? (
                    <a href={`https://${s.hostname}/`} target="_blank" rel="noopener noreferrer">
                      {s.hostname}
                    </a>
                  ) : (
                    <small className="muted">{s.hostname ?? '—'}</small>
                  )}
                </td>
                <td>
                  {s.status} · #{s.livePublishN ?? '—'}
                </td>
                <td>
                  {s.showcaseOptIn ? (
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={!s.showcaseHidden}
                        disabled={!!busy}
                        onChange={(e) =>
                          void act(
                            s.id,
                            `/api/admin/sites/${s.id}/publishing`,
                            { showcaseHidden: !e.target.checked },
                            'PATCH',
                          )
                        }
                      />
                      {t('admin.publish.shown')}
                    </label>
                  ) : (
                    <small className="muted">{t('admin.publish.notOptedIn')}</small>
                  )}
                </td>
                <td>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={s.reReview}
                      disabled={!!busy}
                      onChange={(e) =>
                        void act(
                          s.id,
                          `/api/admin/sites/${s.id}/publishing`,
                          { reReview: e.target.checked },
                          'PATCH',
                        )
                      }
                    />
                    {t('admin.publish.underReview')}
                  </label>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
