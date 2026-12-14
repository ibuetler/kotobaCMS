import { eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { bannedWords, moderationEvents } from '../db/schema.js';

const LEET: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '@': 'a',
  $: 's',
};

/** NFKC, case-folded, accents stripped, common leetspeak undone (REQUIREMENT.md MOD-1). */
export function normalizeForMatching(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[0134578@$]/g, (c) => LEET[c] ?? c);
}

export interface BannedTerm {
  term: string;
  match: 'word' | 'substring';
}

/** Returns the first banned term found in `text`, or null. Pure function for testing. */
export function matchBanned(text: string, terms: BannedTerm[]): string | null {
  const normalized = normalizeForMatching(text);
  const tokenList = normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const tokens = new Set(tokenList);
  const phrase = ` ${tokenList.join(' ')} `;
  const squashed = normalized.replace(/[^\p{L}\p{N}]+/gu, '');
  for (const { term, match } of terms) {
    const t = normalizeForMatching(term).trim();
    if (!t) continue;
    if (match === 'substring') {
      if (normalized.includes(t) || squashed.includes(t.replace(/[^\p{L}\p{N}]+/gu, '')))
        return term;
    } else if (t.includes(' ')) {
      if (
        phrase.includes(
          ` ${t
            .split(/[^\p{L}\p{N}]+/u)
            .filter(Boolean)
            .join(' ')} `,
        )
      )
        return term;
    } else if (tokens.has(t)) {
      return term;
    }
  }
  return null;
}

export async function loadBannedTerms(db: DbOrTx): Promise<BannedTerm[]> {
  return db
    .select({ term: bannedWords.term, match: bannedWords.match })
    .from(bannedWords)
    .where(eq(bannedWords.active, true));
}

/**
 * Checks text against the active banned words; on a hit records a moderation
 * event (block + flag, MOD-3) and returns the term.
 */
export async function checkBanned(
  db: DbOrTx,
  text: string,
  flag: { context: string; userId?: string | null; siteId?: string | null },
): Promise<string | null> {
  const hit = matchBanned(text, await loadBannedTerms(db));
  if (hit) {
    await db.insert(moderationEvents).values({
      kind: 'banned_word',
      context: flag.context,
      userId: flag.userId ?? null,
      siteId: flag.siteId ?? null,
      matchedTerm: hit,
      details: { text: text.slice(0, 500) },
    });
  }
  return hit;
}
