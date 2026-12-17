import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { t } from '@kotoba/shared';
import { api } from '../api';
import { useSession } from '../session';
import { Button, Notice, errorText, formatDate } from '../ui';
import { AuthLayout } from './AuthLayout';

interface Invitation {
  siteName: string;
  role: 'owner' | 'editor';
  email: string;
  invitedBy: string | null;
  expiresAt: string;
}

/**
 * The link from an invitation email (REQUIREMENT.md MEM-1). Signed out, it explains
 * the invitation and sends the person to log in or register with the invited address.
 */
export function Invite() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const { user, loading, logout } = useSession();
  const navigate = useNavigate();
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (loading) return;
    api<{ invitation: Invitation }>('/api/invitations/info', { token })
      .then((r) => setInvitation(r.invitation))
      .catch((err: unknown) => setError(errorText(err)));
  }, [token, loading]);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const { siteId } = await api<{ siteId: string }>('/api/invitations/accept', { token });
      navigate(`/sites/${siteId}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  const here = encodeURIComponent(`/invite?token=${token}`);
  return (
    <AuthLayout title={t('invite.title')}>
      {error && <Notice kind="error">{error}</Notice>}
      {!invitation && !error && <p className="muted">{t('common.loading')}</p>}
      {invitation && (
        <div className="stack">
          <p>
            {t(invitation.role === 'owner' ? 'invite.textOwner' : 'invite.textEditor', {
              by: invitation.invitedBy ?? '—',
              site: invitation.siteName,
            })}
          </p>
          <p className="muted small">
            {t('invite.forEmail', {
              email: invitation.email,
              date: formatDate(invitation.expiresAt),
            })}
          </p>
          {user && user.email.toLowerCase() !== invitation.email ? (
            // Signed in with another account: accepting cannot work, so say why once
            // and offer to switch accounts instead of a button that only fails.
            <>
              <Notice>
                {t('invite.otherAccount', { username: user.username, email: user.email })}
              </Notice>
              <div className="row">
                <Button
                  variant="primary"
                  busy={busy}
                  onClick={() => {
                    setBusy(true);
                    void logout().finally(() => setBusy(false));
                  }}
                >
                  {t('invite.switchAccount')}
                </Button>
              </div>
            </>
          ) : user ? (
            <Button variant="primary" busy={busy} onClick={() => void accept()}>
              {t('invite.accept')}
            </Button>
          ) : (
            <>
              <p>{t('invite.signIn')}</p>
              <div className="row">
                <Link className="btn primary" to={`/login?next=${here}`}>
                  {t('auth.login.submit')}
                </Link>
                <Link className="btn" to={`/register?next=${here}`}>
                  {t('invite.register')}
                </Link>
              </div>
            </>
          )}
        </div>
      )}
    </AuthLayout>
  );
}
