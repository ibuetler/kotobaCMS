import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { PALETTE_KEYS, type PalettePreset, type PaletteVariant } from '@kotoba/shared';

export interface Profile {
  id: string;
  name: string;
  description: string;
  defaultDescription: string;
  pages: string[];
  order: number;
}

/** Loads starter profiles and color presets from the repository (cached per directory). */
export class ProfileCatalog {
  readonly profiles: Profile[];
  readonly presets: PalettePreset[];
  private readonly previews = new Map<string, string>();

  constructor(
    readonly profilesDir: string,
    presetsFile: string,
  ) {
    this.profiles = readdirSync(profilesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
      .map((d) => path.join(profilesDir, d.name, 'profile.json'))
      .filter((f) => existsSync(f))
      .map((f) => JSON.parse(readFileSync(f, 'utf8')) as Profile)
      .sort((a, b) => a.order - b.order);
    this.presets = JSON.parse(readFileSync(presetsFile, 'utf8')) as PalettePreset[];
    for (const p of this.profiles) {
      this.previews.set(p.id, readFileSync(path.join(profilesDir, p.id, 'preview.svg'), 'utf8'));
    }
  }

  profile(id: string): Profile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  preset(id: string): PalettePreset | undefined {
    return this.presets.find((p) => p.id === id);
  }

  /** The profile thumbnail colored with a palette variant (all values validated hex). */
  previewSvg(id: string, colors: PaletteVariant): string | undefined {
    const svg = this.previews.get(id);
    if (!svg) return undefined;
    return svg.replace(/\{\{color\.(\w+)\}\}/g, (m, key: string) =>
      (PALETTE_KEYS as readonly string[]).includes(key) ? colors[key as keyof PaletteVariant] : m,
    );
  }
}
