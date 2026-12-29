// The names of the databases the server suite copies from its template, one for each test file.
import { createHash } from 'node:crypto'
import { basename } from 'node:path'

const hex = (text: string, digits: number) =>
  createHash('sha256').update(text).digest('hex').slice(0, digits)

/** What every copy of `template` starts with, and what the teardown sweeps: 23 bytes. */
export function copyPrefix(template: string): string {
  return `aidp_copy_${hex(template, 12)}_`
}

/**
 * At most 48 bytes, so a suffix of up to 15 (`_sigterm_stream`) still fits PostgreSQL's 63. The
 * file's name, cut to 16 characters, is for a reader; the hash of its path keeps it unique.
 */
export function copyName(template: string, file: string): string {
  const path = file.replaceAll('\\', '/')
  const slug = basename(path, '.test.ts')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/g, '_')
    .slice(0, 16)
  return `${copyPrefix(template)}${slug}_${hex(path, 8)}`
}
