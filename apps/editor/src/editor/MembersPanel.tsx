import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { t } from '@kotoba/shared';
import { api } from '../api';
import { Button, Field, Notice, errorText, formatDate } from '../ui';

type Role = 'owner' | 'editor';
interface Member {
  userId: string;
  username: string;
  email: string | null;
  role: Role;
  since: string;
  you: boolean;
}
interface Invitation {
  id: string;
  email: string;
  role: Role;
  invitedBy: string | null;
  expiresAt: string;
}
interface Data {
  members: Member[];
  invitations: Invitation[];
  canManage: boolean;
}

/**
 * Who works on the site (REQUIREMENT.md MEM-1..3): owners invite people by email,
 * change roles and remove members; anyone can leave. A site keeps at least one owner.
 */
export function MembersPanel({ siteId, active }: { siteId: string; active: boolean }) {
  const navigate = useNavigate();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [busy, setBusy] = useState(false);
  const roleId = useId();
  const base = `/api/sites/${encodeURIComponent(siteId)}`;

  const load = useCallback(() => {
    api<Data>(`${base}/members`)
      .then(setData)
      .catch((err: unknown) => setError(errorText(err)));
  }, [base]);
  useEffect(() => {
    if (active) load();
  }, [active, load]);

  async function run(fn: () => Promise<unknown>, success?: string) {
    setError(null);
    setNote(null);
    try {
      await fn();
      if (success) setNote(success);
      load();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  }

  async function invite(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const ok = await run(
      () => api(`${base}/invitations`, { email, role }),
      t('members.invited', { email: email.trim() }),
    );
    setBusy(false);
    if (ok) setEmail('');
  }

  async function leave(m: Member) {
    if (!window.confirm(t('members.leaveConfirm'))) return;
    setError(null);
    try {
      await api(`${base}/members/${m.userId}`, undefined, 'DELETE');
      navigate('/');
    } catch (err) {
      setError(errorText(err));
    }
  }

  if (!data)
    return (
      <div className="members-panel">
        {error ? (
          <Notice kind="error">{error}</Notice>
        ) : (
          <p className="muted">{t('common.loading')}</p>
        )}
      </div>
    );
  return (
    <div className="members-panel">
      <h2>{t('members.title')}</h2>
      {error && <Notice kind="error">{error}</Notice>}
      {note && <Notice kind="success">{note}</Notice>}
      <ul className="list members-list">
        {data.members.map((m) => (
          <li key={m.userId}>
            <div>
              <strong>{m.username}</strong>
              {m.you && <span className="muted"> ({t('members.you')})</span>}
              <br />
              <small className="muted">
                {m.email ? `${m.email} · ` : ''}
                {t('members.since', { date: formatDate(m.since) })}
              </small>
            </div>
            <div className="row">
              {data.canManage && !m.you ? (
                <select
                  aria-label={t('members.roleOf', { name: m.username })}
                  value={m.role}
                  onChange={(e) =>
                    void run(() =>
                      api(`${base}/members/${m.userId}`, { role: e.target.value }, 'PATCH'),
                    )
                  }
                >
                  <option value="owner">{t('members.role.owner')}</option>
                  <option value="editor">{t('members.role.editor')}</option>
                </select>
              ) : (
                <span className="badge">{t(`members.role.${m.role}`)}</span>
              )}
              {m.you ? (
                <button type="button" className="btn small" onClick={() => void leave(m)}>
                  {t('members.leave')}
                </button>
              ) : (
                data.canManage && (
                  <button
                    type="button"
                    className="btn small danger"
                    onClick={() => {
                      if (window.confirm(t('members.removeConfirm', { name: m.username })))
                        void run(() => api(`${base}/members/${m.userId}`, undefined, 'DELETE'));
                    }}
                  >
                    {t('members.remove')}
                  </button>
                )
              )}
            </div>
          </li>
        ))}
      </ul>

      {data.canManage && (
        <>
          {data.invitations.length > 0 && (
            <>
              <h3>{t('members.pending')}</h3>
              <ul className="list members-list">
                {data.invitations.map((i) => (
                  <li key={i.id}>
                    <div>
                      <strong>{i.email}</strong>
                      <br />
                      <small className="muted">
                        {t(`members.role.${i.role}`)} ·{' '}
                        {t('members.expires', { date: formatDate(i.expiresAt) })}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() =>
                        void run(() => api(`${base}/invitations/${i.id}`, undefined, 'DELETE'))
                      }
                    >
                      {t('members.revoke')}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <form className="stack members-invite" onSubmit={(e) => void invite(e)}>
            <h3>{t('members.invite')}</h3>
            <Field
              label={t('auth.email')}
              type="email"
              value={email}
              onChange={setEmail}
              autoComplete="off"
              required
            />
            <div className="field">
              <label htmlFor={roleId}>{t('members.role')}</label>
              <select id={roleId} value={role} onChange={(e) => setRole(e.target.value as Role)}>
                <option value="editor">{t('members.role.editor')}</option>
                <option value="owner">{t('members.role.owner')}</option>
              </select>
              <small className="hint">{t(`members.roleHint.${role}`)}</small>
            </div>
            <Button type="submit" variant="primary" busy={busy} disabled={!email.trim()}>
              {t('members.send')}
            </Button>
          </form>
        </>
      )}
    </div>
  );
}
