import { DatabaseEnv, loadEnv } from '../config.ts';
import { createDb } from '../db/database.ts';
import { migrateToLatest } from '../db/migrate.ts';

const db = createDb(loadEnv(DatabaseEnv).DATABASE_URL);
try {
  const results = await migrateToLatest(db);
  for (const { migrationName, status } of results) console.log(`${migrationName}: ${status}`);
  if (results.length === 0) console.log('No pending migrations');
} finally {
  await db.destroy();
}
