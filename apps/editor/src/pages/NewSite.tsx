import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { derivePalette, t, type MessageKey, type Palette } from '@kotoba/shared';
import { ApiError, api, type Catalog, type LabelCheck, type SiteDetail } from '../api';
import { useSession } from '../session';
import { Button, Field, Notice, errorText } from '../ui';
import { suggestLabel } from '../siteUtils';

const STEPS = ['name', 'address', 'profile', 'colors', 'details', 'summary'] as const;
type Step = (typeof STEPS)[number];

const FIELD_STEP: Record<string, Step> = {
  name: 'name',
  label: 'address',
  profile: 'profile',
  palette: 'colors',
  description: 'details',
  contentLanguage: 'details',
};

const LANGUAGES: [string, string][] = [
  ['en', 'English'],
  ['de', 'Deutsch'],
  ['fr', 'Français'],
  ['it', 'Italiano'],
  ['es', 'Español'],
  ['pt', 'Português'],
  ['nl', 'Nederlands'],
  ['pl', 'Polski'],
  ['sv', 'Svenska'],
  ['ja', '日本語'],
];

function defaultLanguage(): string {
  const lang = (navigator.language || 'en').slice(0, 2).toLowerCase();
  return LANGUAGES.some(([code]) => code === lang) ? lang : 'en';
}

type ColorChoice = { presetId: string } | { primary: string };

