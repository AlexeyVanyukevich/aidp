// Runs before every test file: a `BOARD_HOME` of its own and, for an integration file, a copy of
// the template of its own, made here because a file may read its URL as it loads.
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, expect, inject } from 'vitest'
import { copyName } from './copy-names.js'
import { createCopy, dropCopy } from './database-copies.js'
import { closeFileDatabase, setFileDatabase } from './integration/file-database.js'
import { withDatabase } from './test-database.js'

process.env.BOARD_HOME = mkdtempSync(join(inject('suiteHome'), 'home-'))

const file = expect.getState().testPath!
if (file.replaceAll('\\', '/').includes('/tests/integration/')) {
  const maintenanceUrl = inject('maintenanceUrl')
  const template = inject('templateName')
  const name = copyName(template, file)
  await createCopy(maintenanceUrl, name, template)
  setFileDatabase(withDatabase(maintenanceUrl, name))
  // Registered first, so it runs after the file's own `afterAll` hooks have closed their apps.
  afterAll(async () => {
    await closeFileDatabase()
    await dropCopy(maintenanceUrl, name)
  })
}
