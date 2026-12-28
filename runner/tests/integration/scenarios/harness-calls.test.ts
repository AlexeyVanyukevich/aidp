import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fleet, useScenarioBoard } from './harness.js'

useScenarioBoard(import.meta.filename)

const CALL = '{"agent":"planner","resumed":false,"prompt":"p","max_budget_usd":1}'
const INTERRUPT = '{"interrupted":"planner"}'
const DENIED = '{"agent":"builder","denied":"Bash"}'

interface Row {
  name: string
  log: string
  agents: string[]
}

const ROWS: Row[] = [
  { name: 'one call', log: `${CALL}\n`, agents: ['planner'] },
  { name: 'a call then an interrupt', log: `${CALL}\n${INTERRUPT}\n`, agents: ['planner'] },
  { name: 'an interrupt first', log: `${INTERRUPT}\n${CALL}\n`, agents: ['planner'] },
  { name: 'an interrupt alone', log: `${INTERRUPT}\n`, agents: [] },
  { name: 'a call and a denied line', log: `${CALL}\n${DENIED}\n`, agents: ['planner', 'builder'] },
  { name: 'an empty log', log: '', agents: [] },
]

describe('the fleet calls()', () => {
  it.each(ROWS)('lists only the calls for $name', ({ log, agents }) => {
    const f = fleet({})
    writeFileSync(join(f.home, '..', 'claude.log'), log)
    expect(f.calls().map((c) => c.agent)).toEqual(agents)
  })

  it('keeps the denied value of a denied line', () => {
    const f = fleet({})
    writeFileSync(join(f.home, '..', 'claude.log'), `${CALL}\n${DENIED}\n`)
    expect(f.calls()[1]).toMatchObject({ agent: 'builder', denied: 'Bash' })
  })
})
