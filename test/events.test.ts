import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Env } from '../src/config.ts';
import { BetRollback, BetSettled, parseBetEvent, payloadHash, RejectedEventError } from '../src/events.ts';
import { at, config, rollback, settled } from './support/fixtures.ts';

describe('bet.settled schema', () => {
  it.each([
    ['a JSON number', 10],
    ['a negative amount', '-1'],
    ['an exponent', '1e3'],
    ['NaN', 'NaN'],
    ['a leading zero', '010'],
    ['a missing integer part', '.5'],
    ['an empty string', ''],
    ['surrounding text', '10 USD'],
    ['19 digits', '1234567890123456789'],
    ['19 decimal places', '0.1234567890123456789'],
  ])('rejects %s as winAmount', (_, winAmount) => {
    expect(() => parseBetEvent('bet.settled', { ...settled(), winAmount })).toThrow(RejectedEventError);
  });

  // DECISIONS 30. The reason is all a producer sees, so it names the field and the form that is expected.
  const reason = (body: unknown) => {
    try {
      parseBetEvent('bet.settled', body);
    } catch (err) {
      if (err instanceof RejectedEventError) return err.message;
      throw err;
    }
    return 'accepted';
  };
  const notANumber = '✖ must be a decimal string such as "20.50", not a JSON number';

  it.each(['stake', 'winAmount'] as const)('says that a JSON number in %s must be a decimal string', (field) => {
    for (const number of [10, 20.5, 0, -1, 1e21]) {
      expect(reason({ ...settled(), [field]: number })).toBe(`${notANumber}\n  → at ${field}`);
    }
  });

  it('reports a JSON number in both amounts of the example of issue 17', () => {
    const body = { betId: 'b1', playerId: 'alice', currency: 'USD', settledAt: '2026-12-05T10:00:00Z' };
    expect(reason({ ...body, stake: 10, winAmount: 20.5 })).toBe(
      `${notANumber}\n  → at stake\n${notANumber}\n  → at winAmount`,
    );
  });

  it.each(['stake', 'winAmount'] as const)('says that a missing %s is required, not that it is a number', (field) => {
    const { [field]: _, ...body } = settled();
    expect(reason(body)).toBe(`✖ is required and must be a decimal string such as "20.50"\n  → at ${field}`);
  });

  it.each([
    ['null', null],
    ['a boolean', true],
    ['an object', { amount: '10' }],
    ['an array', ['10']],
  ])('says that %s as an amount must be a decimal string, without calling it a number', (_, value) => {
    for (const field of ['stake', 'winAmount']) {
      expect(reason({ ...settled(), [field]: value })).toBe(
        `✖ must be a decimal string such as "20.50"\n  → at ${field}`,
      );
    }
  });

  it.each(['-1', '1e3', '010', '.5', '1234567890123456789', '0.1234567890123456789'])(
    'keeps the reason for a string in the wrong format: %s',
    (stake) => {
      expect(reason({ ...settled(), stake })).toBe('✖ must be a non-negative decimal string\n  → at stake');
    },
  );

  it.each([
    ['10', '10'],
    ['10.50', '10.5'],
    ['0', '0'],
    ['0.00', '0'],
    ['123456789012345678.123456789012345678', '123456789012345678.123456789012345678'],
  ])('accepts "%s" as stake and winAmount', (written, stored) => {
    expect(BetSettled.parse(settled({ stake: written, winAmount: written }))).toMatchObject({
      stake: stored,
      winAmount: stored,
    });
  });

  it.each(['0000-01-01T00:00:00Z', '0001-01-01T00:00:00+05:00', '9999-12-31T23:59:59-05:00'])(
    'rejects a time that PostgreSQL cannot store: %s',
    (time) => {
      expect(() => parseBetEvent('bet.settled', { ...settled(), settledAt: time })).toThrow(RejectedEventError);
      expect(() => parseBetEvent('bet.rollback', { ...rollback(), rolledBackAt: time })).toThrow(RejectedEventError);
    },
  );

  it.each(['0001-01-01T00:00:00Z', '9999-12-31T23:59:59.999Z'])(
    'accepts a time at the edge of the range: %s',
    (time) => {
      expect(parseBetEvent('bet.rollback', { ...rollback(), rolledBackAt: time }).type).toBe('bet.rollback');
    },
  );

  it.each(['eur', 'EU', 'EUR ', ' EUR', 'EUR;'])('rejects "%s" as currency', (currency) => {
    expect(() => parseBetEvent('bet.settled', { ...settled(), currency })).toThrow(RejectedEventError);
  });

  it('rejects an unknown event type', () => {
    expect(() => parseBetEvent('bet.placed', settled())).toThrow(RejectedEventError);
  });

  it('keeps every digit of an amount', () => {
    const winAmount = '123456789012345678.123456789012345678';
    expect(BetSettled.parse(settled({ winAmount })).winAmount).toBe(winAmount);
  });
});

