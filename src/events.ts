import { createHash } from 'node:crypto';
import { z } from 'zod';

/** An event that can never succeed. It is dead-lettered without retries. */
export class RejectedEventError extends Error {}

const Id = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/, 'must be 1-64 characters of A-Z a-z 0-9 . _ : -');

export const PlayerId = Id;
export const Currency = z.string().regex(/^[A-Z0-9]{3,10}$/, 'must be an upper-case currency code');

const DECIMAL_STRING = 'must be a decimal string such as "20.50"';

/** Says what is expected without repeating the value: a rejected event is not trusted. */
function notADecimalString(input: unknown): string {
  if (input === undefined) return `is required and ${DECIMAL_STRING}`;
  if (typeof input === 'number') return `${DECIMAL_STRING}, not a JSON number`;
  return DECIMAL_STRING;
}

/**
 * Money stays a string from the queue to PostgreSQL. Trailing zeros are dropped, so that
 * "10.50" and "10.5" are the same payload when a producer re-serialises an event.
 * A JSON number is rejected, not converted: it may have lost digits before it got here (DECISIONS 30).
 */
export const Decimal = z
  .string({ error: ({ input }) => notADecimalString(input) })
  .regex(/^(0|[1-9]\d{0,17})(\.\d{1,18})?$/, 'must be a non-negative decimal string')
  .transform((value) => (value.includes('.') ? value.replace(/\.?0+$/, '') : value));

/**
 * Any UTC offset is accepted; the result is always UTC with millisecond precision. A JavaScript date cannot hold
 * more, so a time with more precise digits is rejected instead of being cut: only zeros may follow the third digit
 * of the fraction. In UTC the year must be 0001-9999: JavaScript writes other years in a form that PostgreSQL rejects
 * on every retry.
 */
export const Timestamp = z.iso
  // `abort`: the checks below are for a valid time only.
  .datetime({ offset: true, abort: true })
  // The fraction is the only place with a dot, and the offset starts with `Z`, `+` or `-`, so no digit of it matches.
  .refine(
    (value) => !/\.\d{3}\d*[1-9]/.test(value),
    'must have at most millisecond precision: digits after the third digit of the fraction must be 0',
  )
  .transform((value) => new Date(value).toISOString())
  .refine((value) => /^(?!0000)\d{4}-/.test(value), 'must be between the years 0001 and 9999 in UTC');

export const BetSettled = z.object({
  betId: Id,
  playerId: PlayerId,
  currency: Currency,
  stake: Decimal,
  winAmount: Decimal,
  settledAt: Timestamp,
});
export type BetSettled = z.output<typeof BetSettled>;

export const BetRollback = z.object({ betId: Id, rolledBackAt: Timestamp });
export type BetRollback = z.output<typeof BetRollback>;

export type BetEvent = { type: 'bet.settled'; data: BetSettled } | { type: 'bet.rollback'; data: BetRollback };

export function parseBetEvent(type: string, body: unknown): BetEvent {
  switch (type) {
    case 'bet.settled':
      return { type, data: parse(BetSettled, body) };
    case 'bet.rollback':
      return { type, data: parse(BetRollback, body) };
    default:
      throw new RejectedEventError(`unknown event type "${type}"`);
  }
}

function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw new RejectedEventError(z.prettifyError(result.error));
  return result.data;
}

/** Identifies the content of a settled bet. The field order is fixed: stored hashes depend on it. */
export function payloadHash(event: BetSettled): string {
  const fields = [event.betId, event.playerId, event.currency, event.stake, event.winAmount, event.settledAt];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
