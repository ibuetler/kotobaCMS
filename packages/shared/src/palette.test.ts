import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  contrast,
  contrastProblems,
  derivePalette,
  isPaletteVariant,
  paletteFromPreset,
  parseThemeCss,
  themeCss,
  type PalettePreset,
} from './palette.js';

const presets = JSON.parse(
  readFileSync(new URL('../../../presets/colors.json', import.meta.url), 'utf8'),
) as PalettePreset[];

describe('contrast', () => {
  it('matches WCAG reference values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 1);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 1);
  });
});

describe('presets', () => {
  it('has eight unique presets', () => {
    expect(presets).toHaveLength(8);
    expect(new Set(presets.map((p) => p.id)).size).toBe(8);
  });

  it.each(presets.map((p) => [p.id, p] as const))(
    '%s meets AA in light and dark',
    (_id, preset) => {
      const palette = paletteFromPreset(preset);
      expect(contrastProblems(palette.light)).toEqual([]);
      expect(contrastProblems(palette.dark)).toEqual([]);
      expect(isPaletteVariant(palette.light) && isPaletteVariant(palette.dark)).toBe(true);
    },
  );
});

describe('derivePalette', () => {
  it.each(['#ffff00', '#00ffff', '#ffffff', '#000000', '#ff00ff', '#7fff00', '#123456', '#fafafa'])(
    'keeps AA contrast even for extreme input %s',
    (primary) => {
      const p = derivePalette(primary);
      expect(contrastProblems(p.light)).toEqual([]);
      expect(contrastProblems(p.dark)).toEqual([]);
    },
  );

  it('rejects invalid colors', () => {
    expect(() => derivePalette('red')).toThrow();
    expect(() => derivePalette('#12345')).toThrow();
  });

  it('renders CSS custom properties with a dark media query', () => {
    const css = themeCss(derivePalette('#0369a1'));
    expect(css).toContain('--color-on-primary:');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css.match(/--color-bg:/g)).toHaveLength(2);
  });

  it('reads the colors back from a generated theme.css only', () => {
    const palette = derivePalette('#0369a1');
    const css = themeCss(palette);
    expect(parseThemeCss(css)).toEqual(palette);
    expect(parseThemeCss(css.replace('}', '  --extra: 1px;\n}'))).toBeNull();
    expect(parseThemeCss(css.replace(palette.light.bg, '#123456'))).toEqual({
      ...palette,
      light: { ...palette.light, bg: '#123456' },
    });
    expect(parseThemeCss(':root { --color-bg: #fff; }')).toBeNull();
  });
});
