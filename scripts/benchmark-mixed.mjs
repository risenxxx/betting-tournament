// Optional load test of the whole application: `pnpm benchmark:mixed [profile...] [--option=value...]`.
// It starts disposable PostgreSQL and RabbitMQ containers and the compiled app as a separate process. It never reads
// the configured database. See BENCHMARKS.md for the method, the profiles and the results.
//
// The load is open-loop: every request and event has a planned time, and latency counts from that time. A slow
// response therefore does not delay the next request and cannot hide the waiting (coordinated omission).
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { Agent, get } from 'node:http';
import { createServer } from 'node:net';
import { cpus, totalmem } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { CompiledQuery, sql } from 'kysely';
import { Connection } from 'rabbitmq-client';
import { GenericContainer, Wait } from 'testcontainers';
import { createDb } from '../dist/db/database.js';
import { migrateToLatest } from '../dist/db/migrate.js';
import { LeaderboardService } from '../dist/leaderboard/leaderboard.service.js';
import { DEAD_LETTER_QUEUE, declareTopology, EXCHANGE, QUEUE } from '../dist/messaging/topology.js';
import { findMismatches, rebuildScores } from '../dist/scoring/reconcile.js';

const DEFAULTS = {
  players: 100_000,
  events: 0, // per second
  rps: 0,
  duration: 60, // seconds, without the warm-up
  warmup: 10,
  burst: 0, // events per second instead of `events`, for `burst-duration` seconds in the middle
  'burst-duration': 10,
  'hot-players': 0, // these players get 90% of the bets
  'distinct-totals': 1_000_000, // a small number makes large groups of equal totals
  bottom: 0.2, // share of requests for one of the last 100 players
  prefetch: 10,
  seed: 1,
  repeat: 1,
  'drain-timeout': 120,
};
const PROFILES = {
  read: { rps: 50 },
  write: { events: 500 },
  mixed: { events: 500, rps: 100, duration: 120 },
  hot: { events: 500, rps: 50, 'hot-players': 5 },
  contention: { players: 300_000, events: 1_000, rps: 100, duration: 120 },
  large: { players: 1_000_000, events: 100, rps: 50 },
  ties: { events: 100, rps: 50, 'distinct-totals': 10 },
  bottom: { rps: 50, bottom: 1 },
  burst: { events: 200, rps: 50, burst: 3_000 },
  smoke: { players: 1_000, events: 100, rps: 20, duration: 5, warmup: 2 },
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ...Object.fromEntries(Object.keys(DEFAULTS).map((name) => [name, { type: 'string' }])),
    json: { type: 'string' }, // file for the full results
    statements: { type: 'boolean' }, // also print the most expensive SQL statements
    explain: { type: 'boolean' }, // a diagnostic run: explains the position query under load, which adds load itself
  },
});
const overrides = Object.fromEntries(
  Object.entries(values)
    .filter(([name]) => name in DEFAULTS)
    .map(([name, value]) => [name, value.trim() === '' ? NaN : Number(value)]),
);
const names = positionals.length > 0 ? positionals : ['mixed'];
const MAY_BE_ZERO = new Set(['events', 'rps', 'warmup', 'burst', 'hot-players', 'seed']);
const isValid = ([name, value]) =>
  name === 'bottom' ? value >= 0 && value <= 1 : Number.isInteger(value) && value >= (MAY_BE_ZERO.has(name) ? 0 : 1);
if (
  names.some((name) => !Object.hasOwn(PROFILES, name)) ||
  !Object.entries(overrides).every(isValid) ||
  overrides.prefetch > 65_535
) {
  console.error(`Usage: pnpm benchmark:mixed [${Object.keys(PROFILES).join('|')}...] [--option=value...]`);
  console.error(
    `Whole numbers: ${Object.keys(DEFAULTS).join(', ')} (bottom: a share from 0 to 1); also --json=FILE, --statements and --explain`,
  );
  process.exit(1);
}

const runs = names.map((name) => ({ name, options: { ...DEFAULTS, ...PROFILES[name], ...overrides } }));
if (runs.some(({ options }) => options['hot-players'] > options.players)) {
  console.error('hot-players cannot be more than players');
  process.exit(1);
}

const START = Date.UTC(2026, 0, 1);
const RETRY = { DELIVERY_LIMIT: 10, RETRY_DELAY_MS: 1_000 };
const RATES = { USD: '1', EUR: '1.08', GBP: '1.27', JPY: '0.0067' };
/** The independent model counts in integers: 1 USD = 1,000,000 units = cents * rate with 4 decimals. */
const RATE_UNITS = { USD: 10_000n, EUR: 10_800n, GBP: 12_700n, JPY: 67n };
const CURRENCIES = Object.keys(RATES);
const MAX_OPEN_REQUESTS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;
const SAMPLE_MS = 250;
const EXPLAIN_PAUSE_MS = 2_000;

