import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'
import { workerCount } from './tests/workers.js'

export default defineConfig({
  test: {
    globalSetup: ['./tests/integration/global-setup.ts'],
    setupFiles: ['./tests/setup-file.ts'],
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
    pool: 'forks',
    // Each file has a database and a home of its own (`tests/setup-file.ts`).
    maxWorkers: workerCount(availableParallelism()),
  },
})
