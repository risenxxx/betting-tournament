import { describe, expect, it } from 'vitest';
import { Env } from '../src/config.ts';
import { BetSettled, parseBetEvent, payloadHash, RejectedEventError } from '../src/events.ts';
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

describe('payloadHash', () => {
  const hash = (overrides: Partial<BetSettled>) => payloadHash(BetSettled.parse(settled(overrides)));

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
});
