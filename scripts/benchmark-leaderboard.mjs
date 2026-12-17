// Optional benchmark of the leaderboard queries: `pnpm benchmark [players...]`.
// It runs the compiled LeaderboardService against a disposable PostgreSQL container and never
// reads the configured database. Requests are sequential, so this is latency, not throughput.
import { Kysely, PostgresDialect, sql } from 'kysely';
import { cpus } from 'node:os';
import { Pool } from 'pg';
import { GenericContainer, Wait } from 'testcontainers';
import { migrateToLatest } from '../dist/db/migrate.js';
import { LeaderboardService } from '../dist/leaderboard/leaderboard.service.js';

const SAMPLES = 200;
const WARM_UP = 20;
const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [100_000, 300_000, 1_000_000];

if (!sizes.every((players) => Number.isInteger(players) && players > 0)) {
  console.error('Usage: pnpm benchmark [players...], positive integers');
  process.exit(1);
}

const container = await new GenericContainer('postgres:19.0-alpine3.25')
  .withEnvironment({ POSTGRES_PASSWORD: 'benchmark' })
  .withExposedPorts(5432)
  .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
  .start();
const queries = [];
const db = new Kysely({
  dialect: new PostgresDialect({
    pool: new Pool({
      connectionString: `postgres://postgres:benchmark@${container.getHost()}:${container.getMappedPort(5432)}/postgres`,
    }),
  }),
  log: ({ query }) => queries.push(query),
});
const leaderboard = new LeaderboardService(db);

async function seed(players) {
  await sql`TRUNCATE player_scores`.execute(db);
  await sql`
    INSERT INTO player_scores
    SELECT 'player-' || n, (1 + random() * 1000000)::numeric(12, 2), now() - random() * interval '30 days'
    FROM generate_series(1, ${sql.lit(players)}) AS n
  `.execute(db);
  await sql`VACUUM ANALYZE player_scores`.execute(db);
}

async function playerAt(rank) {
  const { rows } = await sql`
    SELECT player_id FROM player_scores
    ORDER BY total_usd DESC, last_changed_at, player_id OFFSET ${rank - 1} LIMIT 1
  `.execute(db);
  return rows[0].player_id;
}

async function measure(playerId) {
  const times = [];
  for (let n = 0; n < WARM_UP + SAMPLES; n++) {
    const start = performance.now();
    await leaderboard.get(playerId);
    if (n >= WARM_UP) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const percentile = (p) => times[Math.ceil((p / 100) * times.length) - 1].toFixed(1);
  return { 'p50 ms': percentile(50), 'p95 ms': percentile(95), 'p99 ms': percentile(99) };
}

/** Plans of exactly the statements that the service sends. */
async function explain(playerId) {
  queries.length = 0;
  await leaderboard.get(playerId);
  const selects = queries.filter((query) => query.sql.startsWith('select'));
  for (const query of selects) {
    const { rows } = await db.executeQuery({ ...query, sql: `EXPLAIN (ANALYZE, BUFFERS) ${query.sql}` });
    console.log(`\n${query.sql}\n${rows.map((row) => `  ${row['QUERY PLAN']}`).join('\n')}`);
  }
}

try {
  await migrateToLatest(db);
  console.log(`${cpus()[0]?.model}, Node.js ${process.version}, ${SAMPLES} samples after ${WARM_UP} warm-up requests`);
  const results = [];
  for (const players of sizes) {
    await seed(players);
    results.push({ players, request: 'top 100, no player', ...(await measure(undefined)) });
    const ranks = [1, 101, Math.ceil(players / 2), players].filter((rank) => rank <= players);
    for (const rank of new Set(ranks)) {
      results.push({ players, request: `top 100 + rank ${rank}`, ...(await measure(await playerAt(rank))) });
    }
    if (players === sizes.at(-1)) await explain(await playerAt(players));
  }
  console.table(results);
} finally {
  await db.destroy();
  await container.stop();
}
