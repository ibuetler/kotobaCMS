import { useId, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { t } from '@kotoba/shared';
import { ApiError, api } from '../api';
import { Button, Notice, errorText, formatDate } from '../ui';
import { useLoad } from './AdminConsole';

/** Starter templates (TPL): texts in a form, files and pages in the site editor. */

export interface AdminTemplate {
  id: string;
  name: string;
  description: string;
  defaultDescription: string;
  prompt: string;
  previewSvg: string;
  pages: string[];
  order: number;
  hidden: boolean;
  builtin: boolean;
  changed: boolean;
  draftSiteId: string | null;
  sites: number;
  updatedAt: string | null;
}

const thumb = (id: string, v: string | null) =>
  `/api/profiles/${encodeURIComponent(id)}/preview.svg${v ? `?v=${encodeURIComponent(v)}` : ''}`;

const templateError = (err: unknown) =>
  err instanceof ApiError && err.code.startsWith('template_')
    ? t(`apiError.${err.code}` as Parameters<typeof t>[0])
    : errorText(err);

function Badges({ tpl }: { tpl: AdminTemplate }) {
  return (
    <span className="template-badges">
      <span className="badge">
        {t(tpl.builtin ? 'admin.templates.builtin' : 'admin.templates.custom')}
      </span>
      {tpl.builtin && tpl.changed && (
        <span className="badge warn">{t('admin.templates.changed')}</span>
      )}
      {tpl.hidden && <span className="badge">{t('admin.templates.hidden')}</span>}
      {tpl.draftSiteId && <span className="badge ok">{t('admin.templates.draftOpen')}</span>}
    </span>
  );
}

export function AdminTemplates() {
  const [params, setParams] = useSearchParams();
  const selected = params.get('template');
  const [version, setVersion] = useState(0);
  const { data, error } = useLoad<{ templates: AdminTemplate[] }>('/api/admin/templates', version);
  const reload = () => setVersion((v) => v + 1);
  const open = (id: string | null) =>
    setParams(id ? { tab: 'templates', template: id } : { tab: 'templates' });

  if (error) return <Notice kind="error">{error}</Notice>;
  if (!data) return <p className="muted">{t('common.loading')}</p>;
  const tpl = selected ? data.templates.find((x) => x.id === selected) : undefined;
  if (selected && tpl) {
    return (
      <TemplateDetail
        key={tpl.id}
        tpl={tpl}
        onBack={() => open(null)}
        onChanged={reload}
        onOpen={open}
      />
    );
  }

  return (
    <>
      <p className="muted">{t('admin.templates.intro')}</p>
      <ul className="template-grid">
        {data.templates.map((x) => (
          <li key={x.id}>
            <button type="button" className="card template-card" onClick={() => open(x.id)}>
              <img src={thumb(x.id, x.updatedAt)} alt="" width="320" height="200" />
              <span className="template-card-body">
                <strong>{x.name}</strong>
                <Badges tpl={x} />
                <span className="muted small">{x.description}</span>
                <span className="muted small">
                  {t('admin.templates.usage', { sites: String(x.sites) })}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function TemplateDetail({
  tpl,
  onBack,
  onChanged,
  onOpen,
}: {
  tpl: AdminTemplate;
  onBack: () => void;
  onChanged: () => void;
  onOpen: (id: string) => void;
}) {
  const navigate = useNavigate();
  const [form, setForm] = useState({
    name: tpl.name,
    description: tpl.description,
    defaultDescription: tpl.defaultDescription,
    prompt: tpl.prompt,
    previewSvg: tpl.previewSvg,
    order: String(tpl.order),
    visible: !tpl.hidden,
  });
  const [copyName, setCopyName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const ids = {
    name: useId(),
    description: useId(),
    defaultDescription: useId(),
    prompt: useId(),
    svg: useId(),
    order: useId(),
    visible: useId(),
    copy: useId(),
  };
  const base = `/api/admin/templates/${encodeURIComponent(tpl.id)}`;
  const set = (k: keyof typeof form) => (v: string | boolean) => setForm({ ...form, [k]: v });

  async function act(name: string, run: () => Promise<void>, success?: string) {
    setBusy(name);
    setMessage(null);
    try {
      await run();
      if (success) setMessage({ kind: 'success', text: success });
    } catch (err) {
      setMessage({ kind: 'error', text: templateError(err) });
    } finally {
      setBusy(null);
    }
  }

  const save = (e: FormEvent) => {
    e.preventDefault();
    void act(
      'meta',
      async () => {
        await api(
          base,
          {
            name: form.name,
            description: form.description,
            defaultDescription: form.defaultDescription,
            prompt: form.prompt,
            previewSvg: form.previewSvg,
            order: Number(form.order),
            hidden: !form.visible,
          },
          'PUT',
        );
        onChanged();
      },
      t('admin.templates.saved'),
    );
  };

  const edit = () =>
    act('edit', async () => {
      const { siteId } = await api<{ siteId: string }>(`${base}/draft`, {});
      navigate(`/sites/${siteId}`);
    });

  return (
    <div className="template-detail">
      <p>
        <button type="button" className="btn link" onClick={onBack}>
          ← {t('admin.templates.back')}
        </button>
      </p>
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      <div className="template-head card">
        <img src={thumb(tpl.id, tpl.updatedAt)} alt="" width="320" height="200" />
        <div>
          <h2>{tpl.name}</h2>
          <Badges tpl={tpl} />
          <p className="muted small">
            {t('admin.templates.usage', { sites: String(tpl.sites) })}
            {tpl.updatedAt &&
              ` · ${t('admin.templates.updated', { at: formatDate(tpl.updatedAt) })}`}
          </p>
          <p className="muted small">
            {t('admin.templates.pages')}: {tpl.pages.join(', ') || '—'}
          </p>
          <div className="actions">
            <Button variant="primary" busy={busy === 'edit'} onClick={() => void edit()}>
              {t(tpl.draftSiteId ? 'admin.templates.continue' : 'admin.templates.edit')}
            </Button>
            {tpl.draftSiteId && (
              <>
                <Button
                  busy={busy === 'save'}
                  onClick={() =>
                    void act(
                      'save',
                      async () => {
                        await api(`${base}/save`, {});
                        onChanged();
                      },
                      t('admin.templates.draftSaved'),
                    )
                  }
                >
                  {t('admin.templates.saveDraft')}
                </Button>
                <Button
                  busy={busy === 'discard'}
                  onClick={() => {
                    if (!window.confirm(t('admin.templates.discardConfirm'))) return;
                    void act('discard', async () => {
                      await api(`${base}/discard`, {});
                      onChanged();
                    });
                  }}
                >
                  {t('admin.templates.discard')}
                </Button>
              </>
            )}
          </div>
          <p className="muted small">{t('admin.templates.editHint')}</p>
        </div>
      </div>

      <form className="admin-settings" onSubmit={save}>
        <h2>{t('admin.templates.details')}</h2>
        <div className="field">
          <label htmlFor={ids.name}>{t('admin.templates.name')}</label>
          <input
            id={ids.name}
            required
            maxLength={60}
            value={form.name}
            onChange={(e) => set('name')(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.description}>{t('admin.templates.description')}</label>
          <input
            id={ids.description}
            maxLength={300}
            value={form.description}
            onChange={(e) => set('description')(e.target.value)}
          />
          <small className="hint">{t('admin.templates.descriptionHint')}</small>
        </div>
        <div className="field">
          <label htmlFor={ids.defaultDescription}>{t('admin.templates.defaultDescription')}</label>
          <input
            id={ids.defaultDescription}
            maxLength={300}
            value={form.defaultDescription}
            onChange={(e) => set('defaultDescription')(e.target.value)}
          />
          <small className="hint">{t('admin.templates.defaultDescriptionHint')}</small>
        </div>
        <div className="field">
          <label htmlFor={ids.prompt}>{t('admin.templates.prompt')}</label>
          <textarea
            id={ids.prompt}
            rows={10}
            maxLength={8000}
            value={form.prompt}
            onChange={(e) => set('prompt')(e.target.value)}
          />
          <small className="hint">{t('admin.templates.promptHint')}</small>
        </div>
        <div className="field inline">
          <label htmlFor={ids.order}>{t('admin.templates.order')}</label>
          <input
            id={ids.order}
            inputMode="numeric"
            pattern="[0-9]+"
            value={form.order}
            onChange={(e) => set('order')(e.target.value)}
          />
        </div>
        <label className="switch" htmlFor={ids.visible}>
          <input
            id={ids.visible}
            type="checkbox"
            role="switch"
            checked={form.visible}
            onChange={(e) => set('visible')(e.target.checked)}
          />
          <span>{t('admin.templates.visible')}</span>
        </label>
        <details>
          <summary>{t('admin.templates.svg')}</summary>
          <div className="field">
            <label htmlFor={ids.svg} className="visually-hidden">
              {t('admin.templates.svg')}
            </label>
            <textarea
              id={ids.svg}
              className="code"
              rows={12}
              spellCheck={false}
              value={form.previewSvg}
              onChange={(e) => set('previewSvg')(e.target.value)}
            />
            <small className="hint">{t('admin.templates.svgHint')}</small>
          </div>
        </details>
        <div className="actions">
          <Button type="submit" variant="primary" busy={busy === 'meta'}>
            {t('admin.templates.saveDetails')}
          </Button>
        </div>
      </form>

      <section className="card">
        <h2>{t('admin.templates.more')}</h2>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act('copy', async () => {
              const { id } = await api<{ id: string }>(`${base}/duplicate`, { name: copyName });
              setCopyName('');
              onChanged();
              onOpen(id);
            });
          }}
        >
          <label htmlFor={ids.copy}>{t('admin.templates.duplicate')}</label>
          <input
            id={ids.copy}
            required
            maxLength={60}
            placeholder={t('admin.templates.duplicateName')}
            value={copyName}
            onChange={(e) => setCopyName(e.target.value)}
          />
          <Button type="submit" busy={busy === 'copy'}>
            {t('admin.templates.duplicateButton')}
          </Button>
        </form>
        <p className="muted small">{t('admin.templates.duplicateHint')}</p>
        {tpl.builtin && tpl.changed && (
          <p>
            <Button
              variant="danger"
              busy={busy === 'reset'}
              onClick={() => {
                if (!window.confirm(t('admin.templates.resetConfirm'))) return;
                void act(
                  'reset',
                  async () => {
                    await api(`${base}/reset`, {});
                    onChanged();
                  },
                  t('admin.templates.resetDone'),
                );
              }}
            >
              {t('admin.templates.reset')}
            </Button>
          </p>
        )}
        {!tpl.builtin && (
          <p>
            <Button
              variant="danger"
              disabled={tpl.sites > 0}
              busy={busy === 'delete'}
              onClick={() => {
                if (!window.confirm(t('admin.templates.deleteConfirm', { name: tpl.name }))) return;
                void act('delete', async () => {
                  await api(base, undefined, 'DELETE');
                  onBack();
                  onChanged();
                });
              }}
            >
              {t('admin.templates.delete')}
            </Button>{' '}
            {tpl.sites > 0 && <small className="muted">{t('admin.templates.deleteInUse')}</small>}
          </p>
        )}
      </section>
      <p className="muted small">
        <Link to="/sites/new">{t('admin.templates.tryWizard')}</Link>
      </p>
    </div>
  );
}
