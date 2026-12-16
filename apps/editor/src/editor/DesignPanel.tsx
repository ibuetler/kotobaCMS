import { useEffect, useState } from 'react';
import { t } from '@kotoba/shared';
import { api, type Catalog, type SiteDetail } from '../api';
import { ColorPicker, choicePalette, thumbQuery, type ColorChoice } from '../colorPicker';
import { Button, Notice, errorText } from '../ui';
import type { Subscribe } from './events';

const currentChoice = (site: SiteDetail): ColorChoice =>
  site.palette.presetId
    ? { presetId: site.palette.presetId }
    : { primary: site.palette.light.primary };

/** Same colors, whatever the key order (the database stores the palette as jsonb). */
function sameColors(a: Record<string, string>, b: Record<string, string>) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/**
 * The site's colors after creation: the same choice as in the wizard. Applying it
 * generates `assets/theme.css` again, as one entry in the history (no AI tokens).
 */
export function DesignPanel({
  site,
  subscribe,
  onStarted,
}: {
  site: SiteDetail;
  subscribe: Subscribe;
  /** The change started: show the chat, where it reports. */
  onStarted: () => void;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [customized, setCustomized] = useState(false);
  const [color, setColor] = useState<ColorChoice>(() => currentChoice(site));
  const [customPrimary, setCustomPrimary] = useState(
    site.palette.presetId ? '#2563eb' : site.palette.light.primary,
  );
  const [dark, setDark] = useState(false);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/sites/${encodeURIComponent(site.id)}`;

  useEffect(() => {
    let live = true;
    api<Catalog>('/api/catalog')
      .then((c) => live && setCatalog(c))
      .catch((err: unknown) => live && setError(errorText(err)));
    api<{ customized: boolean }>(`${base}/design`)
      .then((d) => live && setCustomized(d.customized))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [base, site.palette]);

  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === 'run.started') setRunning(true);
        if (e.type === 'run.finished') setRunning(false);
      }),
    [subscribe],
  );

  if (!catalog) {
    return (
      <div className="design-panel">
        {error ? (
          <Notice kind="error">{error}</Notice>
        ) : (
          <p className="muted">{t('common.loading')}</p>
        )}
      </div>
    );
  }

  const chosen = choicePalette(catalog, color);
  const changed =
    chosen !== null &&
    (chosen.presetId !== site.palette.presetId ||
      !sameColors(chosen.light, site.palette.light) ||
      !sameColors(chosen.dark, site.palette.dark));

  async function apply() {
    if (customized && !window.confirm(t('design.customizedConfirm'))) return;
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/design`, { palette: color }, 'PUT');
      onStarted();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="design-panel">
      <h2>{t('design.title')}</h2>
      <p className="muted small">{t('wizard.colors.hint')}</p>
      <ColorPicker
        catalog={catalog}
        color={color}
        onColor={setColor}
        customPrimary={customPrimary}
        onCustomPrimary={setCustomPrimary}
        dark={dark}
        onDark={setDark}
        name="design-palette"
      />
      <img
        className="colors-preview"
        src={`/api/profiles/${encodeURIComponent(site.profile)}/preview.svg?${thumbQuery(color, dark)}`}
        alt=""
      />
      <ul className="muted small languages-notes">
        <li>{t('design.how')}</li>
        <li>{t('design.layout')}</li>
      </ul>
      {customized && <Notice kind="info">{t('design.customized')}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      <div className="actions">
        <Button
          variant="primary"
          busy={busy}
          disabled={!changed || running}
          onClick={() => void apply()}
        >
          {t('design.apply')}
        </Button>
        {changed && (
          <Button onClick={() => setColor(currentChoice(site))} disabled={busy}>
            {t('design.reset')}
          </Button>
        )}
      </div>
    </div>
  );
}
