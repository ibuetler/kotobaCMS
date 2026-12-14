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
  const template: string = catalogs[locale][key];
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}
