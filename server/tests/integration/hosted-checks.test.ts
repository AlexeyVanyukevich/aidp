import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  buildTestApp,
  closeTestDb,
  createProject,
  createUser,
  getTestDb,
  resetDb,
  signIn,
} from './helpers.js'
import { GOOD_SPEC, seedRunningRun, seedTask } from './fixtures.js'
import { newToken } from '../../src/shared/tokens.js'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const MODES = ['hosted', 'local'] as const
type Mode = (typeof MODES)[number]

const apps = {} as Record<Mode, { app: FastifyInstance; base: string }>
let root: string

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aidp-hosted-checks-')))
  for (const mode of MODES) {
    const app = await buildTestApp({ config: { authMode: mode } })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    apps[mode] = { app, base: `http://127.0.0.1:${address.port}` }
  }
})
beforeEach(resetDb)
afterAll(async () => {
  for (const mode of MODES) await apps[mode].app.close()
  await closeTestDb()
  rmSync(root, { recursive: true, force: true })
})

function commit(work: string, path: string): void {
  mkdirSync(join(work, path, '..'), { recursive: true })
  writeFileSync(join(work, path), path)
  git(work, 'add', '.')
  git(work, 'commit', '-qm', path)
  git(work, 'push', '-q', 'origin', 'HEAD:main')
}

/**
 * A bare origin holding `db/002_b.sql`, the board's clone of it, and a worktree on the server's
 * disk with a directory `src`. Only a local board's worktree holds the migration.
 */
function repositories(mode: Mode) {
  const scratch = mkdtempSync(join(root, `${mode}-`))
  const origin = join(scratch, 'origin.git')
  const work = join(scratch, 'work')
  const clone = join(scratch, 'clone')
  const worktree = join(scratch, 'worktree')
  git(scratch, 'init', '-q', '--bare', '-b', 'main', origin)
  git(scratch, 'clone', '-q', origin, work)
  git(work, 'checkout', '-qB', 'main')
  commit(work, 'db/002_b.sql')
  git(scratch, 'clone', '-q', origin, clone)
  mkdirSync(join(worktree, 'src'), { recursive: true })
  if (mode === 'local') {
    mkdirSync(join(worktree, 'db'))
    writeFileSync(join(worktree, 'db', '002_b.sql'), 'b')
  }
  return { origin, work, clone, worktree }
}

async function world(mode: Mode) {
  const repos = repositories(mode)
  const { app, base } = apps[mode]
  const user = await createUser('a@x.io')
  const projectId = await createProject('PAY', user.id, repos.clone)
  const cookie = mode === 'hosted' ? await signIn(app, user.email) : ''
  const db = getTestDb()
  let number = 0

  /** An MCP client for a running run in `phase`, its worktree on the server's disk. */
  async function session(phase: 'spec' | 'plan') {
    number += 1
    let runId: string
    if (phase === 'plan') {
      const seeded = await seedRunningRun(db, { projectId, number })
      runId = seeded.runId
      await db.updateTable('phases').set({ name: 'plan' }).where('run_id', '=', runId).execute()
    } else {
      const task = await seedTask(db, projectId, { state: 'spec_draft', number })
      runId = (
        await db
          .insertInto('runs')
          .values({ task_id: task.id, kind: 'spec', number: 1, status: 'running' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
      await db
        .insertInto('phases')
        .values({
          id: crypto.randomUUID(),
          run_id: runId,
          name: 'spec',
          attempt: 1,
          agent: 'spec-writer',
          model: 'm',
          status: 'running',
          started_at: new Date(),
        })
        .execute()
    }
    await db
      .updateTable('runs')
      .set({ worktree_path: repos.worktree })
      .where('id', '=', runId)
      .execute()
    const { token, hash } = newToken()
    await db
      .insertInto('run_tokens')
      .values({ run_id: runId, token_hash: hash, expires_at: new Date(Date.now() + 3_600_000) })
      .execute()
    const client = new Client({ name: 'test', version: '0.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
    await client.connect(transport as Transport)
    return client
  }

  const call = async (phase: 'spec' | 'plan', name: string, args: Record<string, unknown>) => {
    const client = await session(phase)
    const result = await client.callTool({ name, arguments: args })
    await client.close()
    const text = (result.content as { text: string }[]).map((item) => item.text).join('\n')
    return { accepted: result.isError !== true, text }
  }

  const migration = (file: string) =>
    call('plan', 'request_approval', {
      kind: 'migration',
      question: 'May I write this migration?',
      files: [`db/${file}`],
      context_md: 'create table t ();',
    })

  async function allowDirectory(): Promise<number> {
    number += 1
    const seeded = await seedRunningRun(db, { projectId, number })
    await db
      .updateTable('runs')
      .set({
        status: 'blocked',
        block: JSON.stringify({ cause: 'step_failed', stage: 'tests' }),
        worktree_path: repos.worktree,
      })
      .where('id', '=', seeded.runId)
      .execute()
    await db
      .updateTable('tasks')
      .set({ state: 'blocked' })
      .where('id', '=', seeded.taskId)
      .execute()
    const response = await app.inject({
      method: 'POST',
      url: `/api/tasks/${seeded.taskId}/actions/allow-files`,
      headers: { cookie },
      payload: { files: ['src'] },
    })
    return response.statusCode
  }

  return { ...repos, call, migration, allowDirectory }
}

const EXPECTED = {
  hosted: { cited: false, directory: true, allow: 200, later: false },
  local: { cited: true, directory: false, allow: 400, later: true },
}

describe('the checks a hosted board skips, and its migration fetch (AC40)', () => {
  it.each(MODES)('a %s board', async (mode) => {
    const w = await world(mode)
    const expected = EXPECTED[mode]

    const spec = await w.call('spec', 'save_spec', {
      body_md: `## Context\nIt reads \`src/gone.ts:1\`.\n${GOOD_SPEC}`,
    })
    expect(spec.text.includes('do not hold')).toBe(expected.cited)

    const plan = await w.call('plan', 'save_plan', {
      summary: 'One step',
      confidence: 'high',
      steps: [{ title: 'Backoff', requirements: ['R1'], files: ['src'] }],
      checks: [{ criterion: 'AC1', how: 'unit test' }],
    })
    expect(plan.accepted).toBe(expected.directory)
    const outOfPlan = await w.call('plan', 'request_approval', {
      kind: 'out_of_plan',
      question: 'May I change these?',
      files: ['src'],
    })
    expect(outOfPlan.accepted).toBe(expected.directory)
    expect(await w.allowDirectory()).toBe(expected.allow)

    expect((await w.migration('002_b.sql')).accepted).toBe(true)
    expect((await w.migration('001_z.sql')).accepted).toBe(false)

    commit(w.work, 'db/003_c.sql')
    const merged = await w.migration('002_z.sql')
    expect(merged.accepted).toBe(expected.later)
    if (mode === 'local') return
    expect(merged.text).toContain('sort after 003_c')

    renameSync(w.origin, `${w.origin}.gone`)
    expect((await w.migration('002_y.sql')).accepted).toBe(false)
    expect((await w.migration('004_d.sql')).accepted).toBe(true)
  })
})
