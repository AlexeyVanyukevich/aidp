import { execFileSync } from 'node:child_process'
import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { emptyRepository, targetRepository } from '../target-repo.js'
import {
  useScenarioBoard,
  SAVE,
  api,
  db,
  draftingTask,
  eventsOf,
  fleet,
  setSetup,
  state,
  task,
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
  await db.updateTable('projects').set({ repo_path: at.repo }).execute()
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