it('converts a time to UTC and keeps its milliseconds', () => {
  expect(BetSettled.parse(settled({ settledAt: '2026-01-10T02:00:00.987+02:00' })).settledAt).toBe(
    '2026-01-10T00:00:00.987Z',
  );
});

// DECISIONS 31: milliseconds are the supported precision. More precise digits are rejected, never cut off.
describe('timestamp precision', () => {
  it.each([
    '2026-01-10T00:00:00.000100Z',
    '2026-01-10T00:00:00.000900Z',
    '2026-01-10T00:00:00.1230001Z',
    '2026-01-10T02:00:00.1234+02:00',
    '2026-01-10T02:00:00.123000001+02:00',
    '2026-01-09T19:00:00.000100-05:00',
  ])('rejects %s, which is more precise than a millisecond', (time) => {
    const reason = /at most millisecond precision/;
    expect(() => parseBetEvent('bet.settled', { ...settled(), settledAt: time })).toThrow(RejectedEventError);
    expect(() => parseBetEvent('bet.settled', { ...settled(), settledAt: time })).toThrow(reason);
    expect(() => parseBetEvent('bet.rollback', { ...rollback(), rolledBackAt: time })).toThrow(RejectedEventError);
    expect(() => parseBetEvent('bet.rollback', { ...rollback(), rolledBackAt: time })).toThrow(reason);
  });

  it('reports a value that is not a time only as that', () => {
    expect(() => parseBetEvent('bet.settled', { ...settled(), settledAt: 'x.1234' })).toThrow(/Invalid ISO datetime/);
    expect(() => parseBetEvent('bet.settled', { ...settled(), settledAt: 'x.1234' })).not.toThrow(/precision/);
  });

  it('names the field in the reason', () => {
    const time = '2026-01-10T00:00:00.000100Z';
    expect(() => parseBetEvent('bet.settled', { ...settled(), settledAt: time })).toThrow(/settledAt/);
    expect(() => parseBetEvent('bet.rollback', { ...rollback(), rolledBackAt: time })).toThrow(/rolledBackAt/);
  });

  // Nothing is lost when the extra digits are 0, so these are the same instants as their 3 digit form.
  it.each([
    ['2026-01-10T00:00:00.123000Z', '2026-01-10T00:00:00.123Z'],
    ['2026-01-10T02:00:00.123000+02:00', '2026-01-10T00:00:00.123Z'],
    ['2026-01-10T00:00:00.120000000Z', '2026-01-10T00:00:00.120Z'],
    ['2026-01-10T00:00:00.0000Z', '2026-01-10T00:00:00.000Z'],
    ['2026-01-10T00:00:00.5Z', '2026-01-10T00:00:00.500Z'],
    // The digits of the offset are not part of the fraction.
    ['2026-01-10T05:45:00.123+05:45', '2026-01-10T00:00:00.123Z'],
    ['2026-01-09T20:29:00-03:31', '2026-01-10T00:00:00.000Z'],
  ])('accepts %s as %s', (time, normalised) => {
    expect(BetSettled.parse(settled({ settledAt: time })).settledAt).toBe(normalised);
    expect(BetRollback.parse(rollback({ rolledBackAt: time })).rolledBackAt).toBe(normalised);
  });
});

