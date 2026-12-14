import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import {
  checkSuperadminSetupToken,
  completeSuperadminSetup,
  ensureSuperadmin,
} from './bootstrap.js';
import { users } from './db/schema.js';
import { verifyPassword } from './passwords.js';

// Integration test: needs a disposable Postgres in TEST_DATABASE_URL (see README).
const url = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../drizzle', import.meta.url));
const opts = { username: 'ivan', email: 'admin@example.com', appOrigin: 'https://app.example.com' };

describe.skipIf(!url)('superadmin bootstrap (integration)', () => {
  let database: Database;

  beforeAll(async () => {
    // Pool size 1 also guards against migrations deadlocking on their own lock.
    database = createDatabase(url!, 1);
    await database.pool.query('drop schema if exists public cascade; create schema public;');
    await database.pool.query('drop schema if exists drizzle cascade;');
    await runMigrations(database, migrations);
  });
  afterAll(() => database?.close());
  beforeEach(async () => {
    await database.db.execute(sql`truncate users, email_tokens, audit_log cascade`);
  });

  const tokenOf = (url: string) => url.split('/setup/')[1]!;

  it('reports not_configured without env values', async () => {
    expect(await ensureSuperadmin(database.db, { appOrigin: opts.appOrigin })).toEqual({
      status: 'not_configured',
    });
  });

  it('creates the superadmin and issues a setup link, revoking the previous one', async () => {
    const first = await ensureSuperadmin(database.db, opts);
    expect(first.status).toBe('setup_required');
    if (first.status !== 'setup_required') return;
    expect(first.setupUrl).toMatch(/^https:\/\/app\.example\.com\/setup\/[\w-]{43}$/);

    const second = await ensureSuperadmin(database.db, opts);
    if (second.status !== 'setup_required') throw new Error('expected setup_required');
    expect(second.userId).toBe(first.userId);
    expect(await checkSuperadminSetupToken(database.db, tokenOf(first.setupUrl))).toBeNull();
    expect(await checkSuperadminSetupToken(database.db, tokenOf(second.setupUrl))).toEqual({
      username: 'ivan',
    });
  });

  it('sets the password once and then reports ready', async () => {
    const r = await ensureSuperadmin(database.db, opts);
    if (r.status !== 'setup_required') throw new Error('expected setup_required');
    const token = tokenOf(r.setupUrl);

    expect(await completeSuperadminSetup(database.db, token, 'a very good password')).toBe(true);
    expect(await completeSuperadminSetup(database.db, token, 'another password!!')).toBe(false);

    const [u] = await database.db.select().from(users);
    expect(u!.isSuperadmin).toBe(true);
    expect(u!.isFree).toBe(true);
    expect(await verifyPassword(u!.passwordHash!, 'a very good password')).toBe(true);
    expect((await ensureSuperadmin(database.db, opts)).status).toBe('ready');
  });

  it('rejects expired tokens', async () => {
    const r = await ensureSuperadmin(database.db, { ...opts, now: new Date('2020-01-01') });
    if (r.status !== 'setup_required') throw new Error('expected setup_required');
    expect(await checkSuperadminSetupToken(database.db, tokenOf(r.setupUrl))).toBeNull();
    expect(await completeSuperadminSetup(database.db, tokenOf(r.setupUrl), 'long password!!')).toBe(
      false,
    );
  });

  it('never promotes an existing user', async () => {
    await database.db.insert(users).values({ username: 'IVAN', email: 'other@example.com' });
    expect((await ensureSuperadmin(database.db, opts)).status).toBe('conflict');
  });
});
