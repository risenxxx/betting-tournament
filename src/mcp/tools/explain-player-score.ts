import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { standing } from '../../leaderboard/standing.ts';
import { explainPlayerScore } from '../../scoring/diagnostics.ts';
import type { ReadOnlyDatabase } from '../database.ts';
import { fitResponse, Id, Limit, registerReadOnlyTool } from './shared.ts';

const Input = z.strictObject({ playerId: Id.describe('The `playerId` of the events.'), limit: Limit });

const Bet = z.object({
  betId: z.string(),
  currency: z.string(),
  winAmount: z.string(),
  rateApplied: z.string(),
  winUsd: z.string(),
  settledAt: z.string(),
});

const Output = z.object({
  playerId: z.string(),
  projectedTotalUsd: z.string().nullable().describe('`player_scores.total_usd`, which the leaderboard reads.'),
  projectedChangedAt: z.string().nullable(),
  expectedTotalUsd: z.string().nullable().describe('Sum of `winUsd` of the active winning bets in `bets`.'),
  expectedChangedAt: z.string().nullable().describe('The latest `settledAt` of the active winning bets.'),
  consistent: z.boolean().describe('Totals and change times agree, or both sides have nothing.'),
  points: z.string().describe('FLOOR of the projected total: what the leaderboard shows. "0" without a row.'),
  fractionalRemainderUsd: z.string().describe('What the projected total has above its points. It is kept.'),
  rank: z.number().int().nullable().describe('Position by the projected totals, as the leaderboard shows it.'),
  rankReason: z
    .enum(['below_one_point', 'no_score'])
    .nullable()
    .describe('Why `rank` is null: players are ranked from 1 full point; `no_score` means no row at all.'),
  currencyCount: z.number().int().describe('Currencies with an active winning bet.'),
  byCurrency: z
    .array(
      z.object({
        currency: z.string(),
        activeWinCount: z.number().int(),
        winAmount: z.string().describe('Sum in the currency.'),
        winUsd: z.string().describe('Sum in USD.'),
      }),
    )
    .describe('By currency code, at most `limit` rows.'),
  activeWinCount: z.number().int(),
  rolledBackCount: z.number().int(),
  lostBetCount: z.number().int(),
  activeWins: z.array(Bet).describe('Settled, not rolled back, win above 0. The latest first.'),
  rolledBack: z.array(Bet.extend({ rolledBackAt: z.string() })).describe('The latest rollback first.'),
  truncated: z.boolean().describe('True if a list has fewer rows than its count.'),
});

export function registerExplainPlayerScore(server: McpServer, database: ReadOnlyDatabase): void {
  registerReadOnlyTool(
    server,
    'explain_player_score',
    {
      title: 'Explain the score of a player',
      description:
        'Shows the score of one player from both sides, in one database snapshot, without assuming that they ' +
        'agree. `expectedTotalUsd` is the exact sum of the USD wins of the active winning bets in `bets`: settled, ' +
        'not rolled back, win above 0. `projectedTotalUsd` is what the leaderboard projection `player_scores` ' +
        'stores. `consistent` compares the two, and their change times, by the rule of the reconciliation. ' +
        '`points`, `fractionalRemainderUsd` and `rank` describe the projection, because the leaderboard reads it: ' +
        'when `consistent` is false they are what the leaderboard shows and not what the bets give. `points` is ' +
        'the projected total rounded down, and the fraction is kept for later bets. `rank` comes from the query ' +
        'of the leaderboard; players are ranked from 1 full point, so it can be null. Lost bets are only counted, ' +
        'and a rollback that is stored without settlement details has no player and appears nowhere here. Bets ' +
        'outside the tournament window are not stored. Amounts are exact decimal strings; times are UTC with ' +
        'microseconds. The lists are limited and the counts are exact. Read-only.',
      input: Input,
      output: Output,
    },
    async ({ playerId, limit }) => {
      const { explanation, position } = await database.read(async (snapshot) => ({
        explanation: await explainPlayerScore(snapshot, playerId, limit),
        position: await standing(snapshot, playerId),
      }));
      const unrankedBecause =
        explanation.projectedTotalUsd === null ? ('no_score' as const) : ('below_one_point' as const);
      const output = {
        playerId,
        ...explanation,
        rank: position?.rank ?? null,
        rankReason: position ? null : unrankedBecause,
        truncated:
          explanation.byCurrency.length < explanation.currencyCount ||
          explanation.activeWins.length < explanation.activeWinCount ||
          explanation.rolledBack.length < explanation.rolledBackCount,
      };
      return fitResponse(output, [output.activeWins, output.rolledBack, output.byCurrency]);
    },
  );
}
