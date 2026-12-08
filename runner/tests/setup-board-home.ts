import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { inject } from 'vitest'

// Runs in every test file's own process: the file gets a BOARD_HOME no other file shares.
process.env.BOARD_HOME = mkdtempSync(join(inject('suiteHome'), 'file-'))
