import type { ReactNode } from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useLocation,
  useSearchParams,
} from 'react-router';
import { t } from '@kotoba/shared';
import { safeNext } from './nav';
import { ThemeToggle } from './theme';
import { SessionProvider, useSession } from './session';
import { Login } from './pages/Login';
import { Register } from './pages/Register';
import { ForgotPassword, ResetPassword, VerifyEmail } from './pages/TokenPages';
import { Account } from './pages/Account';
import { Dashboard } from './pages/Dashboard';
import { EditorShell } from './pages/EditorShell';
import { NewSite } from './pages/NewSite';
import { Admin } from './pages/Admin';

/** Requires a full session; superadmins without 2FA are sent to enroll first. */
function RequireUser({ children }: { children: ReactNode }) {
  const { loading, user } = useSession();
  const location = useLocation();
  if (loading) return <p className="page">{t('common.loading')}</p>;
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  if (user.mustEnroll2fa && location.pathname !== '/account')
    return <Navigate to="/account" replace />;
  return <>{children}</>;
}

/** Login/registration pages are skipped when already logged in. */
function GuestOnly({ children }: { children: ReactNode }) {
  const { loading, user } = useSession();
  const [params] = useSearchParams();
  if (loading) return <p className="page">{t('common.loading')}</p>;
  if (!user) return <>{children}</>;
  return <Navigate to={user.mustEnroll2fa ? '/account' : safeNext(params.get('next'))} replace />;
}

function Shell() {
  const { user, logout } = useSession();
  return (
    <div className="shell">
      <header className="bar">
        <Link className="brand" to="/">
          kotoba<span>CMS</span>
        </Link>
        <nav className="nav">
          <NavLink to="/">{t('nav.sites')}</NavLink>
          <NavLink to="/account">{t('nav.account')}</NavLink>
          {user?.isSuperadmin && <NavLink to="/admin">{t('nav.admin')}</NavLink>}
          <span className="muted">{user?.username}</span>
          <ThemeToggle />
          <button
            type="button"
            className="btn link"
            // Full reload on logout: no account data survives in memory.
            onClick={() => void logout().finally(() => window.location.assign('/login'))}
          >
            {t('nav.logout')}
          </button>
        </nav>
      </header>
      <Outlet />
    </div>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <SessionProvider>
        <Routes>
          <Route
            path="/login"
            element={
              <GuestOnly>
                <Login />
              </GuestOnly>
            }
          />
          <Route
            path="/register"
            element={
              <GuestOnly>
                <Register />
              </GuestOnly>
            }
          />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/verify-email" element={<VerifyEmail />} />
          <Route
            element={
              <RequireUser>
                <Shell />
              </RequireUser>
            }
          >
            <Route index element={<Dashboard />} />
            <Route path="/account" element={<Account />} />
            <Route path="/sites/new" element={<NewSite />} />
            <Route path="/sites/:siteId" element={<EditorShell />} />
            <Route path="/admin" element={<Admin />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </SessionProvider>
    </BrowserRouter>
  );
}
