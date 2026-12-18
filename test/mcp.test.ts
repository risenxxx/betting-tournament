import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { sql } from 'kysely';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { Connection } from 'rabbitmq-client';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { z } from 'zod';
import { createDb } from '../src/db/database.ts';
import { findWriteAccess, grantReadOnly } from '../src/db/readonly-role.ts';
import {
  ensureMonitoringOnly,
  ensureMonitoringUser,
  managementApi,
  ManagementError,
  observeQueue,
} from '../src/mcp/rabbit-management.ts';
import { fitResponse, toolResult } from '../src/mcp/tools/shared.ts';
import {
  DEAD_LETTER_EXCHANGE,
  DEAD_LETTER_QUEUE,
  declareTopology,
  EXCHANGE,
  QUEUE,
} from '../src/messaging/topology.ts';
import { ScoringService } from '../src/scoring/scoring.service.ts';
import { claimDatabase } from '../src/scoring/tournament.ts';
import { at, config, connect, rollback, settled, truncate, whileBlocked } from './support/fixtures.ts';

// The real server process, driven by an MCP client over stdio. It gets the logins that `src/cli/grant-readonly.ts`
// made in the global setup, and nothing of the app: every write below goes through the admin connection.
const admin = connect();
const scoring = new ScoringService(admin, config);

const mcpDatabaseUrl = inject('mcpDatabaseUrl');
const mcpManagementUrl = inject('mcpRabbitmqManagementUrl');
const environment = {
  PATH: process.env['PATH'] ?? '',
  MCP_DATABASE_URL: mcpDatabaseUrl,
  MCP_RABBITMQ_MANAGEMENT_URL: mcpManagementUrl,
};

interface Server {
  client: Client;
  stderr: () => string;
}
const servers: Server[] = [];

// The server reads `.env.mcp` of its working directory. An empty one keeps the tests apart from a file of the developer.
const emptyDirectory = mkdtempSync(join(tmpdir(), 'mcp-test-'));
const entryPoint = resolvePath('src/cli/mcp.ts');

async function startServer(env: Record<string, string> = environment, cwd = emptyDirectory): Promise<Server> {
  const transport = new StdioClientTransport({ command: 'node', args: [entryPoint], env, cwd, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(transport);
  const server = { client, stderr: () => stderr };
  servers.push(server);
  return server;
}

const Json = z.record(z.string(), z.unknown());
type Json = z.output<typeof Json>;

/** A successful call. The text is the same JSON as the structured content, for clients that read only one. */
async function call(name: string, args: Json = {}, { client } = server): Promise<Json> {
  const result = await client.callTool({ name, arguments: args });
  expect({ isError: result.isError ?? false, text: text(result) }).toMatchObject({ isError: false });
  expect(JSON.parse(text(result))).toEqual(result.structuredContent);
  return Json.parse(result.structuredContent);
}

/** A failed call: the text of its error result. */
async function failure(name: string, args: Json = {}, { client } = server): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return text(result);
}

function text(result: { content?: unknown }): string {
  const [block] = z.tuple([z.object({ type: z.literal('text'), text: z.string() })]).parse(result.content);
  return block.text;
}

/** The size of a tool result as the client receives it, with both representations of the data. */
function resultBytes(result: unknown): number {
  return Buffer.byteLength(JSON.stringify(result));
}

/** A local port that nothing listens on. */
async function closedPort(): Promise<number> {
  const listener = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

let server: Server;

beforeAll(async () => {
  await claimDatabase(admin, config);
  server = await startServer();
});
beforeEach(() => truncate(admin));
afterAll(async () => {
  await Promise.all(servers.map(({ client }) => client.close()));
  await admin.destroy();
});

describe('discovery', () => {
  it('offers exactly four read-only tools with strict inputs and described outputs', async () => {
    const { tools } = await server.client.listTools();
    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      'check_scores_consistency',
      'explain_player_score',
      'get_queue_health',
      'inspect_bet',
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(tool.outputSchema).toMatchObject({ type: 'object' });
      expect(tool.description).toMatch(/read-only/i);
    }
  });

  it('writes nothing but the protocol to stdout, also when it starts without any setting', () => {
    // The client above would have failed on any other line. Here stdin is closed at once, which ends the session.
    const { status, stdout, stderr } = spawnSync('node', [entryPoint], {
      env: { PATH: environment.PATH, DATABASE_URL: config.DATABASE_URL },
      cwd: emptyDirectory,
      encoding: 'utf8',
      input: '',
    });
    expect(stderr).toContain('MCP_DATABASE_URL is not set');
    expect(stderr).toContain('.env.mcp');
    expect({ status, stdout }).toEqual({ status: 0, stdout: '' });
  });
});

describe('the configuration', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'mcp-test-'));
  });
  const write = (settings: Record<string, string>) =>
    writeFileSync(
      join(directory, '.env.mcp'),
      Object.entries(settings)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(''),
    );
  const bare = { PATH: environment.PATH };
  const databaseTools = [
    ['inspect_bet', { betId: 'bet-1' }],
    ['explain_player_score', { playerId: 'alice' }],
    ['check_scores_consistency', {}],
  ] as const;
  const codes = async (started: Server) => {
    const answers = [];
    for (const [name, args] of databaseTools) {
      const result = await started.client.callTool({ name, arguments: args });
      answers.push(result.isError ? Json.parse(JSON.parse(text(result)))['error'] : 'ok');
    }
    return answers;
  };
  const notConfigured = {
    code: 'not_configured',
    message:
      'The diagnostic server has no PostgreSQL login: MCP_DATABASE_URL is not set. Copy .env.mcp.example to ' +
      '.env.mcp in the project directory, or set the variable in the client. The file is read again at the next ' +
      'call, without a restart. This is about the setup and says nothing about the tournament data.',
  };
  const invalid = {
    code: 'invalid_configuration',
    message:
      'A setting of the diagnostic server is not valid; its log on stderr names it. Correct .env.mcp or the ' +
      'variables of the client. The file is read again at the next call. Nothing was read.',
  };
  const refused = {
    code: 'database_login_not_read_only',
    message: 'The configured PostgreSQL login can write, so the server refuses to use it.',
  };

  it('is not needed to start: the tools are listed and answer not_configured until .env.mcp exists', async () => {
    const started = await startServer(bare, directory);
    const { tools } = await started.client.listTools();
    expect(tools).toHaveLength(4);
    expect(await codes(started)).toEqual([notConfigured, notConfigured, notConfigured]);
    expect(await call('get_queue_health', {}, started)).toMatchObject({
      status: 'unavailable',
      reason: 'not_configured',
    });

    // Created after the start. The next call reads it; the client does not reconnect.
    write({ MCP_DATABASE_URL: mcpDatabaseUrl });
    expect(await codes(started)).toEqual(['ok', 'ok', 'ok']);
    expect(await call('get_queue_health', {}, started)).toMatchObject({ reason: 'not_configured' });
    write({ MCP_DATABASE_URL: mcpDatabaseUrl, MCP_RABBITMQ_MANAGEMENT_URL: mcpManagementUrl });
    expect(await call('get_queue_health', {}, started)).toMatchObject({ status: 'ok' });

    // Taken away again.
    rmSync(join(directory, '.env.mcp'));
    expect(await codes(started)).toEqual([notConfigured, notConfigured, notConfigured]);
  });

  it('does not use the settings of the app, from the client or from the file', async () => {
    write({ DATABASE_URL: config.DATABASE_URL });
    const started = await startServer({ ...bare, DATABASE_URL: config.DATABASE_URL }, directory);
    expect(await codes(started)).toEqual([notConfigured, notConfigured, notConfigured]);
  });

  it('with a login that can write is refused at every call, and the corrected file is used', async () => {
    await scoring.settle(settled());
    write({ MCP_DATABASE_URL: config.DATABASE_URL });
    const started = await startServer(bare, directory);
    expect(await codes(started)).toEqual([refused, refused, refused]);
    expect(started.stderr()).toContain('is not read-only: it is a superuser');
    expect(started.stderr()).not.toContain(new URL(config.DATABASE_URL).password);

    write({ MCP_DATABASE_URL: mcpDatabaseUrl });
    expect(await call('inspect_bet', { betId: 'bet-1' }, started)).toMatchObject({ state: 'settled' });

    // A changed login is checked again before any query, also after one that passed.
    write({ MCP_DATABASE_URL: config.DATABASE_URL });
    expect(await codes(started)).toEqual([refused, refused, refused]);
    write({ MCP_DATABASE_URL: mcpDatabaseUrl });
    expect(await codes(started)).toEqual(['ok', 'ok', 'ok']);
  });

  it('prefers the variables of the client to the file', async () => {
    const nowhere = `postgres://mcp_reader:reader-secret@127.0.0.1:${await closedPort()}/postgres`;
    const unavailable = expect.objectContaining({ code: 'database_unavailable' });

    write({ MCP_DATABASE_URL: nowhere, MCP_RABBITMQ_MANAGEMENT_URL: 'http://user:pass@127.0.0.1:1' });
    const fromClient = await startServer(environment, directory);
    expect(await codes(fromClient)).toEqual(['ok', 'ok', 'ok']);
    expect(await call('get_queue_health', {}, fromClient)).toMatchObject({ status: 'ok' });

    write({ MCP_DATABASE_URL: mcpDatabaseUrl });
    const wrongInClient = await startServer({ ...bare, MCP_DATABASE_URL: nowhere }, directory);
    expect(await codes(wrongInClient)).toEqual([unavailable, unavailable, unavailable]);
    // What the client leaves open comes from the file.
    write({ MCP_DATABASE_URL: mcpDatabaseUrl, MCP_RABBITMQ_MANAGEMENT_URL: mcpManagementUrl });
    expect(await call('get_queue_health', {}, wrongInClient)).toMatchObject({ status: 'ok' });
  });

  it.each([
    ['another kind of URL', { MCP_DATABASE_URL: 'mysql://reader:hunter2-secret@127.0.0.1/tournament' }],
    ['text that is no URL', { MCP_DATABASE_URL: 'reader:hunter2-secret@127.0.0.1' }],
    ['a URL without a login', { MCP_DATABASE_URL: 'postgres://127.0.0.1/hunter2-secret' }],
    ['a URL that cannot be parsed', { MCP_DATABASE_URL: 'postgres://reader:hunter2-secret@[' }],
    ['a password that cannot be decoded', { MCP_DATABASE_URL: 'postgres://reader:hunter2-secret%@127.0.0.1/db' }],
    ['a login that cannot be decoded', { MCP_DATABASE_URL: 'postgres://reader%zz:hunter2-secret@127.0.0.1/db' }],
    [
      'a time limit that is no number',
      { MCP_DATABASE_URL: mcpDatabaseUrl, MCP_STATEMENT_TIMEOUT_MS: 'hunter2-secret' },
    ],
    ['no time limit at all', { MCP_DATABASE_URL: mcpDatabaseUrl, MCP_STATEMENT_TIMEOUT_MS: '0' }],
  ])('with %s has a fixed code, and the detail is on stderr only', async (_, settings) => {
    write(settings);
    const started = await startServer(bare, directory);
    expect(await codes(started)).toEqual([invalid, invalid, invalid]);
    expect(started.stderr()).toMatch(/MCP_DATABASE_URL|MCP_STATEMENT_TIMEOUT_MS/);
    expect(started.stderr()).not.toContain('hunter2-secret');

    write({ MCP_DATABASE_URL: mcpDatabaseUrl });
    expect(await codes(started)).toEqual(['ok', 'ok', 'ok']);
  });

  it('that is a directory leaves a service to the client if the client names its URL', async () => {
    mkdirSync(join(directory, '.env.mcp'));
    const complete = await startServer(environment, directory);
    expect(await codes(complete)).toEqual(['ok', 'ok', 'ok']);
    expect(await call('get_queue_health', {}, complete)).toMatchObject({ status: 'ok' });
    expect(complete.stderr()).toContain('.env.mcp cannot be read');

    // The file could have named the broker, and what it says is unknown.
    const half = await startServer({ ...bare, MCP_DATABASE_URL: mcpDatabaseUrl }, directory);
    expect(await codes(half)).toEqual(['ok', 'ok', 'ok']);
    expect(await call('get_queue_health', {}, half)).toMatchObject({ reason: 'invalid_configuration' });
    const none = await startServer(bare, directory);
    expect(await codes(none)).toEqual([invalid, invalid, invalid]);
  });

  it('with a login that owns an enumerated type is refused by the server, not only by the grant', async () => {
    await sql`CREATE TYPE mcp_side_kind AS ENUM ('a')`.execute(admin);
    try {
      await sql`ALTER TYPE mcp_side_kind OWNER TO mcp_reader`.execute(admin);
      write({ MCP_DATABASE_URL: mcpDatabaseUrl });
      const started = await startServer(bare, directory);
      expect(await codes(started)).toEqual([refused, refused, refused]);
      expect(started.stderr()).toContain('it owns the type public.mcp_side_kind');
    } finally {
      await sql`DROP TYPE mcp_side_kind`.execute(admin);
    }
  });

  it.each([
    'amqp://user:hunter2-secret@127.0.0.1',
    'http://user:hunter2-secret%@127.0.0.1',
    'http://user:hunter2-secret@[',
  ])('with the management URL %s, which is not valid, keeps the database tools working', async (url) => {
    write({ MCP_DATABASE_URL: mcpDatabaseUrl, MCP_RABBITMQ_MANAGEMENT_URL: url });
    const started = await startServer(bare, directory);
    const health = await call('get_queue_health', {}, started);
    expect(health).toMatchObject({ status: 'unavailable', reason: 'invalid_configuration', main: null });
    expect(JSON.stringify(health)).not.toContain('hunter2');
    expect(started.stderr()).toContain('MCP_RABBITMQ_MANAGEMENT_URL');
    expect(started.stderr()).not.toContain('hunter2-secret');
    expect(await codes(started)).toEqual(['ok', 'ok', 'ok']);
  });
});

