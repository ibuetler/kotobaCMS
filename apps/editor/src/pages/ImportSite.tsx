import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { ApiError, api, postForm, type Catalog, type LabelCheck, type SiteDetail } from '../api';
import { Button, Field, Notice, errorText } from '../ui';

/**
 * Import a backup as a new site (REQUIREMENT.md EXP-2): the file, a new address and
 * optionally a new name. The server checks everything in the file (EXP-3).
 */
export function ImportSite() {
  const navigate = useNavigate();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState('');
  const [name, setName] = useState('');
  const [check, setCheck] = useState<{ label: string; result: LabelCheck } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const fileId = useId();

  useEffect(() => {
    api<Catalog>('/api/catalog')
      .then(setCatalog)
      .catch((err: unknown) => setError(errorText(err)));
  }, []);
  useEffect(() => {
    if (!label) return;
    const timer = window.setTimeout(() => {
      api<LabelCheck>(`/api/sites/label-check?label=${encodeURIComponent(label)}`)
        .then((result) => setCheck({ label, result }))
        .catch(() => {});
    }, 300);
    return () => window.clearTimeout(timer);
  }, [label]);

  const status = check?.label === label ? check.result : null;
  const labelError =
    (fieldError?.field === 'label' ? fieldError.text : undefined) ??
    (status && !status.available ? t(`wizard.address.${status.reason}` as MessageKey) : undefined);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file || !label) return;
    setBusy(true);
    setError(null);
    setFieldError(null);
    const form = new FormData();
    form.append('label', label);
    if (name.trim()) form.append('name', name.trim());
    form.append('file', file, file.name);
    try {
      const { site } = await postForm<{ site: SiteDetail }>('/api/sites/import', form);
      navigate(`/sites/${site.id}`);
    } catch (err) {
      setBusy(false);
      const text = errorText(err);
      const detail = err instanceof ApiError ? err.data.detail : undefined;
      if (err instanceof ApiError && (err.field === 'label' || err.field === 'name'))
        setFieldError({ field: err.field, text });
      else setError(typeof detail === 'string' ? `${text} (${detail})` : text);
    }
  }

  return (
    <div className="page wizard">
      <form className="stack import-form" onSubmit={(e) => void submit(e)} noValidate>
        <h1>{t('import.title')}</h1>
        <p className="muted">{t('import.explain')}</p>
        <div className="field">
          <label htmlFor={fileId}>{t('import.file')}</label>
          <input
            id={fileId}
            className="file-input"
            type="file"
            accept=".gz,.tgz,.kotoba,application/gzip"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </div>
        <div className="field">
          <label htmlFor="import-label">{t('wizard.address.label')}</label>
          <div className="host-input">
            <input
              id="import-label"
              value={label}
              onChange={(e) => setLabel(e.target.value.toLowerCase().trim())}
              autoComplete="off"
              spellCheck={false}
              maxLength={32}
              aria-invalid={labelError ? true : undefined}
              aria-describedby="import-label-desc"
            />
            {catalog && <span className="muted">.{catalog.baseDomain}</span>}
          </div>
          <small
            id="import-label-desc"
            className={labelError ? 'error' : 'hint'}
            aria-live="polite"
          >
            {labelError ??
              (status?.available && catalog
                ? t('wizard.address.available', { host: `${label}.${catalog.baseDomain}` })
                : t('wizard.address.hint'))}
          </small>
        </div>
        <Field
          label={t('import.name')}
          value={name}
          onChange={setName}
          hint={t('import.nameHint')}
          error={fieldError?.field === 'name' ? fieldError.text : undefined}
          autoComplete="off"
        />
        <Notice>{t('import.review')}</Notice>
        {error && <Notice kind="error">{error}</Notice>}
        <div className="row">
          <Button type="submit" variant="primary" busy={busy} disabled={!file || !label}>
            {t('import.submit')}
          </Button>
          <Link className="btn" to="/">
            {t('wizard.cancel')}
          </Link>
        </div>
      </form>
    </div>
  );
}