describe('payloadHash', () => {
  const hash = (overrides: Partial<BetSettled>) => payloadHash(BetSettled.parse(settled(overrides)));

  // The same canonical form, computed with `shasum` outside the service:
  // printf '%s' '["bet-2","bob","USD","7","3.25","2026-01-10T00:00:00.123Z"]' | shasum -a 256
  it('matches the stored hash of a bet with milliseconds that was sent with an offset', () => {
    const bet = { betId: 'bet-2', playerId: 'bob', currency: 'USD', stake: '7', winAmount: '3.25' };
    const stored = 'f4597e1c85c7fa1c692f9b439b1222f17b49b78b550ef0a0634a074614778d1f';
    expect(hash({ ...bet, settledAt: '2026-01-10T02:00:00.123+02:00' })).toBe(stored);
    expect(hash({ ...bet, settledAt: '2026-01-10T00:00:00.123Z' })).toBe(stored);
    // Zeros after the milliseconds do not change the instant, so they do not change the hash.
    expect(hash({ ...bet, settledAt: '2026-01-10T00:00:00.123000Z' })).toBe(stored);
    expect(hash({ ...bet, settledAt: '2026-01-10T02:00:00.123000+02:00' })).toBe(stored);
  });

  // Before DECISIONS 31 both were cut to .000 and got one hash, so the second was a duplicate of the first.
  it('gives no hash to payloads that differ only below a millisecond', () => {
    for (const settledAt of ['2026-01-10T00:00:00.000100Z', '2026-01-10T00:00:00.000900Z']) {
      expect(() => hash({ settledAt })).toThrow(/at most millisecond precision/);
    }
    expect(hash({ settledAt: '2026-01-10T00:00:00.001Z' })).not.toBe(hash({ settledAt: '2026-01-10T00:00:00.002Z' }));
  });

  // Computed outside the service. If this fails, redeliveries of the bets in existing databases become conflicts.
  it('matches the hashes that are already stored', () => {
    expect(
      hash({ betId: 'bet-1', playerId: 'alice', currency: 'EUR', stake: '5', winAmount: '10.5', settledAt: at(0) }),
    ).toBe('771db19fd5cd9a98d1b564fd0650c8885609f0cde95dd90fa1bad80473277cfd');
  });

  it('ignores how equal values are written', () => {
    const original = hash({ winAmount: '10', settledAt: '2026-01-10T00:00:00Z' });
    expect(hash({ winAmount: '10.00', settledAt: '2026-01-10T02:00:00.000+02:00' })).toBe(original);
    expect(hash({ winAmount: '100' })).not.toBe(original);
    expect(hash({ winAmount: '10.50' })).toBe(hash({ winAmount: '10.5' }));
  });

  it.each<Partial<BetSettled>>([
    { betId: 'other' },
    { playerId: 'other' },
    { currency: 'EUR' },
    { stake: '6' },
    { winAmount: '11' },
    { settledAt: '2026-01-11T00:00:00Z' },
  ])('changes with %o', (change) => {
    expect(hash(change)).not.toBe(hash({}));
  });
});