describe('inspect_bet', () => {
  const winAmount = '20.123456789012345678';
  const settle = () => scoring.settle(settled({ currency: 'EUR', stake: '5.50', winAmount }));

  it('reports a missing bet with the tournament window and without a conclusion', async () => {
    await settle();
    expect(await call('inspect_bet', { betId: 'bet-2' })).toEqual({
      betId: 'bet-2',
      state: 'not_found',
      playerId: null,
      currency: null,
      stake: null,
      winAmount: null,
      rateApplied: null,
      winUsd: null,
      settledAt: null,
      rolledBackAt: null,
      storedAt: null,
      contributionUsd: '0',
      contributionReason: null,
      tournamentWindow: { startsAt: '2026-01-01T00:00:00.000000Z', endsAt: '2026-02-01T00:00:00.000000Z' },
      note: expect.stringMatching(/^(?!.*conflict).*does not prove that no event arrived/),
    });
  });

  it('reports a rollback tombstone', async () => {
    await scoring.rollback(rollback());
    expect(await call('inspect_bet', { betId: 'bet-1' })).toMatchObject({
      state: 'tombstone',
      playerId: null,
      winAmount: null,
      winUsd: null,
      settledAt: null,
      rolledBackAt: '2026-01-10T00:01:00.000000Z',
      contributionUsd: '0',
      contributionReason: 'tombstone',
      note: expect.stringContaining('does not prove that no settlement arrived'),
    });
    // A settlement did arrive, outside the window. It is not stored, and the row stays what it was.
    expect(await scoring.settle(settled({ settledAt: '2026-03-01T00:00:00.000Z' }))).toBe('out_of_window');
    expect(await call('inspect_bet', { betId: 'bet-1' })).toMatchObject({ state: 'tombstone', settledAt: null });
  });

  it('reports a settled bet with the applied rate and exact amounts', async () => {
    await settle();
    expect(await call('inspect_bet', { betId: 'bet-1' })).toMatchObject({
      state: 'settled',
      playerId: 'alice',
      currency: 'EUR',
      stake: '5.5',
      winAmount,
      rateApplied: '1.08',
      winUsd: '21.73333333213333333224',
      settledAt: '2026-01-10T00:00:00.000000Z',
      rolledBackAt: null,
      contributionUsd: '21.73333333213333333224',
      contributionReason: 'active_win',
    });
  });

  it('reports a rolled back bet and says that the order of its events is unknown', async () => {
    await settle();
    await scoring.rollback(rollback());
    const rolledBack = await call('inspect_bet', { betId: 'bet-1' });
    expect(rolledBack).toMatchObject({
      state: 'rolled_back',
      winUsd: '21.73333333213333333224',
      rolledBackAt: '2026-01-10T00:01:00.000000Z',
      contributionUsd: '0',
      contributionReason: 'rolled_back',
      note: expect.stringContaining('does not tell whether'),
    });

    await truncate(admin);
    await scoring.rollback(rollback());
    await settle();
    expect(await call('inspect_bet', { betId: 'bet-1' })).toEqual({ ...rolledBack, storedAt: expect.any(String) });
  });
});

describe('explain_player_score', () => {
  async function play() {
    await scoring.settle(settled({ betId: 'usd-1', winAmount: '10.5', settledAt: at(1) }));
    await scoring.settle(settled({ betId: 'eur-1', currency: 'EUR', winAmount: '20', settledAt: at(2) }));
    await scoring.settle(settled({ betId: 'jpy-1', currency: 'JPY', winAmount: '100', settledAt: at(3) }));
    await scoring.settle(settled({ betId: 'lost-1', winAmount: '0', settledAt: at(4) }));
    await scoring.settle(settled({ betId: 'undone-1', currency: 'EUR', winAmount: '7', settledAt: at(5) }));
    await scoring.rollback(rollback({ betId: 'undone-1' }));
    await scoring.settle(settled({ betId: 'bob-1', playerId: 'bob', winAmount: '40' }));
    await scoring.settle(settled({ betId: 'carol-1', playerId: 'carol', winAmount: '0.99' }));
    await scoring.settle(settled({ betId: 'dave-1', playerId: 'dave', winAmount: '0' }));
  }

  it('explains a valid score in several currencies with exact decimals', async () => {
    await play();
    expect(await call('explain_player_score', { playerId: 'alice' })).toEqual({
      playerId: 'alice',
      projectedTotalUsd: '32.77',
      projectedChangedAt: '2026-01-10T00:00:03.000000Z',
      expectedTotalUsd: '32.77',
      expectedChangedAt: '2026-01-10T00:00:03.000000Z',
      consistent: true,
      points: '32',
      fractionalRemainderUsd: '0.77',
      rank: 2,
      rankReason: null,
      byCurrency: [
        { currency: 'EUR', activeWinCount: 1, winAmount: '20', winUsd: '21.6' },
        { currency: 'JPY', activeWinCount: 1, winAmount: '100', winUsd: '0.67' },
        { currency: 'USD', activeWinCount: 1, winAmount: '10.5', winUsd: '10.5' },
      ],
      currencyCount: 3,
      activeWinCount: 3,
      rolledBackCount: 1,
      lostBetCount: 1,
      activeWins: [
        expect.objectContaining({ betId: 'jpy-1', rateApplied: '0.0067', winUsd: '0.67' }),
        expect.objectContaining({ betId: 'eur-1', rateApplied: '1.08', winUsd: '21.6' }),
        expect.objectContaining({ betId: 'usd-1', rateApplied: '1', winUsd: '10.5' }),
      ],
      rolledBack: [
        {
          betId: 'undone-1',
          currency: 'EUR',
          winAmount: '7',
          rateApplied: '1.08',
          winUsd: '7.56',
          settledAt: '2026-01-10T00:00:05.000000Z',
          rolledBackAt: '2026-01-10T00:01:00.000000Z',
        },
      ],
      truncated: false,
    });
  });

  it('gives no rank below one point or without a score, and says which', async () => {
    await play();
    expect(await call('explain_player_score', { playerId: 'carol' })).toMatchObject({
      projectedTotalUsd: '0.99',
      points: '0',
      fractionalRemainderUsd: '0.99',
      rank: null,
      rankReason: 'below_one_point',
      consistent: true,
    });
    for (const playerId of ['dave', 'nobody']) {
      expect(await call('explain_player_score', { playerId })).toMatchObject({
        projectedTotalUsd: null,
        points: '0',
        rank: null,
        rankReason: 'no_score',
        consistent: true,
      });
    }
  });

  it('shows a projection that the admin connection has broken', async () => {
    await play();
    await admin.updateTable('player_scores').set({ total_usd: '42.77' }).where('player_id', '=', 'alice').execute();
    expect(await call('explain_player_score', { playerId: 'alice' })).toMatchObject({
      projectedTotalUsd: '42.77',
      expectedTotalUsd: '32.77',
      consistent: false,
      points: '42',
      rank: 1,
    });
  });

  it('limits both lists and says so', async () => {
    await play();
    await scoring.settle(settled({ betId: 'undone-2', settledAt: at(6) }));
    await scoring.rollback(rollback({ betId: 'undone-2', rolledBackAt: at(90) }));
    const explained = await call('explain_player_score', { playerId: 'alice', limit: 1 });
    expect(explained).toMatchObject({
      activeWinCount: 3,
      rolledBackCount: 2,
      activeWins: [expect.objectContaining({ betId: 'jpy-1' })],
      rolledBack: [expect.objectContaining({ betId: 'undone-2' })],
      truncated: true,
    });
    expect(await call('explain_player_score', { playerId: 'alice', limit: 3 })).toMatchObject({ truncated: false });
  });

  it('keeps a response below 64 KB', async () => {
    // Stored data is not trusted to have the sizes that events have: 200 bets with ids of 300 characters.
    await sql`
      INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, rate_applied, win_usd, status,
                        settled_at, rolled_back_at, payload_hash)
      SELECT lpad(n::text, 300, 'x'), 'big', 'EUR', 1, amount, 1.08, amount * 1.08,
             CASE WHEN n % 2 = 0 THEN 'settled' ELSE 'rolled_back' END,
             ${at(0)}::timestamptz, CASE WHEN n % 2 = 1 THEN ${at(60)}::timestamptz END, 'hash'
      FROM generate_series(1, 200) AS n, LATERAL (SELECT 123456789012345678.123456789012345678 + n AS amount)
    `.execute(admin);

    const result = await server.client.callTool({
      name: 'explain_player_score',
      arguments: { playerId: 'big', limit: 100 },
    });
    const lists = z.looseObject({ activeWins: z.array(z.unknown()), rolledBack: z.array(z.unknown()) });
    const explained = lists.parse(result.structuredContent);
    // The whole result as the client receives it: the data is in it twice, as text and as structured content.
    expect(resultBytes(result)).toBeLessThanOrEqual(64 * 1024);
    expect(resultBytes(result)).toBeGreaterThan(60 * 1024);
    expect(JSON.parse(text(result))).toEqual(result.structuredContent);
    expect(explained).toMatchObject({ activeWinCount: 100, rolledBackCount: 100, truncated: true });
    expect(explained.activeWins.length).toBeLessThan(100);
    expect(explained.activeWins.length).toBeGreaterThan(20);
    expect(Math.abs(explained.activeWins.length - explained.rolledBack.length)).toBeLessThanOrEqual(1);
  });

  it('shortens the longest list first and leaves a response that fits alone', () => {
    const output = { truncated: false, a: ['x'.repeat(40), 'y'.repeat(40), 'z'.repeat(40)], b: ['w'.repeat(40)] };
    expect(fitResponse(structuredClone(output), [], 1_000)).toEqual(output);
    // The limit is for the whole tool result, which holds the data as text and as structured content.
    const fitted = fitResponse(output, [output.a, output.b], 330);
    expect(fitted).toEqual({ truncated: true, a: ['x'.repeat(40)], b: ['w'.repeat(40)] });
    expect(Buffer.byteLength(JSON.stringify(toolResult(fitted)))).toBeLessThanOrEqual(330);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThan(165);
    // Nothing left to drop: the loop ends.
    expect(fitResponse({ truncated: false, a: [] }, [[]], 1)).toEqual({ truncated: false, a: [] });
  });
});

