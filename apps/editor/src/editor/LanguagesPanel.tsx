import { useEffect, useId, useState } from 'react';
import { EXTRA_LANGUAGES_MAX, SITE_LANGUAGES, languageInfo, t } from '@kotoba/shared';
import { api, type SiteDetail } from '../api';
import { Button, Notice, errorText } from '../ui';
import type { Subscribe } from './events';

const nameOf = (code: string) => languageInfo(code)?.name ?? code;

interface TranslationInfo {
  engine: 'deepl' | 'ai';
  deeplLanguages: string[];
  estimate: { pages: number; characters: number } | null;
  monthly: { used: number; limit: number } | null;
}

/**
 * Multilingual sites: the member ticks further languages, the AI translates every
 * page into a folder per language and adds a language switcher.
 */
export function LanguagesPanel({
  site,
  subscribe,
  onStarted,
}: {
  site: SiteDetail;
  subscribe: Subscribe;
  /** A language run started: show the chat, where it reports. */
  onStarted: (languages: string[] | null) => void;
}) {
  const [chosen, setChosen] = useState<string[]>(site.extraLanguages);
  const [busy, setBusy] = useState<'apply' | 'check' | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<TranslationInfo | null>(null);
  const hintId = useId();

  useEffect(() => {
    api<TranslationInfo>(`/api/sites/${encodeURIComponent(site.id)}/languages`)
      .then(setInfo)
      .catch(() => setInfo(null));
  }, [site.id]);
  const canChange = site.role !== 'editor';

  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === 'run.started') setRunning(true);
        if (e.type === 'run.finished') setRunning(false);
      }),
    [subscribe],
  );

  const added = chosen.filter((c) => !site.extraLanguages.includes(c));
  const removed = site.extraLanguages.filter((c) => !chosen.includes(c));
  const changed = added.length > 0 || removed.length > 0;
  const full = chosen.length >= EXTRA_LANGUAGES_MAX;
  const deepl = info?.engine === 'deepl';
  const notDeepl = deepl ? added.filter((c) => !info.deeplLanguages.includes(c)) : [];
  const viaDeepl = deepl && notDeepl.length === 0;

  function toggle(code: string, on: boolean) {
    setChosen((c) => (on ? [...c, code] : c.filter((x) => x !== code)));
  }

  async function apply() {
    setBusy('apply');
    setError(null);
    try {
      const r = await api<{ languages: string[] }>(
        `/api/sites/${encodeURIComponent(site.id)}/languages`,
        { languages: chosen },
        'PUT',
      );
      onStarted(r.languages);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function check() {
    setBusy('check');
    setError(null);
    try {
      await api(`/api/sites/${encodeURIComponent(site.id)}/languages/check`, {});
      onStarted(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="languages-panel">
      <h2>{t('languages.title')}</h2>
      <p className="muted">{t('languages.main', { language: nameOf(site.contentLanguage) })}</p>
      <fieldset disabled={!canChange}>
        <legend>{t('languages.also')}</legend>
        <ul className="language-choices">
          {SITE_LANGUAGES.filter((l) => l.code !== site.contentLanguage).map((l) => {
            const on = chosen.includes(l.code);
            return (
              <li key={l.code}>
                <label>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={!on && full}
                    aria-describedby={hintId}
                    onChange={(e) => toggle(l.code, e.target.checked)}
                  />
                  <span>{l.name}</span>
                  <code>{l.code}/</code>
                </label>
              </li>
            );
          })}
        </ul>
      </fieldset>
      <p id={hintId} className="muted small">
        {t('languages.max', { max: String(EXTRA_LANGUAGES_MAX) })}
      </p>
      {changed && (
        <Notice kind="info">
          {added.length > 0 && (
            <span className="block">
              {t('languages.willAdd', { languages: added.map(nameOf).join(', ') })}
            </span>
          )}
          {removed.length > 0 && (
            <span className="block">
              {t('languages.willRemove', { languages: removed.map(nameOf).join(', ') })}
            </span>
          )}
          {notDeepl.length > 0 && (
            <span className="block">
              {t('languages.aiFor', { languages: notDeepl.map(nameOf).join(', ') })}
            </span>
          )}
          {added.length > 0 && viaDeepl && info.estimate && (
            <span className="block">
              {t('languages.estimate', {
                characters: (info.estimate.characters * added.length).toLocaleString(),
              })}
            </span>
          )}
        </Notice>
      )}
      <ul className="muted small languages-notes">
        <li>{t(deepl ? 'languages.howAddDeepl' : 'languages.howAdd')}</li>
        <li>{t('languages.howLater')}</li>
        <li>
          {deepl && info.monthly
            ? t('languages.howCostDeepl', {
                left: Math.max(0, info.monthly.limit - info.monthly.used).toLocaleString(),
              })
            : t('languages.howCost')}
        </li>
      </ul>
      {error && <Notice kind="error">{error}</Notice>}
      {!canChange && <Notice kind="info">{t('languages.ownersOnly')}</Notice>}
      <div className="actions">
        <Button
          variant="primary"
          busy={busy === 'apply'}
          disabled={!canChange || !changed || running}
          onClick={() => void apply()}
        >
          {t('languages.apply')}
        </Button>
        {site.extraLanguages.length > 0 && (
          <Button busy={busy === 'check'} disabled={running} onClick={() => void check()}>
            {t('languages.check')}
          </Button>
        )}
      </div>
      {site.extraLanguages.length > 0 && <p className="muted small">{t('languages.checkHint')}</p>}
      {running && <p className="muted small">{t('languages.running')}</p>}
    </div>
  );
}