const now = () => performance.timeOrigin + performance.now();
const seedCents = (n, options) => 100 + ((n * 7_919 + options.seed) % options['distinct-totals']);
const seedTime = (n) => START + ((n * 104_729) % 2_000_000) * 1_000;

function randomFrom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function percentile(sorted, p) {
  return sorted.length === 0 ? null : sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}
/** The share of the items that match, 0 for no items. */
function share(list, matches) {
  return list.length === 0 ? 0 : list.filter(matches).length / list.length;
}
function latency(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const [p50, p95, p99, max] = [50, 95, 99, 100].map((p) => percentile(sorted, p));
  return { p50, p95, p99, max };
}

const describe = (...fields) => fields.map(String).join(' ');
const keyOf = ({ type, body }) => `${type} ${body.betId}`;

/** Planned times in ms from the start. `rateAt` gives the rate for a second. */
function plan(seconds, rateAt) {
  const times = [];
  for (let second = 0; second < seconds; second++) {
    const rate = rateAt(second);
    for (let n = 0; n < rate; n++) times.push((second + n / rate) * 1_000);
  }
  return times;
}

/** About 80% settlements (a fifth of them lost), 15% rollbacks of recent bets and 5% copies of recent events. */
function planEvents(options, times) {
  const random = randomFrom(options.seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const recentBets = [];
  const recent = [];
  const bets = new Map();
  const hot = options['hot-players'];
  const events = times.map((time, n) => {
    const kind = random();
    if (kind < 0.05 && recent.length > 0) return { ...pick(recent), time, copy: true };
    let event;
    if (kind < 0.2 && recentBets.length > 0) {
      const [betId] = recentBets.splice(Math.floor(random() * recentBets.length), 1);
      const rolledBackAt = new Date(START + 26 * 86_400_000 + n).toISOString();
      bets.get(betId).rolledBackAt = rolledBackAt;
      event = { type: 'bet.rollback', body: { betId, rolledBackAt } };
    } else {
      const betId = `run-${n}`;
      const number = Math.floor(random() * (hot > 0 && random() < 0.9 ? hot : options.players)) + 1;
      const currency = pick(CURRENCIES);
      const cents = random() < 0.2 ? 0 : Math.floor(random() * 10_000) + 1;
      const digits = String(cents).padStart(3, '0');
      const settledAt = new Date(START + 25 * 86_400_000 + n).toISOString();
      const units = BigInt(cents) * RATE_UNITS[currency];
      bets.set(betId, { player: `player-${number}`, currency, cents, units, settledAt, rolledBackAt: null });
      const winAmount = `${digits.slice(0, -2)}.${digits.slice(-2)}`;
      event = {
        type: 'bet.settled',
        body: { betId, playerId: `player-${number}`, currency, stake: '1', winAmount, settledAt },
      };
      recentBets.push(betId);
      if (recentBets.length > 500) recentBets.shift();
    }
    recent.push(event);
    if (recent.length > 500) recent.shift();
    return { ...event, time, copy: false };
  });
  return { events, bets };
}

/** Starts each item at its planned time, whatever the earlier ones do. Returns the delays of the generator itself. */
async function openLoop(startedAt, times, fire) {
  const delays = [];
  let next = 0;
  while (next < times.length) {
    while (next < times.length && times[next] <= now() - startedAt) {
      delays.push(now() - startedAt - times[next]);
      fire(next, startedAt + times[next]);
      next += 1;
    }
    await sleep(1);
  }
  return delays;
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

/** The compiled app in its own process, so that it does not share an event loop with the load generator. */
async function startApp(urls, options, onOutcome) {
  const port = await freePort();
  const child = spawn(process.execPath, ['dist/main.js'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      DATABASE_URL: urls.database,
      RABBITMQ_URL: urls.rabbitmq,
      PORT: String(port),
      PREFETCH: String(options.prefetch),
      LOCK_TIMEOUT_MS: '3000',
      STATEMENT_TIMEOUT_MS: '10000',
      DELIVERY_LIMIT: String(RETRY.DELIVERY_LIMIT),
      RETRY_DELAY_MS: String(RETRY.RETRY_DELAY_MS),
      TOURNAMENT_START: new Date(START).toISOString(),
      TOURNAMENT_END: new Date(Date.UTC(2026, 1, 1)).toISOString(),
      USD_RATES: JSON.stringify(RATES),
    },
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line.includes('"outcome"')) onOutcome(JSON.parse(line));
  });
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), sleep(10_000, undefined, { ref: false })]);
    child.kill('SIGKILL');
  };
  const url = `http://127.0.0.1:${port}/leaderboard`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt > 300) {
      await stop();
      throw new Error('the app did not start');
    }
    const ok = await fetch(url).then(
      async (response) => (await response.text(), response.ok),
      () => false,
    );
    if (ok) break;
    await sleep(100);
  }
  return {
    url,
    stop,
    /** CPU seconds used so far, and resident memory in MiB. */
    usage() {
      const [time, rss] = execFileSync('ps', ['-o', 'time=,rss=', '-p', String(child.pid)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/);
      const seconds = time.split(/[:-]/).reduce((total, part) => total * 60 + Number(part), 0);
      return { at: now(), cpu: seconds, memory: Number(rss) / 1024 };
    },
  };
}

