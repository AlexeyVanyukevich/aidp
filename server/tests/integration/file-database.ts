// The test file's own database, which the setup file makes before the file's modules load. It
// imports nothing, so the setup file loads no part of the board before the test file does.
let url: string | undefined
const closers = new Set<() => Promise<void>>()

export function setFileDatabase(value: string): void {
  url = value
}

/** The URL of this file's copy, or `undefined` in a unit file, which has none. */
export function fileDatabaseUrl(): string | undefined {
  return url
}

/** Runs `close` before the file's database is dropped. */
export function onFileEnd(close: () => Promise<void>): void {
  closers.add(close)
}

export async function closeFileDatabase(): Promise<void> {
  for (const close of closers) await close()
}
