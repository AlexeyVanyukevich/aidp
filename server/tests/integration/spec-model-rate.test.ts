import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { countSpecRuns } from '../../src/modules/approvals/spec-model-rate.js'
import type { ApprovalKind, PhaseName } from '../../src/shared/vocabulary.js'
import { seedProject, seedTask } from './fixtures.js'
import { closeTestDb, getTestDb, resetDb } from './helpers.js'

beforeEach(resetDb)
afterAll(closeTestDb)

const WINDOW = { since: '2026-12-01T00:00:00Z', before: '2026-12-08T00:00:00Z' }

async function addRun(
  taskId: string,
  kind: 'spec' | 'delivery',
  number: number,
  createdAt: string,
): Promise<string> {
  const run = await getTestDb()
    .insertInto('runs')
    .values({
      task_id: taskId,
      kind,
      number,
      spec_version: kind === 'delivery' ? 1 : null,
      status: 'succeeded',
      created_at: new Date(createdAt),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return run.id
}

async function addPhase(
  runId: string,
  name: PhaseName,
  model: string,
  startedAt: string,
  cost: Record<string, number> | null,
) {
  await getTestDb()
    .insertInto('phases')
    .values({
      id: crypto.randomUUID(),
      run_id: runId,
      name,
      attempt: 1,
      agent: 'spec-writer',
      model,
      status: 'succeeded',
      session_id: null,
      summary_md: null,
      reported_cost: cost === null ? null : JSON.stringify(cost),
      started_at: new Date(startedAt),
      ended_at: null,
    })
    .execute()
}

async function addRequest(runId: string, kind: ApprovalKind, questions: number | null) {
  await getTestDb()
    .insertInto('approval_requests')
    .values({
      run_id: runId,
      kind,
      question: 'Which?',
      options: '[]',
      status: 'open',
      questions:
        questions === null
          ? null
          : JSON.stringify(
              Array.from({ length: questions }, (_, i) => ({ id: `q${i + 1}`, question: 'q' })),
            ),
    })
    .execute()
}

describe('countSpecRuns', () => {
  it('counts the spec runs of the window by the model of their first spec phase', async () => {
    const db = getTestDb()
    const project = await seedProject(db)
    const tasks = []
    for (const n of [1, 2, 3, 4]) tasks.push((await seedTask(db, project.id, { number: n })).id)
    const [t1, t2, t3, t4] = tasks as [string, string, string, string]

    const o1 = await addRun(t1, 'spec', 1, '2026-12-02T10:00:00Z')
    await addPhase(o1, 'spec', 'opus', '2026-12-02T10:00:00Z', { opus: 2 })
    await addRequest(o1, 'questions', 3)
    const o2 = await addRun(t1, 'spec', 2, '2026-12-03T10:00:00Z')
    await addPhase(o2, 'spec', 'opus', '2026-12-03T10:00:00Z', { opus: 1 })
    await addRequest(o2, 'question', null)

    const s1 = await addRun(t2, 'spec', 1, '2026-12-04T10:00:00Z')
    await addPhase(s1, 'spec', 'sonnet', '2026-12-04T10:00:00Z', null)
    await addPhase(s1, 'spec', 'opus', '2026-12-04T11:00:00Z', { opus: 0.5 })
    await addRequest(s1, 'out_of_plan', null)
    const s2 = await addRun(t3, 'spec', 1, '2026-12-05T10:00:00Z')
    await addPhase(s2, 'spec', 'sonnet', '2026-12-05T10:00:00Z', { sonnet: 1, haiku: 0.25 })

    const delivery = await addRun(t3, 'delivery', 1, '2026-12-05T12:00:00Z')
    await addPhase(delivery, 'spec', 'opus', '2026-12-05T12:00:00Z', { opus: 9 })

    const early = await addRun(t4, 'spec', 1, '2026-11-30T23:59:59Z')
    await addPhase(early, 'spec', 'opus', '2026-11-30T23:59:59Z', { opus: 5 })
    const atBefore = await addRun(t4, 'spec', 2, '2026-12-08T00:00:00Z')
    await addPhase(atBefore, 'spec', 'sonnet', '2026-12-08T00:00:00Z', { sonnet: 5 })
    await addRequest(atBefore, 'questions', 2)

    expect(await countSpecRuns(db, WINDOW)).toEqual([
      {
        model: 'opus',
        runs: 2,
        tasks: 1,
        runsPerTask: 2,
        questions: 4,
        questionsPerRun: 2,
        costUsd: 3,
        costPerRunUsd: 1.5,
        unpriced: 0,
      },
      {
        model: 'sonnet',
        runs: 2,
        tasks: 2,
        runsPerTask: 1,
        questions: 0,
        questionsPerRun: 0,
        costUsd: 1.75,
        costPerRunUsd: 0.875,
        unpriced: 1,
      },
    ])
  })

  it('returns nothing when no spec run falls in the window', async () => {
    expect(await countSpecRuns(getTestDb(), WINDOW)).toEqual([])
  })
})
