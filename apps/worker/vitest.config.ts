import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // PostgreSQL integration suites share global outbox_events and repository_index_generations
    // tables and sweepers; run test files sequentially to avoid cross-suite DB contention.
    fileParallelism: false,
  },
});
