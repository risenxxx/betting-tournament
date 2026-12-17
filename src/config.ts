import { z } from 'zod';
import { Currency, Decimal, Timestamp } from './events.ts';

const Instant = Timestamp.transform((value) => new Date(value));

/** USD per one unit of the currency, as decimal strings: {"USD":"1","EUR":"1.08"}. */
const UsdRates = z
  .string()
  .transform((value, ctx): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be a JSON object' });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .record(
        Currency,
        Decimal.refine((rate) => rate !== '0', 'must be greater than 0'),
      )
      // `Decimal` has normalised "1.00" to "1" by now.
      .refine((rates) => rates['USD'] === '1', 'USD is the base currency: its rate must be present and equal to 1'),
  );

export const DatabaseEnv = z.object({ DATABASE_URL: z.url() });
export const RabbitEnv = z.object({
  RABBITMQ_URL: z.url(),
  DELIVERY_LIMIT: z.coerce.number().int().positive(),
  RETRY_DELAY_MS: z.coerce.number().int().positive(),
});
export const TournamentEnv = z.object({ TOURNAMENT_START: Instant, TOURNAMENT_END: Instant });

export const Env = z
  .object({
    ...DatabaseEnv.shape,
    ...RabbitEnv.shape,
    ...TournamentEnv.shape,
    PORT: z.coerce.number().int().positive(),
    PREFETCH: z.coerce.number().int().positive().max(65_535), // 16 bits in AMQP
    USD_RATES: UsdRates,
  })
  .refine((env) => env.TOURNAMENT_START < env.TOURNAMENT_END, 'TOURNAMENT_START must be before TOURNAMENT_END');

export type Config = z.output<typeof Env>;
export type UsdRates = Config['USD_RATES'];

export const CONFIG = Symbol('CONFIG');

export function loadEnv<T extends z.ZodType>(schema: T): z.output<T> {
  const result = schema.safeParse(process.env);
  if (!result.success) throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
}
