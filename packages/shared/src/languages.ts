/** Content languages a site can be written in (WIZ-*, multilingual sites). */
export const SITE_LANGUAGES = [
  { code: 'en', name: 'English', english: 'English' },
  { code: 'de', name: 'Deutsch', english: 'German' },
  { code: 'fr', name: 'Français', english: 'French' },
  { code: 'it', name: 'Italiano', english: 'Italian' },
  { code: 'rm', name: 'Rumantsch', english: 'Romansh' },
  { code: 'es', name: 'Español', english: 'Spanish' },
  { code: 'pt', name: 'Português', english: 'Portuguese' },
  { code: 'nl', name: 'Nederlands', english: 'Dutch' },
  { code: 'pl', name: 'Polski', english: 'Polish' },
  { code: 'sv', name: 'Svenska', english: 'Swedish' },
  { code: 'ja', name: '日本語', english: 'Japanese' },
] as const;

/** At most this many languages besides the main one. */
export const EXTRA_LANGUAGES_MAX = 4;

export function languageInfo(code: string) {
  return SITE_LANGUAGES.find((l) => l.code === code);
}

/** English name of a language code, or the code itself when it is not in the list. */
export function languageName(code: string): string {
  return languageInfo(code)?.english ?? code;
}
