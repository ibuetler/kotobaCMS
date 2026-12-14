import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Database } from './client.js';

// Arbitrary constant so concurrent starters never run migrations twice.
const MIGRATION_LOCK_ID = 7_401_337;

/** Applies pending migrations from `migrationsFolder` under a Postgres advisory lock. */
export async function runMigrations(database: Database, migrationsFolder: string): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    // Migrate on the same connection that holds the session lock: a second pool
    // connection would deadlock when the pool size is 1.
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    client.release();
  }
}