describe('check_scores_consistency', () => {
  /** A wrong total, a missing row and an extra row, made with the admin connection, next to a consistent player. */
  async function breakProjection() {
    for (const playerId of ['wrong-total', 'missing', 'fine']) {
      await scoring.settle(settled({ betId: playerId, playerId, currency: 'EUR', winAmount: '0.5' }));
    }
    await admin
      .updateTable('player_scores')
      .set({ total_usd: '11.5' })
      .where('player_id', '=', 'wrong-total')
      .execute();
    await admin.deleteFrom('player_scores').where('player_id', '=', 'missing').execute();
    await admin
      .insertInto('player_scores')
      .values({ player_id: 'extra', total_usd: '1', last_changed_at: at(7) })
      .execute();
  }

  it('finds nothing in a consistent tournament', async () => {
    await scoring.settle(settled());
    expect(await call('check_scores_consistency')).toEqual({
      scope: 'tournament',
      mismatchCount: 0,
      mismatches: [],
      truncated: false,
    });
  });

  it('reports every mismatch of the tournament with expected and actual values', async () => {
    await breakProjection();
    expect(await call('check_scores_consistency')).toEqual({
      scope: 'tournament',
      mismatchCount: 3,
      mismatches: [
        {
          playerId: 'extra',
          expectedUsd: null,
          actualUsd: '1',
          expectedChangedAt: null,
          actualChangedAt: '2026-01-10T00:00:07.000000Z',
          kind: 'unexpected_row',
        },
        {
          playerId: 'missing',
          expectedUsd: '0.54',
          actualUsd: null,
          expectedChangedAt: '2026-01-10T00:00:00.000000Z',
          actualChangedAt: null,
          kind: 'missing_row',
        },
        {
          playerId: 'wrong-total',
          expectedUsd: '0.54',
          actualUsd: '11.5',
          expectedChangedAt: '2026-01-10T00:00:00.000000Z',
          actualChangedAt: '2026-01-10T00:00:00.000000Z',
          kind: 'total_differs',
        },
      ],
      truncated: false,
    });
  });

  it('checks one player', async () => {
    await breakProjection();
    expect(await call('check_scores_consistency', { playerId: 'missing' })).toMatchObject({
      scope: 'player',
      mismatchCount: 1,
      mismatches: [{ playerId: 'missing', kind: 'missing_row' }],
    });
    for (const playerId of ['fine', 'nobody']) {
      expect(await call('check_scores_consistency', { playerId })).toEqual({
        scope: 'player',
        mismatchCount: 0,
        mismatches: [],
        truncated: false,
      });
    }
  });

  it('limits the list, keeps the count and says so', async () => {
    await breakProjection();
    const limited = await call('check_scores_consistency', { limit: 2 });
    expect(limited).toMatchObject({ mismatchCount: 3, truncated: true });
    expect(limited['mismatches']).toEqual([
      expect.objectContaining({ playerId: 'extra' }),
      expect.objectContaining({ playerId: 'missing' }),
    ]);
    expect(await call('check_scores_consistency', { limit: 3 })).toMatchObject({ mismatchCount: 3, truncated: false });
  });
});

describe('invalid input', () => {
  it.each([
    ['inspect_bet', {}],
    ['inspect_bet', { betId: 'not an id' }],
    ['inspect_bet', { betId: 'x'.repeat(65) }],
    ['inspect_bet', { betId: "x'; DROP TABLE bets; --" }],
    ['inspect_bet', { betId: 7 }],
    ['inspect_bet', { betId: 'bet-1', sql: 'SELECT 1' }],
    ['explain_player_score', { playerId: 'alice', limit: 0 }],
    ['explain_player_score', { playerId: 'alice', limit: 101 }],
    ['explain_player_score', { playerId: 'alice', limit: 1.5 }],
    ['explain_player_score', { limit: 5 }],
    ['check_scores_consistency', { playerId: '' }],
    ['check_scores_consistency', { limit: '5' }],
    ['get_queue_health', { queue: 'another' }],
  ])('is an error result of %s for %j, and the server keeps working', async (name, args) => {
    expect(await failure(name, args)).toMatch(/^Input validation error/);
    expect(await call('inspect_bet', { betId: 'bet-1' })).toMatchObject({ state: 'not_found' });
  });

  it('is an error for an unknown tool', async () => {
    const result = await server.client.callTool({ name: 'run_sql', arguments: { sql: 'SELECT 1' } }).catch(() => null);
    expect(result?.isError ?? true).toBe(true);
  });
});

describe('get_queue_health', () => {
  const rabbit = new Connection(config.RABBITMQ_URL);
  const publisher = rabbit.createPublisher({ confirm: true });
  afterAll(async () => {
    await publisher.close();
    await rabbit.close();
  });
  const fresh = async () => {
    await rabbit.queueDelete(QUEUE);
    await rabbit.queueDelete(DEAD_LETTER_QUEUE);
  };

  it('reports missing queues as unknown, not as empty', async () => {
    await fresh();
    const missing = {
      exists: false,
      consumers: null,
      ready: null,
      unacknowledged: null,
      delayedRetries: null,
      rates: null,
    };
    expect(await call('get_queue_health')).toMatchObject({
      status: 'ok',
      main: { name: QUEUE, ...missing },
      deadLetter: { name: DEAD_LETTER_QUEUE, ...missing },
    });
  });

  it('reports ready messages, the dead-letter queue and that history is unavailable', async () => {
    await fresh();
    await declareTopology(rabbit, config);
    for (let n = 0; n < 3; n++) await publisher.send({ exchange: EXCHANGE, routingKey: 'bet.settled' }, { n });
    await publisher.send({ exchange: DEAD_LETTER_EXCHANGE, routingKey: 'bet.settled' }, { given: 'up' });

    const before = Date.now();
    // The broker refreshes the counters of its management API with a delay.
    const health = await vi.waitFor(
      async () => {
        const observed = await call('get_queue_health');
        expect(observed).toMatchObject({ main: { ready: 3 }, deadLetter: { ready: 1 } });
        return observed;
      },
      { timeout: 20_000, interval: 250 },
    );
    expect(health).toEqual({
      status: 'ok',
      reason: null,
      observedAt: expect.any(String),
      main: {
        name: QUEUE,
        exists: true,
        consumers: 0,
        ready: 3,
        unacknowledged: 0,
        delayedRetries: 0,
        rates: { publish: expect.any(Number), deliver: null },
      },
      deadLetter: {
        name: DEAD_LETTER_QUEUE,
        exists: true,
        consumers: 0,
        ready: 1,
        unacknowledged: 0,
        delayedRetries: 0,
        rates: { publish: expect.any(Number), deliver: null },
      },
      history: expect.stringMatching(/^Unavailable/),
      note: expect.stringContaining('not 0'),
    });
    expect(Date.parse(z.string().parse(health['observedAt']))).toBeGreaterThanOrEqual(before);
    await fresh();
  });
});

describe('unavailable dependencies', () => {
  it('fails the database tools with a fixed code and keeps the queue tool working', async () => {
    const port = await closedPort();
    const broken = await startServer({
      ...environment,
      MCP_DATABASE_URL: `postgres://mcp_reader:hunter2-secret@127.0.0.1:${port}/postgres`,
    });
    for (const [name, args] of [
      ['inspect_bet', { betId: 'bet-1' }],
      ['explain_player_score', { playerId: 'alice' }],
      ['check_scores_consistency', {}],
    ] as const) {
      const error = await failure(name, args, broken);
      expect(JSON.parse(error)).toEqual({
        error: {
          code: 'database_unavailable',
          message: 'PostgreSQL cannot be reached with the configured login. Nothing was read.',
        },
      });
    }
    expect(await call('get_queue_health', {}, broken)).toMatchObject({ status: 'ok' });
    // Nothing of the connection string reaches the client, and the password not even the log.
    expect(broken.stderr()).toContain('database_unavailable');
    expect(broken.stderr()).not.toContain('hunter2-secret');
  });

  it('reports the queues as unavailable and keeps the database tools working', async () => {
    const port = await closedPort();
    const broken = await startServer({
      ...environment,
      MCP_RABBITMQ_MANAGEMENT_URL: `http://mcp_monitor:hunter2-secret@127.0.0.1:${port}`,
    });
    const health = await call('get_queue_health', {}, broken);
    expect(health).toMatchObject({ status: 'unavailable', reason: 'unreachable', main: null, deadLetter: null });
    expect(JSON.stringify(health)).not.toMatch(new RegExp(`hunter2|${port}|127\\.0\\.0\\.1`));
    expect(broken.stderr()).not.toContain('hunter2-secret');
    expect(await call('inspect_bet', { betId: 'bet-1' }, broken)).toMatchObject({ state: 'not_found' });
  });

  it('reports the queues as unavailable for a user that the broker refuses, and without a management URL', async () => {
    const refused = await startServer({
      ...environment,
      MCP_RABBITMQ_MANAGEMENT_URL: mcpManagementUrl.replace('monitor-secret', 'wrong-password'),
    });
    expect(await call('get_queue_health', {}, refused)).toMatchObject({
      status: 'unavailable',
      reason: 'unauthorized',
    });

    const { MCP_RABBITMQ_MANAGEMENT_URL: _, ...withoutBroker } = environment;
    const unconfigured = await startServer({ ...withoutBroker, MCP_RABBITMQ_MANAGEMENT_URL: '' });
    expect(await call('get_queue_health', {}, unconfigured)).toMatchObject({
      status: 'unavailable',
      reason: 'not_configured',
    });
    expect(await call('check_scores_consistency', {}, unconfigured)).toMatchObject({ mismatchCount: 0 });
  });

  it('fails with a fixed code when the login may not read a table', async () => {
    await sql`REVOKE SELECT ON bets FROM mcp_reader`.execute(admin);
    try {
      const error = await failure('inspect_bet', { betId: 'bet-1' });
      expect(JSON.parse(error)).toMatchObject({ error: { code: 'database_access_denied' } });
      expect(error).not.toMatch(/bets|permission denied/);
    } finally {
      await sql`GRANT SELECT ON bets TO mcp_reader`.execute(admin);
    }
    expect(await call('inspect_bet', { betId: 'bet-1' })).toMatchObject({ state: 'not_found' });
  });

  it('cancels a query that waits longer than its own limit, whatever the default of the login is', async () => {
    const impatient = await startServer({ ...environment, MCP_STATEMENT_TIMEOUT_MS: '300' });
    await whileBlocked(
      admin,
      (blocker) => sql`LOCK TABLE bets IN ACCESS EXCLUSIVE MODE`.execute(blocker),
      async () => {
        const error = await failure('inspect_bet', { betId: 'bet-1' }, impatient);
        expect(JSON.parse(error)).toMatchObject({ error: { code: 'query_timeout' } });
      },
    );
    expect(await call('inspect_bet', { betId: 'bet-1' }, impatient)).toMatchObject({ state: 'not_found' });
  });
});

