import { describe, expect, it } from 'vitest'
import { isManagedProject } from '../../src/managed-project.js'

const ROWS: { project: string; board: string; managed: boolean }[] = [
  { project: 'AIDP', board: 'AIDP', managed: false },
  { project: 'aidp', board: 'AIDP', managed: false },
  { project: 'AIDP', board: 'aidp', managed: false },
  { project: 'CHR', board: 'AIDP', managed: true },
  { project: 'ZLR', board: 'AIDP', managed: true },
  { project: 'PAY', board: 'AIDP', managed: true },
]

describe('isManagedProject', () => {
  it.each(ROWS)('$project against $board is managed: $managed', ({ project, board, managed }) => {
    expect(isManagedProject(project, board)).toBe(managed)
  })
})
