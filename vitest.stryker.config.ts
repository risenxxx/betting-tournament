import { defineConfig } from 'vitest/config';

/** Mutants run against the scoring tests only. They need no queue, so one run takes about a second. */
export default defineConfig({
  test: {
    include: ['test/scoring.test.ts'],
    globalSetup: ['test/support/containers.ts'],
    testTimeout: 10_000,
  },
});
