import { sql, type Transaction } from 'kysely';
import type { Config } from '../config.ts';
import type { Database, Db } from '../db/database.ts';

/**
 * One database holds one tournament. The first start records its window and USD rates, and later starts
 * must agree with them: otherwise points of two tournaments would be added up, or equal bets would be
 * worth different points on different instances. A start that is refused records nothing.
 */
export async function claimDatabase(db: Db, config: Config): Promise<void> {
  // READ COMMITTED: after waiting for a parallel start, the comparison must see what it recorded.
  await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (trx) => {
      await claimWindow(trx, config);
      await claimRates(trx, config);
    });
}

async function claimWindow(trx: Transaction<Database>, config: Config): Promise<void> {
  // Of several first starts one inserts the row; the others wait for it and compare.
  await trx
    .insertInto('tournament')
    .values({ starts_at: config.TOURNAMENT_START.toISOString(), ends_at: config.TOURNAMENT_END.toISOString() })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  // The lock makes starts take turns until they commit, so that each one sees the currencies that others add.
  const recorded = await trx
    .selectFrom('tournament')
    .select(['starts_at', 'ends_at'])
    .forUpdate()
    .executeTakeFirstOrThrow();

  const expected = describeWindow(recorded.starts_at, recorded.ends_at);
  const configured = describeWindow(config.TOURNAMENT_START, config.TOURNAMENT_END);
  if (configured !== expected) {
    throw new Error(`This database belongs to the tournament ${expected}, but ${configured} is configured`);
  }
}

/** A recorded rate can be neither changed nor left out. A new currency is added and fixed from then on. */
async function claimRates(trx: Transaction<Database>, config: Config): Promise<void> {
  const rates = JSON.stringify(config.USD_RATES);
  await sql`
    INSERT INTO tournament_rates (currency, usd_rate)
    SELECT key, value::numeric FROM jsonb_each_text(${rates}::jsonb)
    ON CONFLICT (currency) DO NOTHING
  `.execute(trx);

  const configured = sql<string | null>`${rates}::jsonb ->> currency`;
  const changed = await trx
    .selectFrom('tournament_rates')
    .select(['currency', 'usd_rate', configured.as('configured')])
    .where(sql<boolean>`usd_rate IS DISTINCT FROM (${configured})::numeric`)
    .orderBy('currency')
    .execute();
  if (changed.length > 0) {
    const list = changed.map(
      (rate) => `${rate.currency} is ${rate.usd_rate}, configured: ${rate.configured ?? 'none'}`,
    );
    throw new Error(`This database belongs to the tournament with other USD rates: ${list.join('; ')}`);
  }
}

function describeWindow(start: Date, end: Date): string {
  return `${start.toISOString()} - ${end.toISOString()}`;
}