async function containerUsage(container) {
  const { output } = await container.exec(['cat', '/sys/fs/cgroup/cpu.stat', '/sys/fs/cgroup/memory.current']);
  return {
    at: now(),
    cpu: Number(/usage_usec (\d+)/.exec(output)[1]) / 1e6,
    memory: Number(output.trim().split('\n').at(-1)) / 2 ** 20,
  };
}

/** One winning bet per player, so that the scores can be rebuilt from `bets` like in production. */
async function seedPlayers(db, options) {
  await sql`TRUNCATE bets, player_scores`.execute(db);
  await sql`
    INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, rate_applied, win_usd, status, settled_at, payload_hash)
    SELECT 'seed-' || n, 'player-' || n, 'USD', 1, cents / 100.0, 1, cents / 100.0, 'settled',
           ${new Date(START).toISOString()}::timestamptz + (n::bigint * 104729 % 2000000) * interval '1 second', 'seed'
    FROM (
      SELECT n, 100 + (n::bigint * 7919 + ${sql.lit(options.seed)}) % ${sql.lit(options['distinct-totals'])} AS cents
      FROM generate_series(1, ${sql.lit(options.players)}) AS n
    ) AS players
  `.execute(db);
  await rebuildScores(db);
  await sql`VACUUM ANALYZE bets, player_scores`.execute(db);
  await sql`CHECKPOINT`.execute(db);
}

/** All players in the order of the leaderboard, from the model alone. Every seeded player has at least 1 point. */
function expectedRanking(options, bets) {
  const players = new Map();
  for (let n = 1; n <= options.players; n++) {
    players.set(`player-${n}`, { units: BigInt(seedCents(n, options)) * 10_000n, changedAt: seedTime(n) });
  }
  for (const { player, units, settledAt, rolledBackAt } of bets.values()) {
    if (rolledBackAt !== null || units === 0n) continue;
    const score = players.get(player);
    score.units += units;
    score.changedAt = Math.max(score.changedAt, Date.parse(settledAt));
  }
  return [...players]
    .map(([playerId, { units, changedAt }]) => ({ playerId, units, changedAt }))
    .toSorted((a, b) => {
      if (a.units !== b.units) return a.units > b.units ? -1 : 1;
      return a.changedAt - b.changedAt || (a.playerId < b.playerId ? -1 : 1);
    })
    .map(({ playerId, units }, index) => ({ rank: index + 1, playerId, points: String(units / 1_000_000n) }));
}

/** Asks for players all over the ranking when nothing changes any more. Returns the number of wrong answers. */
async function verifyLeaderboard(url, options, bets) {
  const ranking = expectedRanking(options, bets);
  const top = JSON.stringify(ranking.slice(0, 100));
  const random = randomFrom(options.seed + 2);
  const ranks = new Set([1, 2, 99, 100, 101, 102, ranking.length - 1, ranking.length]);
  for (let n = 0; n < 100; n++) ranks.add(Math.floor(random() * ranking.length) + 1);
  let wrong = 0;
  for (const rank of ranks) {
    const expected = ranking[rank - 1];
    if (expected === undefined) continue; // fewer players than that
    const response = await fetch(url, { headers: { 'x-player-id': expected.playerId } });
    const body = response.ok ? await response.json().catch(() => null) : null;
    const matches = body?.me?.rank === rank && body.me.points === expected.points && sameTop(body.top, top);
    if (!matches) wrong += 1;
  }
  return wrong;
}
const sameTop = (top, expected) =>
  Array.isArray(top) &&
  JSON.stringify(top.map(({ rank, playerId, points }) => ({ rank, playerId, points }))) === expected;

/** What every answer must fulfil while scores change. Cheap, and done after the latency is taken. */
function isPlausible(text, playerId, options) {
  try {
    return hasPlausibleRanks(JSON.parse(text), playerId, options);
  } catch {
    return false; // not JSON, or without the expected fields
  }
}
function hasPlausibleRanks({ top, me }, playerId, options) {
  if (top.length !== Math.min(100, options.players)) return false;
  for (const [index, row] of top.entries()) {
    if (row.rank !== index + 1) return false;
    if (index > 0 && BigInt(row.points) > BigInt(top[index - 1].points)) return false;
  }
  if (playerId === undefined) return me === null;
  const inTop = top.find((row) => row.playerId === playerId);
  if (inTop) return me.rank === inTop.rank && me.points === inTop.points;
  return me.rank > top.length && me.rank <= options.players && BigInt(me.points) <= BigInt(top.at(-1).points);
}

