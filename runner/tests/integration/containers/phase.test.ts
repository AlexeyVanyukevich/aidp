import { existsSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardApi } from '../../../src/api.js'
import { runnerCode } from '../../../src/fingerprint.js'
import { runPhase } from '../../../src/phases/phase.js'
import { writeAllowedFiles } from '../../../src/phases/run-dir.js'
import { EventSink } from '../../../src/sink.js'
import { runTestCommand } from '../../../src/test-command.js'
import { cleanUp, docker, suite, suiteRun } from './fixtures.js'

/** A path as a prompt spells it: JSON would double a backslash. */
const said = (...parts: string[]) => join(...parts).replaceAll('\\', '/')

/** A board's stand-in on this machine's loopback, keeping what reached it. */
const received: { path: string; host: string; token: string; body: string }[] = []
let board: Server
let boardUrl: string

/** Every event the runner sent the board. */
const sent: { type: string; payload?: Record<string, unknown> }[] = []

const api = {
  issueToken: async () => 'phase-token',
  retire: async () => undefined,
  sendEvents: async (_: string, batch: typeof sent) => {
    sent.push(...batch)
    return batch.length
  },
} as unknown as BoardApi

describe.skipIf(suite === null)('a phase and a test command in a container', () => {
  beforeAll(async () => {
    board = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString()))
      request.on('end', () => {
        received.push({
          path: request.url ?? '',
          host: request.headers.host ?? '',
          token: request.headers.authorization ?? '',
          body,
        })
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      })
    })
    await new Promise<void>((done) => board.listen(0, '127.0.0.1', done))
    boardUrl = `http://127.0.0.1:${(board.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await cleanUp()
    board.closeAllConnections()
    board.close()
  })

  it('reaches the board from its MCP tool and hooks, under the same guard (AC22, AC24)', async () => {
    const run = suiteRun({ boardUrl })
    writeAllowedFiles(run.runDir, ['planned.txt'])
    const result = await runPhase(
      {
        runId: run.id,
        phase: 'build',
        attempt: 1,
        handoff: JSON.stringify([
          { write: said(run.worktree, 'planned.txt'), content: 'planned\n' },
          { write: said(run.worktree, 'unplanned.txt'), content: 'unplanned\n' },
          { write: said(run.linked, 'note.txt'), content: 'changed\n' },
          { mcp: 'get_task' },
        ]),
        worktree: run.worktree,
        runDir: run.runDir,
        budgetUsd: null,
      },
      {
        api,
        sink: new EventSink(api, join(run.runDir, 'events.ndjson'), () => 'phase-token'),
        claudeBin: 'claude',
        boardUrl,
        runnerCode: runnerCode(),
        allowUntested: false,
        box: run.box,
      },
    )
    expect(result.ok, result.summary).toBe(true)
    const report = JSON.parse(readFileSync(join(run.runDir, 'stand-in.json'), 'utf8')) as {
      refused: { path: string; said: string }[]
      mcp: number[]
    }
    // The prompt's paths reached the container as its own.
    expect(report.refused.map((r) => r.path)).toEqual([
      '/board/worktree/unplanned.txt',
      '/board/linked/KIT/note.txt',
    ])
    // The guard's own refusals, not a hook that could not run or found the code moved.
    expect(report.refused[0]?.said).toContain('unplanned.txt')
    expect(report.refused[0]?.said).not.toContain('code changed')
    expect(readFileSync(join(run.worktree, 'planned.txt'), 'utf8')).toBe('planned\n')
    expect(existsSync(join(run.worktree, 'unplanned.txt'))).toBe(false)
    expect(readFileSync(join(run.linked, 'note.txt'), 'utf8')).toBe('read only\n')

    expect(report.mcp).toEqual([200])
    const host = new URL(boardUrl).host
    expect(received).toContainEqual(
      expect.objectContaining({ path: '/mcp', host, token: 'Bearer phase-token' }),
    )
    // The event hook's own request, after the planned write.
    expect(received.filter((r) => r.path !== '/mcp' && r.host === host)).not.toEqual([])

    const inside = await docker(
      'exec',
      '-u',
      'node',
      '-w',
      '/board',
      `board-run-${run.id}`,
      'node',
      '--import',
      'tsx',
      '-e',
      "import('/board/runner/src/fingerprint.ts').then((m) => console.log(m.runnerCode()))",
    )
    expect(inside).toBe(runnerCode())
  })

  it('records the clone’s path on this machine, never the container’s (AC24)', async () => {
    const run = suiteRun({ boardUrl })
    sent.length = 0
    const result = await runPhase(
      {
        runId: run.id,
        phase: 'spec',
        attempt: 1,
        handoff: '[]',
        worktree: run.worktree,
        runDir: run.runDir,
        budgetUsd: null,
      },
      {
        api,
        sink: new EventSink(api, join(run.runDir, 'events.ndjson'), () => 'phase-token'),
        claudeBin: 'claude',
        boardUrl,
        runnerCode: runnerCode(),
        allowUntested: false,
        box: run.box,
      },
    )
    expect(result.ok, result.summary).toBe(true)
    const started = sent.filter((event) => event.type === 'phase_start')
    expect(started.map((event) => event.payload?.worktree_path)).toEqual([run.worktree])
  })

  it('gives a test command the listed names and a temporary home, not the token (AC20)', async () => {
    const run = suiteRun({
      isolation: { run_image: null, container_env: ['NPM_TOKEN'] },
      hostedClaude: { token: 'suite-token', blankMessage: 'blank' },
      env: {
        RUNNER_KEY: 'runner-key',
        HOME_ONLY: 'here',
        NPM_TOKEN: 'npm-value',
      },
    })
    const ran = await runTestCommand('env && pwd', run.worktree, {
      timeoutMs: 120_000,
      env: { BOARD_TESTS_PASSED_AT: 'abc123' },
      box: run.box,
    })
    expect(ran.exitCode, ran.output).toBe(0)
    const lines = ran.output.split('\n')
    expect(lines).toContain('NPM_TOKEN=npm-value')
    expect(lines).toContain('BOARD_TESTS_PASSED_AT=abc123')
    expect(lines).toContain('/board/worktree')
    expect(ran.output).toMatch(/^BOARD_HOME=\/tmp\/aidp-command-/m)
    expect(ran.output).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN|suite-token|runner-key|HOME_ONLY/)
  })
})
