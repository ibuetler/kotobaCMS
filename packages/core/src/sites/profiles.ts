import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { PALETTE_KEYS, type PalettePreset, type PaletteVariant } from '@kotoba/shared';
import type { DbOrTx } from '../db/client.js';
import { siteTemplates } from '../db/schema.js';

/** A starter template offered by the site wizard (WIZ-2), built in or made by the superadmin. */
export interface Profile {
  id: string;
  name: string;
  description: string;
  defaultDescription: string;
  pages: string[];
  order: number;
  /** Not offered in the wizard. */
  hidden: boolean;
  /** Shipped in the repository's `profiles/` folder. */
  builtin: boolean;
  /** Files saved from the admin console (`DATA_DIR/templates/<id>/files`). */
  filesSaved: boolean;
  /** Metadata changed in the admin console. */
  metaChanged: boolean;
  /** AI instructions for sites made from this template. */
  prompt: string;
  /** The template site open in the editor, if any. */
  editSiteId: string | null;
  updatedAt: Date | null;
}

interface Builtin {
  id: string;
  name: string;
  description: string;
  defaultDescription: string;
  pages: string[];
  order: number;
  prompt: string;
  previewSvg: string;
}

/** Lower-case letters, digits and dashes; `_base` and friends stay reserved. */
export const TEMPLATE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Saved files of a template changed in the admin console. */
export function templateFilesDir(dataDir: string, id: string): string {
  if (!TEMPLATE_ID_RE.test(id)) throw new Error('invalid template id');
  return path.join(dataDir, 'templates', id, 'files');
}

function walkSync(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSync(p, base));
    else if (entry.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** The pages a template brings: HTML and feeds, the home page first, no error page. */
export function templatePages(files: string[]): string[] {
  return files
    .filter((f) => /\.(html|xml)$/.test(f) && f !== '404.html')
    .sort((a, b) =>
      a === 'index.html'
        ? -1
        : b === 'index.html'
          ? 1
          : a.split('/').length - b.split('/').length || a.localeCompare(b),
    );
}

/**
 * Starter templates and color presets. Built-in templates are read from the
 * repository; `refresh()` overlays the changes made in the admin console.
 */
export class ProfileCatalog {
  readonly presets: PalettePreset[];
  private readonly builtins = new Map<string, Builtin>();
  private merged: Profile[] = [];
  private readonly svgs = new Map<string, string>();
  private dataDir: string | null = null;

  constructor(
    readonly profilesDir: string,
    presetsFile: string,
  ) {
    for (const d of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('_')) continue;
      const dir = path.join(profilesDir, d.name);
      const file = path.join(dir, 'profile.json');
      if (!existsSync(file)) continue;
      const meta = JSON.parse(readFileSync(file, 'utf8')) as Omit<Builtin, 'prompt' | 'previewSvg'>;
      const promptFile = path.join(dir, 'prompt.md');
      this.builtins.set(meta.id, {
        ...meta,
        prompt: existsSync(promptFile) ? readFileSync(promptFile, 'utf8').trim() : '',
        previewSvg: readFileSync(path.join(dir, 'preview.svg'), 'utf8'),
      });
    }
    this.presets = JSON.parse(readFileSync(presetsFile, 'utf8')) as PalettePreset[];
    this.rebuild([]);
  }

  /** Templates offered in the wizard, in order. */
  get profiles(): Profile[] {
    return this.merged.filter((p) => !p.hidden);
  }

  /** Every template, hidden ones included (admin console). */
  all(): Profile[] {
    return this.merged;
  }

  /** A template the wizard offers. */
  profile(id: string): Profile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  /** Any template, hidden ones included. */
  find(id: string): Profile | undefined {
    return this.merged.find((p) => p.id === id);
  }

  builtin(id: string): Readonly<Builtin> | undefined {
    return this.builtins.get(id);
  }

  preset(id: string): PalettePreset | undefined {
    return this.presets.find((p) => p.id === id);
  }

  prompt(id: string): string {
    return this.find(id)?.prompt ?? '';
  }

  /** The wizard thumbnail source with its `{{color.*}}` placeholders. */
  rawPreviewSvg(id: string): string | undefined {
    return this.svgs.get(id);
  }

  /** Directories copied, in order, to build a site from this template. */
  fileSources(id: string): string[] {
    const p = this.find(id);
    if (!p) throw new Error(`unknown template ${id}`);
    if (p.filesSaved) {
      if (!this.dataDir) throw new Error('template catalog not refreshed');
      return [templateFilesDir(this.dataDir, id)];
    }
    return [path.join(this.profilesDir, '_base'), path.join(this.profilesDir, id, 'files')];
  }

  /** The profile thumbnail colored with a palette variant (all values validated hex). */
  previewSvg(id: string, colors: PaletteVariant): string | undefined {
    const svg = this.svgs.get(id);
    if (!svg) return undefined;
    return svg.replace(/\{\{color\.(\w+)\}\}/g, (m, key: string) =>
      (PALETTE_KEYS as readonly string[]).includes(key) ? colors[key as keyof PaletteVariant] : m,
    );
  }

  /** Reloads the admin console's changes from the database. */
  async refresh(db: DbOrTx, dataDir: string): Promise<void> {
    this.dataDir = dataDir;
    this.rebuild(await db.select().from(siteTemplates));
  }

  private rebuild(rows: (typeof siteTemplates.$inferSelect)[]) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: Profile[] = [];
    this.svgs.clear();
    const ids = new Set([...this.builtins.keys(), ...byId.keys()]);
    for (const id of ids) {
      const b = this.builtins.get(id);
      const row = byId.get(id);
      if (!b && (!row || !row.name)) continue;
      const filesSaved = Boolean(row?.filesSavedAt && this.dataDir);
      let pages = b?.pages ?? [];
      if (filesSaved) {
        const dir = templateFilesDir(this.dataDir!, id);
        pages = existsSync(dir) ? templatePages(walkSync(dir)) : [];
      }
      out.push({
        id,
        name: row?.name ?? b?.name ?? id,
        description: row?.description ?? b?.description ?? '',
        defaultDescription: row?.defaultDescription ?? b?.defaultDescription ?? '',
        prompt: row?.prompt ?? b?.prompt ?? '',
        pages,
        order: row?.sortOrder ?? b?.order ?? 100,
        hidden: row?.hidden ?? false,
        builtin: Boolean(b),
        filesSaved,
        metaChanged: Boolean(
          row &&
          [row.name, row.description, row.defaultDescription, row.prompt, row.previewSvg].some(
            (v) => v !== null,
          ),
        ),
        editSiteId: row?.editSiteId ?? null,
        updatedAt: row?.updatedAt ?? null,
      });
      const svg = row?.previewSvg ?? b?.previewSvg;
      if (svg) this.svgs.set(id, svg);
    }
    this.merged = out.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  }
}
