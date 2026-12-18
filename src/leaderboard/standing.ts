import { sql } from 'kysely';
import type { Db } from '../db/database.ts';

/** Players are ranked from their first full point. Below that, the total only accumulates. */
export const MIN_TOTAL_USD = '1';

export interface Standing {
  rank: number;
  /** An exact integer. A string, because it can exceed what a JSON number holds in JavaScript. */
  points: string;
}

/** Display only: ranking uses the exact total. */
export const points = sql<string>`FLOOR(total_usd)::text`.as('points');

/**
 * The position of one player, or undefined below one full point. A plain function, so that entry points that run
 * without a build can share it with the leaderboard.
 *
 * Counts the players with a higher total and those who are ahead among equal totals. Two counts, because the first one
 * reads most of the index and must not check the tie-break for every player.
 */
export async function standing(db: Db, playerId: string): Promise<Standing | undefined> {
  return db
    .selectFrom('player_scores as me')
    .select((eb) => {
      const ahead = eb.selectFrom('player_scores as ahead').select(sql<number>`COUNT(*)::int`.as('count'));
      const higher = ahead.whereRef('ahead.total_usd', '>', 'me.total_usd');
      const tied = ahead
        .whereRef('ahead.total_usd', '=', 'me.total_usd')
        .where(sql<boolean>`(ahead.last_changed_at, ahead.player_id) < (me.last_changed_at, me.player_id)`);
      return [sql<number>`${higher} + ${tied} + 1`.as('rank'), points];
    })
    .where('me.player_id', '=', playerId)
    .where('me.total_usd', '>=', MIN_TOTAL_USD)
    .executeTakeFirst();
}
