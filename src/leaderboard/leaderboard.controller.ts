import { Controller, createParamDecorator, type ExecutionContext, Get, Inject } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { PlayerId } from '../events.ts';
import { type Leaderboard, LeaderboardService } from './leaderboard.service.ts';

/** `@Headers()` takes no schema in NestJS 12; a custom decorator does. */
const PlayerIdHeader = createParamDecorator(
  (_: unknown, context: ExecutionContext) => context.switchToHttp().getRequest<FastifyRequest>().headers['x-player-id'],
);

@Controller('leaderboard')
export class LeaderboardController {
  constructor(@Inject(LeaderboardService) private readonly leaderboard: LeaderboardService) {}

  @Get()
  get(@PlayerIdHeader({ schema: PlayerId.optional() }) playerId?: string): Promise<Leaderboard> {
    return this.leaderboard.get(playerId);
  }
}
