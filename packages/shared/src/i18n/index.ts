import { en, type MessageKey } from './en.js';

export type { MessageKey };

const catalogs = { en } as const;
export type Locale = keyof typeof catalogs;

/** Returns the translated string, replacing `{name}` placeholders with params. */
export function t(
  key: MessageKey,
  params: Record<string, string | number> = {},
  locale: Locale = 'en',
): string {
  // A key built at runtime may be missing: show the key rather than break the page.
  const template: string = catalogs[locale][key] ?? key;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}
