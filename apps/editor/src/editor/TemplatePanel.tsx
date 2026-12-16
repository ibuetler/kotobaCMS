import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { t } from '@kotoba/shared';
import { ApiError, api } from '../api';
import { Button, Notice, errorText } from '../ui';

const templateError = (err: unknown) =>
  err instanceof ApiError && err.code.startsWith('template_')
    ? t(`apiError.${err.code}` as Parameters<typeof t>[0])
    : errorText(err);

/**
 * The editor's side panel for a template draft (TPL): new sites keep starting from
 * the saved template until the draft is saved here.
 */
export function TemplatePanel({ template }: { template: { id: string; name: string } }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState<'save' | 'discard' | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const base = `/api/admin/templates/${encodeURIComponent(template.id)}`;
  const back = `/admin?tab=templates&template=${encodeURIComponent(template.id)}`;

  async function save() {
    setBusy('save');
    setMessage(null);
    try {
      await api(`${base}/save`, {});
      setMessage({ kind: 'success', text: t('admin.templates.draftSaved') });
    } catch (err) {
      setMessage({ kind: 'error', text: templateError(err) });
    } finally {
      setBusy(null);
    }
  }

  async function discard() {
    if (!window.confirm(t('admin.templates.discardConfirm'))) return;
    setBusy('discard');
    setMessage(null);
    try {
      await api(`${base}/discard`, {});
      navigate(back);
    } catch (err) {
      setMessage({ kind: 'error', text: templateError(err) });
      setBusy(null);
    }
  }

  return (
    <div className="template-panel">
      <h2>{t('editor.template.title', { name: template.name })}</h2>
      <p className="muted">{t('editor.template.intro')}</p>
      <ul className="muted small">
        <li>{t('editor.template.placeholders')}</li>
        <li>{t('editor.template.theme')}</li>
        <li>{t('editor.template.media')}</li>
      </ul>
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      <div className="actions">
        <Button variant="primary" busy={busy === 'save'} onClick={() => void save()}>
          {t('admin.templates.saveDraft')}
        </Button>
        <Button busy={busy === 'discard'} onClick={() => void discard()}>
          {t('admin.templates.discard')}
        </Button>
      </div>
      <p>
        <Link to={back}>{t('editor.template.back')}</Link>
      </p>
    </div>
  );
}
