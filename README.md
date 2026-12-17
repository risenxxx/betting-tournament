# Betting Tournament

The goal is an event-driven service that awards tournament points for won bets and serves a leaderboard. The requirements
are in [TASK.md](TASK.md).

The repository currently contains the project foundation only: the TypeScript toolchain and an empty NestJS application.
It has no routes, database or message queue yet.

## Prerequisites

- Node.js 26 (the exact version is in [.nvmrc](.nvmrc))
- pnpm 12

## Installation

```sh
pnpm install
```

## Commands

| Command          | What it does                                      |
| ---------------- | ------------------------------------------------- |
| `pnpm check`     | Lint, formatting check and typecheck              |
| `pnpm build`     | Compile `src` to `dist`                           |
| `pnpm start`     | Build and start on `PORT` (3000 if it is not set) |
| `pnpm format`    | Format the code                                   |
| `pnpm typecheck` | Typecheck only                                    |