describe('configuration', () => {
  const env = {
    ...config,
    TOURNAMENT_START: '2026-01-01T00:00:00Z',
    TOURNAMENT_END: '2026-02-01T00:00:00Z',
    USD_RATES: '{"USD":"1"}',
  };

  it.each([
    ['a numeric rate', { USD_RATES: '{"USD":"1","EUR":1.08}' }],
    ['a zero rate', { USD_RATES: '{"USD":"1","EUR":"0.00"}' }],
    ['rates that are not JSON', { USD_RATES: 'EUR=1.08' }],
    ['no lock timeout', { LOCK_TIMEOUT_MS: '0' }], // 0 means "no limit" in PostgreSQL
    ['no statement timeout', { STATEMENT_TIMEOUT_MS: '0' }],
    ['a timeout that PostgreSQL cannot store', { STATEMENT_TIMEOUT_MS: '2147483648' }],
    ['a lock timeout that the statement timeout hides', { LOCK_TIMEOUT_MS: '5000', STATEMENT_TIMEOUT_MS: '5000' }],
    ['an inverted window', { TOURNAMENT_END: '2025-01-01T00:00:00Z' }],
    ['an empty window', { TOURNAMENT_END: env.TOURNAMENT_START }],
    ['a window that PostgreSQL cannot store', { TOURNAMENT_START: '0000-01-01T00:00:00Z' }],
    // DECISIONS 31: the window has the precision of the events.
    ['a start that is more precise than a millisecond', { TOURNAMENT_START: '2026-01-01T00:00:00.000100Z' }],
    ['an end that is more precise than a millisecond', { TOURNAMENT_END: '2026-02-01T02:00:00.0001+02:00' }],
    // AMQP sends the prefetch count as 16 bits. Above that, the app would run without a consumer.
    ['a prefetch count above 65535', { PREFETCH: '65536' }],
    // USD is the base currency, so its rate must be present and equal 1.
    ['no rates', { USD_RATES: '{}' }],
    ['rates without USD', { USD_RATES: '{"EUR":"1.08"}' }],
    ['a USD rate of 100', { USD_RATES: '{"USD":"100","EUR":"1.08"}' }],
    ['a USD rate below 1', { USD_RATES: '{"USD":"0.999999999999999999"}' }],
    ['a USD rate above 1', { USD_RATES: '{"USD":"1.000000000000000001"}' }],
    // Rates are decimal strings, also the USD one.
    ['a numeric USD rate', { USD_RATES: '{"USD":1}' }],
  ])('rejects %s', (_, change) => {
    expect(Env.safeParse({ ...env, ...change }).success).toBe(false);
  });

  it('says which precision a tournament date may have', () => {
    const result = Env.safeParse({ ...env, TOURNAMENT_START: '2026-01-01T00:00:00.000100Z' });
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({
        path: ['TOURNAMENT_START'],
        message: expect.stringContaining('at most millisecond precision'),
      }),
    );
  });

  it('accepts tournament dates with zeros after the milliseconds', () => {
    const result = Env.parse({ ...env, TOURNAMENT_START: '2026-01-01T02:00:00.000000+02:00' });
    expect(result.TOURNAMENT_START).toEqual(new Date('2026-01-01T00:00:00Z'));
  });

  // The first one is `env` itself: the cases above fail only because of their change.
  // DECISIONS 4: "equal to 1", so every spelling of 1 that the decimal format allows.
  // `USD_RATES` uses the same decimal schema as the amounts.
  it('says that a numeric or a null rate must be a decimal string', () => {
    const message = (USD_RATES: string) =>
      Env.safeParse({ ...env, USD_RATES }).error?.issues.map((issue) => issue.message);
    expect(message('{"USD":"1","EUR":1.08}')).toEqual(['must be a decimal string such as "20.50", not a JSON number']);
    expect(message('{"USD":"1","EUR":null}')).toEqual(['must be a decimal string such as "20.50"']);
  });

  it.each(['{"USD":"1"}', '{"USD":"1.00","EUR":"1.08"}', '{"USD":"1.0"}', '{"USD":"1.000000000000000000"}'])(
    'accepts USD_RATES %s',
    (USD_RATES) => {
      expect(Env.safeParse({ ...env, USD_RATES }).success).toBe(true);
    },
  );

  // The containers read docker-compose.yml, the pnpm commands on the host read .env. With different windows the
  // database would refuse one of them (DECISIONS 22, 29).
  it.each(['TOURNAMENT_START', 'TOURNAMENT_END'])(
    'has the same default %s in .env.example and docker-compose.yml',
    (name) => {
      const read = (file: string, pattern: RegExp) =>
        pattern.exec(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))?.[1];
      const inEnvExample = read('.env.example', new RegExp(`^${name}=(.+)$`, 'm'));
      const inCompose = read('docker-compose.yml', new RegExp(`^\\s+${name}: '(.+)'$`, 'm'));

      expect(inEnvExample).toBeDefined();
      expect(inCompose).toBe(inEnvExample);
    },
  );
});
