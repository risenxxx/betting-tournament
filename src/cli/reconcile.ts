import { DatabaseEnv, loadEnv } from '../config.ts';
import { createDb } from '../db/database.ts';
import { findMismatches, rebuildScores } from '../scoring/reconcile.ts';

const fix = process.argv.includes('--fix');
const db = createDb(loadEnv(DatabaseEnv).DATABASE_URL);
try {
  let mismatches = await findMismatches(db);
  if (mismatches.length > 0) console.table(mismatches);
  if (mismatches.length > 0 && fix) {
    await rebuildScores(db);
    mismatches = await findMismatches(db);
    console.log('player_scores rebuilt from bets');
  }
  console.log(`${mismatches.length} mismatch(es)`);
  process.exitCode = mismatches.length === 0 ? 0 : 1;
} finally {
  await db.destroy();
}
