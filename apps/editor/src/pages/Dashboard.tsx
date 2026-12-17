import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { api, type AdminSiteSummary, type SiteSummary } from '../api';
import { useSession } from '../session';
import { Button, Notice, errorText, formatDate } from '../ui';

function SiteTile({ site, owner }: { site: SiteSummary; owner?: string }) {
  return (
    <li className="site-tile-item">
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
      {site.status === 'live' && site.hostname && (
        // Outside the tile's link: a link cannot contain another one.
        <a
          className="site-tile-live"
          href={`https://${site.hostname}/`}
          target="_blank"
          rel="noopener noreferrer"
          title={site.hostname}
        >
          {t('dashboard.viewLive')}
        </a>
      )}
    </li>
  );
}

interface DeletedSite {
  id: string;
  name: string;
  hostname: string | null;
  deletedAt: string;
  purgeAt: string;
}

/** Sites the owner deleted in the last 30 days, with a way back (DEL-1). */
function RecentlyDeleted({ onRestored }: { onRestored: () => void }) {
  const [sites, setSites] = useState<DeletedSite[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api<{ sites: DeletedSite[] }>('/api/sites/deleted')
      .then((d) => setSites(d.sites))
      .catch(() => setSites([]));

  useEffect(() => {
    void load();
  }, []);

  async function restore(id: string) {
    setBusy(id);
    setError(null);
    try {
      await api(`/api/sites/${encodeURIComponent(id)}/restore`, {});
      await load();
      onRestored();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  if (!sites?.length) return null;
  return (
    <section className="deleted-sites">
      <h2>{t('dashboard.deleted')}</h2>
      <p className="muted small">{t('dashboard.deletedHint')}</p>
      {error && <Notice kind="error">{error}</Notice>}
      <ul>
        {sites.map((s) => (
          <li key={s.id} className="card">
            <span>
              <strong>{s.name}</strong>
              {s.hostname && <small className="muted"> · {s.hostname}</small>}
              <small className="muted block">
                {t('dashboard.deletedOn', {
                  date: formatDate(s.deletedAt),
                  purge: formatDate(s.purgeAt),
                })}
              </small>
            </span>
            <Button
              busy={busy === s.id}
              disabled={busy !== null}
              onClick={() => void restore(s.id)}
            >
              {t('dashboard.restore')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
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
  const [reload, setReload] = useState(0);
  const deleted = (useLocation().state as { deletedSite?: string } | null)?.deletedSite;

  useEffect(() => {
    let active = true;
    api<{ sites: SiteSummary[]; limit: number | null }>('/api/sites')
      .then((d) => active && setData(d))
      .catch((err: unknown) => active && setError(errorText(err)));
    return () => {
      active = false;
    };
  }, [reload]);

  if (!user) return null;
  const atLimit = data?.limit != null && data.sites.length >= data.limit;
  const canCreate = user.emailVerified && !atLimit;

  return (
    <div className="page">
      <div className="page-head">
        <h1>{t('dashboard.title')}</h1>
        {canCreate && (
          <div className="row">
            <Link className="btn" to="/sites/import">
              {t('dashboard.importSite')}
            </Link>
            <Link className="btn primary" to="/sites/new">
              {t('dashboard.newSite')}
            </Link>
          </div>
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
      {deleted && <Notice kind="success">{t('dashboard.deletedNotice', { name: deleted })}</Notice>}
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
      <RecentlyDeleted onRestored={() => setReload((n) => n + 1)} />
      {user.isSuperadmin && data && <AllSites own={data.sites} />}
    </div>
  );
}
