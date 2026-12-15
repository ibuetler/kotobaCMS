import { and, eq, notInArray, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { bannedWords } from '../db/schema.js';

/**
 * The banned-word list shipped with kotobaCMS (REQUIREMENT.md MOD-1).
 *
 * Banned words block usernames, site names, AI prompts, alt texts and publishing, so the
 * list is kept to terms with almost no innocent use: no security vocabulary ("exploit",
 * "attack", "phishing"), no words that are also ordinary words or brand names. Matching
 * ignores case, accents and leetspeak; `substring` also finds the term inside compounds
 * and across spaces ("Kinderpornos", "childporn"), so it is used only where no word
 * boundary can make an innocent text match.
 *
 * Superadmins can turn single terms or whole categories off in the admin console; the
 * deploy sync never turns them back on.
 */
export const BUILTIN_BANNED_CATEGORIES = ['child-abuse', 'extremism', 'hate', 'scam'] as const;
export type BuiltinBannedCategory = (typeof BUILTIN_BANNED_CATEGORIES)[number];

export interface BuiltinBannedTerm {
  term: string;
  match: 'word' | 'substring';
  category: BuiltinBannedCategory;
  /** Whether the term starts active. */
  active?: boolean;
}

const words = (category: BuiltinBannedCategory, terms: string[], active = true) =>
  terms.map((term): BuiltinBannedTerm => ({ term, match: 'word', category, active }));
const anywhere = (category: BuiltinBannedCategory, terms: string[], active = true) =>
  terms.map((term): BuiltinBannedTerm => ({ term, match: 'substring', category, active }));

export const BUILTIN_BANNED_WORDS: BuiltinBannedTerm[] = [
  // Child sexual abuse material (EN, DE, FR, IT, ES).
  ...anywhere('child-abuse', [
    'child porn',
    'kiddie porn',
    'kiddy porn',
    'preteen porn',
    'underage porn',
    'pedo porn',
    'kinderporn',
    'pornographie infantile',
    'pornografia infantile',
    'pornografia infantil',
  ]),
  ...words('child-abuse', ['lolicon', 'shotacon', 'jailbait']),

  // Nazi and extremist slogans (illegal or prosecuted in DE/AT/CH).
  ...words('extremism', [
    'sieg heil',
    'siegheil',
    'heil hitler',
    'juden raus',
    'ausländer raus',
    'auslaender raus',
    'rahowa',
    'gas the jews',
    'kill all jews',
    'kill all muslims',
  ]),

  // Racist, antisemitic and homophobic slurs.
  // Whole words only: "Nigg Erika" (a Swiss name) must not match anywhere-matching.
  ...words('hate', [
    'nigger',
    'niggers',
    'sandnigger',
    'judensau',
    'kike',
    'kikes',
    'wetback',
    'wetbacks',
    'raghead',
    'ragheads',
    'faggot',
    'faggots',
    'neger',
    'kanake',
    'kanaken',
    'schwuchtel',
    'schwuchteln',
    'bougnoule',
    'bougnoules',
    'youpin',
    'youpins',
  ]),

  // Phishing and crypto-scam lures. Off at first: security and awareness posts quote them.
  ...words(
    'scam',
    [
      'enter your seed phrase',
      'enter your recovery phrase',
      'verify your seed phrase',
      'validate your wallet',
      'double your bitcoin',
      'bitcoin doubler',
      'verify your paypal account',
      'your apple id has been locked',
    ],
    false,
  ),
];

/**
 * Brings the shipped list into the database (run by the migrate service on every deploy):
 * adds missing terms, keeps whatever superadmins switched, and removes built-in terms
 * no longer shipped. A term a superadmin added themselves stays theirs.
 */
export async function syncBuiltinBannedWords(
  db: DbOrTx,
  list: BuiltinBannedTerm[] = BUILTIN_BANNED_WORDS,
): Promise<{ added: number; removed: number }> {
  const added = await db
    .insert(bannedWords)
    .values(
      list.map((w) => ({
        term: w.term,
        match: w.match,
        category: w.category,
        active: w.active ?? true,
        builtin: true,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: bannedWords.id });
  const keep = list.map((w) => w.term.toLowerCase());
  const removed = await db
    .delete(bannedWords)
    .where(
      and(
        eq(bannedWords.builtin, true),
        keep.length ? notInArray(sql`lower(${bannedWords.term})`, keep) : undefined,
      ),
    )
    .returning({ id: bannedWords.id });
  return { added: added.length, removed: removed.length };
}