/** The SQL statements of the app so far. The benchmark itself only sends monitoring queries meanwhile, which are left out. */
async function statementCounters(db) {
  const { rows } = await sql`
    SELECT queryid::text AS id, sum(calls)::float8 AS calls, sum(total_exec_time)::float8 AS ms,
           left(regexp_replace(min(query), '\\s+', ' ', 'g'), 100) AS query
    FROM pg_stat_statements
    WHERE query NOT LIKE '%pg_stat_%'
    GROUP BY queryid
  `.execute(db);
  return new Map(rows.map((row) => [row.id, row]));
}
/** The position query exactly as the app builds it, so that the diagnosis cannot drift away from the code. */
async function positionQuery(db, playerId) {
  let compiled;
  const capture = {
    transformQuery({ node, queryId }) {
      compiled = db.getExecutor().compileQuery(node, queryId);
      return node;
    },
    transformResult: async ({ result }) => result,
  };
  await new LeaderboardService(db).standing(db.withPlugin(capture), playerId);
  return compiled;
}
/** Players near these positions at the start. Their positions change only a little during a run. */
function representativePlayers(options) {
  const order = Array.from({ length: options.players }, (_, index) => index + 1).toSorted(
    (a, b) => seedCents(b, options) - seedCents(a, options) || seedTime(a) - seedTime(b),
  );
  return [0.01, 0.25, 0.5, 1].map((part) => {
    const position = Math.ceil(options.players * part);
    return { position, playerId: `player-${order[position - 1]}` };
  });
}
/** Runs the position query of one player and adds up what its index scans did. */
async function explainPosition(db, playerId) {
  const { sql: text, parameters } = await positionQuery(db, playerId);
  const { rows } = await db.executeQuery(
    CompiledQuery.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, [...parameters]),
  );
  const [explained] = rows[0]['QUERY PLAN'];
  const scans = [];
  const visit = (node) => {
    if (node['Index Name'] === 'player_scores_ranking_idx') scans.push(node);
    node.Plans?.forEach(visit);
  };
  visit(explained.Plan);
  const sum = (value) => scans.reduce((total, node) => total + value(node) * node['Actual Loops'], 0);
  return {
    ms: explained['Execution Time'],
    entries: sum((node) => node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)),
    // Already a total of all loops, unlike the numbers of rows.
    heapFetches: scans.reduce((total, node) => total + (node['Heap Fetches'] ?? 0), 0),
    buffers: explained.Plan['Shared Hit Blocks'] + explained.Plan['Shared Read Blocks'],
    scans: [...new Set(scans.map((node) => node['Node Type']))].join(', '),
  };
}
function explainSummary(samples) {
  return Object.values(Object.groupBy(samples, ({ position }) => position)).map((list) => {
    const middle = (name) =>
      percentile(
        list.map((sample) => sample[name]).toSorted((a, b) => a - b),
        50,
      );
    return {
      position_at_start: list[0].position,
      samples: list.length,
      ms: round(middle('ms')),
      index_entries: middle('entries'),
      heap_fetches: middle('heapFetches'),
      buffers: middle('buffers'),
      scans: list[0].scans,
    };
  });
}
/**
 * For the whole workload, not for one query, because the top 100 reads the same index. `--explain` shows the position
 * query alone. Index entries of the ranking index that were read, and how many of them also needed a visit to the table. The second
 * number is a lower bound: PostgreSQL does not count visits that find an outdated row version.
 */
async function rankingIndexCounters(db) {
  const { rows } = await sql`
    SELECT idx_tup_read::float8 AS read, idx_tup_fetch::float8 AS fetched
    FROM pg_stat_user_indexes WHERE indexrelname = 'player_scores_ranking_idx'
  `.execute(db);
  return rows[0];
}
function statementsBetween(before, after) {
  const used = [...after.values()]
    .map(({ id, calls, ms, query }) => ({
      calls: calls - (before.get(id)?.calls ?? 0),
      ms: ms - (before.get(id)?.ms ?? 0),
      query,
    }))
    .filter(({ calls }) => calls > 0);
  const total = used.reduce((sum, { ms }) => sum + ms, 0);
  return used
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, 10)
    .map(({ calls, ms, query }) => ({
      calls,
      total_ms: Math.round(ms),
      mean_ms: Number((ms / calls).toFixed(3)),
      share: `${((ms / total) * 100).toFixed(1)}%`,
      query,
    }));
}

/**
 * Compares the database and the logged outcomes with the model. Reconciliation alone would not notice an event that is
 * missing everywhere. `outcomes` has the final outcomes by event, so that a lost event cannot cancel out a repeated one.
 */
