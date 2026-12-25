import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'

/** The runner directory, found from this module's own location (`src/fingerprint.ts`). */
export const RUNNER_DIR = realpathSync(join(import.meta.dirname, '..'))

/** Every `.ts` file under `dir`, as paths relative to `base`, in sorted order. */
function tsFiles(base: string, dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...tsFiles(base, path))
    else if (entry.isFile() && entry.name.endsWith('.ts')) found.push(path.slice(base.length + 1))
  }
  return found
}

/**
 * The runner's code fingerprint: SHA-256 over the `.ts` files under `<runner>/src`,
 * `<runner>/bin/board-cli.mjs`, and the `.ts` files under `platform/src` beside the runner (the
 * shared helpers the runner imports), in sorted order of their paths from the checkout, each as
 * its path and its content. Read from disk as it is; no git call, since the guard computes it on
 * every tool call. A missing `platform/src` throws, as any unreadable file does.
 */
export function runnerCode(dir: string = RUNNER_DIR): string {
  const root = realpathSync(dir)
  const checkout = join(root, '..')
  const runner = [...tsFiles(root, join(root, 'src')), join('bin', 'board-cli.mjs')].map((file) =>
    join(basename(root), file),
  )
  const platform = tsFiles(checkout, join(checkout, 'platform', 'src'))
  // "/" on every platform, before the sort: a run's container hashes the same files on Linux.
  const files = [...runner, ...platform].map((file) => file.replaceAll('\\', '/')).sort()
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(join(checkout, file)))
    hash.update('\0')
  }
  return hash.digest('hex')
}
