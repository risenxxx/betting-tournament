import type { Config } from '../config.ts';
import type { Db } from '../db/database.ts';

/**
 * One database holds one tournament. The first start records the window and every later start
 * must have the same one, otherwise points of two tournaments would be added up.
 */
export async function claimDatabase(db: Db, config: Config): Promise<void> {
  // Of several first starts one inserts the row; the others wait for it and compare.
  await db
    .insertInto('tournament')
    .values({ starts_at: config.TOURNAMENT_START.toISOString(), ends_at: config.TOURNAMENT_END.toISOString() })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const recorded = await db.selectFrom('tournament').select(['starts_at', 'ends_at']).executeTakeFirstOrThrow();

  const expected = describeWindow(recorded.starts_at, recorded.ends_at);
  const configured = describeWindow(config.TOURNAMENT_START, config.TOURNAMENT_END);
  if (configured !== expected) {
    throw new Error(`This database belongs to the tournament ${expected}, but ${configured} is configured`);
  }
}

function describeWindow(start: Date, end: Date): string {
  return `${start.toISOString()} - ${end.toISOString()}`;
}
