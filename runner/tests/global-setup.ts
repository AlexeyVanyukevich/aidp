import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'
import { buildLauncher } from './fake/programs.js'

declare module 'vitest' {
  export interface ProvidedContext {
    /** The suite's temporary home: each test file's BOARD_HOME is a directory inside it. */
    suiteHome: string
  }
}

let home: string | undefined

/**
 * The suite never reaches the owner's ~/.aidp. On Windows it also builds the fakes' launcher once,
 * for every worker.
 */
export function setup(project: TestProject): void {
  home = mkdtempSync(join(tmpdir(), 'aidp-suite-'))
  project.provide('suiteHome', home)
  if (process.platform === 'win32') process.env.AIDP_FAKE_LAUNCHER = buildLauncher()
}

export function teardown(): void {
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
}
