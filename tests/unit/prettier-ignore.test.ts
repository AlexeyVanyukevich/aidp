import { join } from 'node:path'
import { getFileInfo } from 'prettier'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const IGNORE_FILES = [join(ROOT, '.gitignore'), join(ROOT, '.prettierignore')]

/** A path from the root, and whether Prettier leaves it unchecked. */
const PATHS: { path: string; ignored: boolean }[] = [
  { path: '.playwright-mcp/page-2026-12-16T13-22-52-820Z.yml', ignored: true },
  { path: '.playwright-mcp/traces/resources/snapshot.json', ignored: true },
  { path: '.github/workflows/check.yml', ignored: false },
]

describe('what the root ignore files hide from Prettier', () => {
  it.each(PATHS)('$path: ignored $ignored', async ({ path, ignored }) => {
    const info = await getFileInfo(join(ROOT, path), { ignorePath: IGNORE_FILES })
    expect(info.ignored).toBe(ignored)
  })
})
