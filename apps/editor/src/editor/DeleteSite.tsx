import { useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { t } from '@kotoba/shared';
import { api, type SiteDetail } from '../api';
import { Button, Notice, errorText } from '../ui';

/**
 * Deleting a site (REQUIREMENT.md DEL-1): the owner types the site's address to
 * confirm; the site goes offline at once and can be restored for 30 days.
 */
export function DeleteSite({ site }: { site: SiteDetail }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const expected = site.hostname ?? site.name;
  const matches = typed.trim().toLowerCase() === expected.toLowerCase();

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/sites/${encodeURIComponent(site.id)}`, { confirm: typed }, 'DELETE');
      navigate('/', { state: { deletedSite: site.name } });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <section className="card delete-site">
      <h3>{t('site.delete.title')}</h3>
      <p className="hint">{t('site.delete.explain')}</p>
      {!open ? (
        <Button variant="danger" onClick={() => setOpen(true)}>
          {t('site.delete.button')}
        </Button>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (matches) void remove();
          }}
        >
          <div className="field">
            <label htmlFor={inputId}>{t('site.delete.confirmLabel', { address: expected })}</label>
            <input
              id={inputId}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoFocus
            />
          </div>
          {error && <Notice kind="error">{error}</Notice>}
          <div className="row">
            <Button type="submit" variant="danger" busy={busy} disabled={!matches}>
              {t('site.delete.confirm')}
            </Button>
            <Button
              onClick={() => {
                setOpen(false);
                setTyped('');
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
