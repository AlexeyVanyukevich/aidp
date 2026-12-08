import { defineConfig } from 'vitest/config'

/** One project's settings: half the cores at most, the same timeouts, its own BOARD_HOME per file. */
const shared = {
  testTimeout: 60_000,
  hookTimeout: 120_000,
  pool: 'forks',
  maxWorkers: '50%',
  setupFiles: ['./tests/setup-board-home.ts'],
} as const

export default defineConfig({
  test: {
    // Makes the suite's temporary home; every project reads it through `inject`.
    globalSetup: ['./tests/global-setup.ts'],
    maxWorkers: '50%',
    projects: [
      {
        test: {
          ...shared,
          name: 'unit',
          include: ['tests/**/*.test.ts'],
          exclude: ['tests/integration/scenarios/**'],
        },
      },
      {
        test: {
          ...shared,
          name: 'scenarios',
          include: ['tests/integration/scenarios/**/*.test.ts'],
          // Starts the Postgres container, so only a run that includes a scenario file needs Docker.
          globalSetup: ['./tests/scenario-database.ts'],
        },
      },
    ],
  },
})
