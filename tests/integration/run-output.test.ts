// `./run`'s own output closing under it, as when a terminal goes or `./run dev | tee` ends: this
// machine's write and error must say so on its signals, not throw EPIPE and leave a board behind.
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const RUN_TS = new URL('../../scripts/run.ts', import.meta.url).href

interface Row {
  stream: 'stdout' | 'stderr'
  write: 'write' | 'error'
}
const ROWS: Row[] = [
  { stream: 'stdout', write: 'write' },
  { stream: 'stderr', write: 'error' },
]

describe("this machine's output", () => {
  it.each(ROWS)(
    'raises OUTPUT_LOST when its $stream closes under $write',
    async ({ stream, write }) => {
      // Exits 7 on the event; without it, the write's EPIPE ends the child with 1.
      const script = `
        import { nodeMachine, OUTPUT_LOST } from ${JSON.stringify(RUN_TS)}
        const m = nodeMachine({})
        m.signals.on(OUTPUT_LOST, () => process.exit(7))
        setInterval(() => m.${write}('x'.repeat(1024) + '\\n'), 10)
      `
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: [
          'ignore',
          stream === 'stdout' ? 'pipe' : 'ignore',
          stream === 'stderr' ? 'pipe' : 'ignore',
        ],
      })
      const output = child[stream]
      output?.once('data', () => output.destroy())
      const code = await new Promise<number | null>((done) => child.on('exit', (c) => done(c)))
      expect(code).toBe(7)
    },
  )
})
