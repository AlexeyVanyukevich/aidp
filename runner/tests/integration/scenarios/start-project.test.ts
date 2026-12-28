import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { emptyRepository, targetRepository } from '../target-repo.js'
import {
  useScenarioBoard,
  ASK,
  PLAN,
  SAVE,
  SPEC,
  answer,
  api,
  builds,
  db,
  draftingTask,
  eventsOf,
  fleet,
  report,
  runs,
  setSetup,
  state,
  target,
  task,
  until,
} from './harness.js'
import { shellPath } from '../../fake/programs.js'

useScenarioBoard(import.meta.filename)

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

/** git's hash of the tree with no file. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

type Target = { remote: string; repo: string }

/** A Start task with its spec run queued, on a project that lives at `at`. */
async function startDraft(at: Target): Promise<string> {
  await db.updateTable('project_paths').set({ repo_path: at.repo }).execute()
  const taskId = await draftingTask()
  await db.updateTable('tasks').set({ start: true }).where('id', '=', taskId).execute()
  return taskId
}

/** What the clone holds of its own: its local branches and the state of its working tree. */
const clone = (repo: string) => ({
  branches: git(repo, 'for-each-ref', 'refs/heads'),
  status: git(repo, 'status', '--porcelain'),
})

const remoteRefs = (remote: string) =>
  git(remote, 'for-each-ref', '--format=%(refname) %(objectname)')

/** A repository whose origin has only `master`, while the project's base is `main`. */
function masterOnly(): Target {
  const at = targetRepository()
  git(at.repo, 'push', '-q', 'origin', 'HEAD:master')
  git(at.remote, 'update-ref', '-d', 'refs/heads/main')
  git(at.repo, 'remote', 'prune', 'origin')
  return at
}

/** A hook of `dir` that runs `script`. */
function hook(dir: string, name: string, script: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
  return path
}

const specWriter = () => fleet({ 'spec-writer': [[SAVE]] })

describe('the first commit of a Start task’s spec run (AC5)', () => {
  it('gives an empty origin one commit with the empty tree, and no setup runs', async () => {
    const at = emptyRepository()
    await setSetup('false')
    const before = clone(at.repo)
    const taskId = await startDraft(at)

    expect(await specWriter().daemon().runOnce()).toBe('drafted')

    expect(git(at.remote, 'rev-list', '--count', 'main')).toBe('1')
    expect(git(at.remote, 'log', '-1', '--format=%T %s', 'main')).toBe(
      `${EMPTY_TREE} chore: start the repository`,
    )
    expect(clone(at.repo)).toEqual(before)
    expect((await eventsOf('tool_call')).some((e) => e.tool === 'setup_command')).toBe(false)
    expect(await state(taskId)).toBe('spec_review')
  })

  it('keeps the commit of a base that exists', async () => {
    const at = targetRepository()
    const before = { remote: remoteRefs(at.remote), clone: clone(at.repo) }
    await startDraft(at)

    expect(await specWriter().daemon().runOnce()).toBe('drafted')

    expect(remoteRefs(at.remote)).toBe(before.remote)
    expect(clone(at.repo)).toEqual(before.clone)
  })

  it('pushes nothing and blocks, naming the branches, when origin lacks only the base', async () => {
    const at = masterOnly()
    const before = { remote: remoteRefs(at.remote), clone: clone(at.repo) }
    const taskId = await startDraft(at)
    const f = specWriter()

    expect(await f.daemon().runOnce()).toBe('released')

    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'step_failed' },
    })
    expect((await eventsOf('error')).at(-1)!.payload).toMatchObject({
      output: expect.stringContaining('master'),
    })
    expect(remoteRefs(at.remote)).toBe(before.remote)
    expect(clone(at.repo)).toEqual(before.clone)
    expect(f.calls()).toHaveLength(0)
  })
})

