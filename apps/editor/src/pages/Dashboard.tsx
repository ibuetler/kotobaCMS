import { useState } from 'react';
import { t } from '@kotoba/shared';
import { api } from '../api';
import { useSession } from '../session';
import { Button, Notice, errorText } from '../ui';

export function Dashboard() {
  const { user } = useSession();
  const [resent, setResent] = useState<string | null>(null);
  if (!user) return null;
  return (
    <div className="page">
      <h1>{t('dashboard.title')}</h1>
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
      <p className="muted">{t('dashboard.empty')}</p>
    </div>
  );
}