describe('the configured credentials cannot write', () => {
  describe('PostgreSQL', () => {
    const reader = createDb(mcpDatabaseUrl);
    afterAll(() => reader.destroy());
    const denied = { code: '42501' };

    it('reads the application tables and nothing else', async () => {
      await scoring.settle(settled());
      for (const table of ['bets', 'player_scores', 'tournament', 'tournament_rates']) {
        const { rows } = await sql`SELECT * FROM ${sql.table(table)}`.execute(reader);
        expect(rows.length).toBeGreaterThan(0);
      }
      await expect(sql`SELECT * FROM kysely_migration`.execute(reader)).rejects.toMatchObject(denied);
    });

    it('is read-only by default', async () => {
      await expect(sql`DELETE FROM bets`.execute(reader)).rejects.toMatchObject({ code: '25006' });
      const { rows } = await sql<{ statement_timeout: string }>`SHOW statement_timeout`.execute(reader);
      expect(rows).toEqual([{ statement_timeout: '5s' }]);
    });

    it.each([
      `INSERT INTO bets (bet_id, status, rolled_back_at) VALUES ('forged', 'rolled_back', now())`,
      `UPDATE player_scores SET total_usd = total_usd + 1000000`,
      `UPDATE bets SET win_usd = 0`,
      `DELETE FROM bets`,
      `DELETE FROM player_scores`,
      `TRUNCATE bets`,
      `TRUNCATE player_scores`,
      `UPDATE tournament SET ends_at = ends_at + interval '1 year'`,
      `INSERT INTO tournament_rates (currency, usd_rate) VALUES ('XXX', 1000)`,
      `CREATE TABLE notes (id int)`,
      `CREATE TEMPORARY TABLE notes (id int)`,
      `CREATE SCHEMA mine`,
      `DROP TABLE bets`,
      `ALTER TABLE bets DISABLE TRIGGER ALL`,
      `SELECT * FROM bets FOR UPDATE`,
      `ALTER ROLE mcp_reader SUPERUSER`,
      `CREATE ROLE helper`,
      `SET ROLE postgres`,
    ])('is refused by the grants, even after it switches its own defaults off: %s', async (statement) => {
      await scoring.settle(settled());
      const before = await sql`SELECT * FROM bets, player_scores`.execute(admin);

      await reader.connection().execute(async (session) => {
        await sql`SET default_transaction_read_only = off`.execute(session);
        await sql`SET statement_timeout = 0`.execute(session);
        try {
          await expect(sql.raw(statement).execute(session)).rejects.toMatchObject(denied);
        } finally {
          await sql`RESET ALL`.execute(session);
        }
      });
      expect(await sql`SELECT * FROM bets, player_scores`.execute(admin)).toEqual(before);
    });
  });

  describe('RabbitMQ', () => {
    const adminRabbit = new Connection(config.RABBITMQ_URL);
    const publisher = adminRabbit.createPublisher({ confirm: true });
    const monitor = new URL(mcpManagementUrl);
    const api = (path: string, method = 'GET', body?: unknown) =>
      fetch(`${monitor.origin}/api/${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${monitor.username}:${monitor.password}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const queue = encodeURIComponent(QUEUE);
    const depth = async () => (await adminRabbit.queueDeclare({ queue: QUEUE, passive: true })).messageCount;

    beforeAll(async () => {
      await adminRabbit.queueDelete(QUEUE);
      await adminRabbit.queueDelete(DEAD_LETTER_QUEUE);
      await declareTopology(adminRabbit, config);
      await publisher.send({ exchange: EXCHANGE, routingKey: 'bet.settled' }, { kept: true });
    });
    afterAll(async () => {
      await adminRabbit.queueDelete(QUEUE);
      await adminRabbit.queueDelete(DEAD_LETTER_QUEUE);
      await publisher.close();
      await adminRabbit.close();
    });

    it('reads the counters of a queue over HTTP', async () => {
      expect((await api(`queues/%2F/${queue}`)).status).toBe(200);
    });

    it.each([
      [
        'publish',
        `exchanges/%2F/${EXCHANGE}/publish`,
        'POST',
        { properties: {}, routing_key: 'bet.settled', payload: '{}', payload_encoding: 'string' },
      ],
      [
        'publish to the default exchange',
        `exchanges/%2F/amq.default/publish`,
        'POST',
        { properties: {}, routing_key: QUEUE, payload: '{}', payload_encoding: 'string' },
      ],
      ['get', `queues/%2F/${queue}/get`, 'POST', { count: 1, ackmode: 'ack_requeue_false', encoding: 'auto' }],
      ['purge', `queues/%2F/${queue}/contents`, 'DELETE', undefined],
      ['delete the queue', `queues/%2F/${queue}`, 'DELETE', undefined],
      ['declare a queue', `queues/%2F/mine`, 'PUT', { durable: true }],
      ['bind', `bindings/%2F/e/${EXCHANGE}/q/${queue}`, 'POST', { routing_key: 'anything' }],
      ['delete the exchange', `exchanges/%2F/${EXCHANGE}`, 'DELETE', undefined],
      ['create a user', `users/helper`, 'PUT', { password: 'x', tags: 'administrator' }],
      [
        'change its own permissions',
        `permissions/%2F/${monitor.username}`,
        'PUT',
        { configure: '.*', write: '.*', read: '.*' },
      ],
      ['read the definitions with the password hashes', `definitions`, 'GET', undefined],
    ])('cannot %s over HTTP', async (_, path, method, body) => {
      const response = await api(path, method, body);
      // A refused publish is answered with 400 and the AMQP error in the body.
      const refused = response.status === 400 ? /ACCESS_REFUSED/.test(await response.text()) : true;
      expect([400, 401, 403]).toContain(response.status);
      expect(refused).toBe(true);
      expect(await depth()).toBe(1);
    });

    it.each<[string, (rabbit: Connection) => Promise<unknown>]>([
      [
        'publish',
        async (rabbit) => {
          const direct = rabbit.createPublisher({ confirm: true });
          try {
            await direct.send({ exchange: EXCHANGE, routingKey: 'bet.settled' }, {});
          } finally {
            await direct.close().catch(() => {});
          }
        },
      ],
      ['get', (rabbit) => rabbit.basicGet({ queue: QUEUE, noAck: true })],
      [
        'consume',
        async (rabbit) => {
          const consumer = rabbit.createConsumer({ queue: QUEUE, noAck: true }, () => {});
          try {
            await new Promise((_, reject) => consumer.once('error', reject));
          } finally {
            await consumer.close().catch(() => {});
          }
        },
      ],
      ['purge', (rabbit) => rabbit.queuePurge({ queue: QUEUE })],
      ['delete the queue', (rabbit) => rabbit.queueDelete({ queue: QUEUE })],
      ['declare a queue', (rabbit) => rabbit.queueDeclare({ queue: 'mine' })],
      ['bind', (rabbit) => rabbit.queueBind({ exchange: EXCHANGE, queue: QUEUE, routingKey: 'anything' })],
      ['delete the exchange', (rabbit) => rabbit.exchangeDelete({ exchange: EXCHANGE })],
    ])('cannot %s over AMQP', async (_, attempt) => {
      const url = new URL(config.RABBITMQ_URL);
      url.username = monitor.username;
      url.password = monitor.password;
      const rabbit = new Connection({ url: url.href, retryLow: 100, acquireTimeout: 5_000 });
      rabbit.on('error', () => {});
      try {
        await expect(attempt(rabbit)).rejects.toMatchObject({ code: 'ACCESS_REFUSED' });
      } finally {
        await rabbit.close();
      }
      expect(await depth()).toBe(1);
    });
  });
});

describe('start', () => {
  /** The log of a server that was started with this login and has refused a tool call because of it. */
  const start = async (MCP_DATABASE_URL: string) => {
    const started = await startServer({ ...environment, MCP_DATABASE_URL });
    expect(JSON.parse(await failure('inspect_bet', { betId: 'bet-1' }, started))).toEqual({
      error: {
        code: 'database_login_not_read_only',
        message: 'The configured PostgreSQL login can write, so the server refuses to use it.',
      },
    });
    return started.stderr();
  };

  it('is refused with a superuser, such as the login of the app', async () => {
    const stderr = await start(config.DATABASE_URL);
    expect(stderr).toContain('The login of MCP_DATABASE_URL is not read-only: it is a superuser');
    expect(stderr).toContain('pnpm grant-readonly');
    expect(stderr).not.toContain(new URL(config.DATABASE_URL).password);
  });

  it('is refused with a login that can change one application table', async () => {
    await sql`DROP ROLE IF EXISTS mcp_writer`.execute(admin);
    await sql`CREATE ROLE mcp_writer LOGIN PASSWORD 'writer-secret'`.execute(admin);
    await sql`GRANT SELECT ON bets, player_scores, tournament, tournament_rates TO mcp_writer`.execute(admin);
    try {
      for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
        await sql`GRANT ${sql.raw(privilege)} ON player_scores TO mcp_writer`.execute(admin);
        const stderr = await start(mcpDatabaseUrl.replace('mcp_reader:reader-secret', 'mcp_writer:writer-secret'));
        expect(stderr).toContain('is not read-only: it can write public.player_scores.');
        expect(stderr).not.toContain('writer-secret');
        await sql`REVOKE ALL ON player_scores FROM mcp_writer`.execute(admin);
      }
    } finally {
      await sql`DROP OWNED BY mcp_writer`.execute(admin);
      await sql`DROP ROLE mcp_writer`.execute(admin);
    }
  });

  it('makes the same read-only login when the grant runs again, and takes wider grants away', async () => {
    await sql`GRANT INSERT, UPDATE, DELETE, TRUNCATE ON bets TO mcp_reader`.execute(admin);
    await sql`GRANT SELECT ON kysely_migration TO mcp_reader`.execute(admin);
    await sql`ALTER ROLE mcp_reader CREATEDB CREATEROLE`.execute(admin);
    const grant = spawnSync('node', ['src/cli/grant-readonly.ts'], {
      env: {
        PATH: environment.PATH,
        DATABASE_URL: config.DATABASE_URL,
        MCP_DATABASE_URL: mcpDatabaseUrl,
        RABBITMQ_MANAGEMENT_URL: inject('rabbitmqManagementUrl'),
        MCP_RABBITMQ_MANAGEMENT_URL: mcpManagementUrl,
      },
      encoding: 'utf8',
    });
    expect(grant.stderr).toBe('');
    expect(grant.status).toBe(0);
    expect(grant.stdout).not.toMatch(/reader-secret|monitor-secret/);

    const { rows } = await sql<{ privileges: string; attributes: string }>`
      SELECT (SELECT string_agg(table_name || ':' || privilege_type, ' ' ORDER BY table_name, privilege_type)
              FROM information_schema.role_table_grants WHERE grantee = 'mcp_reader') AS privileges,
             (SELECT concat_ws(' ', rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls)
              FROM pg_roles WHERE rolname = 'mcp_reader') AS attributes
    `.execute(admin);
    expect(rows).toEqual([
      {
        privileges: 'bets:SELECT player_scores:SELECT tournament:SELECT tournament_rates:SELECT',
        attributes: 't f f f f f',
      },
    ]);
    expect(await call('inspect_bet', { betId: 'bet-1' }, await startServer())).toMatchObject({ state: 'not_found' });
  });

  describe('the grant command and the server that each URL points to', () => {
    // The same server under another name: the containers listen on localhost.
    const otherName = (url: string) => {
      const changed = new URL(url);
      changed.hostname = changed.hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';
      return changed.href;
    };
    const secrets = /reader-secret|monitor-secret|other-secret|guest:guest|postgres:test/;
    const grant = (env: Record<string, string>, ...flags: string[]) =>
      spawnSync('node', ['src/cli/grant-readonly.ts', ...flags], {
        env: { PATH: environment.PATH, DATABASE_URL: config.DATABASE_URL, ...env },
        encoding: 'utf8',
      });
    const roleExists = async (name: string) => {
      const { rows } = await sql`SELECT FROM pg_roles WHERE rolname = ${name}`.execute(admin);
      return rows.length > 0;
    };
    const userExists = async (name: string) => {
      const url = new URL(inject('rabbitmqManagementUrl'));
      const authorization = `Basic ${Buffer.from(`${url.username}:${url.password}`).toString('base64')}`;
      const { status } = await fetch(`${url.origin}/api/users/${name}`, { headers: { authorization } });
      return status === 200;
    };
    const otherReader = mcpDatabaseUrl.replace('mcp_reader:reader-secret', 'mcp_other:other-secret');
    const otherMonitor = mcpManagementUrl.replace('mcp_monitor:monitor-secret', 'mcp_other:other-secret');
    const cleanUp = async () => {
      await sql`DROP OWNED BY mcp_other`.execute(admin).catch(() => {});
      await sql`DROP ROLE IF EXISTS mcp_other`.execute(admin);
      const url = new URL(inject('rabbitmqManagementUrl'));
      const authorization = `Basic ${Buffer.from(`${url.username}:${url.password}`).toString('base64')}`;
      await fetch(`${url.origin}/api/users/mcp_other`, { method: 'DELETE', headers: { authorization } });
    };
    beforeEach(cleanUp);
    afterAll(cleanUp);

    it('refuses a PostgreSQL URL with another host or port before it changes anything', async () => {
      const elsewhere = new URL(otherReader);
      elsewhere.port = `${await closedPort()}`;
      for (const url of [otherName(otherReader), elsewhere.href]) {
        const { status, stdout, stderr } = grant({
          MCP_DATABASE_URL: url,
          RABBITMQ_MANAGEMENT_URL: inject('rabbitmqManagementUrl'),
          MCP_RABBITMQ_MANAGEMENT_URL: otherMonitor,
        });
        const [made, used] = [new URL(config.DATABASE_URL), new URL(url)];
        expect(stderr).toContain(
          `DATABASE_URL points to PostgreSQL at ${made.hostname}:${made.port}, and MCP_DATABASE_URL at ` +
            `${used.hostname}:${used.port}.`,
        );
        expect(stderr).toContain('--allow-different-endpoints');
        expect(stderr).not.toMatch(secrets);
        expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
      }
      expect(await roleExists('mcp_other')).toBe(false);
      expect(await userExists('mcp_other')).toBe(false);
    });

    it('refuses a management URL with another host or port before it changes anything, PostgreSQL included', async () => {
      const { status, stdout, stderr } = grant({
        MCP_DATABASE_URL: otherReader,
        RABBITMQ_MANAGEMENT_URL: inject('rabbitmqManagementUrl'),
        MCP_RABBITMQ_MANAGEMENT_URL: otherName(otherMonitor),
      });
      expect(stderr).toMatch(
        /RABBITMQ_MANAGEMENT_URL points to RabbitMQ at \S+:\d+, and MCP_RABBITMQ_MANAGEMENT_URL at/,
      );
      expect(stderr).not.toMatch(secrets);
      expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
      expect(await roleExists('mcp_other')).toBe(false);
      expect(await userExists('mcp_other')).toBe(false);
    });

    it('accepts another name of the same servers on request, and proves the result through the second URLs', async () => {
      const { status, stdout, stderr } = grant(
        {
          MCP_DATABASE_URL: otherName(otherReader),
          RABBITMQ_MANAGEMENT_URL: inject('rabbitmqManagementUrl'),
          MCP_RABBITMQ_MANAGEMENT_URL: otherName(otherMonitor),
        },
        '--allow-different-endpoints',
      );
      expect(stderr).toBe('');
      expect(status).toBe(0);
      expect(stdout).toMatch(/PostgreSQL: the login "mcp_other" at \S+:\d+ can read/);
      expect(stdout).toMatch(/RabbitMQ: the user "mcp_other" at \S+:\d+ can read/);
      expect(stdout).not.toMatch(secrets);
    });

    it('prints no success for a server that the diagnostic server would not use', async () => {
      // Allowed to differ, and they do: nothing listens where the second URL points.
      const elsewhere = new URL(otherReader);
      elsewhere.port = `${await closedPort()}`;
      const database = grant({ MCP_DATABASE_URL: elsewhere.href }, '--allow-different-endpoints');
      expect(database.stderr).toContain('but it cannot connect through MCP_DATABASE_URL');
      expect(database.stderr).not.toMatch(secrets);
      expect({ status: database.status, stdout: database.stdout }).toEqual({ status: 1, stdout: '' });

      // A broker that knows the user by another description than the one that was just made, and one that knows it
      // by the same description and is another broker.
      for (const [tag, refusal] of [
        [
          'administrator',
          'does not show it as a reader of queue numbers: user_not_read_only. Do both point to the same broker?',
        ],
        ['management', 'reaches the RabbitMQ cluster "rabbit@elsewhere", and RABBITMQ_MANAGEMENT_URL'],
      ] as const) {
        const impostor = createHttpServer((request, response) => {
          const answer =
            request.url === '/api/whoami'
              ? { name: 'mcp_other', tags: [tag] }
              : request.url === '/api/overview'
                ? { cluster_name: 'rabbit@elsewhere' }
                : [{ name: '/' }];
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
        });
        await new Promise((resolve) => impostor.listen(0, '127.0.0.1', () => resolve(undefined)));
        const address = impostor.address();
        if (address === null || typeof address === 'string') throw new Error('no port');
        try {
          const broker = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve) =>
            // Asynchronous, because the impostor answers from this process.
            execFile(
              'node',
              ['src/cli/grant-readonly.ts', '--allow-different-endpoints'],
              {
                env: {
                  PATH: environment.PATH,
                  DATABASE_URL: config.DATABASE_URL,
                  MCP_DATABASE_URL: otherReader,
                  RABBITMQ_MANAGEMENT_URL: inject('rabbitmqManagementUrl'),
                  MCP_RABBITMQ_MANAGEMENT_URL: `http://mcp_other:other-secret@127.0.0.1:${address.port}`,
                },
                encoding: 'utf8',
              },
              (error, stdout, stderr) => resolve({ status: error ? 1 : 0, stdout, stderr }),
            ),
          );
          expect(broker.stderr).toContain(refusal);
          expect(broker.stderr).not.toMatch(secrets);
          expect(broker.status).toBe(1);
          expect(broker.stdout).not.toContain('RabbitMQ');
        } finally {
          await new Promise((resolve) => impostor.close(resolve));
        }
      }
    });
  });

  it('refuses to turn the admin login into the read-only one', () => {
    const grant = spawnSync('node', ['src/cli/grant-readonly.ts'], {
      env: { PATH: environment.PATH, DATABASE_URL: config.DATABASE_URL, MCP_DATABASE_URL: config.DATABASE_URL },
      encoding: 'utf8',
    });
    expect(grant.status).toBe(1);
    expect(grant.stderr).toContain('must differ from the login that grants it');
  });
});

