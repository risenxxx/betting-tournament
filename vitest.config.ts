import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/support/containers.ts'],
    fileParallelism: false, // all files share one database and one queue
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
