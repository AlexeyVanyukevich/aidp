import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pushToMain, targetRepository } from '../target-repo.js'
import {
  useScenarioBoard,
  DESCRIPTION,
  QUESTIONS,
  SAVE,
  SPEC,
  answer,
  api,
  base,
  daemon,
  db,
  machineId,
  draftingTask,
  eventsOf,
  fleet,
  runs,
  state,
  target,
  task,
  until,
} from './harness.js'
import { shellPath } from '../../fake/programs.js'

useScenarioBoard(import.meta.filename)

const versions = (taskId: string) =>
  api<{ version: number; status: string }[]>('GET', `/api/tasks/${taskId}/specs`)

describe('a spec run end to end', () => {
  it('asks a batch, takes the answers, saves, and leaves the card in Spec review', async () => {
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[QUESTIONS], [SAVE]] })

    expect(await f.daemon().runOnce()).toBe('released')
    const waiting = await task(taskId)
    expect(waiting).toMatchObject({ state: 'needs_approval', approval: { kind: 'questions' } })
    await answer(waiting.approval!.id, {
      answers: [
        { question_id: 'q1', option_id: 'three' },
        { question_id: 'q2', text: 'Only 5xx.' },
      ],
    })
    expect(await f.daemon().runOnce()).toBe('drafted')

    expect(await state(taskId)).toBe('spec_review')
    expect(await versions(taskId)).toEqual([
      expect.objectContaining({ version: 1, status: 'draft' }),
    ])
    const [run] = await runs(taskId)
    expect(run).toMatchObject({ status: 'succeeded', branch: null })
    expect(run!.phases.map((p) => `${p.name}:${p.status}`)).toEqual(['spec:succeeded'])
    const calls = f.calls().filter((c) => c.agent === 'spec-writer')
    expect(calls.map((c) => c.resumed)).toEqual([false, true])
    expect(calls[0]?.prompt).toContain(`<description>\n${DESCRIPTION}\n</description>`)
    expect(calls[1]?.prompt).toContain('1. How many retries?')
    expect(existsSync(join(f.home, 'worktrees', run!.id))).toBe(false)
  })

  it('checks out a linked project for the spec-writer, and removes it when the run ends', async () => {
    const zlc = targetRepository()
    const [pay] = await db.selectFrom('projects').select('id').where('key', '=', 'PAY').execute()
    const linked = await db
      .insertInto('projects')
      .values({
        key: 'ZLC',
        name: 'Zellige',
        github_repo: 'owner/zellige',
        base_branch: 'main',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('project_paths')
      .values({ project_id: linked.id, machine_id: machineId, repo_path: zlc.repo })
      .execute()
    await db
      .insertInto('project_test_commands')
      .values({ project_id: linked.id, name: 'tests', command: 'true', is_default: true })
      .execute()
    await db
      .insertInto('project_links')
      .values({ project_id: pay!.id, linked_project_id: linked.id, note: 'the component kit' })
      .execute()
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[SAVE]] })

    expect(await f.daemon().runOnce()).toBe('drafted')

    const [run] = await runs(taskId)
    const checkout = join(f.home, 'worktrees', `${run!.id}-linked`, 'ZLC')
    const [call] = f.calls().filter((c) => c.agent === 'spec-writer')
    expect(call?.prompt).toContain('<linked_projects>')
    expect(call?.prompt).toContain(checkout)
    expect(existsSync(checkout)).toBe(false)
    expect(existsSync(join(f.home, 'worktrees', `${run!.id}-linked`))).toBe(false)
    expect(
      execFileSync('git', ['-C', zlc.repo, 'worktree', 'list'], { encoding: 'utf8' }),
    ).not.toContain(checkout)
  })

  it('AC1, AC6, AC12: a resume reads the base as it is now, and says what moved', async () => {
    await db.updateTable('projects').set({ setup_command: 'true' }).execute()
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[QUESTIONS], [SAVE]] })
    const sha = () =>
      execFileSync('git', ['-C', target.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const before = sha()

    expect(await f.daemon().runOnce()).toBe('released')
    pushToMain(target.repo, { 'src/retry.ts': 'export const delays = [1]\n' }, 'retry moves')
    const after = sha()
    await answer((await task(taskId)).approval!.id, {
      answers: [
        { question_id: 'q1', option_id: 'three' },
        { question_id: 'q2', text: 'Only 5xx.' },
      ],
    })
    expect(await f.daemon().runOnce()).toBe('drafted')

    const calls = f.calls().filter((c) => c.agent === 'spec-writer')
    expect(calls[0]?.prompt).toContain(`<base branch="main" commit="${before}"/>`)
    const resumed = calls[1]?.prompt ?? ''
    expect(resumed.startsWith('The base branch moved')).toBe(true)
    expect(resumed).toContain(`at ${before}; it is now at ${after}, 1 commit later.`)
    expect(resumed).toContain('src/retry.ts')
    expect(resumed).toContain(
      'save the spec again with save_spec if it changes.\n\nThe owner answered',
    )
    expect(resumed).toContain('1. How many retries?')
    const setups = (await eventsOf('tool_call')).filter((e) => e.tool === 'setup_command')
    expect(setups).toHaveLength(2)
  })

  it('AC4: a resume remakes the checkouts from the current links', async () => {
    const flag = join(mkdtempSync(join(tmpdir(), 'flag-')), 'block')
    await db
      .updateTable('projects')
      .set({ setup_command: `[ ! -f '${shellPath(flag)}' ]` })
      .execute()
    const [pay] = await db.selectFrom('projects').select('id').where('key', '=', 'PAY').execute()
    const link = async (key: string, note: string) => {
      const repo = targetRepository()
      const row = await db
        .insertInto('projects')
        .values({
          key,
          name: key,
          github_repo: `owner/${key.toLowerCase()}`,
          base_branch: 'main',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await db
        .insertInto('project_paths')
        .values({ project_id: row.id, machine_id: machineId, repo_path: repo.repo })
        .execute()
      await db
        .insertInto('project_test_commands')
        .values({ project_id: row.id, name: 'tests', command: 'true', is_default: true })
        .execute()
      await db
        .insertInto('project_links')
        .values({ project_id: pay!.id, linked_project_id: row.id, note })
        .execute()
      return repo
    }
    const zlc = await link('ZLC', 'the component kit')
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[QUESTIONS], [SAVE]] })
    expect(await f.daemon().runOnce()).toBe('released')
    const [run] = await runs(taskId)
    const linkedDir = join(f.home, 'worktrees', `${run!.id}-linked`)
    rmSync(join(linkedDir, 'ZLC'), { recursive: true, force: true })
    const chr = await link('CHR', 'the conventions')
    // The refresh fails in setup, after it remade the checkouts: the block shows them.
    writeFileSync(flag, '')
    await answer((await task(taskId)).approval!.id, {
      answers: [
        { question_id: 'q1', option_id: 'three' },
        { question_id: 'q2', text: 'Only 5xx.' },
      ],
    })
    expect(await f.daemon().runOnce()).toBe('released')

    const listed = JSON.parse(
      readFileSync(join(f.home, 'runs', run!.id, 'linked.json'), 'utf8'),
    ) as { key: string; path: string }[]
    expect(listed.map((c) => c.key).sort()).toEqual(['CHR', 'ZLC'])
    for (const c of listed) {
      expect(existsSync(c.path)).toBe(true)
      expect(execFileSync('git', ['-C', c.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).toBe(
        execFileSync(
          'git',
          ['-C', c.key === 'CHR' ? chr.repo : zlc.repo, 'rev-parse', 'origin/main'],
          {
            encoding: 'utf8',
          },
        ),
      )
    }
  })

  it('redrafts the latest version with the owner’s note', async () => {
    const created = await api<{ id: string }>('POST', '/api/projects/PAY/tasks', {
      title: 'Back off retries',
      description_md: DESCRIPTION,
    })
    await api('POST', `/api/tasks/${created.id}/specs`, { body_md: SPEC })
    await api('POST', `/api/tasks/${created.id}/actions/redraft`, { note: 'Say how long to wait.' })
    const f = fleet({ 'spec-writer': [[SAVE]] })

    expect(await f.daemon().runOnce()).toBe('drafted')

    const [call] = f.calls()
    expect(call?.prompt).toContain('<spec version="1">')
    expect(call?.prompt).toContain('<note>\nSay how long to wait.\n</note>')
    expect(await state(created.id)).toBe('spec_review')
    expect((await versions(created.id)).map((v) => [v.version, v.status])).toEqual([
      [2, 'draft'],
      [1, 'superseded'],
    ])
  })

  const addLesson = (key: string, text: string) =>
    api('POST', `/api/projects/${key}/lessons`, { text })

  it('gives the spec-writer the project’s lessons, escaped, before the description', async () => {
    await addLesson('PAY', 'Zebra: name <file> & line.')
    await addLesson('PAY', 'Apple: say how to see it.')
    await draftingTask()
    const f = fleet({ 'spec-writer': [[SAVE]] })

    expect(await f.daemon().runOnce()).toBe('drafted')

    const [call] = f.calls()
    const element =
      '<lessons>\n<lesson>Zebra: name &lt;file&gt; &amp; line.</lesson>\n' +
      '<lesson>Apple: say how to see it.</lesson>\n</lessons>'
    expect(call?.prompt).toMatch(/<\/task>\n<lessons>/)
    expect(call?.prompt).toContain(`${element}\n<description>`)
  })

  it('writes no lessons element for a project that has none', async () => {
    await db
      .insertInto('projects')
      .values({ key: 'OTH', name: 'Other', github_repo: 'owner/oth', base_branch: 'main' })
      .execute()
    await addLesson('OTH', 'Only for the other project.')
    await draftingTask()
    const f = fleet({ 'spec-writer': [[SAVE]] })

    expect(await f.daemon().runOnce()).toBe('drafted')

    const [call] = f.calls()
    expect(call?.prompt).toContain('<description>')
    expect(call?.prompt).not.toContain('<lessons>')
    expect(call?.prompt).not.toContain('Only for the other project.')
  })

  it('returns its card to Backlog, saying why, when the spec-writer saves nothing', async () => {
    const taskId = await draftingTask()
    expect(
      await fleet({ 'spec-writer': [[]] })
        .daemon()
        .runOnce(),
    ).toBe('drafted')
    expect(
      await api<{ state: string; draft_failure: string | null }>('GET', `/api/tasks/${taskId}`),
    ).toMatchObject({ state: 'backlog', draft_failure: 'the spec-writer saved no spec' })
  })

  it('is blocked when its daemon is stopped, and drafts on Resume in the same phase', async () => {
    const taskId = await draftingTask()
    const f = fleet({ 'spec-writer': [[{ sleep: 60_000 }], [SAVE]] })
    const child = f.child()
    await until(async () => (await runs(taskId))[0]?.current_phase === 'spec', 'the Spec phase')
    await new Promise((done) => setTimeout(done, 1_000))
    child.stop()
    await child.exited()
    expect(await task(taskId)).toMatchObject({
      state: 'blocked',
      block: { cause: 'runner_stopped', stage: 'spec' },
    })

    await api('POST', `/api/tasks/${taskId}/actions/resume`)
    expect(await f.daemon().runOnce()).toBe('drafted')
    expect(await state(taskId)).toBe('spec_review')
    expect((await runs(taskId))[0]!.phases).toHaveLength(1)
    await f.stopAll()
  })
})
