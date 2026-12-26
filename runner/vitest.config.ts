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
          exclude: ['tests/integration/scenarios/**', 'tests/integration/containers/**'],
        },
      },
      {
        test: {
          ...shared,
          name: 'containers',
          include: ['tests/integration/containers/**/*.test.ts'],
          // Builds the images once and removes what the suite labelled; says whether it ran.
          globalSetup: ['./tests/integration/containers/setup.ts'],
          // A container and its own Docker daemon take a while to start, above all on Windows.
          testTimeout: 300_000,
          hookTimeout: 300_000,
          // After the other projects: its containers would slow their daemons past the timeouts.
          sequence: { groupOrder: 1 },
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
