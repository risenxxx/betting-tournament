import type { Connection, ConsumerProps } from 'rabbitmq-client';

export const EXCHANGE = 'bets';
export const QUEUE = 'tournament.bet-events';
export const DEAD_LETTER_EXCHANGE = `${QUEUE}.dlx`;
export const DEAD_LETTER_QUEUE = `${QUEUE}.dlq`;

export interface RetryPolicy {
  DELIVERY_LIMIT: number;
  RETRY_DELAY_MS: number;
}

export function queueOptions(retry: RetryPolicy): NonNullable<ConsumerProps['queueOptions']> {
  return {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-delivery-limit': retry.DELIVERY_LIMIT,
      // The broker waits delay * delivery count before a retry. Without this, a short
      // database outage would use up the delivery limit within milliseconds.
      'x-delayed-retry-type': 'failed',
      'x-delayed-retry-min': retry.RETRY_DELAY_MS,
      'x-delayed-retry-max': retry.RETRY_DELAY_MS * retry.DELIVERY_LIMIT,
      'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE,
      // At-least-once dead-lettering requires reject-publish.
      'x-dead-letter-strategy': 'at-least-once',
      'x-overflow': 'reject-publish',
    },
  };
}

/** Idempotent. The producer runs it too, so nothing is lost if it starts before the app. */
export async function declareTopology(rabbit: Connection, retry: RetryPolicy): Promise<void> {
  await rabbit.exchangeDeclare({ exchange: DEAD_LETTER_EXCHANGE, type: 'fanout', durable: true });
  await rabbit.queueDeclare({
    queue: DEAD_LETTER_QUEUE,
    durable: true,
    // Unlimited deliveries: the default limit would drop a message inspected too many times.
    arguments: { 'x-queue-type': 'quorum', 'x-delivery-limit': -1 },
  });
  await rabbit.queueBind({ exchange: DEAD_LETTER_EXCHANGE, queue: DEAD_LETTER_QUEUE });

  await rabbit.exchangeDeclare({ exchange: EXCHANGE, type: 'topic', durable: true });
  await rabbit.queueDeclare({ queue: QUEUE, ...queueOptions(retry) });
  await rabbit.queueBind({ exchange: EXCHANGE, queue: QUEUE, routingKey: 'bet.settled' });
  await rabbit.queueBind({ exchange: EXCHANGE, queue: QUEUE, routingKey: 'bet.rollback' });
}