describe('a refused first push (AC6)', () => {
  it('blocks with git’s output, and succeeds on Resume once the refusal is lifted', async () => {
    const at = emptyRepository()
    const refusal = hook(join(at.remote, 'hooks'), 'pre-receive', 'echo no-push-today; exit 1')
    const taskId = await startDraft(at)
    const f = specWriter()

    expect(await f.daemon().runOnce()).toBe('released')
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'step_failed' },
    })
    expect((await eventsOf('error')).at(-1)!.payload).toMatchObject({
      output: expect.stringContaining('no-push-today'),
    })

    rmSync(refusal)
    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('drafted')
    expect(git(at.remote, 'log', '-1', '--format=%s', 'main')).toBe('chore: start the repository')
  })

  it('goes on from the base that appeared between the check and the push', async () => {
    const at = emptyRepository()
    const other = targetRepository()
    const theirs = git(other.repo, 'rev-parse', 'HEAD')
    git(other.repo, 'remote', 'set-url', 'origin', at.remote)
    hook(
      join(at.repo, '.git', 'hooks'),
      'pre-push',
      `env -u GIT_DIR -u GIT_WORK_TREE git -C '${shellPath(other.repo)}' push -q --no-verify origin HEAD:main`,
    )
    await startDraft(at)

    expect(await specWriter().daemon().runOnce()).toBe('drafted')

    expect(git(at.remote, 'rev-parse', 'main')).toBe(theirs)
  })
})

/** A log both commands and the builder append to, and what it holds. */
function commandLog() {
  const path = join(mkdtempSync(join(tmpdir(), 'commands-')), 'log')
  writeFileSync(path, '')
  return {
    append: (word: string) => `echo ${word} >> '${shellPath(path)}'`,
    lines: () =>
      readFileSync(path, 'utf8')
        .split('\n')
        .filter((l) => l !== ''),
  }
}

/** A spec naming the project's commands. */
const specWith = (setup: string | null, testCommand: string) =>
  SPEC.replace(
    '## Open questions',
    `## Project commands\n- Setup: ${setup === null ? 'none' : `\`${setup}\``}\n- Test tests (default): \`${testCommand}\`\n## Open questions`,
  )

/** A Start task with an approved spec and a queued delivery run, on the harness's repository. */
async function startDelivery(setup: string | null, testCommand: string): Promise<string> {
  const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', { title: 'Start' })
  await db.updateTable('tasks').set({ start: true }).where('id', '=', created.id).execute()
  const spec = await api<{ id: string }>('POST', `/api/tasks/${created.id}/specs`, {
    body_md: specWith(setup, testCommand),
  })
  await api('POST', `/api/specs/${spec.id}/approve`)
  return created.id
}

const planning = [{ tool: 'save_plan', args: PLAN }]
const building = (log: ReturnType<typeof commandLog>, delays: string) => [
  { bash: log.append('build') },
  ...builds(`export const delays = ${delays}\n`, delays),
]
/** A build that commits its edit alone, leaving what setup wrote in the worktree. */
const buildingBesides = (delays: string) => [
  { edit: 'src/retry.ts', content: `export const delays = ${delays}\n` },
  { bash: `git commit -qam '${delays}'` },
]
const worktreeOf = async (f: ReturnType<typeof fleet>, taskId: string) =>
  join(f.home, 'worktrees', (await runs(taskId))[0]!.id)

describe('a Start task from its spec run to Plan (AC7)', () => {
  it('runs no setup and no test-command check of the project’s', async () => {
    const at = emptyRepository()
    await setSetup('false')
    await db.updateTable('project_test_commands').set({ command: 'npm test' }).execute()
    const taskId = await startDraft(at)
    const saved = { tool: 'save_spec', args: { body_md: specWith('true', 'true') } }
    const f = fleet({ 'spec-writer': [[saved]], planner: [[ASK]] })

    expect(await f.daemon().runOnce()).toBe('drafted')
    const spec = await db
      .selectFrom('specs')
      .select('id')
      .where('task_id', '=', taskId)
      .executeTakeFirstOrThrow()
    await api('POST', `/api/specs/${spec.id}/approve`)
    expect(await f.daemon().runOnce()).toBe('released')

    expect((await task(taskId)).block).toBeNull()
    expect(f.calls().map((c) => c.agent)).toContain('planner')
    expect((await eventsOf('tool_call')).some((e) => e.tool === 'setup_command')).toBe(false)
  })
})

