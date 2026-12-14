import { createDatabase, runMigrations } from '@kotoba/core';
import { migrationsFolder } from './paths.js';

/** One-off migration runner, used by the `migrate` compose service. */
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const database = createDatabase(url, 1);
  try {
    await runMigrations(database, migrationsFolder);
    console.log(`migrations applied from ${migrationsFolder}`);
  } finally {
    await database.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
