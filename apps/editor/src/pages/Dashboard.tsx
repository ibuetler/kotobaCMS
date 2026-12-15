import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { api, type AdminSiteSummary, type SiteSummary } from '../api';
import { useSession } from '../session';
import { Button, Notice, errorText } from '../ui';

function SiteTile({ site, owner }: { site: SiteSummary; owner?: string }) {
  return (
    <li>
      <Link to={`/sites/${site.id}`} className="site-tile">
        <img src={`/api/sites/${site.id}/thumbnail.svg`} alt="" />
        <span className="site-tile-body">
          <strong>{site.name}</strong>
          <small className="muted">{site.hostname}</small>
          <span className="row">
            <span className={`badge status-${site.status}`}>
              {t(`site.status.${site.status}` as MessageKey)}
            </span>
            {owner === undefined ? (
              <span className="badge">{t(`site.role.${site.role}` as MessageKey)}</span>
            ) : (
              <span className="badge">{owner}</span>
            )}
          </span>
        </span>
      </Link>
    </li>
  );
}

/** Superadmins also see every other member's sites (they may open any of them). */
function AllSites({ own }: { own: SiteSummary[] }) {
  const [sites, setSites] = useState<AdminSiteSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  useEffect(() => {
    let active = true;
    api<{ sites: AdminSiteSummary[] }>('/api/admin/sites')
      .then((d) => active && setSites(d.sites))
      .catch((err: unknown) => active && setError(errorText(err)));
    return () => {
      active = false;
    };
  }, []);

  const ownIds = new Set(own.map((s) => s.id));
  const others = (sites ?? []).filter((s) => !ownIds.has(s.id));
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? others.filter((s) =>
        [s.name, s.owner ?? '', s.hostname ?? ''].some((v) => v.toLowerCase().includes(needle)),
      )
    : others;

  return (
    <section className="all-sites">
      <h2>
        {t('dashboard.allSites')}
        {sites && <span className="muted"> ({others.length})</span>}
      </h2>
      <p className="muted small">{t('dashboard.allSitesHint')}</p>
      {error && <Notice kind="error">{error}</Notice>}
      {!sites && !error && <p className="muted">{t('common.loading')}</p>}
      {sites && others.length === 0 && <p className="muted">{t('dashboard.allSitesEmpty')}</p>}
      {others.length > 0 && (
        <input
          type="search"
          className="all-sites-filter"
          placeholder={t('dashboard.filter')}
          aria-label={t('dashboard.filter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {others.length > 0 && shown.length === 0 && <p className="muted">{t('dashboard.noMatch')}</p>}
      {shown.length > 0 && (
        <ul className="site-list">
          {shown.map((s) => (
            <SiteTile
              key={s.id}
              site={s}
              owner={s.owner ? t('dashboard.owner', { owner: s.owner }) : t('dashboard.noOwner')}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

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
            <SiteTile key={s.id} site={s} />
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
      {user.isSuperadmin && data && <AllSites own={data.sites} />}
    </div>
  );
}
