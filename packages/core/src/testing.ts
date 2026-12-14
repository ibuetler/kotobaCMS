import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './db/client.js';
import { runMigrations } from './db/migrate.js';

/** Test helper: a migrated, disposable database from TEST_DATABASE_URL (schema is wiped). */
export async function createTestDatabase(url: string): Promise<Database> {
  // Pool size 1 also guards against migrations deadlocking on their own lock.
  const database = createDatabase(url, 1);
  await database.pool.query('drop schema if exists public cascade; create schema public;');
  await database.pool.query('drop schema if exists drizzle cascade;');
  await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
  return database;
}

export async function truncateAll(database: Database): Promise<void> {
  const { rows } = await database.pool.query<{ tablename: string }>(
    "select tablename from pg_tables where schemaname = 'public'",
  );
  if (rows.length) {
    await database.db.execute(
      sql.raw(
        `truncate ${rows.map((r) => `"${r.tablename}"`).join(', ')} restart identity cascade`,
      ),
    );
  }
}
