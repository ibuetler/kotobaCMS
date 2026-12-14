import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { PASSWORD_MIN_LENGTH, t } from '@kotoba/shared';
import { api } from '../api';
import { useSession } from '../session';
import { Button, Field, Notice, errorText } from '../ui';
import { AuthLayout } from './AuthLayout';

export function VerifyEmail() {
  const [params] = useSearchParams();
  const { refresh } = useSession();
  const [state, setState] = useState<'busy' | 'ok' | 'failed'>('busy');
  const started = useRef(false);

  useEffect(() => {
    // StrictMode runs effects twice in development; the token is single-use.
    if (started.current) return;
    started.current = true;
    api('/api/auth/verify-email', { token: params.get('token') ?? '' })
      .then(async () => {
        setState('ok');
        await refresh();
      })
      .catch(() => setState('failed'));
  }, [params, refresh]);

  return (
    <AuthLayout title={t('auth.verify.title')}>
      {state === 'busy' && <p>{t('common.loading')}</p>}
      {state === 'ok' && <Notice kind="success">{t('auth.verify.ok')}</Notice>}
      {state === 'failed' && <Notice kind="error">{t('auth.verify.failed')}</Notice>}
      <p className="links">
        <Link to="/">{t('common.continue')}</Link>
      </p>
    </AuthLayout>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/api/auth/password/forgot', { email });
      setSent(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout title={t('auth.forgot.title')}>
      {sent ? (
        <Notice kind="success">{t('auth.forgot.sent')}</Notice>
      ) : (
        <>
          <p>{t('auth.forgot.intro')}</p>
          {error && <Notice kind="error">{error}</Notice>}
          <form className="stack" onSubmit={(e) => void submit(e)}>
            <Field
              label={t('auth.email')}
              type="email"
              value={email}
              onChange={setEmail}
              autoComplete="email"
              autoFocus
            />
            <Button type="submit" variant="primary" busy={busy}>
              {t('auth.forgot.submit')}
            </Button>
          </form>
        </>
      )}
      <p className="links">
        <Link to="/login">{t('auth.backToLogin')}</Link>
      </p>
    </AuthLayout>
  );
}

export function ResetPassword() {
  const [params] = useSearchParams();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError(t('error.passwordMismatch'));
      return;
    }
    setBusy(true);
    try {
      await api('/api/auth/password/reset', { token: params.get('token') ?? '', password });
      setDone(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout title={t('auth.reset.title')}>
      {done ? (
        <Notice kind="success">{t('auth.reset.done')}</Notice>
      ) : (
        <>
          {error && <Notice kind="error">{error}</Notice>}
          <form className="stack" onSubmit={(e) => void submit(e)}>
            <Field
              label={t('account.password.new')}
              type="password"
              value={password}
              onChange={setPassword}
              autoComplete="new-password"
              minLength={PASSWORD_MIN_LENGTH}
              hint={t('auth.passwordHint', { min: PASSWORD_MIN_LENGTH })}
              autoFocus
            />
            <Field
              label={t('auth.passwordConfirm')}
              type="password"
              value={confirm}
              onChange={setConfirm}
              autoComplete="new-password"
            />
            <Button type="submit" variant="primary" busy={busy}>
              {t('auth.reset.submit')}
            </Button>
          </form>
        </>
      )}
      <p className="links">
        <Link to="/login">{t('auth.backToLogin')}</Link>
      </p>
    </AuthLayout>
  );
}