// Review findings on the first version. Each test failed before its fix.
describe('a login that could reach a write path another way', () => {
  const reader = createDb(mcpDatabaseUrl);
  afterAll(() => reader.destroy());
  const regrant = () =>
    grantReadOnly(admin, {
      role: 'mcp_reader',
      password: 'reader-secret',
      statementTimeoutMs: 5_000,
      hardenPublicPrivileges: true,
    });
  const run = async (statements: string[]) => {
    for (const statement of statements) await sql.raw(statement).execute(admin);
  };
  const dropSideRoles = [
    'DROP OWNED BY mcp_side_writer',
    'DROP ROLE mcp_side_writer',
    'DROP ROLE IF EXISTS mcp_side_group',
  ];

  it('is refused at the start as a member of a role without INHERIT, and the grant takes the membership away', async () => {
    await run([
      'CREATE ROLE mcp_side_writer',
      'GRANT INSERT, UPDATE, DELETE ON bets TO mcp_side_writer',
      'GRANT mcp_side_writer TO mcp_reader WITH INHERIT FALSE, SET TRUE',
    ]);
    const update = (session: typeof reader) =>
      sql`UPDATE bets SET stake = stake + 1 WHERE bet_id = 'bet-1'`.execute(session);
    try {
      await scoring.settle(settled());
      const started = await startServer();
      expect(JSON.parse(await failure('inspect_bet', { betId: 'bet-1' }, started))).toMatchObject({
        error: { code: 'database_login_not_read_only' },
      });
      expect(started.stderr()).toContain('is not read-only: it is a member of the role mcp_side_writer');

      await regrant();
      expect(await findWriteAccess(reader)).toEqual([]);
      await reader.connection().execute(async (session) => {
        await sql`SET default_transaction_read_only = off`.execute(session);
        try {
          await expect(sql`SET ROLE mcp_side_writer`.execute(session)).rejects.toMatchObject({ code: '42501' });
          await expect(update(session)).rejects.toMatchObject({ code: '42501' });
        } finally {
          await sql`RESET ALL`.execute(session);
        }
      });
      expect(await sql`SELECT stake FROM bets`.execute(admin)).toMatchObject({ rows: [{ stake: '5' }] });
    } finally {
      await run(dropSideRoles);
    }
  });

  it('is judged by the login of the session, whatever role the connection switches to', async () => {
    const withOptions = (url: string, options: string) => {
      const changed = new URL(url);
      changed.searchParams.set('options', options);
      return changed.href;
    };
    const writerUrl = mcpDatabaseUrl.replace('mcp_reader:reader-secret', 'mcp_writer:writer-secret');
    await run([
      'DROP ROLE IF EXISTS mcp_writer',
      `CREATE ROLE mcp_writer LOGIN PASSWORD 'writer-secret'`,
      'GRANT INSERT ON bets TO mcp_writer',
      'GRANT mcp_reader TO mcp_writer',
    ]);
    const identity = sql<{ acts: string; login: string }>`SELECT current_user AS acts, session_user AS login`;
    const superuser = createDb(withOptions(config.DATABASE_URL, '-c role=mcp_reader'));
    const writer = createDb(withOptions(writerUrl, '-c role=mcp_reader'));
    try {
      expect((await identity.execute(superuser)).rows).toEqual([{ acts: 'mcp_reader', login: 'postgres' }]);
      expect(await findWriteAccess(superuser)).toEqual(['it is a superuser']);
      // And the server itself, with that URL.
      const started = await startServer({
        ...environment,
        MCP_DATABASE_URL: withOptions(config.DATABASE_URL, '-c role=mcp_reader'),
      });
      expect(JSON.parse(await failure('inspect_bet', { betId: 'bet-1' }, started))).toMatchObject({
        error: { code: 'database_login_not_read_only' },
      });

      expect((await identity.execute(writer)).rows).toEqual([{ acts: 'mcp_reader', login: 'mcp_writer' }]);
      expect(await findWriteAccess(writer)).toEqual([
        'its connection acts as the role mcp_reader, and the login mcp_writer is what counts',
        'it is a member of the role mcp_reader',
        'it can write public.bets',
      ]);

      // The same switch as a setting of the login, without anything in the URL.
      await run([`ALTER ROLE mcp_writer SET role = 'mcp_reader'`]);
      const bySetting = createDb(writerUrl);
      try {
        expect((await identity.execute(bySetting)).rows).toEqual([{ acts: 'mcp_reader', login: 'mcp_writer' }]);
        expect(await findWriteAccess(bySetting)).toContain('it can write public.bets');
      } finally {
        await bySetting.destroy();
      }
    } finally {
      await superuser.destroy();
      await writer.destroy();
      await run(['DROP OWNED BY mcp_writer', 'DROP ROLE mcp_writer']);
    }
    expect(await findWriteAccess(reader)).toEqual([]);
  });

  // [what was done to the login or around it, what the check says, how to undo it, whether the grant repairs it]
  it.each<[string, string[], RegExp, string[], boolean]>([
    [
      'a member of a role that is a member of a writer, both without INHERIT',
      [
        'CREATE ROLE mcp_side_writer',
        'CREATE ROLE mcp_side_group',
        'GRANT UPDATE ON bets TO mcp_side_writer',
        'GRANT mcp_side_writer TO mcp_side_group WITH INHERIT FALSE',
        'GRANT mcp_side_group TO mcp_reader WITH INHERIT FALSE',
      ],
      /^it is a member of the role mcp_side_group$/,
      dropSideRoles,
      true,
    ],
    [
      'a member of pg_write_all_data',
      ['GRANT pg_write_all_data TO mcp_reader'],
      /it is a member of the role pg_write_all_data/,
      [],
      true,
    ],
    [
      'a member of a role with nothing, with the ADMIN option only',
      ['CREATE ROLE mcp_side_writer', 'GRANT mcp_side_writer TO mcp_reader WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'],
      /^it is a member of the role mcp_side_writer$/,
      dropSideRoles,
      true,
    ],
    ['allowed to create roles', ['ALTER ROLE mcp_reader CREATEROLE'], /^it has the attribute CREATEROLE$/, [], true],
    [
      'granted one column',
      ['GRANT UPDATE (total_usd) ON player_scores TO mcp_reader'],
      /^it can write public.player_scores$/,
      [],
      true,
    ],
    [
      'granted a sequence',
      ['CREATE SEQUENCE mcp_side_sequence', 'GRANT USAGE ON SEQUENCE mcp_side_sequence TO mcp_reader'],
      /^it can change the sequence public.mcp_side_sequence$/,
      ['DROP SEQUENCE mcp_side_sequence'],
      true,
    ],
    [
      'allowed to create in the schema',
      ['GRANT CREATE ON SCHEMA public TO mcp_reader'],
      /^it can create objects in the schema public$/,
      [],
      true,
    ],
    [
      'allowed to create temporary tables',
      ['GRANT TEMPORARY ON DATABASE postgres TO mcp_reader'],
      /^it can create temporary tables in the database$/,
      [],
      true,
    ],
    [
      'reading a table that everyone may write',
      ['GRANT INSERT ON bets TO PUBLIC'],
      /^it can write public.bets$/,
      ['REVOKE INSERT ON bets FROM PUBLIC'],
      false,
    ],
    [
      'the owner of a table',
      ['CREATE TABLE mcp_side_table (id int)', 'ALTER TABLE mcp_side_table OWNER TO mcp_reader'],
      /^it owns the table public.mcp_side_table$/,
      ['DROP TABLE mcp_side_table'],
      false,
    ],
    [
      'the owner of an enumerated type',
      [`CREATE TYPE mcp_side_kind AS ENUM ('a')`, 'ALTER TYPE mcp_side_kind OWNER TO mcp_reader'],
      /^it owns the type public.mcp_side_kind$/,
      ['DROP TYPE mcp_side_kind'],
      false,
    ],
    [
      'the owner of a domain',
      ['CREATE DOMAIN mcp_side_amount AS numeric', 'ALTER DOMAIN mcp_side_amount OWNER TO mcp_reader'],
      /^it owns the type public.mcp_side_amount$/,
      ['DROP DOMAIN mcp_side_amount'],
      false,
    ],
    [
      'the owner of a range type',
      ['CREATE TYPE mcp_side_range AS RANGE (subtype = numeric)', 'ALTER TYPE mcp_side_range OWNER TO mcp_reader'],
      /^it owns the type public.mcp_side_range$/,
      ['DROP TYPE mcp_side_range'],
      false,
    ],
    [
      'the owner of a composite type',
      ['CREATE TYPE mcp_side_pair AS (a int, b int)', 'ALTER TYPE mcp_side_pair OWNER TO mcp_reader'],
      /^it owns the type public.mcp_side_pair$/,
      ['DROP TYPE mcp_side_pair'],
      false,
    ],
    [
      'the owner of a collation',
      [`CREATE COLLATION mcp_side_collation (locale = 'C')`, 'ALTER COLLATION mcp_side_collation OWNER TO mcp_reader'],
      /^it owns the collation public.mcp_side_collation$/,
      ['DROP COLLATION mcp_side_collation'],
      false,
    ],
    [
      'the owner of a publication',
      ['CREATE PUBLICATION mcp_side_publication', 'ALTER PUBLICATION mcp_side_publication OWNER TO mcp_reader'],
      /^it owns the publication mcp_side_publication$/,
      ['DROP PUBLICATION mcp_side_publication'],
      false,
    ],
    [
      'the owner of a text search dictionary',
      [
        'CREATE TEXT SEARCH DICTIONARY mcp_side_dictionary (TEMPLATE = simple)',
        'ALTER TEXT SEARCH DICTIONARY mcp_side_dictionary OWNER TO mcp_reader',
      ],
      /^it owns the text search dictionary public.mcp_side_dictionary$/,
      ['DROP TEXT SEARCH DICTIONARY mcp_side_dictionary'],
      false,
    ],
    [
      'the owner of a large object',
      [`SELECT lo_create(424242)`, 'ALTER LARGE OBJECT 424242 OWNER TO mcp_reader'],
      /^it owns the large object 424242$/,
      ['SELECT lo_unlink(424242)'],
      false,
    ],
    [
      'the owner of another database',
      ['CREATE DATABASE mcp_side_database OWNER mcp_reader'],
      /^it owns the database mcp_side_database$/,
      ['DROP DATABASE mcp_side_database'],
      false,
    ],
    [
      'the owner of a function, named once with its arguments',
      [
        `CREATE FUNCTION mcp_side_twice(n int) RETURNS int LANGUAGE sql AS 'SELECT n * 2'`,
        'ALTER FUNCTION mcp_side_twice OWNER TO mcp_reader',
      ],
      /^it owns the function public.mcp_side_twice\(integer\)$/,
      ['DROP FUNCTION mcp_side_twice'],
      false,
    ],
    [
      'the owner of a schema',
      ['CREATE SCHEMA mcp_side_schema AUTHORIZATION mcp_reader'],
      /^it owns the schema mcp_side_schema$/,
      ['DROP SCHEMA mcp_side_schema'],
      false,
    ],
    [
      'allowed to call a function that writes with the rights of its owner',
      [`CREATE FUNCTION mcp_side_repair() RETURNS void LANGUAGE sql SECURITY DEFINER AS 'DELETE FROM player_scores'`],
      /^it can run public.mcp_side_repair with the rights of its owner$/,
      ['DROP FUNCTION mcp_side_repair'],
      false,
    ],
    [
      'named in the default privileges of a schema',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT UPDATE ON TABLES TO mcp_reader'],
      /^future tables of postgres in the schema public would give it UPDATE$/,
      [],
      true,
    ],
    [
      'named in the default privileges for all schemas',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT INSERT, DELETE ON TABLES TO mcp_reader'],
      /^future tables of postgres would give it DELETE, INSERT$/,
      [],
      true,
    ],
    [
      'named in the default privileges of another role',
      [
        'CREATE ROLE mcp_side_writer',
        'ALTER DEFAULT PRIVILEGES FOR ROLE mcp_side_writer GRANT MAINTAIN ON TABLES TO mcp_reader',
      ],
      /^future tables of mcp_side_writer would give it MAINTAIN$/,
      dropSideRoles,
      true,
    ],
    [
      'named in the default privileges for sequences',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT USAGE ON SEQUENCES TO mcp_reader'],
      /^future sequences of postgres would give it USAGE$/,
      [],
      true,
    ],
    [
      'named in the default privileges for functions',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO mcp_reader'],
      /^future functions of postgres in the schema public would give it EXECUTE$/,
      [],
      true,
    ],
    [
      'named in the default privileges for schemas',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT CREATE ON SCHEMAS TO mcp_reader'],
      /^future schemas of postgres would give it CREATE$/,
      [],
      true,
    ],
    [
      'reading where future tables are writable for everyone',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT DELETE ON TABLES TO PUBLIC'],
      /^future tables of postgres in the schema public would give everyone DELETE$/,
      ['ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE DELETE ON TABLES FROM PUBLIC'],
      false,
    ],
    [
      'allowed to refresh a materialized view',
      ['CREATE MATERIALIZED VIEW mcp_side_view AS SELECT 1 AS n', 'GRANT MAINTAIN ON mcp_side_view TO mcp_reader'],
      /^it can write public.mcp_side_view$/,
      ['DROP MATERIALIZED VIEW mcp_side_view'],
      true,
    ],
    ['allowed to maintain a table', ['GRANT MAINTAIN ON bets TO mcp_reader'], /^it can write public.bets$/, [], true],
    [
      'allowed to insert into a partitioned table',
      ['CREATE TABLE mcp_side_parts (id int) PARTITION BY RANGE (id)', 'GRANT INSERT ON mcp_side_parts TO mcp_reader'],
      /^it can write public.mcp_side_parts$/,
      ['DROP TABLE mcp_side_parts'],
      true,
    ],
    ['allowed to add a trigger', ['GRANT TRIGGER ON bets TO mcp_reader'], /^it can write public.bets$/, [], true],
    [
      'allowed to reference a table',
      ['GRANT REFERENCES ON player_scores TO mcp_reader'],
      /^it can write public.player_scores$/,
      [],
      true,
    ],
  ])('is refused when it is %s', async (_, setup, refusal, undo, repairedByGrant) => {
    expect(await findWriteAccess(reader)).toEqual([]);
    try {
      await run(setup);
      expect((await findWriteAccess(reader)).join('\n')).toMatch(new RegExp(refusal.source, 'm'));
      // What is not a property of the login alone is left as it is, and the grant says why it cannot finish.
      const refused = await regrant().then(
        () => '',
        (error: unknown) => String(error),
      );
      expect(refused).toMatch(repairedByGrant ? /^$/ : new RegExp(refusal.source.replaceAll(/[\^$]/g, '')));
      expect((await findWriteAccess(reader)).length === 0).toBe(repairedByGrant);
    } finally {
      await run(undo);
      await regrant();
    }
    expect(await findWriteAccess(reader)).toEqual([]);
  });
});

