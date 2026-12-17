import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { t } from '@kotoba/shared';
import { api, ApiError, type User } from '../api';
import { useSession } from '../session';
import { Button, Field, Notice, errorText } from '../ui';
import { AuthLayout } from './AuthLayout';

type Methods = { totp: boolean; passkey: boolean; recovery: boolean };
type LoginResponse = { status: 'ok'; user: User } | { status: 'mfa'; methods: Methods };

export function Login() {
  const { setUser, refresh, pendingMfa } = useSession();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [methods, setMethods] = useState<Methods | null>(
    pendingMfa ? { totp: true, passkey: true, recovery: true } : null,
  );
  const [useRecovery, setUseRecovery] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleted] = useState(() => new URLSearchParams(window.location.search).has('deleted'));

  // GuestOnly redirects to `next` (or /account for enrollment) once the user is set.
  const done = (user: User) => setUser(user);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'no_pending_login') {
        setMethods(null);
        await refresh();
      }
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const submitPassword = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res = await api<LoginResponse>('/api/auth/login', { identifier, password });
      if (res.status === 'ok') done(res.user);
      else {
        setMethods(res.methods);
        setUseRecovery(!res.methods.totp && !res.methods.passkey);
      }
    });
  };

  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const path = useRecovery ? '/api/auth/mfa/recovery' : '/api/auth/mfa/totp';
      const res = await api<{ user: User }>(path, { code });
      done(res.user);
    });
  };

  const passkey = (secondFactor: boolean) =>
    run(async () => {
      const base = secondFactor ? '/api/auth/mfa/passkey' : '/api/auth/passkey';
      const optionsJSON = await api<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
        `${base}/options`,
        {},
      );
      const response = await startAuthentication({ optionsJSON });
      const res = await api<{ user: User }>(`${base}/verify`, { response });
      done(res.user);
    });

  if (methods) {
    return (
      <AuthLayout title={t('auth.mfa.title')}>
        {error && <Notice kind="error">{error}</Notice>}
        {(methods.totp || useRecovery) && (
          <form className="stack" onSubmit={submitCode}>
            <Field
              label={useRecovery ? t('auth.mfa.recoveryLabel') : t('auth.mfa.totpLabel')}
              value={code}
              onChange={setCode}
              autoComplete="one-time-code"
              inputMode={useRecovery ? 'text' : 'numeric'}
              autoFocus
            />
            <Button type="submit" variant="primary" busy={busy}>
              {t('auth.mfa.verify')}
            </Button>
          </form>
        )}
        <div className="stack small">
          {methods.passkey && browserSupportsWebAuthn() && (
            <Button onClick={() => void passkey(true)} busy={busy}>
              {t('auth.mfa.usePasskey')}
            </Button>
          )}
          {methods.recovery && !useRecovery && (
            <Button
              variant="link"
              onClick={() => {
                setUseRecovery(true);
                setCode('');
              }}
            >
              {t('auth.mfa.useRecovery')}
            </Button>
          )}
          <Button
            variant="link"
            onClick={() => {
              setMethods(null);
              setCode('');
            }}
          >
            {t('auth.mfa.cancel')}
          </Button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title={t('auth.login.title')}>
      {deleted && !error && <Notice kind="success">{t('account.delete.done')}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      <form className="stack" onSubmit={submitPassword}>
        <Field
          label={t('auth.identifier')}
          value={identifier}
          onChange={setIdentifier}
          autoComplete="username webauthn"
          autoFocus
        />
        <Field
          label={t('auth.password')}
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
        />
        <Button type="submit" variant="primary" busy={busy}>
          {t('auth.login.submit')}
        </Button>
      </form>
      {browserSupportsWebAuthn() && (
        <div className="stack small">
          <Button onClick={() => void passkey(false)} busy={busy}>
            {t('auth.login.passkey')}
          </Button>
        </div>
      )}
      <p className="links">
        <Link to="/forgot-password">{t('auth.login.forgot')}</Link>
        <span>
          {t('auth.login.noAccount')} <Link to="/register">{t('auth.login.register')}</Link>
        </span>
      </p>
    </AuthLayout>
  );
}
