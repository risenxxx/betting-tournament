import { sql } from 'kysely';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/database.ts';
import { createMigrator } from '../src/db/migrate.ts';
import { LeaderboardService } from '../src/leaderboard/leaderboard.service.ts';
import { findMismatches } from '../src/scoring/reconcile.ts';
import { at, config, connect, scores } from './support/fixtures.ts';

// README "Updating to the current tie-break rule": `pnpm migrate` is enough, as in `docker compose up --build`.
const admin = connect();
const url = new URL(config.DATABASE_URL);
url.pathname = '/upgrade';
let db: Db;

beforeAll(async () => {
  await sql`CREATE DATABASE upgrade`.execute(admin);
  db = createDb(url.href);
});
afterAll(async () => {
  await db.destroy();
  await admin.destroy();
});

const migrate = () =>
  promisify(execFile)('node', ['src/cli/migrate.ts'], { env: { ...process.env, DATABASE_URL: url.href } });

/** What the version before migration 0005 left behind. Its rule counted the time of rolled back bets too. */
async function writeOldState() {
  const bet = (id: string, player_id: string, win: string, settledAt: number, rolledBackAt?: number) => ({
    bet_id: id,
    player_id,
    currency: 'EUR',
    stake: '5',
    win_amount: win,
    rate_applied: '1.08',
    win_usd: sql<string>`${win}::numeric * 1.08`,
    status: rolledBackAt === undefined ? ('settled' as const) : ('rolled_back' as const),
    settled_at: at(settledAt),
    rolled_back_at: rolledBackAt === undefined ? null : at(rolledBackAt),
    payload_hash: `hash-${id}`,
  });
  await db
    .insertInto('bets')
    .values([
      bet('a1', 'alice', '10', 12),
      bet('a2', 'alice', '5', 11, 14),
      bet('b1', 'bob', '10', 13),
      bet('c1', 'carol', '0.1', 5),
      bet('c2', 'carol', '20.5', 6),
      bet('d1', 'dave', '3', 10, 11),
      bet('e1', 'erin', '0', 10),
      bet('f1', 'frank', '0.5', 9), // below 1 point: not ranked, but the fraction must not get lost
    ])
    .execute();
  await db
    .insertInto('bets')
    .values({ bet_id: 'tombstone', status: 'rolled_back', rolled_back_at: at(1) })
    .execute();
  await db
    .insertInto('player_scores')
    .values([
      { player_id: 'alice', total_usd: '10.8', last_changed_at: at(14) },
      { player_id: 'bob', total_usd: '10.8', last_changed_at: at(13) },
      { player_id: 'carol', total_usd: '22.248', last_changed_at: at(6) },
      { player_id: 'dave', total_usd: '0', last_changed_at: at(11) },
      { player_id: 'frank', total_usd: '0.54', last_changed_at: at(9) },
    ])
    .execute();
}

const ranking = async () => (await new LeaderboardService(db).get(undefined)).top.map((row) => row.playerId);
const allBets = () => db.selectFrom('bets').selectAll().orderBy('bet_id').execute();
async function indexes() {
  const { rows } = await sql<{ indexdef: string }>`
    SELECT indexdef FROM pg_indexes WHERE tablename = 'bets' AND indexname <> 'bets_pkey' ORDER BY indexname
  `.execute(db);
  return rows.map((row) => row.indexdef);
}

it('applies the current tie-break rule to a database of the previous version', async () => {
  const { error } = await createMigrator(db).migrateTo('0004_index_winning_bets_by_player');
  expect(error).toBeUndefined();
  await writeOldState();
  expect(await ranking()).toEqual(['carol', 'bob', 'alice']);
  expect(await indexes()).toEqual([expect.stringContaining('bets_winning_player_idx')]);
  const bets = await allBets();

  await migrate();

  expect(await scores(db)).toEqual([
    { player_id: 'alice', total_usd: '10.8', last_changed_at: new Date(at(12)) },
    { player_id: 'bob', total_usd: '10.8', last_changed_at: new Date(at(13)) },
    { player_id: 'carol', total_usd: '22.248', last_changed_at: new Date(at(6)) },
    { player_id: 'frank', total_usd: '0.54', last_changed_at: new Date(at(9)) },
  ]);
  expect(await ranking()).toEqual(['carol', 'alice', 'bob']);
  expect(await allBets()).toEqual(bets);
  expect(await indexes()).toEqual([
    'CREATE INDEX bets_active_player_settled_idx ON public.bets USING btree (player_id, settled_at) ' +
      "WHERE ((status = 'settled'::text) AND (win_usd > (0)::numeric))",
  ]);
  expect(await findMismatches(db)).toEqual([]);

  // Only once: a later `pnpm migrate`, which compose runs at every start, leaves the rows alone.
  const version = () => sql`SELECT player_id, xmin::text FROM player_scores ORDER BY player_id`.execute(db);
  const { rows: before } = await version();
  expect((await migrate()).stdout).toContain('No pending migrations');
  expect((await version()).rows).toEqual(before);
});