describe('privileges that everyone has', () => {
  const reader = createDb(mcpDatabaseUrl);
  afterAll(() => reader.destroy());
  const login = { role: 'mcp_reader', password: 'reader-secret', statementTimeoutMs: 5_000 };
  const everyone = async () => {
    const { rows } = await sql<{ temporary: boolean; create: boolean }>`
      SELECT has_database_privilege('public', current_database(), 'TEMPORARY') AS temporary,
             has_schema_privilege('public', 'public', 'CREATE') AS create
    `.execute(admin);
    return rows[0];
  };
  const refusal = (reason: string) =>
    new RegExp(
      `^Error: Everyone \\(PUBLIC\\) can ${reason}, and so could the login "mcp_reader"\\. Nothing was changed\\..*--harden-public-privileges`,
    );

  it('are left alone without --harden-public-privileges, and the grant fails with what to do', async () => {
    // What PostgreSQL gives everyone in a new database, and what it gave in the schema before version 15.
    await sql`GRANT TEMPORARY ON DATABASE postgres TO PUBLIC`.execute(admin);
    try {
      await expect(grantReadOnly(admin, login).catch(String)).resolves.toMatch(
        refusal('create temporary tables in the database "postgres"'),
      );
      expect(await everyone()).toEqual({ temporary: true, create: false });

      await sql`GRANT CREATE ON SCHEMA public TO PUBLIC`.execute(admin);
      await expect(grantReadOnly(admin, { ...login, hardenPublicPrivileges: false }).catch(String)).resolves.toMatch(
        refusal('create temporary tables in the database "postgres" and create objects in the schema "public"'),
      );
      expect(await everyone()).toEqual({ temporary: true, create: true });
      // Rolled back as a whole: the login is what it was, with the privileges of everyone.
      expect(await findWriteAccess(reader)).toEqual([
        'it can create temporary tables in the database',
        'it can create objects in the schema public',
      ]);

      await grantReadOnly(admin, { ...login, hardenPublicPrivileges: true });
      expect(await everyone()).toEqual({ temporary: false, create: false });
      expect(await findWriteAccess(reader)).toEqual([]);
      // Nothing is left to take from everyone, so the flag is not needed again.
      await grantReadOnly(admin, login);
      expect(await findWriteAccess(reader)).toEqual([]);
    } finally {
      await sql`REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC`.execute(admin);
      await sql`REVOKE CREATE ON SCHEMA public FROM PUBLIC`.execute(admin);
    }
  });
});

