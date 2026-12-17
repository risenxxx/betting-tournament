import type { UsdRates } from '../config.ts';

export function usdRateFor(currency: string, rates: UsdRates): string | undefined {
  return Object.hasOwn(rates, currency) ? rates[currency] : undefined;
}
