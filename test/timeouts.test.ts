import { sql } from 'kysely';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { DB, type Db } from '../src/db/database.ts';
import {
  at,
  bet,
  config,
  connect,
  scores,
  settled,
  truncate,
  waitForBlockedQueries,
  withScoresLocked,
} from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

// The app gets short time limits here. `connect()` has none, like the administrative commands.
const db = connect();
let harness: Awaited<ReturnType<typeof startHarness>>;

beforeAll(async () => {
  harness = await startHarness(1, { LOCK_TIMEOUT_MS: 200, STATEMENT_TIMEOUT_MS: 1_000 });
});
beforeEach(() => truncate(db));
afterAll(async () => {
  await harness.close();
  await db.destroy();
});

it('gives up waiting for a lock and counts the bet once after a redelivery', async () => {
  await withScoresLocked(db, async () => {
    await harness.publish('bet.settled', settled());
    await harness.waitForLog(1);
    expect(harness.log[0]).toMatchObject({ outcome: 'retried', err: { code: '55P03' } }); // lock_not_available
    expect(await bet(db)).toBeUndefined(); // the insert into `bets` was rolled back too
  });
  await vi.waitFor(() => expect(harness.outcomes().at(-1)).toBe('applied'), { timeout: 10_000 });
  expect(await scores(db)).toMatchObject([{ player_id: 'alice', total_usd: '10' }]);
  expect(await harness.deadLetterCount()).toBe(0);
});

it('cancels a statement of the app that runs too long', async () => {
  const appDb = harness.app.get<Db>(DB);
  await expect(sql`SELECT pg_sleep(3)`.execute(appDb)).rejects.toMatchObject({ code: '57014' }); // query_canceled
});

it('does not limit connections of the administrative commands', async () => {
  const { rows } = await sql`
    SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement
  `.execute(db);
  expect(rows).toEqual([{ lock: '0', statement: '0' }]);
});

// The real command, with the limits of the app in its environment as in `.env`.
it('lets `reconcile --fix` wait for a lock longer than the limits of the app', async () => {
  await db
    .insertInto('player_scores')
    .values({ player_id: 'extra', total_usd: '1', last_changed_at: at(0) })
    .execute();
  const [reconciling] = await withScoresLocked(db, async () => {
    const command = promisify(execFile)('node', ['src/cli/reconcile.ts', '--fix'], {
      env: { ...process.env, DATABASE_URL: config.DATABASE_URL, LOCK_TIMEOUT_MS: '100', STATEMENT_TIMEOUT_MS: '200' },
    });
    command.catch(() => {}); // a failure is reported below, after the lock is released
    await waitForBlockedQueries(db, 1);
    await sleep(600);
    return [command] as const;
  });
  expect((await reconciling).stdout).toContain('0 mismatch(es)'); // rejects on another exit code than 0
  expect(await scores(db)).toEqual([]);
});
