import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { type AsyncMessage, Connection, type Consumer, ConsumerStatus } from 'rabbitmq-client';
import { CONFIG, type Config } from '../config.ts';
import { parseBetEvent, RejectedEventError } from '../events.ts';
import { ScoringService, type SettleOutcome } from '../scoring/scoring.service.ts';
import { declareTopology, QUEUE, queueOptions } from './topology.ts';

interface Processed {
  outcome: SettleOutcome;
  playerId: string | null;
}

@Injectable()
export class BetEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private rabbit?: Connection;
  private consumer?: Consumer;

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(ScoringService) private readonly scoring: ScoringService,
    @Inject(PinoLogger) private readonly logger: PinoLogger,
  ) {
    logger.setContext(BetEventsConsumer.name);
  }

  async onApplicationBootstrap(): Promise<void> {
    this.rabbit = new Connection(this.config.RABBITMQ_URL);
    this.rabbit.on('error', (err) => this.logger.error({ err }, 'rabbitmq connection error'));
    await declareTopology(this.rabbit, this.config);

    this.consumer = this.rabbit.createConsumer(
      {
        queue: QUEUE,
        queueOptions: queueOptions(this.config),
        qos: { prefetchCount: this.config.PREFETCH },
        concurrency: this.config.PREFETCH,
        requeue: true,
      },
      (message) => this.handle(message),
    );
    this.consumer.on('error', (err) => this.logger.error({ err }, 'rabbitmq consumer error'));
  }

  /** Stops deliveries, waits for running handlers and their acks, then disconnects. */
  async onModuleDestroy(): Promise<void> {
    await this.consumer?.close();
    await this.rabbit?.close();
  }

  /** The broker gets the returned status only after the scoring transaction has committed. */
  private async handle(message: AsyncMessage): Promise<ConsumerStatus> {
    const body = parseJson(message.rawBody);
    const context = { event: message.routingKey, ...readIds(body) };
    try {
      const { outcome, playerId } = await this.process(message.routingKey, body);
      const line = { ...context, playerId, outcome };
      if (outcome === 'conflict') {
        this.logger.error(line, 'bet already stored with a different payload, dead-lettered');
        return ConsumerStatus.DROP;
      }
      this.logger.info(line, 'bet event processed');
      return ConsumerStatus.ACK;
    } catch (err) {
      if (err instanceof RejectedEventError) {
        this.logger.error({ ...context, outcome: 'dead_lettered', reason: err.message }, 'bet event rejected');
        return ConsumerStatus.DROP;
      }
      // The broker counts failed deliveries and dead-letters the message past the limit.
      const failedBefore = message.headers?.['x-delivery-count'] ?? 0;
      const outcome = failedBefore >= this.config.DELIVERY_LIMIT ? 'dead_lettered' : 'retried';
      this.logger.error({ ...context, outcome, err }, 'bet event failed');
      return ConsumerStatus.REQUEUE;
    }
  }

  private async process(type: string, body: unknown): Promise<Processed> {
    const event = parseBetEvent(type, body);
    if (event.type === 'bet.rollback') return this.scoring.rollback(event.data);
    return { outcome: await this.scoring.settle(event.data), playerId: event.data.playerId };
  }
}

/** Reads the raw body, so a producer that omits the content type still works. */
function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    return undefined; // rejected by the schema
  }
}

/** Best effort, so that rejected events can be traced too. */
function readIds(body: unknown): { betId: unknown; playerId: unknown } {
  const { betId = null, playerId = null } = (body ?? {}) as { betId?: unknown; playerId?: unknown };
  return { betId, playerId };
}
