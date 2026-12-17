import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { config, connect, truncate } from './support/fixtures.ts';
import { startHarness } from './support/harness.ts';

const db = connect();
let harness: Awaited<ReturnType<typeof startHarness>>;

beforeAll(async () => {
  harness = await startHarness();
  await truncate(db);
});
afterAll(async () => {
  await harness.close();
  await db.destroy();
});

// A short random part could repeat between runs, and new bets would then look like duplicates or conflicts.
it('uses a full UUID in the bet ids of a run', async () => {
  await promisify(execFile)('node', ['src/cli/produce.ts', 'duplicates'], {
    env: {
      ...process.env,
      RABBITMQ_URL: config.RABBITMQ_URL,
      DELIVERY_LIMIT: String(config.DELIVERY_LIMIT),
      RETRY_DELAY_MS: String(config.RETRY_DELAY_MS),
      TOURNAMENT_START: config.TOURNAMENT_START.toISOString(),
      TOURNAMENT_END: config.TOURNAMENT_END.toISOString(),
    },
  });
  await harness.waitForLog(3);
  const bets = await db.selectFrom('bets').select('bet_id').execute();
  expect(bets).toEqual([{ bet_id: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}-1$/) }]);
});
