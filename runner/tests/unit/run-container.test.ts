import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { translatePaths } from '../../src/container/paths.js'
import { RunContainer, sweepContainers } from '../../src/container/run-container.js'
import { FakeEngine } from '../fake/fake-engine.js'

let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'box-'))
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

const box = (
  engine: FakeEngine,
  runId: string,
  env: NodeJS.ProcessEnv = {},
  names: string[] = [],
  hostedClaude?: { token: string; blankMessage: string },
) =>
  new RunContainer({
    engine,
    home,
    runId,
    worktree: join(home, 'worktrees', runId),
    runDir: join(home, 'runs', runId),
    linked: () => [{ key: 'KIT', path: join(home, 'worktrees', `${runId}-linked`, 'KIT') }],
    isolation: { run_image: null, container_env: names },
    boardUrl: 'http://127.0.0.1:4100',
    env,
    ...(hostedClaude === undefined ? {} : { hostedClaude }),
    identity: () => Promise.resolve({ name: 'Owner', email: 'owner@example.com' }),
  })

const mounts = (engine: FakeEngine, name: string) => {
  const args = engine.containers.get(name)?.args ?? []
  return args.flatMap((a, i) => (a === '--mount' ? [args[i + 1] ?? ''] : []))
}

describe('a run’s container', () => {
  it('mounts what R17 lists and nothing else', async () => {
    const engine = new FakeEngine()
    await box(engine, 'r1').ensure()
    expect(
      mounts(engine, 'board-run-r1').map((m) => {
        const dst = /dst=([^,]+)/.exec(m)?.[1]
        return `${dst}${m.endsWith(',readonly') ? ' ro' : ''}`
      }),
    ).toEqual([
      '/board/worktree',
      '/board/linked/KIT ro',
      '/board/run',
      '/board/claude',
      '/board/runner/src ro',
      '/board/runner/bin ro',
      '/board/runner/package.json ro',
      '/board/platform/src ro',
      '/board/platform/package.json ro',
      '/var/lib/docker',
    ])
    expect(engine.containers.get('board-run-r1')?.args).toContain('--privileged')
    expect(engine.containers.get('board-run-r1')?.running).toBe(true)
  })

  it('is kept when stopped, started again, and remade when its image changed (R24)', async () => {
    const engine = new FakeEngine()
    const first = box(engine, 'r2')
    await first.ensure()
    expect(first.setupOwed()).toBe(true)
    first.setupDone()
    await first.stop()
    expect(engine.containers.get('board-run-r2')?.running).toBe(false)

    const resumed = box(engine, 'r2')
    await resumed.ensure()
    expect(resumed.setupOwed()).toBe(false)
    expect(engine.calls.filter((c) => c[0] === 'create')).toHaveLength(1)
    await resumed.stop()

    engine.images.set('aidp-run-default', { id: 'sha256:old', hash: 'other' })
    const rebuilt = box(engine, 'r2')
    await rebuilt.ensure()
    expect(rebuilt.setupOwed()).toBe(true)
    expect(engine.calls.filter((c) => c[0] === 'create')).toHaveLength(2)
    expect(engine.calls.filter((c) => c[0] === 'volume')).toHaveLength(0)
  })

  it.each([
    { change: 'added', runId: 'r11', before: ['KIT'], after: ['KIT', 'LIB'] },
    { change: 'removed', runId: 'r12', before: ['KIT', 'LIB'], after: ['KIT'] },
  ])('is made again, keeping its storage, when a link was $change', async (row) => {
    const engine = new FakeEngine()
    let keys = row.before
    const make = () =>
      new RunContainer({
        engine,
        home,
        runId: row.runId,
        worktree: join(home, 'worktrees', row.runId),
        runDir: join(home, 'runs', row.runId),
        linked: () => keys.map((key) => ({ key, path: join(home, 'linked', key) })),
        isolation: { run_image: null, container_env: [] },
        boardUrl: 'http://127.0.0.1:4100',
        env: {},
        identity: () => Promise.resolve({ name: 'Owner', email: 'owner@example.com' }),
      })
    const first = make()
    await first.ensure()
    first.setupDone()
    await first.stop()

    keys = row.after
    const resumed = make()
    await resumed.ensure()

    expect(engine.calls.filter((c) => c[0] === 'create')).toHaveLength(2)
    expect(resumed.setupOwed()).toBe(true)
    expect(engine.calls.filter((c) => c[0] === 'volume')).toHaveLength(0)
    expect(
      mounts(engine, `board-run-${row.runId}`).flatMap(
        (m) => /dst=\/board\/linked\/([^,]+)/.exec(m)?.[1] ?? [],
      ),
    ).toEqual(row.after)
  })

  it('runs nothing as the container’s user while it may be taking the runner’s', async () => {
    const engine = new FakeEngine()
    await box(engine, 'r10').ensure()
    // Changing a user's id fails while a process of theirs runs, and the container would end.
    const execs = engine.calls.filter((c) => c[0] === 'exec')
    expect(execs.map((c) => c[2])).toEqual(['root'])
  })

  it('stops a container an earlier daemon left running before using it (R23)', async () => {
    const engine = new FakeEngine()
    await box(engine, 'r3').ensure()
    engine.calls.length = 0
    await box(engine, 'r3').ensure()
    expect(engine.calls.map((c) => c[0]).filter((c) => c === 'stop' || c === 'start')).toEqual([
      'stop',
      'start',
    ])
  })

  it('removes the container and its storage, and only logs a removal that fails', async () => {
    const engine = new FakeEngine()
    const made = box(engine, 'r4')
    await made.ensure()
    expect(engine.volumes.has('board-run-r4')).toBe(true)
    await made.remove()
    expect(engine.containers.has('board-run-r4')).toBe(false)
    expect(engine.volumes.has('board-run-r4')).toBe(false)
    expect(existsSync(join(home, 'containers', 'r4'))).toBe(false)

    const stuck = box(engine, 'r5')
    await stuck.ensure()
    engine.failing.add('rm')
    await expect(stuck.remove()).resolves.toBeUndefined()
  })

  it('is stopped by a starting daemon that does not carry its run', async () => {
    const engine = new FakeEngine()
    rmSync(join(home, 'containers'), { recursive: true, force: true })
    await box(engine, 'r6').ensure()
    await box(engine, 'r7').ensure()
    await sweepContainers(engine, home, new Set(['r7']))
    expect(engine.containers.get('board-run-r6')?.running).toBe(false)
    expect(engine.containers.get('board-run-r7')?.running).toBe(true)
  })

  it.each([
    {
      name: 'no engine answers',
      set: (e: FakeEngine) => (e.answers = false),
      env: {},
      names: [],
      text: /Linux containers/,
    },
    {
      name: 'the engine is not Linux’s',
      set: (e: FakeEngine) => (e.os = 'windows'),
      env: {},
      names: [],
      text: /Linux containers/,
    },
    {
      name: 'a hosted runner has no token',
      set: () => undefined,
      env: {},
      names: [],
      hosted: { token: '', blankMessage: 'BOARD_CLAUDE_TOKEN is not set in the runner' },
      text: /BOARD_CLAUDE_TOKEN/,
    },
    {
      name: 'a listed name has no value',
      set: () => undefined,
      env: {},
      names: ['NPM_TOKEN'],
      text: /NPM_TOKEN/,
    },
    {
      name: 'the image cannot be built',
      set: (e: FakeEngine) => e.failing.add('build'),
      env: {},
      names: [],
      text: /build/,
    },
  ])('cannot be made when $name (R25)', async ({ set, env, names, text, hosted }) => {
    const engine = new FakeEngine()
    set(engine)
    await expect(box(engine, 'r8', env, [...names], hosted).ensure()).rejects.toMatchObject({
      output: expect.stringMatching(text),
    })
    expect(engine.containers.size).toBe(0)
  })
})

