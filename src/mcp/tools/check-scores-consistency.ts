import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { describeMismatches } from '../../scoring/diagnostics.ts';
import type { ReadOnlyDatabase } from '../database.ts';
import { fitResponse, Id, Limit, registerReadOnlyTool } from './shared.ts';

const Input = z.strictObject({
  playerId: Id.optional().describe('Check only this player. Without it, the whole tournament is checked.'),
  limit: Limit,
});

const Output = z.object({
  scope: z.enum(['tournament', 'player']),
  mismatchCount: z.number().int().describe('Exact, also when the list is shorter.'),
  mismatches: z.array(
    z.object({
      playerId: z.string(),
      expectedUsd: z.string().nullable().describe('Sum of the active winning bets in `bets`; null without one.'),
      actualUsd: z.string().nullable().describe('`player_scores.total_usd`; null without a row.'),
      expectedChangedAt: z.string().nullable(),
      actualChangedAt: z.string().nullable(),
      kind: z.enum(['missing_row', 'unexpected_row', 'total_differs', 'timestamp_differs']),
    }),
  ),
  truncated: z.boolean().describe('True if the list has fewer rows than `mismatchCount`.'),
});

export function registerCheckScoresConsistency(server: McpServer, database: ReadOnlyDatabase): void {
  registerReadOnlyTool(
    server,
    'check_scores_consistency',
    {
      title: 'Check scores against bets',
      description:
        'Compares the projection `player_scores` with the scores that the stored bets give, by the same rule as ' +
        '`pnpm reconcile`, in one database snapshot. Both the exact USD total and the time of the last change are ' +
        'compared; that time breaks ties on the leaderboard. A player without an active winning bet and without ' +
        'a row is consistent. `kind`: `missing_row` (bets give a score, no row), `unexpected_row` (a row, no ' +
        'active winning bet), `total_differs`, `timestamp_differs` (only the time differs). Amounts are exact ' +
        'decimal strings; times are UTC with microseconds. Read-only: it reports and repairs nothing.',
      input: Input,
      output: Output,
    },
    async ({ playerId, limit }) => {
      const found = await database.read((snapshot) => describeMismatches(snapshot, { playerId, limit }));
      const output = {
        scope: playerId === undefined ? ('tournament' as const) : ('player' as const),
        ...found,
        truncated: found.mismatches.length < found.mismatchCount,
      };
      return fitResponse(output, [output.mismatches]);
    },
  );
}