async function verify(db, rabbit, options, events, bets, outcomes) {
  const expected = new Map();
  for (let n = 1; n <= options.players; n++) expected.set(`player-${n}`, BigInt(seedCents(n, options)) * 10_000n);
  for (const { player, units, rolledBackAt } of bets.values()) {
    if (rolledBackAt === null) expected.set(player, expected.get(player) + units);
  }
  const scores = await db
    .selectFrom('player_scores')
    .select(['player_id', sql`trim_scale(total_usd * 1000000)::text`.as('units')])
    .execute();
  let wrongTotals = 0;
  for (const { player_id, units } of scores) {
    if (units !== String(expected.get(player_id) ?? 'unknown player')) wrongTotals += 1;
    expected.delete(player_id);
  }
  // A player without a row has no points.
  for (const units of expected.values()) if (units !== 0n) wrongTotals += 1;

  const { rows: stored } = await sql`
    SELECT bet_id, status, player_id, currency, settled_at, rolled_back_at, stake, trim_scale(win_amount * 100)::text AS cents,
           trim_scale(win_usd * 1000000)::text AS units
    FROM bets WHERE bet_id LIKE 'run-%'
  `.execute(db);
  const storedBets = new Map(
    stored.map((row) => [
      row.bet_id,
      describe(
        row.status,
        row.player_id,
        row.currency,
        row.stake,
        row.cents,
        row.units,
        row.settled_at?.toISOString(),
        row.rolled_back_at?.toISOString() ?? null,
      ),
    ]),
  );
  let missingBets = 0;
  let wrongBets = 0;
  for (const [betId, { player, currency, cents, units, settledAt, rolledBackAt }] of bets) {
    const status = rolledBackAt === null ? 'settled' : 'rolled_back';
    if (!storedBets.has(betId)) missingBets += 1;
    else if (storedBets.get(betId) !== describe(status, player, currency, '1', cents, units, settledAt, rolledBackAt))
      wrongBets += 1;
  }

  const published = new Map();
  for (const event of events) published.set(keyOf(event), (published.get(keyOf(event)) ?? 0) + 1);
  const count = { lostDeliveries: 0, extraDeliveries: 0, notAppliedOnce: 0, unexpectedOutcomes: 0 };
  for (const key of new Set([...published.keys(), ...outcomes.keys()])) {
    const seen = outcomes.get(key) ?? [];
    const difference = seen.length - (published.get(key) ?? 0);
    if (difference < 0) count.lostDeliveries -= difference;
    else count.extraDeliveries += difference;
    // Every distinct event changes the stored bet exactly once.
    if (seen.filter((outcome) => outcome === 'applied').length !== 1) count.notAppliedOnce += 1;
    count.unexpectedOutcomes += seen.filter((outcome) => outcome !== 'applied' && outcome !== 'duplicate').length;
  }
  const { messageCount: deadLetters } = await rabbit.queueDeclare({ queue: DEAD_LETTER_QUEUE, passive: true });
  return {
    wrongTotals,
    missingBets,
    wrongBets,
    unknownBets: storedBets.size - (bets.size - missingBets),
    ...count,
    deadLetters,
    reconciliationMismatches: (await findMismatches(db)).length,
  };
}

