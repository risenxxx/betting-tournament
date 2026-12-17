import { type DynamicModule, Inject, Module, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { CONFIG, type Config } from './config.ts';
import { createDb, DB, type Db } from './db/database.ts';
import { LeaderboardController } from './leaderboard/leaderboard.controller.ts';
import { LeaderboardService } from './leaderboard/leaderboard.service.ts';
import { BetEventsConsumer } from './messaging/bet-events.consumer.ts';
import { ScoringService } from './scoring/scoring.service.ts';
import { claimDatabase } from './scoring/tournament.ts';

@Module({})
export class AppModule implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  static forRoot(config: Config, logStream: DestinationStream = process.stdout): DynamicModule {
    return {
      module: AppModule,
      imports: [LoggerModule.forRoot({ pinoHttp: { stream: logStream } })],
      controllers: [LeaderboardController],
      providers: [
        { provide: CONFIG, useValue: config },
        {
          provide: DB,
          useFactory: () =>
            createDb(config.DATABASE_URL, {
              lock_timeout: config.LOCK_TIMEOUT_MS,
              statement_timeout: config.STATEMENT_TIMEOUT_MS,
            }),
        },
        ScoringService,
        LeaderboardService,
        BetEventsConsumer,
      ],
    };
  }

  /** Runs before `onApplicationBootstrap`, so a refused start consumes no events. */
  async onModuleInit(): Promise<void> {
    await claimDatabase(this.db, this.config);
  }

  /** Runs after `onModuleDestroy`, when the consumer no longer needs the pool. */
  async onApplicationShutdown(): Promise<void> {
    await this.db.destroy();
  }
}
