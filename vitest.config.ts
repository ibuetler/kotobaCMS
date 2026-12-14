import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/*/src/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    environment: 'node',
    // Integration tests share one disposable database, so files must not run in parallel.
    fileParallelism: !process.env.TEST_DATABASE_URL,
  },
});
