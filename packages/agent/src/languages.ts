import { languageName } from '@kotoba/shared';

/** `German (de)` */
const label = (code: string) => `${languageName(code)} (${code})`;
const list = (codes: string[]) => codes.map(label).join(', ');

/**
 * Standing rules for a multilingual site, part of the site context of every run, so
 * that later prompts keep all language versions in step.
 */
export function languageRules(main: string, extra: string[]): string | null {
  if (!extra.length) return null;
  const all = [main, ...extra];
  return [
    '# Languages',
    `This site is multilingual. Main language: ${label(main)}, its pages are in the site root.`,
    `Further languages: ${extra.map((c) => `${label(c)} in \`${c}/\``).join(', ')}.`,
    'Rules for every change:',
    `- Every page exists in every language at the same path: \`about.html\` and ${extra
      .map((c) => `\`${c}/about.html\``)
      .join(
        ', ',
      )}. Shared files (\`assets/\`, images, \`favicon.svg\`) stay in the root; pages in a language folder link to them with \`../\`.`,
    '- Apply a change to every language version, translated, unless the member asks for one language only. Create new pages in every language; delete or rename them in every language.',
    '- Everything a visitor can read is translated: header, navigation, footer, buttons, forms, page titles, meta and Open Graph descriptions, alt texts, aria labels, the 404 page and feeds. Names, brands and code stay as they are.',
    `- Every page has \`<html lang="…">\` for its language and \`<link rel="alternate" hreflang="…" href="…">\` for all versions (${all.join(', ')}), relative URLs only.`,
    `- The header of every page has a language switcher with this markup, the codes in capitals (${all
      .map((c) => c.toUpperCase())
      .join(
        ' | ',
      )}), each link pointing to the same page in that language: \`<nav class="kotoba-languages" data-kotoba="languages" aria-label="(the word for Language)"><ul><li><a href="…" lang="de" hreflang="de" title="Deutsch">DE</a></li>…</ul></nav>\`, with \`aria-current="true"\` on the current language. It is styled by \`assets/languages.css\` (linked with \`data-kotoba="languages"\`); keep the markup as it is and copy it into new pages, adjusting the links.`,
    '- Links inside a language version point to pages of the same language.',
  ].join('\n');
}

/** The prompt of the run that adds languages and/or removes others. */
export function languageChangePrompt(opts: {
  main: string;
  added: string[];
  removed: string[];
}): string {
  const { main, added, removed } = opts;
  const parts: string[] = [];
  if (added.length) {
    parts.push(
      `Add ${added.length === 1 ? 'a language version' : 'language versions'} for ${list(added)}.`,
      `Translate every page of the main language (${label(main)}) into ${added.length === 1 ? 'it' : 'each of them'}: list the files first, then write each translated page to the same path inside the language folder (${added.map((c) => `\`${c}/\``).join(', ')}). Translate all text a visitor can read, including header, navigation, footer, page titles, meta descriptions, alt texts, aria labels, the 404 page and feeds. Keep the HTML structure, classes and design; fix relative links so assets and pages still resolve from inside the folder.`,
      'Then add or update the language switcher and the hreflang links on every page in every language, including the main language.',
    );
  }
  if (removed.length) {
    parts.push(
      `Remove the ${list(removed)} version${removed.length === 1 ? '' : 's'}: delete every file inside ${removed.map((c) => `\`${c}/\``).join(', ')}, and remove ${removed.length === 1 ? 'that language' : 'those languages'} from the language switcher and the hreflang links on all remaining pages.`,
    );
  }
  parts.push(
    'Work through the pages one by one until all are done. At the end, list any page or text you could not translate.',
  );
  return parts.join('\n\n');
}

/** Finds and fixes pages that are missing or out of step in a language. */
export function languageSyncPrompt(main: string, extra: string[]): string {
  return [
    `Check that every language version of this site is complete and in step: ${label(main)} in the root and ${list(extra)} in their folders.`,
    'List all files, then compare each page with its counterparts: create missing pages, translate text that is still in the wrong language, and bring sections, links and the language switcher in line with the main language version. Do not change the content of the main language.',
    'At the end, say briefly what you fixed, or that everything was already in order.',
  ].join('\n\n');
}