/** Site creation wizard (REQUIREMENT.md WIZ-1). */
export function NewSite() {
  const { user } = useSession();
  const navigate = useNavigate();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('name');
  const [name, setName] = useState('');
  const [labelInput, setLabelInput] = useState<string | null>(null);
  const [profile, setProfile] = useState('');
  const [color, setColor] = useState<ColorChoice>({ presetId: '' });
  const [customPrimary, setCustomPrimary] = useState('#2563eb');
  const [dark, setDark] = useState(false);
  const [description, setDescription] = useState('');
  const [language, setLanguage] = useState(defaultLanguage);
  const [check, setCheck] = useState<{ label: string; result: LabelCheck } | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const descId = useId();
  const langId = useId();

  useEffect(() => {
    let active = true;
    api<Catalog>('/api/catalog')
      .then((c) => {
        if (!active) return;
        setCatalog(c);
        setProfile((p) => p || c.profiles[0]!.id);
        setColor((cur) =>
          'presetId' in cur && !cur.presetId ? { presetId: c.presets[0]!.id } : cur,
        );
      })
      .catch((err: unknown) => active && setLoadError(errorText(err)));
    return () => {
      active = false;
    };
  }, []);

  const label = labelInput ?? suggestLabel(name);

  // Live availability check, debounced; results are keyed by label so stale ones are ignored.
  useEffect(() => {
    if (!label) return;
    let active = true;
    const timer = setTimeout(() => {
      api<LabelCheck>(`/api/sites/label-check?label=${encodeURIComponent(label)}`)
        .then((result) => active && setCheck({ label, result }))
        .catch(() => {});
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [label]);

  const labelStatus = !label ? null : check?.label === label ? check.result : 'checking';

  const palette: Palette | null = useMemo(() => {
    if (!catalog) return null;
    if ('primary' in color) return { presetId: null, ...derivePalette(color.primary) };
    return catalog.presets.find((p) => p.id === color.presetId) ?? null;
  }, [catalog, color]);

  const thumbQuery =
    (dark ? 'dark=1&' : '') +
    ('primary' in color
      ? `primary=${encodeURIComponent(color.primary)}`
      : `preset=${encodeURIComponent(color.presetId)}`);

  if (!user) return null;
  if (!user.emailVerified) {
    return (
      <div className="page">
        <h1>{t('wizard.title')}</h1>
        <Notice>{t('wizard.verifyFirst')}</Notice>
        <Link to="/">{t('editor.back')}</Link>
      </div>
    );
  }
  if (loadError)
    return (
      <div className="page">
        <Notice kind="error">{loadError}</Notice>
      </div>
    );
  if (!catalog || !palette) return <p className="page">{t('common.loading')}</p>;

  const index = STEPS.indexOf(step);
  const selectedProfile = catalog.profiles.find((p) => p.id === profile);
  const presetName =
    'presetId' in color
      ? catalog.presets.find((p) => p.id === color.presetId)?.name
      : t('wizard.colors.custom');
  const errFor = (field: string) => (fieldError?.field === field ? fieldError.text : undefined);

  const canNext =
    (step === 'name' && name.trim().length > 0 && name.trim().length <= catalog.limits.name) ||
    (step === 'address' &&
      labelStatus !== null &&
      labelStatus !== 'checking' &&
      labelStatus.available) ||
    (step === 'profile' && !!selectedProfile) ||
    step === 'colors' ||
    (step === 'details' && description.length <= catalog.limits.description);

  const go = (to: number) => {
    setFieldError(null);
    setError(null);
    setStep(STEPS[Math.max(0, Math.min(STEPS.length - 1, to))]!);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (step !== 'summary') {
      if (canNext) go(index + 1);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { site } = await api<{ site: SiteDetail }>('/api/sites', {
        name: name.trim(),
        label,
        profile,
        palette: color,
        description: description.trim() || undefined,
        contentLanguage: language,
      });
      navigate(`/sites/${site.id}`);
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.field && FIELD_STEP[err.field]) {
        setFieldError({ field: err.field, text: err.text });
        setStep(FIELD_STEP[err.field]!);
      } else {
        setError(errorText(err));
      }
    }
  }

  const labelHint = (() => {
    if (!label || labelStatus === null) return t('wizard.address.hint');
    if (labelStatus === 'checking') return t('wizard.address.checking');
    if (labelStatus.available)
      return t('wizard.address.available', { host: `${label}.${catalog.baseDomain}` });
    return undefined;
  })();
  const labelError =
    errFor('label') ??
    (labelStatus && labelStatus !== 'checking' && !labelStatus.available
      ? t(`wizard.address.${labelStatus.reason}` as MessageKey)
      : undefined);

  return (
    <div className="page wizard">
      <p className="muted small">{t('wizard.step', { n: index + 1, total: STEPS.length })}</p>
      <ol className="steps" aria-hidden="true">
        {STEPS.map((s, i) => (
          <li key={s} className={i < index ? 'done' : i === index ? 'current' : ''} />
        ))}
      </ol>
      <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
        {step === 'name' && (
          <>
            <h1>{t('wizard.name.title')}</h1>
            <Field
              label={t('wizard.name.label')}
              value={name}
              onChange={setName}
              hint={t('wizard.name.hint')}
              error={errFor('name')}
              autoFocus
              autoComplete="off"
            />
          </>
        )}

        {step === 'address' && (
          <>
            <h1>{t('wizard.address.title')}</h1>
            <div className="field">
              <label htmlFor="site-label">{t('wizard.address.label')}</label>
              <div className="host-input">
                <input
                  id="site-label"
                  value={label}
                  onChange={(e) => setLabelInput(e.target.value.toLowerCase())}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={32}
                  aria-invalid={labelError ? true : undefined}
                  aria-describedby="site-label-desc"
                />
                <span className="muted">.{catalog.baseDomain}</span>
              </div>
              <small
                id="site-label-desc"
                className={labelError ? 'error' : 'hint'}
                aria-live="polite"
              >
                {labelError ?? labelHint}
              </small>
            </div>
          </>
        )}

        {step === 'profile' && (
          <>
            <h1>{t('wizard.profile.title')}</h1>
            <p className="muted">{t('wizard.profile.hint')}</p>
            {errFor('profile') && <Notice kind="error">{errFor('profile')}</Notice>}
            <div className="choice-grid" role="radiogroup" aria-label={t('wizard.profile.title')}>
              {catalog.profiles.map((p) => (
                <label key={p.id} className={`choice ${profile === p.id ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="profile"
                    value={p.id}
                    checked={profile === p.id}
                    onChange={() => setProfile(p.id)}
                  />
                  <img src={`/api/profiles/${p.id}/preview.svg?${thumbQuery}`} alt="" />
                  <strong>{p.name}</strong>
                  <small className="muted">{p.description}</small>
                </label>
              ))}
            </div>
          </>
        )}

        {step === 'colors' && (
          <>
            <h1>{t('wizard.colors.title')}</h1>
            <p className="muted">{t('wizard.colors.hint')}</p>
            {errFor('palette') && <Notice kind="error">{errFor('palette')}</Notice>}
            <div className="colors-layout">
              <div className="swatches" role="radiogroup" aria-label={t('wizard.colors.title')}>
                {catalog.presets.map((p) => (
                  <label
                    key={p.id}
                    className={`swatch ${'presetId' in color && color.presetId === p.id ? 'selected' : ''}`}
                  >
                    <input
                      type="radio"
                      name="palette"
                      checked={'presetId' in color && color.presetId === p.id}
                      onChange={() => setColor({ presetId: p.id })}
                    />
                    <Chips palette={p} dark={dark} />
                    <span>{p.name}</span>
                  </label>
                ))}
                <label className={`swatch ${'primary' in color ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="palette"
                    checked={'primary' in color}
                    onChange={() => setColor({ primary: customPrimary })}
                  />
                  {'primary' in color ? (
                    <Chips palette={palette} dark={dark} />
                  ) : (
                    <span className="chips rainbow" />
                  )}
                  <span>{t('wizard.colors.custom')}</span>
                </label>
                {'primary' in color && (
                  <div className="field custom-color">
                    <label htmlFor="custom-primary">{t('wizard.colors.customLabel')}</label>
                    <input
                      id="custom-primary"
                      type="color"
                      value={customPrimary}
                      onChange={(e) => {
                        setCustomPrimary(e.target.value);
                        setColor({ primary: e.target.value });
                      }}
                    />
                  </div>
                )}
                <label className="check">
                  <input
                    type="checkbox"
                    checked={dark}
                    onChange={(e) => setDark(e.target.checked)}
                  />
                  {t('wizard.colors.dark')}
                </label>
              </div>
              <img
                className="colors-preview"
                src={`/api/profiles/${profile}/preview.svg?${thumbQuery}`}
                alt={selectedProfile?.name ?? ''}
              />
            </div>
          </>
        )}

        {step === 'details' && (
          <>
            <h1>{t('wizard.details.title')}</h1>
            <div className="field">
              <label htmlFor={descId}>{t('wizard.details.description')}</label>
              <textarea
                id={descId}
                rows={3}
                maxLength={catalog.limits.description}
                value={description}
                placeholder={selectedProfile?.defaultDescription}
                onChange={(e) => setDescription(e.target.value)}
                aria-describedby={`${descId}-hint`}
                aria-invalid={errFor('description') ? true : undefined}
              />
              <small id={`${descId}-hint`} className={errFor('description') ? 'error' : 'hint'}>
                {errFor('description') ?? t('wizard.details.descriptionHint')}
              </small>
            </div>
            <div className="field">
              <label htmlFor={langId}>{t('wizard.details.language')}</label>
              <select id={langId} value={language} onChange={(e) => setLanguage(e.target.value)}>
                {LANGUAGES.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        {step === 'summary' && (
          <>
            <h1>{t('wizard.summary.title')}</h1>
            <dl className="facts">
              <dt>{t('wizard.summary.name')}</dt>
              <dd>{name.trim()}</dd>
              <dt>{t('wizard.summary.address')}</dt>
              <dd>
                {label}.{catalog.baseDomain}
              </dd>
              <dt>{t('wizard.summary.profile')}</dt>
              <dd>{selectedProfile?.name}</dd>
              <dt>{t('wizard.summary.colors')}</dt>
              <dd className="row">
                <Chips palette={palette} dark={false} /> {presetName}
              </dd>
              <dt>{t('wizard.summary.language')}</dt>
              <dd>{LANGUAGES.find(([c]) => c === language)?.[1]}</dd>
              <dt>{t('wizard.summary.description')}</dt>
              <dd>
                {description.trim() || (
                  <span className="muted">{selectedProfile?.defaultDescription}</span>
                )}
              </dd>
            </dl>
            <p className="muted">{t('wizard.summary.note')}</p>
          </>
        )}

        {error && <Notice kind="error">{error}</Notice>}

        <div className="row wizard-actions">
          {index > 0 ? (
            <Button onClick={() => go(index - 1)} disabled={busy}>
              {t('wizard.back')}
            </Button>
          ) : (
            <Link to="/">{t('wizard.cancel')}</Link>
          )}
          <Button
            type="submit"
            variant="primary"
            disabled={step !== 'summary' && !canNext}
            busy={busy}
          >
            {step === 'summary'
              ? busy
                ? t('wizard.creating')
                : t('wizard.create')
              : t('wizard.next')}
          </Button>
        </div>
      </form>
    </div>
  );
}

function Chips({ palette, dark }: { palette: Palette; dark: boolean }) {
  const v = dark ? palette.dark : palette.light;
  return (
    <span className="chips" aria-hidden="true">
      <span style={{ background: v.bg, borderColor: v.border }} />
      <span style={{ background: v.primary }} />
      <span style={{ background: v.accent }} />
      <span style={{ background: v.text }} />
    </span>
  );
}
