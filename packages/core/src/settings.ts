import { eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Config } from './config.js';
import type { DbOrTx } from './db/client.js';
import { settings } from './db/schema.js';

/**
 * Runtime settings the superadmin may change in the admin console (REQUIREMENT.md ADM-7).
 * Secrets stay in `.env`; values here override the matching `.env` defaults.
 */
const label = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/);

export const settingSchemas = {
  /** Monthly token allowance of a site without its own (TOK-3). */
  'tokens.freePerMonth': z.number().int().min(0).max(1_000_000_000),
  /** All sites together per month; null = no cap (TOK-6). */
  'tokens.globalCap': z.number().int().min(1).max(100_000_000_000).nullable(),
  /** Percentage of the allowance at which owners get a warning email. */
  'tokens.warnPercent': z.number().int().min(50).max(99),
  /** Shown to members when their tokens are used up (TOK-4, v1: contact information). */
  'tokens.contact': z.string().trim().min(1).max(500),
  /** DeepL characters per month for all sites together (translation into further languages). */
  'translation.monthlyCharacters': z.number().int().min(0).max(10_000_000_000),
  /** Site labels reserved on top of the built-in list (§3.3). */
  'hostnames.reserved': z.array(label).max(500),
} as const;

export type SettingKey = keyof typeof settingSchemas;
export type Settings = { [K in SettingKey]: z.infer<(typeof settingSchemas)[K]> };
export const SETTING_KEYS = Object.keys(settingSchemas) as SettingKey[];

export function defaultSettings(config: Config): Settings {
  return {
    'tokens.freePerMonth': config.FREE_TOKENS_PER_MONTH,
    'tokens.globalCap': config.AI_GLOBAL_MONTHLY_TOKEN_CAP ?? null,
    'tokens.warnPercent': 80,
    'tokens.contact':
      'Write to the kotobaCMS team to get more tokens; the operator adds them by hand for now.',
    'translation.monthlyCharacters': config.DEEPL_MONTHLY_CHARACTERS,
    'hostnames.reserved': [],
  };
}

/** All settings: stored values where valid, defaults elsewhere. */
export async function loadSettings(db: DbOrTx, config: Config): Promise<Settings> {
  const out = defaultSettings(config) as Record<SettingKey, unknown>;
  const rows = await db
    .select()
    .from(settings)
    .where(inArray(settings.key, SETTING_KEYS as string[]));
  for (const row of rows) {
    const key = row.key as SettingKey;
    const parsed = settingSchemas[key].safeParse(row.value);
    if (parsed.success) out[key] = parsed.data;
  }
  return out as Settings;
}

/** Validates and stores some settings; returns the full set. */
export async function saveSettings(
  db: DbOrTx,
  config: Config,
  changes: Partial<Record<SettingKey, unknown>>,
  now = new Date(),
): Promise<Settings> {
  for (const [key, value] of Object.entries(changes) as [SettingKey, unknown][]) {
    const parsed = settingSchemas[key].parse(value);
    // A JSON null ("no cap"), not SQL NULL: the column is NOT NULL.
    const stored = parsed === null ? sql`'null'::jsonb` : parsed;
    await db
      .insert(settings)
      .values({ key, value: stored as never, updatedAt: now })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value: stored as never, updatedAt: now },
      });
  }
  return loadSettings(db, config);
}

/** Internal bookkeeping values (not shown in the console). */
export async function getMarker(db: DbOrTx, key: string): Promise<unknown> {
  const [row] = await db.select().from(settings).where(eq(settings.key, key)).limit(1);
  return row?.value ?? null;
}

export async function setMarker(db: DbOrTx, key: string, value: unknown, now = new Date()) {
  await db
    .insert(settings)
    .values({ key, value: value as never, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value: value as never, updatedAt: now } });
}
