import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    /** The suite's temporary home: each test file's BOARD_HOME is a directory inside it. */
    suiteHome: string
  }
}

let home: string | undefined

/** The suite never reaches the owner's ~/.aidp. */
export function setup(project: TestProject): void {
  home = mkdtempSync(join(tmpdir(), 'aidp-suite-'))
  project.provide('suiteHome', home)
}

export function teardown(): void {
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
}
