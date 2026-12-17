import { useEffect, useRef, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { t } from '@kotoba/shared';
import { useSession } from './session';
import { ThemeToggle } from './theme';

type IconKind = 'profile' | 'grid';

/** The public kotobaCMS website: the base domain of this app's `app.` host. */
export const landingOrigin = () =>
  `${window.location.protocol}//${window.location.host.replace(/^app\./, '')}`;

export function Icon({ kind }: { kind: IconKind }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {kind === 'profile' && (
        <>
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21v-2a8 8 0 0 1 16 0v2" />
        </>
      )}
      {kind === 'grid' && (
        <>
          <rect x="3" y="3" width="7" height="7" rx="2" />
          <rect x="14" y="3" width="7" height="7" rx="2" />
          <rect x="3" y="14" width="7" height="7" rx="2" />
          <rect x="14" y="14" width="7" height="7" rx="2" />
        </>
      )}
    </svg>
  );
}

/**
 * A dropdown built on <details>: works without extra state, closes on outside
 * clicks, Escape and navigation. Opening one menu closes the others (`name`).
 */
function Menu({
  className,
  summary,
  summaryClass,
  label,
  children,
}: {
  className: string;
  summary: ReactNode;
  summaryClass: string;
  label: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const location = useLocation();

  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [location.pathname, location.search]);

  useEffect(() => {
    const close = (e: Event) => {
      const el = ref.current;
      if (!el?.open) return;
      if (e instanceof KeyboardEvent) {
        if (e.key !== 'Escape') return;
        el.open = false;
        el.querySelector('summary')?.focus();
        return;
      }
      if (!el.contains(e.target as Node)) el.open = false;
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, []);

  return (
    <details ref={ref} name="header-menu" className={`menu ${className}`}>
      <summary className={summaryClass} aria-label={label} title={label}>
        {summary}
        <span className="chevron" aria-hidden="true">
          ⌄
        </span>
      </summary>
      <div className="menu-panel">{children}</div>
    </details>
  );
}

/**
 * The two marks every kotobaCMS header shows: kotobaCMS leads to the public website,
 * kotobaSites to this app's dashboard. The mark of the side you are on (here
 * kotobaSites) is in full colour; the landing page highlights kotobaCMS.
 */
export function BrandPair() {
  return (
    <span className="brand-pair">
      <a className="brand" href={`${landingOrigin()}/`}>
        kotoba<span>CMS</span>
      </a>
      <Link className="brand brand-app is-current" to="/">
        kotoba<span>Sites</span>
      </Link>
    </span>
  );
}

const ADMIN_TABS = [
  'overview',
  'queue',
  'publishing',
  'requests',
  'tokens',
  'users',
  'templates',
  'words',
  'audit',
  'settings',
] as const;

export function Header() {
  const { user, logout } = useSession();
  const location = useLocation();
  const here = (path: string) => (location.pathname === path ? 'page' : undefined);
  // Sites and New site appear once: in the Admin menu for superadmins, otherwise
  // in the account menu (members have no Admin menu).
  const siteLinks = (
    <div className="menu-group" role="group" aria-label={t('nav.sites')}>
      <div className="menu-group-label">{t('nav.sites')}</div>
      <Link to="/" aria-current={here('/')}>
        {t('nav.sites')}
      </Link>
      <Link to="/sites/new" aria-current={here('/sites/new')}>
        {t('nav.newSite')}
      </Link>
    </div>
  );
  const adminTab =
    location.pathname === '/admin' ? new URLSearchParams(location.search).get('tab') : null;

  return (
    <header className="bar">
      <BrandPair />
      <div className="header-actions">
        <ThemeToggle />
        {user?.isSuperadmin && (
          <Menu
            className="admin-menu"
            summaryClass={`btn header-btn${location.pathname === '/admin' ? ' current' : ''}`}
            label={t('nav.admin')}
            summary={
              <>
                <Icon kind="grid" />
                <span className="menu-label">{t('nav.admin')}</span>
              </>
            }
          >
            {siteLinks}
            <div className="menu-group" role="group" aria-label={t('nav.admin')}>
              <div className="menu-group-label">{t('nav.administration')}</div>
              {ADMIN_TABS.map((tab) => (
                <Link
                  key={tab}
                  to={`/admin?tab=${tab}`}
                  aria-current={
                    location.pathname === '/admin' && (adminTab ?? 'overview') === tab
                      ? 'page'
                      : undefined
                  }
                >
                  {t(`admin.${tab}`)}
                </Link>
              ))}
            </div>
          </Menu>
        )}
        <Menu
          className="account-menu"
          summaryClass="btn primary header-btn"
          label={t('nav.accountMenu')}
          summary={
            <>
              <Icon kind="profile" />
              <span className="menu-label account-name">{user?.username}</span>
            </>
          }
        >
          <div className="account-identity">
            <small>{t('nav.signedInAs')}</small>
            <strong>{user?.username}</strong>
            {user?.email && <span>{user.email}</span>}
          </div>
          {!user?.isSuperadmin && siteLinks}
          <div className="menu-group" role="group" aria-label={t('nav.myAccount')}>
            <div className="menu-group-label">{t('nav.myAccount')}</div>
            <Link to="/account" aria-current={here('/account')}>
              {t('nav.accountSettings')}
            </Link>
            <Link to="/requests" aria-current={here('/requests')}>
              {t('nav.requestFeature')}
            </Link>
            <Link to="/requests#mine">{t('nav.myRequests')}</Link>
          </div>
          <div className="menu-group" role="group" aria-label={t('nav.platform')}>
            <div className="menu-group-label">{t('nav.platform')}</div>
            <a href={`${landingOrigin()}/`} target="_blank" rel="noopener noreferrer">
              {t('nav.website')}
            </a>
            <a href={`${landingOrigin()}/privacy`} target="_blank" rel="noopener noreferrer">
              {t('footer.privacy')}
            </a>
            <a href={`${landingOrigin()}/terms`} target="_blank" rel="noopener noreferrer">
              {t('footer.terms')}
            </a>
            <a href={`${landingOrigin()}/imprint`} target="_blank" rel="noopener noreferrer">
              {t('footer.imprint')}
            </a>
          </div>
          <button
            type="button"
            className="menu-logout"
            // Full reload on logout: no account data survives in memory.
            onClick={() => void logout().finally(() => window.location.assign('/login'))}
          >
            {t('nav.logout')}
          </button>
        </Menu>
      </div>
    </header>
  );
}
