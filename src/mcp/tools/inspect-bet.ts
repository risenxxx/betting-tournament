import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { inspectBet, tournamentWindow } from '../../scoring/diagnostics.ts';
import type { ReadOnlyDatabase } from '../database.ts';
import { Id, registerReadOnlyTool } from './shared.ts';

const Input = z.strictObject({ betId: Id.describe('The `betId` of the events.') });

const text = z.string().nullable();
const Output = z.object({
  betId: z.string(),
  state: z.enum(['not_found', 'tombstone', 'settled', 'rolled_back']),
  playerId: text,
  currency: text,
  stake: text,
  winAmount: text,
  rateApplied: text.describe('USD per unit of the currency, fixed when the bet was stored.'),
  winUsd: text.describe('`winAmount` multiplied by `rateApplied`, exact.'),
  settledAt: text,
  rolledBackAt: text.describe('The earliest `rolledBackAt` of the rollbacks that were stored.'),
  storedAt: text.describe('When the row was first stored, by the clock of the database.'),
  contributionUsd: z
    .string()
    .describe('What the bet adds to the score that the stored bets give its player. The projection is not read.'),
  contributionReason: z.enum(['active_win', 'lost_bet', 'rolled_back', 'tombstone']).nullable(),
  tournamentWindow: z
    .object({ startsAt: z.string(), endsAt: z.string() })
    .nullable()
    .describe('Bets settled from `startsAt` and before `endsAt` are stored. Null before the first start of the app.'),
  note: z.string(),
});

const NOTES = {
  not_found:
    'No row for this bet. That does not prove that no event arrived: a bet settled outside the tournament window ' +
    'is not stored, an event that was rejected, such as one with an unknown currency, is dead-lettered without a ' +
    'row, and an event can still wait in the queue. Check get_queue_health and the logs.',
  tombstone:
    'A rollback is stored without settlement details. That does not prove that no settlement arrived: one that ' +
    'was settled outside the tournament window or was rejected, such as one with an unknown currency, leaves the ' +
    'row as it is. The bet details are unknown. A settlement that is stored later completes the row as rolled ' +
    'back and gives no points.',
  settled: 'The bet is stored and not rolled back. It counts only with a win above 0.',
  rolled_back:
    'The bet is stored and rolled back, so it gives no points. The stored row does not tell whether the bet was ' +
    'counted first and rolled back later, or the rollback arrived before the bet and it never counted.',
};

export function registerInspectBet(server: McpServer, database: ReadOnlyDatabase): void {
  registerReadOnlyTool(
    server,
    'inspect_bet',
    {
      title: 'Inspect a stored bet',
      description:
        'Returns the stored state of one bet. `state`: `not_found` (no row), `tombstone` (a rollback is stored ' +
        'without settlement details; a settlement may have arrived and not been stored), `settled`, `rolled_back`. A rollback that arrived before its bet and was completed by the bet ' +
        'later is stored exactly like a settled bet that was rolled back, so both are `rolled_back` and cannot be ' +
        'told apart. `not_found` does not prove that the event never arrived: bets outside the tournament window ' +
        'are not stored, and the result carries that window. `contributionUsd` is the stored USD win only for a ' +
        'settled bet with a win above 0, otherwise "0"; `contributionReason` says why. It follows from the row in ' +
        '`bets` alone and does not show that the projection `player_scores` includes it; ' +
        'check_scores_consistency compares the two. Amounts are exact decimal strings; times are UTC with ' +
        'microseconds. Read-only.',
      input: Input,
      output: Output,
    },
    async ({ betId }) => {
      const { bet, window } = await database.read(async (snapshot) => ({
        bet: await inspectBet(snapshot, betId),
        window: await tournamentWindow(snapshot),
      }));
      if (bet) return { ...bet, tournamentWindow: window, note: NOTES[bet.state] };
      return {
        betId,
        state: 'not_found' as const,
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
        tournamentWindow: window,
        note: NOTES.not_found,
      };
    },
  );
}
