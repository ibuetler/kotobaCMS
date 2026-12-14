import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { PASSWORD_MIN_LENGTH, t } from '@kotoba/shared';
import { api, ApiError, type User } from '../api';
import { useSession } from '../session';
import { Button, Field, Notice, errorText } from '../ui';
import { AuthLayout } from './AuthLayout';

export function Register() {
  const { setUser } = useSession();
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [fieldError, setFieldError] = useState<{ field?: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFieldError(null);
    if (password !== confirm) {
      setFieldError({ field: 'confirm', text: t('error.passwordMismatch') });
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ user: User }>('/api/auth/register', {
        username,
        email,
        password,
        acceptTerms,
      });
      setUser(res.user);
    } catch (err) {
      setFieldError({
        field: err instanceof ApiError ? err.field : undefined,
        text: errorText(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const errorFor = (f: string) => (fieldError?.field === f ? fieldError.text : undefined);
  const landing = `https://${location.hostname.replace(/^app\./, '')}`;

  return (
    <AuthLayout title={t('auth.register.title')}>
      {fieldError &&
        !['username', 'email', 'password', 'confirm'].includes(fieldError.field ?? '') && (
          <Notice kind="error">{fieldError.text}</Notice>
        )}
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <Field
          label={t('auth.username')}
          value={username}
          onChange={setUsername}
          autoComplete="username"
          error={errorFor('username')}
          autoFocus
        />
        <Field
          label={t('auth.email')}
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="email"
          error={errorFor('email')}
        />
        <Field
          label={t('auth.password')}
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          minLength={PASSWORD_MIN_LENGTH}
          error={errorFor('password')}
          hint={t('auth.passwordHint', { min: PASSWORD_MIN_LENGTH })}
        />
        <Field
          label={t('auth.passwordConfirm')}
          type="password"
          value={confirm}
          onChange={setConfirm}
          autoComplete="new-password"
          error={errorFor('confirm')}
        />
        <label className="check">
          <input
            type="checkbox"
            checked={acceptTerms}
            onChange={(e) => setAcceptTerms(e.target.checked)}
            required
          />
          <span>
            {t('auth.register.terms')}{' '}
            <a href={`${landing}/terms`} target="_blank" rel="noreferrer">
              {t('footer.terms')}
            </a>{' '}
            ·{' '}
            <a href={`${landing}/privacy`} target="_blank" rel="noreferrer">
              {t('footer.privacy')}
            </a>
          </span>
        </label>
        <Button type="submit" variant="primary" busy={busy}>
          {t('auth.register.submit')}
        </Button>
      </form>
      <p className="links">
        <span>
          {t('auth.register.haveAccount')} <Link to="/login">{t('auth.login.submit')}</Link>
        </span>
      </p>
    </AuthLayout>
  );
}
