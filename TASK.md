# Assignment

An English translation of the technical assignment. Interpretations and implementation decisions do not belong in this file.

> Service "Betting Tournament" on NestJS + PostgreSQL + RabbitMQ.
>
> 1. Points are awarded from `bet.settled` events from the queue: 1 point for every 1 USD of a won bet. Currencies are
>    converted using rates from config. A bet can be cancelled by a `bet.rollback` event.
> 2. Event schema: `{ betId, playerId, currency, stake, winAmount, settledAt }`. Write your own producer for testing.
> 3. Leaderboard endpoint: top-100 and the position of the player from the `X-Player-Id` header.
>
> Deliverables: repository with code, README, AGENTS.md, DECISIONS.md (questions that came up, what was decided and why).
