import { Inject, Injectable } from '@nestjs/common';
import { DB, type Db } from '../db/database.ts';
import { MIN_TOTAL_USD, points, type Standing, standing } from './standing.ts';

const TOP_SIZE = 100;

export interface Leaderboard {
  top: (Standing & { playerId: string })[];
  me: Standing | null;
}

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
        const me = inTop ? { rank: inTop.rank, points: inTop.points } : await standing(trx, playerId);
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
}
