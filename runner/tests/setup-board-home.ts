import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { inject } from 'vitest'

// Runs in every test file's own process: every temporary directory the file's tests make, and the
// programs they spawn, lands in the suite home, which the teardown removes.
process.env.TMPDIR = inject('suiteHome')
process.env.TEMP = inject('suiteHome')
process.env.TMP = inject('suiteHome')
// The file gets a BOARD_HOME no other file shares.
process.env.BOARD_HOME = mkdtempSync(join(inject('suiteHome'), 'file-'))
