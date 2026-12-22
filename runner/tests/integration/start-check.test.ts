import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { endTree, nodeHost } from '@board/platform'
import { CLI_PATH } from '../../src/self.js'
import { fakeClaude, fakeGh, scriptProgram } from '../fake/programs.js'

const FAKE_GH = fakeGh()
const FAKE_CLAUDE = fakeClaude()

/** A file that does not exist, rooted as the OS roots a path: a drive's on Windows. */
const MISSING =
  process.platform === 'win32'
    ? `${tmpdir().slice(0, 2)}\\nonexistent\\claude`
    : '/nonexistent/claude'
const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

/** A stand-in `claude` whose `--version` answers 2.2.0, past the tested series. */
const NEWER_CLAUDE = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'start-check-newer-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return scriptProgram(dir, 'claude', "process.stdout.write('2.2.0 (Claude Code)\\n')\n")
}

interface Row {
  name: string
  env: Record<string, string | undefined> | (() => Record<string, string | undefined>)
  expect: RegExp
  handoff?: boolean
}
const ROWS: Row[] = [
  {
    name: 'AC4 claude missing',
    env: { CLAUDE_BIN: MISSING },
    expect: new RegExp(`^board-cli: CLAUDE_BIN=${escape(MISSING)}: does not exist; `),
  },
  {
    name: 'AC5 claude newer than the tested series',
    env: () => ({ CLAUDE_BIN: NEWER_CLAUDE() }),
    expect: /^board-cli: CLAUDE_BIN=.*: Claude Code 2\.2\.0 is newer than the tested series 2\.1;/,
  },
  {
    name: 'AC5 gh not on PATH',
    env: { GH_BIN: 'no-such-gh-binary' },
    expect: /^board-cli: GH_BIN=no-such-gh-binary: not found on the runner's PATH; /,
  },
  {
    name: 'AC6 handoff kept',
    env: { CLAUDE_BIN: MISSING },
    expect: /^board-cli: .*CLAUDE_BIN/,
    handoff: true,
  },
  {
    name: 'AC7 no runner key',
    env: { RUNNER_KEY: undefined },
    expect: /^board-cli: Invalid configuration: RUNNER_KEY/,
  },
  {
    name: 'AC7 zero timeout',
    env: { TEST_TIMEOUT_MS: '0' },
    expect: /^board-cli: Invalid configuration: TEST_TIMEOUT_MS/,
  },
]

describe('the start check', () => {
  it.each(ROWS)(
    '$name',
    async (row) => {
      const requests: string[] = []
      const server = createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`)
        res.statusCode = 500
        res.end()
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      onTestFinished(() => void server.close())
      const home = mkdtempSync(join(tmpdir(), 'start-check-'))
      onTestFinished(() => rmSync(home, { recursive: true, force: true }))
      const handoff = join(home, 'handoff.json')
      const content = JSON.stringify({
        work: { kind: 'start' },
        claimed_at: new Date().toISOString(),
      })
      if (row.handoff === true) writeFileSync(handoff, content)
      const env: Record<string, string | undefined> = {
        ...process.env,
        RUNNER_KEY: 'k'.repeat(32),
        BOARD_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        BOARD_HOME: home,
        GH_BIN: FAKE_GH,
        CLAUDE_BIN: FAKE_CLAUDE,
        ...(typeof row.env === 'function' ? row.env() : row.env),
      }
      for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key]
      const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (done) => {
          // Its own process group off Windows, and its tree on Windows, so that a daemon which got
          // past the check, and is now retrying the recording server's 500s, dies with the test
          // instead of outliving it.
          const windows = process.platform === 'win32'
          const child = spawn(process.execPath, [CLI_PATH, 'daemon'], {
            env: env as NodeJS.ProcessEnv,
            detached: !windows,
            windowsHide: true,
          })
          onTestFinished(async () => {
            if (child.exitCode !== null || child.signalCode !== null) return
            if (windows) {
              await endTree(child.pid!, { platform: 'win32', host: nodeHost, graceMs: 0 })
              return
            }
            try {
              process.kill(-child.pid!, 'SIGKILL')
            } catch {
              // Already gone.
            }
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
          child.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
          child.on('close', (status) => done({ status, stdout, stderr }))
        },
      )
      expect(result.status).toBe(1)
      const lines = result.stderr.split('\n').filter((l) => l !== '')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(row.expect)
      expect(result.stderr).not.toMatch(/^ {4}at /m)
      expect(result.stdout).not.toContain('claiming from')
      expect(requests).toEqual([])
      if (row.handoff === true) {
        expect(existsSync(handoff)).toBe(true)
        expect(readFileSync(handoff, 'utf8')).toBe(content)
      }
    },
    30_000,
  )
})
