import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DB, type Db } from '../db/database.ts';

const TOP_SIZE = 100;
/** Players are ranked from their first full point. Below that, the total only accumulates. */
const MIN_TOTAL_USD = '1';

export interface Standing {
  rank: number;
  /** An exact integer. A string, because it can exceed what a JSON number holds in JavaScript. */
  points: string;
}
export interface Leaderboard {
  top: (Standing & { playerId: string })[];
  me: Standing | null;
}

/** Display only: ranking uses the exact total. */
const points = sql<string>`FLOOR(total_usd)::text`.as('points');

@Injectable()
export class LeaderboardService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Both queries share one snapshot, so `me` cannot contradict `top`. */
  async get(playerId: string | undefined): Promise<Leaderboard> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const top = await this.top(trx);
        if (playerId === undefined) return { top, me: null };
        const inTop = top.find((row) => row.playerId === playerId);
        const me = inTop ? { rank: inTop.rank, points: inTop.points } : await this.standing(trx, playerId);
        return { top, me: me ?? null };
      });
  }

  private async top(db: Db): Promise<Leaderboard['top']> {
    const rows = await db
      .selectFrom('player_scores')
      .select(['player_id', points])
      .where('total_usd', '>=', MIN_TOTAL_USD)
      .orderBy('total_usd', 'desc')
      .orderBy('last_changed_at', 'asc')
      .orderBy('player_id', 'asc')
      .limit(TOP_SIZE)
      .execute();
    return rows.map((row, index) => ({ rank: index + 1, playerId: row.player_id, points: row.points }));
  }

  private async standing(db: Db, playerId: string): Promise<Standing | undefined> {
    return db
      .selectFrom('player_scores as me')
      .select((eb) => [
        eb
          .selectFrom('player_scores as ahead')
          .select(sql<number>`COUNT(*)::int + 1`.as('rank'))
          // Redundant with the OR below, but lets the index bound the scan.
          .whereRef('ahead.total_usd', '>=', 'me.total_usd')
          .where((inner) =>
            inner.or([
              inner('ahead.total_usd', '>', inner.ref('me.total_usd')),
              inner('ahead.last_changed_at', '<', inner.ref('me.last_changed_at')),
              inner.and([
                inner('ahead.last_changed_at', '=', inner.ref('me.last_changed_at')),
                inner('ahead.player_id', '<', inner.ref('me.player_id')),
              ]),
            ]),
          )
          .$asScalar()
          .$notNull()
          .as('rank'),
        points,
      ])
      .where('me.player_id', '=', playerId)
      .where('me.total_usd', '>=', MIN_TOTAL_USD)
      .executeTakeFirst();
  }
}
