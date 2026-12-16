/**
 * Site color palettes (REQUIREMENT.md WIZ-3). A palette has a light and a dark
 * variant; every variant is derived from a primary color so that text,
 * links and buttons meet WCAG 2.1 AA contrast.
 */

export const PALETTE_KEYS = [
  'bg',
  'surface',
  'text',
  'muted',
  'border',
  'primary',
  'onPrimary',
  'accent',
] as const;
export type PaletteKey = (typeof PALETTE_KEYS)[number];
export type PaletteVariant = Record<PaletteKey, string>;

export interface Palette {
  presetId: string | null;
  light: PaletteVariant;
  dark: PaletteVariant;
}

export interface PalettePreset {
  id: string;
  name: string;
  primary: string;
  /** Optional accent hue offset in degrees (default 150). */
  accentShift?: number;
}

export const HEX_RE = /^#[0-9a-f]{6}$/;

// ------------------------------------------------------------ color math

type Rgb = [number, number, number];
type Hsl = [number, number, number];

export function hexToRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]: Rgb): string {
  return `#${[r, g, b]
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

function rgbToHsl([r, g, b]: Rgb): Hsl {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l * 100];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === R) h = (G - B) / d + (G < B ? 6 : 0);
  else if (max === G) h = (B - R) / d + 2;
  else h = (R - G) / d + 4;
  return [h * 60, s * 100, l * 100];
}

function hslToRgb([h, s, l]: Hsl): Rgb {
  const S = s / 100;
  const L = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

export const hsl = (h: number, s: number, l: number) =>
  rgbToHex(hslToRgb([((h % 360) + 360) % 360, s, l]));

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two hex colors (1..21). */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** Moves a color's lightness away from `against` until the contrast reaches `min`. */
export function ensureContrast(color: string, against: string, min: number): string {
  const [h, s, l] = rgbToHsl(hexToRgb(color));
  const darken = luminance(against) > 0.18;
  let light = l;
  let out = color;
  for (let i = 0; i < 100 && contrast(out, against) < min; i++) {
    light = darken ? light - 1 : light + 1;
    out = hsl(h, s, Math.max(0, Math.min(100, light)));
  }
  return out;
}

// --------------------------------------------------------------- palettes

/** Contrast rules every palette variant must satisfy. */
export const CONTRAST_RULES: [PaletteKey, PaletteKey, number][] = [
  ['text', 'bg', 7],
  ['text', 'surface', 7],
  ['muted', 'bg', 4.5],
  ['muted', 'surface', 4.5],
  ['primary', 'bg', 4.5],
  ['primary', 'surface', 4.5],
  ['onPrimary', 'primary', 4.5],
  ['accent', 'bg', 3],
];

export function contrastProblems(v: PaletteVariant): string[] {
  return CONTRAST_RULES.filter(([a, b, min]) => contrast(v[a], v[b]) < min).map(
    ([a, b, min]) => `${a}/${b} ${contrast(v[a], v[b]).toFixed(2)} < ${min}`,
  );
}

function onColor(bg: string): string {
  return contrast('#ffffff', bg) >= contrast('#111111', bg) ? '#ffffff' : '#111111';
}

/** Builds an accessible light and dark palette from one primary color. */
export function derivePalette(primaryHex: string, accentShift = 150): Omit<Palette, 'presetId'> {
  const primary = primaryHex.toLowerCase();
  if (!HEX_RE.test(primary)) throw new Error('primary must be a #rrggbb color');
  const [h, s] = rgbToHsl(hexToRgb(primary));
  const sat = Math.min(s, 85);

  const lightBg = hsl(h, Math.min(sat, 30), 98.5);
  const lightSurface = '#ffffff';
  // The primary must read as link text on both the page and card background.
  const lightPrimary = ensureContrast(ensureContrast(primary, lightBg, 4.6), lightSurface, 4.6);
  const light: PaletteVariant = {
    bg: lightBg,
    surface: lightSurface,
    text: hsl(h, Math.min(sat, 25), 11),
    muted: ensureContrast(hsl(h, 10, 40), lightBg, 4.6),
    border: hsl(h, Math.min(sat, 20), 88),
    primary: lightPrimary,
    onPrimary: onColor(lightPrimary),
    accent: ensureContrast(hsl(h + accentShift, Math.max(sat, 45), 42), lightBg, 3.1),
  };

  const darkBg = hsl(h, Math.min(sat, 18), 8);
  const darkSurface = hsl(h, Math.min(sat, 16), 12);
  const darkPrimary = ensureContrast(ensureContrast(primary, darkBg, 4.6), darkSurface, 4.6);
  const dark: PaletteVariant = {
    bg: darkBg,
    surface: darkSurface,
    text: hsl(h, Math.min(sat, 20), 93),
    muted: ensureContrast(hsl(h, 10, 66), darkSurface, 4.6),
    border: hsl(h, Math.min(sat, 14), 22),
    primary: darkPrimary,
    onPrimary: onColor(darkPrimary),
    accent: ensureContrast(hsl(h + accentShift, Math.max(sat, 45), 60), darkBg, 3.1),
  };
  return { light, dark };
}

export function paletteFromPreset(preset: PalettePreset): Palette {
  return { presetId: preset.id, ...derivePalette(preset.primary, preset.accentShift) };
}

export function isPaletteVariant(v: unknown): v is PaletteVariant {
  return (
    typeof v === 'object' &&
    v !== null &&
    PALETTE_KEYS.every(
      (k) =>
        typeof (v as Record<string, unknown>)[k] === 'string' &&
        HEX_RE.test((v as Record<string, string>)[k]!),
    )
  );
}

/** CSS custom properties for a palette; dark variant via prefers-color-scheme. */
export function themeCss(p: Omit<Palette, 'presetId'>): string {
  const vars = (v: PaletteVariant, indent: string) =>
    PALETTE_KEYS.map(
      (k) => `${indent}--color-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${v[k]};`,
    ).join('\n');
  return [
    '/* Generated by kotobaCMS from the site palette. Change colors here or ask the AI. */',
    ':root {',
    '  color-scheme: light dark;',
    vars(p.light, '  '),
    '}',
    '@media (prefers-color-scheme: dark) {',
    '  :root {',
    vars(p.dark, '    '),
    '  }',
    '}',
    '',
  ].join('\n');
}

/**
 * The colors of a theme.css exactly as {@link themeCss} writes it; null for a file
 * that was edited since (by hand or by the AI).
 */
export function parseThemeCss(css: string): Omit<Palette, 'presetId'> | null {
  const read = (block: string | undefined): PaletteVariant | null => {
    if (!block) return null;
    const v = {} as PaletteVariant;
    for (const k of PALETTE_KEYS) {
      const name = k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      const m = new RegExp(`--color-${name}: (#[0-9a-f]{6});`).exec(block);
      if (!m) return null;
      v[k] = m[1]!;
    }
    return v;
  };
  const [light, dark] = css.split('@media (prefers-color-scheme: dark)');
  const p = { light: read(light), dark: read(dark) };
  if (!p.light || !p.dark) return null;
  const parsed = { light: p.light, dark: p.dark };
  return themeCss(parsed) === css ? parsed : null;
}
