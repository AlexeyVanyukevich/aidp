import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardApi } from '../../../src/api.js'
import { hashPassword } from '../../../../server/src/shared/password.js'
import { targetRepository } from '../target-repo.js'
import {
  useScenarioBoard,
  PLAN,
  SAVE,
  api,
  base,
  builds,
  db,
  fleet,
  github,
  isolatedEnv,
  report,
  runs,
  session,
  state,
  target,
  until,
  DESCRIPTION,
} from './harness.js'

useScenarioBoard(import.meta.filename, { authMode: 'hosted' })

const EMAIL = 'owner@example.com'
const PASSWORD = 'a long enough password'

/** The server's machine: a folder that does not exist on the runner's. */
const SERVER_HOME = join(tmpdir(), 'hosted-server-home')

let savedBase: string | undefined
let origins: string
let runnerId: string
let runnerKey: string

beforeEach(async () => {
  origins = mkdtempSync(join(tmpdir(), 'hosted-origins-'))
  const linked = targetRepository()
  for (const [repo, name] of [
    [target.remote, 'pay'],
    [linked.remote, 'zellige'],
  ] as const)
    execFileSync('git', ['clone', '--bare', repo, join(origins, 'owner', `${name}.git`)], {
      stdio: 'ignore',
    })
  savedBase = process.env.GIT_CLONE_BASE
  process.env.GIT_CLONE_BASE = origins

  await db.deleteFrom('sessions').execute()
  await db.deleteFrom('runners').execute()
  await db.deleteFrom('users').where('is_builtin', '=', false).execute()
  const user = await db
    .insertInto('users')
    .values({
      email: EMAIL,
      password_hash: await hashPassword(PASSWORD),
      must_change_password: false,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const pay = await db
    .selectFrom('projects')
    .select('id')
    .where('key', '=', 'PAY')
    .executeTakeFirstOrThrow()
  const zlc = await db
    .insertInto('projects')
    .values({
      key: 'ZLC',
      name: 'Zellige',
      github_repo: 'owner/zellige',
      base_branch: 'main',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  for (const project of [pay, zlc])
    await db
      .insertInto('project_members')
      .values({ project_id: project.id, user_id: user.id, role: 'owner' })
      .execute()
  await db
    .insertInto('project_links')
    .values({ project_id: pay.id, linked_project_id: zlc.id, note: 'shared' })
    .execute()

  const signedIn = await fetch(`${base}/api/auth/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  session.cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!
  const added = await api<{ runner: { id: string }; key: string }>('POST', '/api/runners', {
    name: 'laptop',
    projects: 'all',
  })
  runnerId = added.runner.id
  runnerKey = added.key
})

afterEach(() => {
  session.cookie = ''
  if (savedBase === undefined) delete process.env.GIT_CLONE_BASE
  else process.env.GIT_CLONE_BASE = savedBase
})

/** A fleet of the registered runner, with a GitHub token so its pull request reaches the fake. */
function registered(script: object) {
  const f = fleet(script, { RUNNER_KEY: runnerKey })
  return {
    ...f,
    daemon: () =>
      f.daemonWith({}, { env: { ...isolatedEnv(), BOARD_GITHUB_TOKEN: 'ghp_of_the_runner' } }),
  }
}

async function draftedTask(): Promise<string> {
  const task = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
    title: 'Back off retries',
    description_md: DESCRIPTION,
  })
  await api('POST', `/api/tasks/${task.id}/actions/draft-spec`)
  return task.id
}

async function approveDraft(taskId: string): Promise<void> {
  const [spec] = await api<{ id: string }[]>('GET', `/api/tasks/${taskId}/specs`)
  await api('POST', `/api/specs/${spec!.id}/approve`)
}

describe('a registered runner on a hosted board (AC13)', () => {
  it('carries a spec run and the delivery run from its own clones to Review', async () => {
    const taskId = await draftedTask()
    const f = registered({
      'spec-writer': [[SAVE]],
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [builds('export const delays = [1, 2, 4]\n')],
      verifier: [[report('pass')]],
    })

    expect(await f.daemon().runOnce()).toBe('drafted')
    await approveDraft(taskId)
    expect(await f.daemon().runOnce()).toBe('review')

    expect(await state(taskId)).toBe('review')
    const delivery = (await runs(taskId)).find((run) => run.pr_number !== null)
    expect(delivery).toMatchObject({ status: 'succeeded', branch: 'board/PAY-1-r1' })
    expect(github.sent.filter((s) => s.method === 'POST')).toHaveLength(1)
    for (const key of ['PAY', 'ZLC'])
      expect(existsSync(join(f.home, 'repos', key, '.git'))).toBe(true)
    expect(existsSync(SERVER_HOME)).toBe(false)
  })
})

describe('removing the runner while its build session is open (AC21)', () => {
  it('ends the process, pushes nothing and keeps the worktree', async () => {
    const taskId = await draftedTask()
    const marker = join(mkdtempSync(join(tmpdir(), 'hosted-held-')), 'open')
    const f = registered({
      'spec-writer': [[SAVE]],
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      // Never released by the test: only the runner can end it.
      builder: [[{ bash: `touch '${marker.replaceAll('\\', '/')}'` }, { sleep: 600_000 }]],
    })
    expect(await f.daemon().runOnce()).toBe('drafted')
    await approveDraft(taskId)

    const shutdown = new AbortController()
    const running = f.daemon().runOnce(shutdown.signal)
    let timer: NodeJS.Timeout | undefined
    let run: { id: string } | undefined
    try {
      await until(async () => existsSync(marker), 'the build session', 60_000)
      run = (await runs(taskId)).find((r) => r.status === 'running')!
      await api('DELETE', `/api/runners/${runnerId}`)
      const still = new Promise<string>((done) => {
        timer = setTimeout(() => done('still running'), 30_000)
      })
      expect(await Promise.race([running, still])).toBe('released')
    } finally {
      clearTimeout(timer)
      shutdown.abort()
      await running
    }
    expect(
      execFileSync(
        'git',
        ['-C', join(origins, 'owner', 'pay.git'), 'branch', '--list', 'board/*'],
        {
          encoding: 'utf8',
        },
      ),
    ).toBe('')
    expect(github.sent).toEqual([])
    expect(existsSync(join(f.home, 'worktrees', run!.id))).toBe(true)
  })
})

describe("a hosted runner's own Claude token (AC12, AC20)", () => {
  const HOSTED = 'distinct-hosted-token-5d2e'

  it('is sent to the board nowhere, written nowhere, and no ignored line is printed', async () => {
    const taskId = await draftedTask()
    const output: string[] = []
    for (const method of ['log', 'error', 'warn', 'info'] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(String).join(' '))
      })
    const sent: string[] = []
    const spy: typeof fetch = (input, init) => {
      sent.push(
        `${String(input)} ${JSON.stringify(init?.headers ?? {})} ${String(init?.body ?? '')}`,
      )
      return fetch(input, init)
    }
    const f = fleet(
      {
        'spec-writer': [[SAVE]],
        planner: [[{ tool: 'save_plan', args: PLAN }]],
        builder: [builds('export const delays = [1, 2, 4]\n')],
        verifier: [[report('pass')]],
      },
      { RUNNER_KEY: runnerKey },
    )
    const daemon = () =>
      f.daemonWith(
        {},
        {
          env: {
            ...isolatedEnv(),
            BOARD_GITHUB_TOKEN: 'ghp_of_the_runner',
            BOARD_CLAUDE_TOKEN: HOSTED,
          },
          api: new BoardApi(base, runnerKey, spy),
        },
      )
    expect(await daemon().runOnce()).toBe('drafted')
    await approveDraft(taskId)
    expect(await daemon().runOnce()).toBe('review')

    expect(sent.length).toBeGreaterThan(0)
    expect(sent.join('\n')).not.toContain(HOSTED)
    expect(JSON.stringify(await db.selectFrom('events').selectAll().execute())).not.toContain(
      HOSTED,
    )
    expect(output.filter((line) => line.includes('BOARD_CLAUDE_TOKEN'))).toEqual([])
    expect(output.join('\n')).not.toContain(HOSTED)
  }, 120_000)
})