describe('default privileges', () => {
  const reader = createDb(mcpDatabaseUrl);
  afterAll(() => reader.destroy());
  const regrant = () =>
    grantReadOnly(admin, {
      role: 'mcp_reader',
      password: 'reader-secret',
      statementTimeoutMs: 5_000,
      hardenPublicPrivileges: true,
    });

  it('do not let the login write a table that is created after the grant', async () => {
    await sql`ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT INSERT ON TABLES TO mcp_reader`.execute(
      admin,
    );
    try {
      await regrant();
      await sql`CREATE TABLE mcp_side_later (id int)`.execute(admin);
      await reader.connection().execute(async (session) => {
        await sql`SET default_transaction_read_only = off`.execute(session);
        try {
          await expect(sql`INSERT INTO mcp_side_later VALUES (1)`.execute(session)).rejects.toMatchObject({
            code: '42501',
          });
        } finally {
          await sql`RESET ALL`.execute(session);
        }
      });
      expect(await findWriteAccess(reader)).toEqual([]);
    } finally {
      await sql`DROP TABLE IF EXISTS mcp_side_later`.execute(admin);
      await sql`ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM mcp_reader`.execute(
        admin,
      );
      await regrant();
    }
  });

  // PostgreSQL lets everyone run a new function anyway, and a default entry for functions repeats that.
  it('for other roles, and the built-in right of everyone to run functions, are not a reason to refuse', async () => {
    await sql`CREATE ROLE mcp_side_writer`.execute(admin);
    try {
      await sql`ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO mcp_side_writer`.execute(
        admin,
      );
      await sql`ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO mcp_side_writer`.execute(admin);
      await sql`ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO PUBLIC`.execute(admin);
      const { rows } = await sql`SELECT FROM pg_default_acl`.execute(admin);
      expect(rows).toHaveLength(2);
      expect(await findWriteAccess(reader)).toEqual([]);
      await regrant();
    } finally {
      await sql`DROP OWNED BY mcp_side_writer`.execute(admin);
      await sql`DROP ROLE mcp_side_writer`.execute(admin);
      await sql`ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE SELECT ON TABLES FROM PUBLIC`.execute(admin);
    }
    expect(await sql`SELECT FROM pg_default_acl`.execute(admin)).toMatchObject({ rows: [] });
  });
});

describe('the grant of the RabbitMQ user', () => {
  const empty = { vhost: '/', configure: '^$', write: '^$', read: '^$' };
  let state: { tags: unknown; permissions: unknown[]; topics: unknown[] };
  let changes: string[];
  // Accepts every change and then reports the state of the test, as a broker would whose state is not what was set.
  const broker = createHttpServer((request, response) => {
    const path = request.url ?? '';
    const json = (value: unknown) =>
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (request.method !== 'GET') {
      changes.push(`${request.method} ${path}`);
      response.writeHead(204).end();
    } else if (path.endsWith('/topic-permissions')) json(state.topics);
    else if (path.endsWith('/permissions')) json(state.permissions);
    else json({ name: 'monitor', tags: state.tags });
  });
  let provision: () => Promise<void>;

  beforeAll(async () => {
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', () => resolve(undefined)));
    const address = broker.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const origin = `127.0.0.1:${address.port}`;
    provision = () =>
      ensureMonitoringUser(
        managementApi(`http://admin:a@${origin}`, '/'),
        managementApi(`http://monitor:m@${origin}`, '/'),
      );
  });
  beforeEach(() => {
    state = { tags: ['management'], permissions: [empty], topics: [] };
    changes = [];
  });
  afterAll(() => new Promise((resolve) => broker.close(resolve)));

  it('succeeds when the broker reports exactly what was set, with the tags as a list or as text', async () => {
    await provision();
    expect(changes).toEqual(['PUT /api/users/monitor', 'PUT /api/permissions/%2F/monitor']);
    state.tags = 'management';
    await provision();
  });

  it.each<[string, Partial<typeof state>, string]>([
    ['another tag', { tags: ['management', 'administrator'] }, 'it has the tags "management, administrator"'],
    ['another tag as text', { tags: 'administrator,management' }, 'it has the tags "administrator, management"'],
    ['no tag', { tags: [] }, 'it has the tags ""'],
    ['a write pattern', { permissions: [{ ...empty, write: '.*' }] }, 'its permissions on "/" are "^$" ".*" "^$"'],
    ['a read pattern', { permissions: [{ ...empty, read: 'bets' }] }, 'its permissions on "/" are "^$" "^$" "bets"'],
    ['a configure pattern', { permissions: [{ ...empty, configure: '' }] }, 'its permissions on "/" are "" "^$" "^$"'],
    ['no permission entry', { permissions: [] }, 'it has 0 permission entries'],
    [
      'an entry on another virtual host',
      { permissions: [empty, { ...empty, vhost: 'other' }] },
      'it has 2 permission entries',
    ],
    [
      'only an entry on another virtual host',
      { permissions: [{ ...empty, vhost: 'other' }] },
      'its permissions on "other"',
    ],
    [
      'a topic permission',
      { topics: [{ vhost: '/', exchange: 'bets', write: '.*', read: '.*' }] },
      'it has topic permissions on "/"',
    ],
    ['an answer that is not a user', { tags: 7 }, 'the broker did not describe it'],
  ])('fails with the reason when the broker still reports %s', async (_, reported, reason) => {
    Object.assign(state, reported);
    await expect(provision()).rejects.toThrow(
      `The RabbitMQ user "monitor" is not limited to reading queue numbers: ${reason}`,
    );
  });
});

