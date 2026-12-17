import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { PASSWORD_MIN_LENGTH, t } from '@kotoba/shared';
import { api, type User } from '../api';
import { useSession } from '../session';
import { Button, Card, Field, Notice, errorText, formatDate } from '../ui';

interface AccountData {
  user: User;
  passkeys: { id: string; name: string; createdAt: string; lastUsedAt: string | null }[];
  sessions: {
    id: string;
    createdAt: string;
    lastSeenAt: string;
    ip: string | null;
    userAgent: string | null;
    current: boolean;
  }[];
}

export function Account() {
  const { setUser } = useSession();
  const [data, setData] = useState<AccountData | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);

  const load = useCallback(async () => {
    const d = await api<AccountData>('/api/account');
    setData(d);
    setUser(d.user);
  }, [setUser]);

  useEffect(() => {
    let cancelled = false;
    api<AccountData>('/api/account')
      .then((d) => {
        if (cancelled) return;
        setData(d);
        setUser(d.user);
      })
      .catch((err: unknown) => {
        if (!cancelled) setMessage({ kind: 'error', text: errorText(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [setUser]);

  /** Runs an action, reloads the page data and shows recovery codes if any were issued. */
  const act = async (fn: () => Promise<unknown>, success?: string) => {
    setMessage(null);
    try {
      const res = (await fn()) as { recoveryCodes?: string[] } | undefined;
      if (res?.recoveryCodes) setCodes(res.recoveryCodes);
      if (success) setMessage({ kind: 'success', text: success });
      await load();
      return true;
    } catch (err) {
      setMessage({ kind: 'error', text: errorText(err) });
      return false;
    }
  };

  if (!data) return <p className="page">{t('common.loading')}</p>;
  const { user } = data;

  return (
    <div className="page account">
      <h1>{t('account.title')}</h1>
      {user.mustEnroll2fa && <Notice kind="error">{t('account.2fa.mustEnroll')}</Notice>}
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      {codes && <RecoveryCodes codes={codes} onDone={() => setCodes(null)} />}

      <Card title={t('account.profile')}>
        <dl className="facts">
          <dt>{t('auth.username')}</dt>
          <dd>{user.username}</dd>
          <dt>{t('auth.email')}</dt>
          <dd>{user.email}</dd>
        </dl>
      </Card>

      <Card title={t('account.2fa.title')}>
        <p className="muted">{t('account.2fa.intro')}</p>
        <Totp enabled={user.twoFactor.totp} act={act} />
        <Passkeys passkeys={data.passkeys} act={act} />
        {user.twoFactor.enabled && (
          <div className="subsection">
            <h3>{t('account.recovery.title')}</h3>
            <p>{t('account.recovery.left', { count: user.twoFactor.recoveryCodesLeft })}</p>
            <PasswordAction
              label={t('account.recovery.regenerate')}
              onConfirm={(password) => act(() => api('/api/account/recovery-codes', { password }))}
            />
          </div>
        )}
      </Card>

      <ChangePassword act={act} />

      <Card title={t('account.sessions.title')}>
        <ul className="list">
          {data.sessions.map((s) => (
            <li key={s.id}>
              <div>
                <strong>{s.current ? t('account.sessions.current') : (s.userAgent ?? '—')}</strong>
                <small className="muted">
                  {s.ip ?? ''} ·{' '}
                  {t('account.sessions.lastSeen', { date: formatDate(s.lastSeenAt) })}
                </small>
              </div>
              {!s.current && (
                <Button
                  onClick={() => void act(() => api(`/api/account/sessions/${s.id}/revoke`, {}))}
                >
                  {t('account.sessions.revoke')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {data.sessions.length > 1 && (
          <Button onClick={() => void act(() => api('/api/account/sessions/revoke-others', {}))}>
            {t('account.sessions.revokeOthers')}
          </Button>
        )}
      </Card>

      <DeleteAccount user={user} />
    </div>
  );
}

/**
 * Deleting the account (REQUIREMENT.md DEL-2): password, plus a code when two-factor
 * authentication is on. Sites owned alone go with it; the operator can restore all of
 * it for 30 days.
 */
function DeleteAccount({ user }: { user: User }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (user.isSuperadmin) {
    return (
      <Card title={t('account.delete.title')}>
        <p className="muted">{t('account.delete.superadmin')}</p>
      </Card>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/api/account/delete', user.twoFactor.enabled ? { password, code } : { password });
      // Full reload: nothing of the account stays in memory.
      window.location.assign('/login?deleted=1');
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <section className="card delete-site">
      <h2>{t('account.delete.title')}</h2>
      <p className="hint">{t('account.delete.explain')}</p>
      {!open ? (
        <Button variant="danger" onClick={() => setOpen(true)}>
          {t('account.delete.button')}
        </Button>
      ) : (
        <form className="stack inline-form" onSubmit={(e) => void submit(e)}>
          <Field
            label={t('common.confirmWithPassword')}
            type="password"
            value={password}
            onChange={setPassword}
            autoComplete="current-password"
            autoFocus
          />
          {user.twoFactor.enabled && (
            <Field
              label={t('account.delete.code')}
              value={code}
              onChange={setCode}
              autoComplete="one-time-code"
              hint={t('account.delete.codeHint')}
            />
          )}
          {error && <Notice kind="error">{error}</Notice>}
          <div className="row">
            <Button
              type="submit"
              variant="danger"
              busy={busy}
              disabled={!password || (user.twoFactor.enabled && !code.trim())}
            >
              {t('account.delete.confirm')}
            </Button>
            <Button
              variant="link"
              onClick={() => {
                setOpen(false);
                setPassword('');
                setCode('');
                setError(null);
              }}
              disabled={busy}
            >
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

type Act = (fn: () => Promise<unknown>, success?: string) => Promise<boolean>;

/** A button that expands into a password confirmation (re-authentication). */
function PasswordAction(props: {
  label: string;
  variant?: 'secondary' | 'danger' | 'primary';
  onConfirm: (password: string) => Promise<boolean>;
  extra?: (busy: boolean) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  if (!open) {
    return (
      <Button variant={props.variant} onClick={() => setOpen(true)}>
        {props.label}
      </Button>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const ok = await props.onConfirm(password);
    setBusy(false);
    if (ok) {
      setOpen(false);
      setPassword('');
    }
  };
  return (
    <form className="stack inline-form" onSubmit={(e) => void submit(e)}>
      {props.extra?.(busy)}
      <Field
        label={t('common.confirmWithPassword')}
        type="password"
        value={password}
        onChange={setPassword}
        autoComplete="current-password"
        autoFocus
      />
      <div className="row">
        <Button type="submit" variant={props.variant ?? 'primary'} busy={busy}>
          {props.label}
        </Button>
        <Button variant="link" onClick={() => setOpen(false)}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

function Totp({ enabled, act }: { enabled: boolean; act: Act }) {
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState('');

  return (
    <div className="subsection">
      <h3>
        {t('account.totp.title')}{' '}
        <span className={`badge ${enabled ? 'on' : ''}`}>
          {enabled ? t('account.totp.enabled') : t('account.totp.disabled')}
        </span>
      </h3>
      {enabled ? (
        <PasswordAction
          label={t('account.totp.disable')}
          variant="danger"
          onConfirm={(password) => act(() => api('/api/account/totp/disable', { password }))}
        />
      ) : setup ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act(() => api('/api/account/totp/confirm', { code })).then((ok) => {
              if (ok) {
                setSetup(null);
                setCode('');
              }
            });
          }}
        >
          <p>{t('account.totp.scan')}</p>
          <div className="totp-setup">
            <img src={setup.qr} alt="" width={180} height={180} />
            <code className="secret">{setup.secret.match(/.{1,4}/g)?.join(' ')}</code>
          </div>
          <Field
            label={t('account.totp.confirmCode')}
            value={code}
            onChange={setCode}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
          />
          <div className="row">
            <Button type="submit" variant="primary">
              {t('auth.mfa.verify')}
            </Button>
            <Button variant="link" onClick={() => setSetup(null)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <PasswordAction
          label={t('account.totp.setup')}
          onConfirm={async (password) => {
            let result: { secret: string; qr: string } | null = null;
            const ok = await act(async () => {
              result = await api<{ secret: string; qr: string }>('/api/account/totp/setup', {
                password,
              });
            });
            if (ok && result) setSetup(result);
            return ok;
          }}
        />
      )}
    </div>
  );
}

function Passkeys({ passkeys, act }: { passkeys: AccountData['passkeys']; act: Act }) {
  const [name, setName] = useState('');
  const supported = browserSupportsWebAuthn();
  return (
    <div className="subsection">
      <h3>{t('account.passkeys.title')}</h3>
      {passkeys.length === 0 ? (
        <p className="muted">{t('account.passkeys.none')}</p>
      ) : (
        <ul className="list">
          {passkeys.map((p) => (
            <li key={p.id}>
              <div>
                <strong>{p.name}</strong>
                <small className="muted">
                  {t('account.passkeys.created', { date: formatDate(p.createdAt) })}
                  {p.lastUsedAt
                    ? ` · ${t('account.passkeys.lastUsed', { date: formatDate(p.lastUsedAt) })}`
                    : ''}
                </small>
              </div>
              <PasswordAction
                label={t('common.remove')}
                variant="danger"
                onConfirm={(password) =>
                  act(() => api(`/api/account/passkeys/${p.id}/delete`, { password }))
                }
              />
            </li>
          ))}
        </ul>
      )}
      {supported ? (
        <PasswordAction
          label={t('account.passkeys.add')}
          extra={() => (
            <Field
              label={t('account.passkeys.name')}
              value={name}
              onChange={setName}
              required={false}
            />
          )}
          onConfirm={(password) =>
            act(async () => {
              const optionsJSON = await api<Parameters<typeof startRegistration>[0]['optionsJSON']>(
                '/api/account/passkeys/options',
                { password },
              );
              const response = await startRegistration({ optionsJSON });
              const res = await api('/api/account/passkeys/verify', { response, name });
              setName('');
              return res;
            })
          }
        />
      ) : (
        <p className="muted">{t('account.passkeys.unsupported')}</p>
      )}
    </div>
  );
}

function ChangePassword({ act }: { act: Act }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  return (
    <Card title={t('account.password.title')}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void act(
            () => api('/api/account/password', { current, next }),
            t('account.password.changed'),
          ).then((ok) => {
            if (ok) {
              setCurrent('');
              setNext('');
            }
          });
        }}
      >
        <Field
          label={t('common.currentPassword')}
          type="password"
          value={current}
          onChange={setCurrent}
          autoComplete="current-password"
        />
        <Field
          label={t('account.password.new')}
          type="password"
          value={next}
          onChange={setNext}
          autoComplete="new-password"
          minLength={PASSWORD_MIN_LENGTH}
          hint={t('auth.passwordHint', { min: PASSWORD_MIN_LENGTH })}
        />
        <Button type="submit" variant="primary">
          {t('common.save')}
        </Button>
      </form>
    </Card>
  );
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const download = () => {
    const blob = new Blob([`kotobaCMS recovery codes\n\n${codes.join('\n')}\n`], {
      type: 'text/plain',
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'kotobacms-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <section className="card highlight" aria-live="polite">
      <h2>{t('account.recovery.title')}</h2>
      <p>{t('account.recovery.show')}</p>
      <ol className="codes">
        {codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ol>
      <div className="row">
        <Button onClick={download}>{t('account.recovery.download')}</Button>
        <Button variant="primary" onClick={onDone}>
          {t('account.recovery.done')}
        </Button>
      </div>
    </section>
  );
}