async function runOnce({ urls, postgres, rabbitContainer, rabbit, db }, options) {
  await rabbit.queuePurge(QUEUE);
  await rabbit.queuePurge(DEAD_LETTER_QUEUE);
  await seedPlayers(db, options);
  const { rows: last } = await sql`
    SELECT player_id FROM player_scores ORDER BY total_usd, last_changed_at DESC, player_id DESC LIMIT 100
  `.execute(db);

  const seconds = options.warmup + options.duration;
  const burstFrom = options.warmup + Math.floor(options.duration / 3);
  const inBurst = (second) =>
    options.burst > 0 && second >= burstFrom && second < burstFrom + options['burst-duration'];
  const eventTimes = plan(seconds, (second) => (inBurst(second) ? options.burst : options.events));
  const { events, bets } = planEvents(options, eventTimes);
  const requestTimes = plan(seconds, () => options.rps);
  const random = randomFrom(options.seed + 1);
  // Without a header, for a player near the bottom, or for a random player.
  const players = requestTimes.map(() => {
    if (random() < options.bottom) return last[Math.floor(random() * last.length)].player_id;
    return random() < 0.2 ? undefined : `player-${Math.floor(random() * options.players) + 1}`;
  });

  const http = {
    ok: 0,
    okInPhase: 0,
    serverErrors: 0,
    timeouts: 0,
    connectionErrors: 0,
    notSent: 0,
    wrongAnswers: 0,
    latencies: [],
    measured: 0,
  };
  const outcomes = {};
  const finalOutcomes = new Map(); // by event
  const eventLatencies = [];
  const waiting = new Map(); // planned time of events that are not processed yet
  const progress = { confirmed: 0, confirmedInPhase: 0, publishErrors: 0, finished: 0, finishedInPhase: 0, lastAt: 0 };
  let startedAt = Infinity;
  const inPhase = (time) => time >= startedAt + options.warmup * 1_000 && time < startedAt + seconds * 1_000;

  const app = await startApp(urls, options, ({ event, betId, outcome, time: loggedAt }) => {
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    if (outcome === 'retried') return;
    // The app logs the system clock, which drifts away from the monotonic clock of the plan.
    const time = loggedAt + now() - Date.now();
    progress.finished += 1;
    progress.lastAt = time;
    if (inPhase(time)) progress.finishedInPhase += 1;
    const key = `${event} ${betId}`;
    finalOutcomes.set(key, [...(finalOutcomes.get(key) ?? []), outcome]);
    const planned = waiting.get(key);
    if (planned === undefined) return;
    waiting.delete(key);
    if (inPhase(planned)) eventLatencies.push(time - planned);
  });
  const publisher = rabbit.createPublisher({ confirm: true });
  const publish = async ({ type, body }) => {
    try {
      await publisher.send({ exchange: EXCHANGE, routingKey: type }, body);
      progress.confirmed += 1;
      if (inPhase(now())) progress.confirmedInPhase += 1;
    } catch {
      progress.publishErrors += 1;
    }
  };
  const agent = new Agent({ keepAlive: true, maxSockets: Infinity });
  let open = 0;
  const request = (playerId, planned) => {
    const measured = inPhase(planned);
    if (measured) http.measured += 1;
    if (open >= MAX_OPEN_REQUESTS) {
      if (measured) http.notSent += 1;
      return Promise.resolve();
    }
    open += 1;
    return new Promise((resolve) => {
      let finished = false;
      const done = (result) => {
        if (finished) return;
        finished = true;
        open -= 1;
        if (result === 'ok' && inPhase(now())) http.okInPhase += 1;
        if (measured) {
          http[result] += 1;
          if (result !== 'connectionErrors') http.latencies.push(now() - planned);
        }
        resolve();
      };
      const headers = playerId === undefined ? {} : { 'x-player-id': playerId };
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const fail = () => done(signal.aborted ? 'timeouts' : 'connectionErrors');
      const req = get(app.url, { agent, headers, signal }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () => {
          done(response.statusCode === 200 ? 'ok' : 'serverErrors');
          if (response.statusCode === 200 && !isPlausible(text, playerId, options)) http.wrongAnswers += 1;
        });
        // Also after an interrupted body, which does not always fail the request.
        response.on('error', fail);
        response.on('close', fail);
      });
      req.on('error', fail);
    });
  };

  const samples = [];
  const sampling = new AbortController();
  const sampler = async () => {
    while (!sampling.signal.aborted) {
      const [{ messageCount }, { rows }] = await Promise.all([
        rabbit.queueDeclare({ queue: QUEUE, passive: true }),
        sql`
          SELECT count(*) FILTER (WHERE state <> 'idle')::int AS busy,
                 count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS blocked
          FROM pg_stat_activity
          WHERE backend_type = 'client backend' AND application_name <> 'benchmark'
        `.execute(db),
      ]);
      samples.push({ at: now(), ready: messageCount, outstanding: progress.confirmed - progress.finished, ...rows[0] });
      await sleep(SAMPLE_MS);
    }
  };

  const explained = [];
  const explainer = async () => {
    const representative = representativePlayers(options);
    await sleep(startedAt + options.warmup * 1_000 - now());
    const isOver = () => now() >= startedAt + seconds * 1_000 || sampling.signal.aborted;
    while (!isOver()) {
      for (const { position, playerId } of representative) {
        if (isOver()) return;
        explained.push({ at: now() - startedAt, position, ...(await explainPosition(db, playerId)) });
      }
      await sleep(EXPLAIN_PAUSE_MS);
    }
  };

  try {
    const pending = [];
    startedAt = now() + 500;
    const measuring = Promise.all([sampler(), values.explain && explainer()]);
    const usage = async () => ({
      app: app.usage(),
      postgres: await containerUsage(postgres),
      rabbitmq: await containerUsage(rabbitContainer),
      statements: values.statements && (await statementCounters(db)),
      ranking: await rankingIndexCounters(db),
    });
    const usageAtStart = sleep(startedAt + options.warmup * 1_000 - now()).then(usage);
    const usageAtEnd = sleep(startedAt + seconds * 1_000 - now()).then(usage);

    // A failure is thrown where they are awaited. Until then it must not end the process without the clean-up.
    for (const task of [measuring, usageAtStart, usageAtEnd]) task.catch(() => {});

    const [eventDelays, requestDelays] = await Promise.all([
      openLoop(startedAt, eventTimes, (n, planned) => {
        if (!events[n].copy) waiting.set(keyOf(events[n]), planned);
        pending.push(publish(events[n]));
      }),
      openLoop(startedAt, requestTimes, (n, planned) => pending.push(request(players[n], planned))),
    ]);
    const [before, after] = await Promise.all([usageAtStart, usageAtEnd]);
    const stoppedAt = startedAt + seconds * 1_000;
    const deadline = stoppedAt + options['drain-timeout'] * 1_000;
    const answered = await Promise.race([
      Promise.all(pending).then(() => true),
      sleep(deadline - now(), false, { ref: false }),
    ]);
    while (progress.finished < progress.confirmed && now() < deadline) await sleep(50);
    // Ask the broker too: this number lags some seconds behind, so wait for it.
    let queue;
    do {
      await sleep(500);
      const { output } = await rabbitContainer.exec([
        'rabbitmqctl',
        '--timeout',
        '10',
        '--quiet',
        '--no-table-headers',
        'list_queues',
        'name',
        'messages_ready',
        'messages_unacknowledged',
      ]);
      queue = output
        .split('\n')
        .find((line) => line.startsWith(`${QUEUE}\t`))
        ?.split('\t')
        .slice(1)
        .map(Number);
    } while (!queue?.every((count) => count === 0) && now() < deadline);
    const drained = answered && progress.finished >= progress.confirmed && !!queue?.every((count) => count === 0);
    sampling.abort();
    await measuring;

    const correctness = {
      publishErrors: progress.publishErrors,
      notConfirmed: events.length - progress.confirmed - progress.publishErrors,
      leftInQueue: queue ? queue[0] + queue[1] : 'unknown',
      ...(await verify(db, rabbit, options, events, bets, finalOutcomes)),
      wrongAnswersUnderLoad: http.wrongAnswers,
      wrongAnswersAfterwards: await verifyLeaderboard(app.url, options, bets),
    };
    const phase = samples.filter(({ at }) => inPhase(at));
    const maximum = (name, list = samples) => Math.max(0, ...list.map((sample) => sample[name]));
    const cores = (name) => ((after[name].cpu - before[name].cpu) * 1_000) / (after[name].at - before[name].at);
    const result = {
      http: options.rps > 0 && {
        requestedRps: options.rps,
        achievedRps: http.okInPhase / options.duration,
        ...latency(http.latencies),
        errorRate: 1 - http.ok / http.measured,
        serverErrors: http.serverErrors,
        timeouts: http.timeouts,
        connectionErrors: http.connectionErrors,
        notSent: http.notSent,
      },
      events: events.length > 0 && {
        requestedPerSecond: eventTimes.filter((time) => time >= options.warmup * 1_000).length / options.duration,
        publishedPerSecond: progress.confirmedInPhase / options.duration,
        processedPerSecond: progress.finishedInPhase / options.duration,
        ...latency(eventLatencies),
        outcomes,
        maxReady: maximum('ready'),
        maxOutstanding: maximum('outstanding'),
        drained,
        lastOutcomeSeconds: drained ? Math.max(0, progress.lastAt - stoppedAt) / 1_000 : null,
      },
      database: {
        maxBusyConnections: maximum('busy', phase),
        poolSaturatedShare: share(phase, ({ busy }) => busy >= 20), // the size of the pool, see createDb
        maxBlockedConnections: maximum('blocked', phase),
      },
      cpuCores: { app: cores('app'), postgres: cores('postgres'), rabbitmq: cores('rabbitmq') },
      memoryMiB: { app: after.app.memory, postgres: after.postgres.memory, rabbitmq: after.rabbitmq.memory },
      // Close to 1 when the visibility map is out of date, close to 0 right after a VACUUM.
      tableVisitsPerIndexEntry:
        (after.ranking.fetched - before.ranking.fetched) / (after.ranking.read - before.ranking.read || 1),
      generatorDelay: latency([...eventDelays, ...requestDelays]),
      correctness,
      // Two separate questions: is the state right, and did the load reach the app at all?
      correct: drained && Object.values(correctness).every((count) => count === 0),
      workload: workloadStatus(options, http, events.length > 0 && progress.finishedInPhase === 0),
    };
    if (values.statements) {
      result.statements = statementsBetween(before.statements, after.statements);
    }
    if (values.explain) Object.assign(result, { explained, explainedMedians: explainSummary(explained) });
    return result;
  } finally {
    sampling.abort();
    agent.destroy();
    await app.stop();
    await publisher.close();
  }
}

