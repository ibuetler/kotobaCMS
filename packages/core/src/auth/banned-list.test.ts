import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { bannedWords } from '../db/schema.js';
import { createTestDatabase, truncateAll } from '../testing.js';
import { matchBanned } from './banned.js';
import { BUILTIN_BANNED_WORDS, syncBuiltinBannedWords } from './banned-list.js';

const active = BUILTIN_BANNED_WORDS.filter((w) => w.active !== false);
const all = BUILTIN_BANNED_WORDS;

describe('built-in banned words', () => {
  it('has no duplicates (the table is unique on lower(term))', () => {
    const terms = all.map((w) => w.term.toLowerCase());
    expect(new Set(terms).size).toBe(terms.length);
  });

  it.each([
    'Kinderpornos tauschen',
    'free CH1LD P0RN here',
    'pédopornographie',
    'Sieg Heil!',
    'heil-hitler',
    'Juden raus',
    'Ausländer raus!',
    'you n1gger',
    'Judensau',
  ])('blocks %j', (text) => expect(matchBanned(text, active)).not.toBeNull());

  it.each([
    // Security vocabulary must stay usable on a site about hacking.
    'Exploit development, red teaming, phishing simulations and attack paths',
    'How to spot crypto scams and fake wallet pages',
    // Names, compounds and sentences that only look close.
    'Nigg Erika und Nigg Erwin aus Zürich',
    'Nach dem Sieg heilt die Wunde',
    'Kinder, Porträts und Familienfotos',
    'Zigeunerschnitzel mit Pommes',
    'A chink in the armour of Spic and Span',
    'Raccoon photos and a white power bank',
    'Our 1488 customers in 2026',
  ])('lets %j through', (text) => expect(matchBanned(text, active)).toBeNull());

  it('keeps scam lures off at first, so awareness posts can quote them', () => {
    const scam = all.filter((w) => w.category === 'scam');
    expect(scam.length).toBeGreaterThan(0);
    expect(scam.every((w) => w.active === false)).toBe(true);
    expect(matchBanned('Never enter your seed phrase on a website', active)).toBeNull();
    expect(matchBanned('Never enter your seed phrase on a website', all)).toBe(
      'enter your seed phrase',
    );
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('syncBuiltinBannedWords (integration)', () => {
  let database: Database;
  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(() => database?.close());
  beforeEach(() => truncateAll(database));

  it('adds the list once, keeps switches and own words, drops terms no longer shipped', async () => {
    const { db } = database;
    await db.insert(bannedWords).values({ term: 'Kike', match: 'word', category: 'mine' });

    const first = await syncBuiltinBannedWords(db);
    expect(first.added).toBe(all.length - 1);
    const kike = await db.select().from(bannedWords).where(eq(bannedWords.term, 'Kike'));
    expect(kike[0]).toMatchObject({ builtin: false, category: 'mine' });
    const seed = await db
      .select()
      .from(bannedWords)
      .where(eq(bannedWords.term, 'enter your seed phrase'));
    expect(seed[0]).toMatchObject({ builtin: true, active: false, category: 'scam' });

    // A superadmin turns a term off; the next deploy leaves it off.
    await db.update(bannedWords).set({ active: false }).where(eq(bannedWords.term, 'lolicon'));
    expect(await syncBuiltinBannedWords(db)).toEqual({ added: 0, removed: 0 });
    const loli = await db.select().from(bannedWords).where(eq(bannedWords.term, 'lolicon'));
    expect(loli[0]!.active).toBe(false);

    // A shorter list removes built-in terms only.
    const shorter = all.filter((w) => w.term !== 'lolicon');
    expect(await syncBuiltinBannedWords(db, shorter)).toEqual({ added: 0, removed: 1 });
    expect(await db.select().from(bannedWords).where(eq(bannedWords.term, 'Kike'))).toHaveLength(1);
  });
});