describe('when a Start task’s setup command runs (AC16)', () => {
  const commands = (log: ReturnType<typeof commandLog>) => ({
    setup: log.append('setup'),
    test: `test -f src/retry.ts && ${log.append('test')}`,
  })

  it('runs only before the test command, after the build', async () => {
    const log = commandLog()
    const { setup, test } = commands(log)
    await startDelivery(setup, test)
    const f = fleet({
      planner: [planning],
      builder: [building(log, '[1]')],
      verifier: [[report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('review')
    expect(log.lines()).toEqual(['build', 'setup', 'test'])
  })

  it.each(['planner', 'builder', 'verifier'] as const)(
    'resumed with its worktree removed while the %s waits',
    async (asks) => {
      const log = commandLog()
      const { setup, test } = commands(log)
      const taskId = await startDelivery(setup, test)
      const scripts = {
        planner: [planning],
        builder: [building(log, '[1]')],
        verifier: [[report('pass')]],
      }
      const f = fleet({ ...scripts, [asks]: [[ASK], ...scripts[asks]] })
      expect(await f.daemon().runOnce()).toBe('released')
      const before = log.lines()
      expect(before).toEqual(asks === 'verifier' ? ['build', 'setup', 'test'] : [])
      const worktree = await worktreeOf(f, taskId)
      execFileSync('git', ['-C', target.repo, 'worktree', 'remove', '--force', worktree])
      expect(existsSync(worktree)).toBe(false)

      await answer((await task(taskId)).approval!.id, { option_id: 'a' })
      expect(await f.daemon().runOnce()).toBe('review')

      expect(log.lines()).toEqual(
        asks === 'verifier'
          ? ['build', 'setup', 'test', 'setup', 'test']
          : ['build', 'setup', 'test'],
      )
      expect(f.calls().filter((c) => c.agent === asks && c.resumed === true)).not.toHaveLength(0)
    },
  )
})

describe('a runner stopped while a resumed Verify sets up its remade worktree (AC16)', () => {
  it('runs setup and the test command before the session continues on the next Resume', async () => {
    const log = commandLog()
    const hold = join(mkdtempSync(join(tmpdir(), 'hold-')), 'hold')
    const setup = `${log.append('setup')}; if test -f '${shellPath(hold)}'; then sleep 60; fi`
    const taskId = await startDelivery(setup, `test -f src/retry.ts && ${log.append('test')}`)
    const f = fleet({
      planner: [planning],
      builder: [building(log, '[1]')],
      verifier: [[ASK], [report('pass')]],
    })
    expect(await f.daemon().runOnce()).toBe('released')
    const worktree = await worktreeOf(f, taskId)
    execFileSync('git', ['-C', target.repo, 'worktree', 'remove', '--force', worktree])
    await answer((await task(taskId)).approval!.id, { option_id: 'a' })

    writeFileSync(hold, '')
    const stop = new AbortController()
    const stopped = f.daemon().runOnce(stop.signal)
    await until(async () => log.lines().length === 4, 'the second setup to start')
    stop.abort()
    await stopped
    expect((await task(taskId)).block).toMatchObject({ cause: 'runner_stopped' })

    rmSync(hold)
    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('review')
    expect(log.lines()).toEqual(['build', 'setup', 'test', 'setup', 'setup', 'test'])
  })
})

describe('a setup command that fails after Build (AC17)', () => {
  const failing = 'touch left-by-setup.txt; echo setup-broke; exit 1'

  it('goes back to Build with its output, then blocks at tests naming it', async () => {
    const taskId = await startDelivery(failing, 'test -f src/retry.ts')
    const f = fleet({
      planner: [planning],
      builder: [buildingBesides('[1]'), buildingBesides('[2]'), buildingBesides('[3]')],
    })
    expect(await f.daemon().runOnce()).toBe('released')

    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'step_failed', stage: 'tests', command: failing },
    })
    const rounds = f.calls().filter((c) => c.agent === 'builder')
    expect(rounds).toHaveLength(3)
    expect(rounds[1]!.prompt).toContain('The setup command failed')
    expect(rounds[1]!.prompt).toContain('setup-broke')
    expect((await eventsOf('error')).at(-1)!.payload).toMatchObject({
      output: expect.stringContaining('the setup command failed on attempt 3'),
    })
    const events = await eventsOf('tool_call')
    expect(events.filter((e) => e.tool === 'test_command')).toHaveLength(0)
    expect(events.filter((e) => e.tool === 'files_gate').map((e) => e.status)).toEqual([
      'ok',
      'ok',
      'ok',
    ])
  })

  it('names the setup command when it says the machine lacks something', async () => {
    const lacking = "echo 'Docker is not installed.'; exit 1"
    const taskId = await startDelivery(lacking, 'test -f src/retry.ts')
    const f = fleet({ planner: [planning], builder: [buildingBesides('[1]')] })
    expect(await f.daemon().runOnce()).toBe('released')

    expect((await task(taskId)).block).toMatchObject({
      cause: 'cannot_run',
      stage: 'tests',
      command: lacking,
    })
    expect((await eventsOf('error')).at(-1)!.payload).toMatchObject({
      output: expect.stringContaining('the setup command could not run'),
    })
  })

  it('names the setup command when the next Build changes nothing', async () => {
    const log = commandLog()
    const taskId = await startDelivery(failing, 'test -f src/retry.ts')
    const f = fleet({ planner: [planning], builder: [building(log, '[1]'), []] })
    expect(await f.daemon().runOnce()).toBe('released')

    expect((await task(taskId)).block).toMatchObject({ stage: 'tests', command: failing })
    expect((await eventsOf('error')).at(-1)!.payload).toMatchObject({
      output: expect.stringContaining('after the setup command failed'),
    })
  })
})

describe('a Start task whose toolchain the machine lacks (AC25)', () => {
  const PROGRAM = 'no-such-program-aidp'

  it.each([
    { name: 'a Setup program', setup: `${PROGRAM} install`, test: 'test -f src/retry.ts' },
    { name: 'a test command when Setup is none', setup: null, test: `${PROGRAM} test` },
  ])('blocks in prepare for $name, and reaches Plan once it appears', async ({ setup, test }) => {
    const taskId = await startDelivery(setup, test)
    const f = fleet({ planner: [[ASK]] })

    expect(await f.daemon().runOnce()).toBe('released')

    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'step_failed', stage: 'prepare', command: setup ?? test },
    })
    expect((await eventsOf('error')).at(-1)!.payload).toMatchObject({
      output: `No command \`${PROGRAM}\` resolves on the runner's machine: install it, then Resume.`,
    })
    expect(f.calls()).toHaveLength(0)

    const bin = mkdtempSync(join(tmpdir(), 'bin-'))
    writeFileSync(join(bin, PROGRAM), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, PROGRAM), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}${delimiter}${path ?? ''}`
    try {
      await api('POST', `/api/tasks/${taskId}/actions/resume`)
      expect(await f.daemon().runOnce()).toBe('released')
    } finally {
      process.env.PATH = path
    }
    expect((await task(taskId)).block).toBeNull()
    expect(f.calls().map((c) => c.agent)).toEqual(['planner'])
  })

  it('passes a word that holds a slash', async () => {
    const taskId = await startDelivery('./missing-wrapper build', 'test -f src/retry.ts')
    const f = fleet({ planner: [[ASK]] })

    expect(await f.daemon().runOnce()).toBe('released')

    expect((await task(taskId)).block).toBeNull()
    expect(f.calls().map((c) => c.agent)).toEqual(['planner'])
  })
})
