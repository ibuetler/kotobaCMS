import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface QuickAction {
  id: string;
  title: string;
  /** One or two plain sentences for the button's tooltip. */
  description: string;
  order: number;
  prompt: string;
}

/** Parses `---\nkey: value\n---\nbody` (flat front matter only). */
export function parseFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2]!.trim() };
}

/** Prompts from the repository: system prompt, quick actions, profile prompts. */
export class PromptLibrary {
  readonly system: string;
  readonly quickActions: QuickAction[];
  private readonly profilePrompts = new Map<string, string>();
  private readonly lookup?: (profile: string) => string;

  /**
   * Profile prompts come from `profilePrompt` (the template catalog, which includes
   * changes made in the admin console) or are read once from `profilesDir`.
   */
  constructor(opts: {
    promptsDir: string;
    quickActionsDir: string;
    profilesDir?: string;
    profilePrompt?: (profile: string) => string;
  }) {
    this.lookup = opts.profilePrompt;
    this.system = readFileSync(path.join(opts.promptsDir, 'system.md'), 'utf8').trim();
    this.quickActions = readdirSync(opts.quickActionsDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const { meta, body } = parseFrontMatter(
          readFileSync(path.join(opts.quickActionsDir, f), 'utf8'),
        );
        return {
          id: f.replace(/\.md$/, ''),
          title: meta.title ?? f.replace(/\.md$/, ''),
          description: meta.description ?? '',
          order: Number(meta.order ?? 100),
          prompt: body,
        };
      })
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    for (const entry of opts.profilesDir
      ? readdirSync(opts.profilesDir, { withFileTypes: true })
      : []) {
      const file = path.join(opts.profilesDir!, entry.name, 'prompt.md');
      if (entry.isDirectory() && existsSync(file))
        this.profilePrompts.set(entry.name, readFileSync(file, 'utf8').trim());
    }
  }

  quickAction(id: string): QuickAction | undefined {
    return this.quickActions.find((q) => q.id === id);
  }

  profilePrompt(profile: string): string {
    return this.lookup ? this.lookup(profile) : (this.profilePrompts.get(profile) ?? '');
  }
}
