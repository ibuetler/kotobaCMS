import { derivePalette, t, type Palette } from '@kotoba/shared';
import type { Catalog } from './api';

export type ColorChoice = { presetId: string } | { primary: string };

/** The palette a choice stands for (null for an unknown preset). */
export function choicePalette(catalog: Catalog, color: ColorChoice): Palette | null {
  if ('primary' in color) return { presetId: null, ...derivePalette(color.primary) };
  return catalog.presets.find((p) => p.id === color.presetId) ?? null;
}

/** Query string of the profile thumbnail in these colors. */
export function thumbQuery(color: ColorChoice, dark: boolean): string {
  return (
    (dark ? 'dark=1&' : '') +
    ('primary' in color
      ? `primary=${encodeURIComponent(color.primary)}`
      : `preset=${encodeURIComponent(color.presetId)}`)
  );
}

/** Preset swatches, a custom main color and the dark-mode toggle (wizard and Design tab). */
export function ColorPicker({
  catalog,
  color,
  onColor,
  customPrimary,
  onCustomPrimary,
  dark,
  onDark,
  name = 'palette',
}: {
  catalog: Catalog;
  color: ColorChoice;
  onColor: (c: ColorChoice) => void;
  customPrimary: string;
  onCustomPrimary: (hex: string) => void;
  dark: boolean;
  onDark: (dark: boolean) => void;
  name?: string;
}) {
  const palette = choicePalette(catalog, color);
  return (
    <div className="swatches" role="radiogroup" aria-label={t('wizard.colors.title')}>
      {catalog.presets.map((p) => (
        <label
          key={p.id}
          className={`swatch ${'presetId' in color && color.presetId === p.id ? 'selected' : ''}`}
        >
          <input
            type="radio"
            name={name}
            checked={'presetId' in color && color.presetId === p.id}
            onChange={() => onColor({ presetId: p.id })}
          />
          <Chips palette={p} dark={dark} />
          <span>{p.name}</span>
        </label>
      ))}
      <label className={`swatch ${'primary' in color ? 'selected' : ''}`}>
        <input
          type="radio"
          name={name}
          checked={'primary' in color}
          onChange={() => onColor({ primary: customPrimary })}
        />
        {'primary' in color && palette ? (
          <Chips palette={palette} dark={dark} />
        ) : (
          <span className="chips rainbow" />
        )}
        <span>{t('wizard.colors.custom')}</span>
      </label>
      {'primary' in color && (
        <div className="field custom-color">
          <label htmlFor={`${name}-primary`}>{t('wizard.colors.customLabel')}</label>
          <input
            id={`${name}-primary`}
            type="color"
            value={customPrimary}
            onChange={(e) => {
              onCustomPrimary(e.target.value);
              onColor({ primary: e.target.value });
            }}
          />
        </div>
      )}
      <label className="check">
        <input type="checkbox" checked={dark} onChange={(e) => onDark(e.target.checked)} />
        {t('wizard.colors.dark')}
      </label>
    </div>
  );
}

export function Chips({ palette, dark }: { palette: Palette; dark: boolean }) {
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