/** Errors under overload are a result, see the error rate. A load that never got through is not a measurement. */
function workloadStatus(options, http, noEvents) {
  if ((options.rps > 0 && http.ok === 0) || noEvents) return 'failed';
  return http.ok === http.measured ? 'complete' : 'with errors';
}

const round = (value) => (typeof value === 'number' ? Math.round(value * 100) / 100 : value);
const ms = ({ p50, p95, p99, max }) => [p50, p95, p99, max].map((value) => value?.toFixed(1) ?? '-').join(' / ');
function summary({
  http,
  events,
  database,
  tableVisitsPerIndexEntry,
  cpuCores,
  memoryMiB,
  generatorDelay,
  correct,
  workload,
}) {
  return {
    ...(http && {
      'HTTP requested / achieved per s': `${http.requestedRps} / ${round(http.achievedRps)}`,
      'HTTP p50 / p95 / p99 / max, ms': ms(http),
      'HTTP error rate': `${round(http.errorRate * 100)}%`,
      'HTTP 5xx / timeouts / connection errors / not sent': `${http.serverErrors} / ${http.timeouts} / ${http.connectionErrors} / ${http.notSent}`,
    }),
    ...(events && {
      'Events requested / published / processed per s': `${round(events.requestedPerSecond)} / ${round(events.publishedPerSecond)} / ${round(events.processedPerSecond)}`,
      'Event p50 / p95 / p99 / max, ms': ms(events),
      'Event outcomes': JSON.stringify(events.outcomes),
      'Backlog: max ready / max not processed': `${events.maxReady} / ${events.maxOutstanding}`,
      'Last outcome after the end of the load, s': events.drained ? round(events.lastOutcomeSeconds) : 'not drained',
    }),
    'DB connections: max busy / pool full': `${database.maxBusyConnections} / ${round(database.poolSaturatedShare * 100)}%`,
    'DB connections: max waiting for a lock': database.maxBlockedConnections,
    'Ranking index, all queries: entries that needed the table': `>= ${round(tableVisitsPerIndexEntry * 100)}%`,
    'CPU cores: app / postgres / rabbitmq': Object.values(cpuCores).map(round).join(' / '),
    'Memory MiB: app / postgres / rabbitmq': Object.values(memoryMiB).map(Math.round).join(' / '),
    'Generator delay p50 / p95 / p99 / max, ms': ms(generatorDelay),
    Workload: workload === 'failed' ? 'FAILED, the numbers above mean nothing' : workload,
    'Final state and answers': correct ? 'correct' : 'WRONG',
  };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const postgresImage = 'postgres:19.0-alpine3.25';
const rabbitImage = 'rabbitmq:4.4.2-management-alpine';
let started = [];
let rabbit;
let db;
try {
  const starting = await Promise.allSettled([
    new GenericContainer(postgresImage)
      .withEnvironment({ POSTGRES_PASSWORD: 'benchmark' })
      .withExposedPorts(5432)
      .withCommand(values.statements ? ['postgres', '-c', 'shared_preload_libraries=pg_stat_statements'] : ['postgres'])
      .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
      .start(),
    new GenericContainer(rabbitImage)
      .withExposedPorts(5672)
      .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
      .start(),
  ]);
  // Both have finished starting here, so a failure of one cannot leave the other behind.
  started = starting.filter(({ status }) => status === 'fulfilled').map(({ value }) => value);
  const failure = starting.find(({ status }) => status === 'rejected');
  if (failure) throw failure.reason;
  const [postgres, rabbitContainer] = started;
  const database = `postgres://postgres:benchmark@${postgres.getHost()}:${postgres.getMappedPort(5432)}/postgres`;
  const urls = {
    database,
    rabbitmq: `amqp://guest:guest@${rabbitContainer.getHost()}:${rabbitContainer.getMappedPort(5672)}`,
  };
  db = createDb(`${database}?application_name=benchmark`);
  await migrateToLatest(db);
  if (values.statements) await sql`CREATE EXTENSION pg_stat_statements`.execute(db);
  rabbit = new Connection(urls.rabbitmq);
  rabbit.on('error', (error) => console.error('rabbitmq connection error of the benchmark:', error.message));
  await declareTopology(rabbit, RETRY);

  const docker = JSON.parse(execFileSync('docker', ['info', '--format', '{{json .}}'], { encoding: 'utf8' }));
  const environment = {
    commit: `${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain') ? ' with local changes' : ''}`,
    host: `${cpus()[0]?.model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB`,
    docker: `${docker.OperatingSystem} ${docker.ServerVersion}, ${docker.NCPU} CPUs, ${Math.round(docker.MemTotal / 2 ** 30)} GiB`,
    node: process.version,
    containers: `${postgresImage}, ${rabbitImage}, default settings, no resource limits`,
  };
  console.log(environment);

  const results = [];
  measuring: for (const { name, options } of runs) {
    for (let repetition = 1; repetition <= options.repeat; repetition++) {
      console.log(`\n${name}, run ${repetition} of ${options.repeat}`, JSON.stringify(options));
      const result = await runOnce({ urls, postgres, rabbitContainer, rabbit, db }, options);
      results.push({ profile: name, repetition, options, ...result });
      for (const [label, value] of Object.entries(summary(result))) console.log(`  ${label.padEnd(58)} ${value}`);
      if (!result.correct) console.log('  ', result.correctness);
      if (result.statements) console.table(result.statements);
      if (result.explainedMedians) {
        console.log('  Position query under load, medians. The numbers above include the cost of this diagnosis.');
        console.table(result.explainedMedians);
      }
      if (result.events && !result.events.drained) {
        // Its events could still arrive and change the next run.
        console.error('Stopped: this run left events behind.');
        break measuring;
      }
    }
  }
  if (values.json) writeFileSync(values.json, `${JSON.stringify({ environment, results }, null, 2)}\n`);
  if (results.some(({ correct, workload }) => !correct || workload === 'failed')) process.exitCode = 1;
} finally {
  await Promise.allSettled([db?.destroy(), rabbit?.close()]);
  await Promise.allSettled(started.map((container) => container.stop()));
}