describe('the RabbitMQ user after the grant runs again', () => {
  const adminUrl = new URL(inject('rabbitmqManagementUrl'));
  const monitor = new URL(mcpManagementUrl);
  const basic = (url: URL) => `Basic ${Buffer.from(`${url.username}:${url.password}`).toString('base64')}`;
  const api = (as: URL, method: string, path: string, body?: unknown) =>
    fetch(`${adminUrl.origin}/api/${path}`, {
      method,
      headers: { authorization: basic(as), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const grant = () =>
    spawnSync('node', ['src/cli/grant-readonly.ts'], {
      env: {
        PATH: environment.PATH,
        DATABASE_URL: config.DATABASE_URL,
        MCP_DATABASE_URL: mcpDatabaseUrl,
        RABBITMQ_MANAGEMENT_URL: adminUrl.href,
        MCP_RABBITMQ_MANAGEMENT_URL: mcpManagementUrl,
      },
      encoding: 'utf8',
    });
  const publishElsewhere = () =>
    api(monitor, 'POST', 'exchanges/mcp-other/amq.default/publish', {
      properties: {},
      routing_key: 'kept',
      payload: '{}',
      payload_encoding: 'string',
    });

  it('has no permissions on another virtual host and only the tag management', async () => {
    const everything = { configure: '.*', write: '.*', read: '.*' };
    await api(adminUrl, 'PUT', 'vhosts/mcp-other');
    try {
      await api(adminUrl, 'PUT', 'permissions/mcp-other/guest', everything);
      await api(adminUrl, 'PUT', 'queues/mcp-other/kept', { durable: true });
      await api(adminUrl, 'PUT', 'permissions/mcp-other/mcp_monitor', everything);
      await api(adminUrl, 'PUT', 'topic-permissions/mcp-other/mcp_monitor', { exchange: '', write: '.*', read: '.*' });
      await api(adminUrl, 'PUT', 'topic-permissions/%2F/mcp_monitor', { exchange: '', write: '.*', read: '.*' });
      await api(adminUrl, 'PUT', 'users/mcp_monitor', { password: monitor.password, tags: 'administrator,monitoring' });
      expect((await publishElsewhere()).status).toBe(200);

      const granted = grant();
      expect(granted.stderr).toBe('');
      expect(granted.status).toBe(0);

      const user = await (await api(adminUrl, 'GET', 'users/mcp_monitor')).json();
      expect(user).toMatchObject({ tags: ['management'] });
      expect(await (await api(adminUrl, 'GET', 'users/mcp_monitor/permissions')).json()).toEqual([
        { user: 'mcp_monitor', vhost: '/', configure: '^$', write: '^$', read: '^$' },
      ]);
      expect(await (await api(adminUrl, 'GET', 'users/mcp_monitor/topic-permissions')).json()).toEqual([]);
      // The virtual host is not even visible to the user any more.
      expect([401, 404]).toContain((await publishElsewhere()).status);
      expect(await call('get_queue_health')).toMatchObject({ status: 'ok' });
    } finally {
      await api(adminUrl, 'DELETE', 'vhosts/mcp-other');
      grant();
    }
  });
});

describe('a result that cannot be made small enough', () => {
  it('limits the currency rows of a player and counts them all', async () => {
    // Stored data is not trusted to have the sizes that events have: 300 currencies with names of 300 characters.
    await sql`
      INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, rate_applied, win_usd, status, settled_at,
                        payload_hash)
      SELECT 'bet-' || n, 'polyglot', lpad(n::text, 300, 'C'), 1, 2, 1.5, 3, 'settled', ${at(0)}::timestamptz, 'hash'
      FROM generate_series(1, 300) AS n
    `.execute(admin);

    const result = await server.client.callTool({
      name: 'explain_player_score',
      arguments: { playerId: 'polyglot', limit: 100 },
    });
    expect(resultBytes(result)).toBeLessThanOrEqual(64 * 1024);
    const explained = z.looseObject({ byCurrency: z.array(z.unknown()) }).parse(result.structuredContent);
    expect(explained.byCurrency.length).toBeLessThanOrEqual(100);
    expect(explained.byCurrency.length).toBeGreaterThan(15);
    expect(explained).toMatchObject({ currencyCount: 300, activeWinCount: 300, truncated: true });

    const few = await call('explain_player_score', { playerId: 'polyglot', limit: 2 });
    expect(few).toMatchObject({ currencyCount: 300, truncated: true });
    expect(few['byCurrency']).toHaveLength(2);
  });

  const tooLarge = {
    error: {
      code: 'response_too_large',
      message: 'The stored data for this answer is larger than the limit of one response. Nothing was returned.',
    },
  };

  it('is an error with a fixed code for a score whose total alone is too long', async () => {
    await sql`
      INSERT INTO player_scores (player_id, total_usd, last_changed_at)
      VALUES ('whale', power(10::numeric, 70000), ${at(0)}::timestamptz)
    `.execute(admin);
    expect(JSON.parse(await failure('explain_player_score', { playerId: 'whale' }))).toEqual(tooLarge);
    // Here the long value is in a list, which can be shortened.
    expect(await call('check_scores_consistency', { playerId: 'whale' })).toEqual({
      scope: 'player',
      mismatchCount: 1,
      mismatches: [],
      truncated: true,
    });
    expect(await call('check_scores_consistency', { playerId: 'nobody' })).toMatchObject({ mismatchCount: 0 });
  });

  it('is an error with a fixed code for a bet with an oversized stored field', async () => {
    await sql`
      INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, rate_applied, win_usd, status, settled_at,
                        payload_hash)
      VALUES ('huge', 'alice', repeat('C', 70000), 1, 2, 1.5, 3, 'settled', ${at(0)}::timestamptz, 'hash')
    `.execute(admin);
    expect(JSON.parse(await failure('inspect_bet', { betId: 'huge' }))).toEqual(tooLarge);
    expect(await call('inspect_bet', { betId: 'bet-1' })).toMatchObject({ state: 'not_found' });
  });

  it('counts the whole result, in which the data stands twice, and not the data alone', async () => {
    // 20,000 quotation marks are 40 KB as JSON, below the limit, and 120 KB as escaped text plus structured content.
    await sql`
      INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, rate_applied, win_usd, status, settled_at,
                        payload_hash)
      VALUES ('quoted', 'alice', repeat('"', 20000), 1, 2, 1.5, 3, 'settled', ${at(0)}::timestamptz, 'hash'),
             ('fits', 'alice', repeat('"', 10300), 1, 2, 1.5, 3, 'settled', ${at(0)}::timestamptz, 'hash')
    `.execute(admin);
    expect(JSON.parse(await failure('inspect_bet', { betId: 'quoted' }))).toEqual(tooLarge);

    const result = await server.client.callTool({ name: 'inspect_bet', arguments: { betId: 'fits' } });
    expect(result.isError ?? false).toBe(false);
    expect(resultBytes(result)).toBeGreaterThan(60 * 1024);
    expect(resultBytes(result)).toBeLessThanOrEqual(64 * 1024);
  });
});

describe('an answer of the management API that does not describe the queue', () => {
  let body: (queue: string) => unknown = () => ({});
  let identity: unknown = { name: 'user', tags: ['management'] };
  let vhosts: unknown = [{ name: '/' }];
  const broker = createHttpServer((request, response) => {
    const path = request.url ?? '';
    const queue = decodeURIComponent(path.split('/').at(-1) ?? '');
    const answer = path === '/api/whoami' ? identity : path === '/api/vhosts' ? vhosts : body(queue);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  let port: number;
  let fake: Server;

  beforeAll(async () => {
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', () => resolve(undefined)));
    const address = broker.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    port = address.port;
    fake = await startServer({ ...environment, MCP_RABBITMQ_MANAGEMENT_URL: `http://user:pass@127.0.0.1:${port}` });
  });
  afterAll(() => new Promise((resolve) => broker.close(resolve)));

  it.each<[string, (queue: string) => unknown]>([
    ['an error object', () => ({ error: 'bad' })],
    ['an empty object', () => ({})],
    ['another queue', () => ({ name: 'another', vhost: '/', messages_ready: 0 })],
    ['the queue of another virtual host', (name) => ({ name, vhost: 'another', messages_ready: 0 })],
    ['a list', (name) => [{ name, vhost: '/' }]],
  ])('is unavailable, not an empty queue: %s', async (_, answer) => {
    body = answer;
    expect(await call('get_queue_health', {}, fake)).toMatchObject({
      status: 'unavailable',
      reason: 'unexpected_response',
      main: null,
      deadLetter: null,
    });
  });

  it('accepts the named queue without counters as unknown, with or without the virtual host', async () => {
    const unknown = {
      exists: true,
      consumers: null,
      ready: null,
      unacknowledged: null,
      delayedRetries: null,
      rates: null,
    };
    for (const answer of [(name: string) => ({ name, vhost: '/' }), (name: string) => ({ name })]) {
      body = answer;
      expect(await call('get_queue_health', {}, fake)).toMatchObject({
        status: 'ok',
        main: unknown,
        deadLetter: unknown,
      });
    }
  });
});

describe('a management API that stops in the middle of its answer', () => {
  // The headers and the start of the body arrive, the rest never does.
  const broker = createHttpServer((_, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"name":');
  });
  afterAll(() => {
    broker.closeAllConnections();
    return new Promise((resolve) => broker.close(resolve));
  });

  it('is a timeout, like one that never answers', async () => {
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', () => resolve(undefined)));
    const address = broker.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const api = managementApi(`http://user:pass@127.0.0.1:${address.port}`, '/');
    const reason = (failed: unknown) => (failed instanceof ManagementError ? failed.reason : failed);
    // Both places that read a body, at the same time: each waits for the request timeout.
    const [queue, user] = await Promise.all([
      observeQueue(api, 'any').catch(reason),
      ensureMonitoringOnly(api).catch(reason),
    ]);
    expect({ queue, user }).toEqual({ queue: 'timeout', user: 'timeout' });
  }, 15_000);
});

describe('a RabbitMQ user that is more than a reader of queue numbers', () => {
  let identity: unknown;
  let vhosts: unknown;
  let asked: string[];
  const broker = createHttpServer((request, response) => {
    const path = request.url ?? '';
    asked.push(path);
    const name = decodeURIComponent(path.split('/').at(-1) ?? '');
    const answer = path === '/api/whoami' ? identity : path === '/api/vhosts' ? vhosts : { name, messages_ready: 4 };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  let start: () => Promise<Server>;

  beforeAll(async () => {
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', () => resolve(undefined)));
    const address = broker.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const url = `http://user:pass@127.0.0.1:${address.port}`;
    start = () => startServer({ ...environment, MCP_RABBITMQ_MANAGEMENT_URL: url });
  });
  beforeEach(() => {
    identity = { name: 'user', tags: ['management'] };
    vhosts = [{ name: '/' }];
    asked = [];
  });
  afterAll(() => new Promise((resolve) => broker.close(resolve)));

  const refused = { status: 'unavailable', reason: 'user_not_read_only', main: null, deadLetter: null };

  it.each<[string, () => void]>([
    ['the tag administrator', () => (identity = { name: 'user', tags: ['administrator'] })],
    ['a second tag', () => (identity = { name: 'user', tags: ['management', 'policymaker'] })],
    ['no tag', () => (identity = { name: 'user', tags: [] })],
    ['a second virtual host', () => (vhosts = [{ name: '/' }, { name: 'other' }])],
    ['only another virtual host', () => (vhosts = [{ name: 'other' }])],
  ])('is not used with %s, and no queue is asked for', async (_, arrange) => {
    arrange();
    const started = await start();
    expect(await call('get_queue_health', {}, started)).toMatchObject(refused);
    expect(asked.filter((path) => path.includes('/queues/'))).toEqual([]);
    expect(await call('inspect_bet', { betId: 'bet-1' }, started)).toMatchObject({ state: 'not_found' });
  });

  it('is checked again until it passes, and then once', async () => {
    identity = { name: 'user', tags: ['administrator'] };
    const started = await start();
    expect(await call('get_queue_health', {}, started)).toMatchObject(refused);
    identity = { name: 'user', tags: ['management'] };
    expect(await call('get_queue_health', {}, started)).toMatchObject({ status: 'ok', main: { ready: 4 } });
    expect(await call('get_queue_health', {}, started)).toMatchObject({ status: 'ok' });
    expect(asked.filter((path) => path === '/api/whoami')).toHaveLength(2);
  });

  it('is unavailable when the broker does not say who the user is', async () => {
    identity = { error: 'bad' };
    expect(await call('get_queue_health', {}, await start())).toMatchObject({
      status: 'unavailable',
      reason: 'unexpected_response',
    });
  });
});
