import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  useScenarioBoard,
  ASK,
  DAEMON_WAIT_MS,
  PLAN,
  SUGGESTION,
  answer,
  askHelp,
  builds,
  daemon,
  fleet,
  helpsOf,
  pausedOnQuestion,
  report,
  runs,
  state,
  suggestOneAtATime,
  task,
  until,
} from './harness.js'

useScenarioBoard(import.meta.filename)

describe('helps across a restart on moved code', () => {
  it('fails a running help, queues a claimed one again and carries a handed-on resume out', async () => {
    const f = fleet({
      byTitle: {
        Alpha: {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [[ASK], builds('export const delays = [1]\n')],
          helper: [[{ sleep: 20_000 }], [SUGGESTION]],
        },
        Beta: {
          planner: [[{ tool: 'save_plan', args: PLAN }]],
          builder: [[ASK], builds('export const delays = [2]\n')],
          verifier: [[report('pass')]],
        },
      },
    })
    const { taskId: alpha, approvalId: alphaApproval } = await pausedOnQuestion(f, 'Alpha')
    await suggestOneAtATime()
    const beta = await pausedOnQuestion(f, 'Beta')

    let code = 'v1'
    const statuses: number[] = []
    const old = f.daemonWith(
      { CLAIM_WAIT_MS: '4000' },
      {
        fingerprint: () => code,
        exit: (status) => void statuses.push(status),
        settle: async () => undefined,
      },
    )
    const first = await askHelp(alphaApproval, { mode: 'explain' })
    const stop = new AbortController()
    const loop = old.loop(stop.signal)
    await until(
      async () => f.calls().some((c) => c.agent === 'helper'),
      'the helper process to start',
    )

    // The code moves; then a second help and the owner's answer to Beta arrive together.
    code = 'v2'
    const second = await askHelp(alphaApproval, { mode: 'suggest' })
    await answer(beta.approvalId, { option_id: 'b' })
    await loop

    expect(statuses).toEqual([75])
    const handoff = JSON.parse(readFileSync(join(f.home, 'handoff.json'), 'utf8')) as {
      work: { kind: string }
    }[]
    expect(handoff.map((claim) => claim.work.kind)).toEqual(['resume'])
    const after = await helpsOf(alpha)
    expect(after.find((h) => h.id === first.id)).toMatchObject({
      status: 'failed',
      reason: 'runner restarted',
    })
    expect(after.find((h) => h.id === second.id)?.status).toBe('queued')
    const [alphaRun] = (await runs(alpha)).filter((r) => r.id !== undefined)
    expect(alphaRun!.phases.map((p) => `${p.name}:${p.status}`)).toEqual([
      'plan:succeeded',
      'build:paused',
      'help:failed',
    ])

    // The new daemon carries the resume out unchanged, then claims the queued help as usual.
    const fresh = f.daemonWith({}, {})
    const stopFresh = new AbortController()
    const helping = fresh.loop(stopFresh.signal)
    await until(
      async () => (await task(beta.taskId)).state === 'review',
      'the handed-on resume to reach Review',
      DAEMON_WAIT_MS,
    )
    await until(
      async () => (await helpsOf(alpha)).find((h) => h.id === second.id)?.status === 'succeeded',
      'the queued help, claimed again',
      DAEMON_WAIT_MS,
    )
    stopFresh.abort()
    await helping
  }, 240_000)
})
