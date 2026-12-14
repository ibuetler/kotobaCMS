import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { api, type SiteSummary } from '../api';
import { useSession } from '../session';
import { Button, Notice, errorText } from '../ui';

export function Dashboard() {
  const { user } = useSession();
  const [resent, setResent] = useState<string | null>(null);
  const [data, setData] = useState<{ sites: SiteSummary[]; limit: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api<{ sites: SiteSummary[]; limit: number | null }>('/api/sites')
      .then((d) => active && setData(d))
      .catch((err: unknown) => active && setError(errorText(err)));
    return () => {
      active = false;
    };
  }, []);

  if (!user) return null;
  const atLimit = data?.limit != null && data.sites.length >= data.limit;
  const canCreate = user.emailVerified && !atLimit;

  return (
    <div className="page">
      <div className="page-head">
        <h1>{t('dashboard.title')}</h1>
        {canCreate && (
          <Link className="btn primary" to="/sites/new">
            {t('dashboard.newSite')}
          </Link>
        )}
      </div>
      {!user.emailVerified && (
        <Notice>
          {t('auth.verify.banner', { email: user.email })}{' '}
          {resent ?? (
            <Button
              variant="link"
              onClick={() =>
                void api('/api/account/resend-verification', {})
                  .then(() => setResent(t('auth.verify.resent')))
                  .catch((err: unknown) => setResent(errorText(err)))
              }
            >
              {t('auth.verify.resend')}
            </Button>
          )}
        </Notice>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      {!data && !error && <p className="muted">{t('common.loading')}</p>}
      {data && data.sites.length === 0 && <p className="muted">{t('dashboard.empty')}</p>}
      {data && data.sites.length > 0 && (
        <ul className="site-list">
          {data.sites.map((s) => (
            <li key={s.id}>
              <Link to={`/sites/${s.id}`} className="site-tile">
                <img src={`/api/sites/${s.id}/thumbnail.svg`} alt="" />
                <span className="site-tile-body">
                  <strong>{s.name}</strong>
                  <small className="muted">{s.hostname}</small>
                  <span className="row">
                    <span className={`badge status-${s.status}`}>
                      {t(`site.status.${s.status}` as MessageKey)}
                    </span>
                    <span className="badge">{t(`site.role.${s.role}` as MessageKey)}</span>
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {data?.limit != null && (
        <p className="muted small">
          {atLimit
            ? t('dashboard.limitReached', { limit: data.limit })
            : t('dashboard.limit', { limit: data.limit })}
        </p>
      )}
    </div>
  );
}