describe('labels added to a run’s container', () => {
  it('are on its storage volume too', async () => {
    const engine = new FakeEngine()
    await new RunContainer({
      engine,
      home,
      runId: 'r9',
      worktree: join(home, 'worktrees', 'r9'),
      runDir: join(home, 'runs', 'r9'),
      linked: () => [],
      isolation: { run_image: null, container_env: [] },
      boardUrl: 'http://127.0.0.1:4100',
      env: {},
      identity: () => Promise.resolve({ name: 'Owner', email: 'owner@example.com' }),
      labels: { 'board.suite': 'one' },
    }).ensure()
    expect(mounts(engine, 'board-run-r9').at(-1)).toBe(
      'type=volume,src=board-run-r9,dst=/var/lib/docker,volume-label=board.suite=one',
    )
  })
})

describe('paths in a prompt', () => {
  it('become the container’s', () => {
    const run = 'C:\\h\\runs\\r1'
    const worktree = 'C:\\h\\worktrees\\r1'
    expect(
      translatePaths(`see ${run}\\pr.diff, ${worktree}-linked\\KIT and C:/h/worktrees/r1/a.ts`, [
        [worktree, '/board/worktree'],
        [`${worktree}-linked\\KIT`, '/board/linked/KIT'],
        [run, '/board/run'],
      ]),
    ).toBe('see /board/run/pr.diff, /board/linked/KIT and /board/worktree/a.ts')
  })
})

describe('the container’s Claude credential (AC11)', () => {
  it('is the account’s token on a local board, which needs no BOARD_CLAUDE_TOKEN', async () => {
    const engine = new FakeEngine()
    const local = box(engine, 'r10', {}, [])
    await local.ensure()
    expect(local.claudeEnv({ A: '1' }, 'account-token')).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: 'account-token',
      A: '1',
    })
    expect(local.commandEnv()).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
  })

  it('is the hosted runner’s own token on a hosted board, and a blank one refuses the start', async () => {
    const engine = new FakeEngine()
    const hosted = box(engine, 'r11', {}, [], { token: 'host-token', blankMessage: 'blank' })
    await hosted.ensure()
    expect(hosted.claudeEnv({})).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'host-token' })
    expect(JSON.stringify(hosted.commandEnv())).not.toContain('host-token')
    expect(JSON.stringify([...engine.containers.values()].map((c) => c.args))).not.toContain(
      'host-token',
    )
  })
})
