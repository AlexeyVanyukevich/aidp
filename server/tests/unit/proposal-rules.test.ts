import { describe, expect, it } from 'vitest'
import {
  checkTitle,
  descriptionLength,
  filedDescription,
  missingLabels,
  offeredVariants,
  labelsError,
  proposedByLine,
  resumeText,
  runLabel,
  sameTitle,
  settledSummary,
} from '../../src/modules/proposals/proposal.rules.js'

const FINDING = ['Where', 'Found', 'Problem', 'Impact']
const IMPROVEMENT = ['Where', 'Found', 'Idea', 'Benefit']
const full = (open: (l: string) => string, labels: string[] = FINDING) =>
  labels.map((l) => `${open(l)} x`).join('\n')

describe('checkTitle', () => {
  const rows: { name: string; raw: string; expected: string | 'error' }[] = [
    { name: 'empty', raw: '', expected: 'error' },
    { name: 'spaces', raw: '   ', expected: 'error' },
    { name: '201', raw: 'a'.repeat(201), expected: 'error' },
    { name: '200', raw: 'a'.repeat(200), expected: 'a'.repeat(200) },
    { name: 'padded 200', raw: `  ${'a'.repeat(200)}`, expected: 'a'.repeat(200) },
    { name: 'padded', raw: '  A title  ', expected: 'A title' },
  ]
  it.each(rows)('$name', ({ raw, expected }) => {
    const result = checkTitle(raw)
    if (expected === 'error') expect('error' in result && result.error).toContain('title')
    else expect(result).toEqual({ title: expected })
  })
})

describe('missingLabels', () => {
  const rows: {
    name: string
    text: string
    missing: string[]
    kind?: 'finding' | 'improvement'
  }[] = [
    { name: 'colon inside', text: full((l) => `**${l}:**`), missing: [] },
    { name: 'colon outside', text: full((l) => `**${l}**:`), missing: [] },
    {
      name: 'mixed',
      text: `**Where:** a\n**Found**: b\n**Problem:** c\n**Impact**: d`,
      missing: [],
    },
    { name: 'dash', text: full((l) => `- **${l}:**`), missing: [] },
    { name: 'star', text: full((l) => `* **${l}:**`), missing: [] },
    { name: 'plus', text: full((l) => `+ **${l}:**`), missing: [] },
    {
      name: 'impact missing',
      text: `**Where:** a\n**Found:** b\n**Problem:** c`,
      missing: ['Impact'],
    },
    {
      name: 'found mid-line',
      text: `**Where:** a\nsee **Found:** b\n**Problem:** c\n**Impact:** d`,
      missing: ['Found'],
    },
    {
      name: 'lower case',
      text: `**where:** a\n**Found:** b\n**Problem:** c\n**Impact:** d`,
      missing: ['Where'],
    },
    { name: 'empty', text: '', missing: ['Where', 'Found', 'Problem', 'Impact'] },
    {
      name: 'an improvement with the finding labels',
      text: full((l) => `**${l}:**`),
      kind: 'improvement',
      missing: ['Idea', 'Benefit'],
    },
    {
      name: 'a finding with the improvement labels',
      text: full((l) => `**${l}:**`, IMPROVEMENT),
      kind: 'finding',
      missing: ['Problem', 'Impact'],
    },
    {
      name: 'a complete improvement',
      text: full((l) => `**${l}:**`, IMPROVEMENT),
      kind: 'improvement',
      missing: [],
    },
    {
      name: 'a complete finding, kind given',
      text: full((l) => `**${l}:**`),
      kind: 'finding',
      missing: [],
    },
    {
      name: 'an empty improvement',
      text: '',
      kind: 'improvement',
      missing: ['Where', 'Found', 'Idea', 'Benefit'],
    },
  ]
  it.each(rows)('$name', ({ text, missing, kind }) => {
    expect(missingLabels(text, kind)).toEqual(missing)
  })
})

describe('sameTitle', () => {
  it.each([
    { a: '  radio CANNOT be unticked ', b: 'Radio cannot be unticked', same: true },
    { a: 'one', b: 'two', same: false },
  ])('$a vs $b', ({ a, b, same }) => expect(sameTitle(a, b)).toBe(same))
})

describe('offeredVariants', () => {
  const rows: {
    name: string
    related: boolean
    hasWorkaround: boolean
    approval: 'open' | 'expired' | 'withdrawn' | null
    offered: string[]
  }[] = [
    {
      name: 'unrelated',
      related: false,
      hasWorkaround: false,
      approval: null,
      offered: ['file', 'dismiss'],
    },
    {
      name: 'related open',
      related: true,
      hasWorkaround: false,
      approval: 'open',
      offered: ['file', 'dismiss'],
    },
    {
      name: 'workaround open',
      related: true,
      hasWorkaround: true,
      approval: 'open',
      offered: ['file', 'workaround', 'dismiss'],
    },
    {
      name: 'workaround expired',
      related: true,
      hasWorkaround: true,
      approval: 'expired',
      offered: ['file', 'workaround', 'dismiss'],
    },
    {
      name: 'workaround withdrawn',
      related: true,
      hasWorkaround: true,
      approval: 'withdrawn',
      offered: ['file', 'dismiss'],
    },
  ]
  it.each(rows)('$name', ({ offered, ...input }) => {
    const result = offeredVariants(input)
    expect(result).toEqual(offered)
    expect(result).not.toContain('wait')
  })
})

describe('texts', () => {
  it('builds the proposed-by line', () => {
    const input = {
      taskKey: 'AIDP-95',
      kind: 'delivery',
      proposalKind: 'finding' as const,
      runNumber: 2,
      phase: 'build',
    }
    expect(proposedByLine({ ...input, outcome: 'file' })).toBe(
      'Proposed by AIDP-95, Run 2, build; filed by the owner.',
    )
    expect(proposedByLine({ ...input, outcome: 'workaround' })).toBe(
      'Proposed by AIDP-95, Run 2, build; filed by the owner, and AIDP-95 goes on with a workaround.',
    )
    const idea = { ...input, proposalKind: 'improvement' as const }
    expect(proposedByLine({ ...idea, outcome: 'file' })).toBe(
      'Improvement proposed by AIDP-95, Run 2, build; filed by the owner.',
    )
    expect(proposedByLine({ ...idea, kind: 'spec', outcome: 'file' })).toBe(
      'Improvement proposed by AIDP-95, Draft 2, build; filed by the owner.',
    )
    expect(descriptionLength('x', idea)).toBe(
      `x\n\n${proposedByLine({ ...idea, outcome: 'file' })}`.length,
    )
    expect(filedDescription('body  \n', 'L')).toBe('body\n\nL')
    expect(descriptionLength('x', input)).toBe(
      `x\n\n${proposedByLine({ ...input, outcome: 'workaround' })}`.length,
    )
  })

  it.each([
    {
      name: 'an improvement',
      proposalKind: 'improvement' as const,
      text: 'Improvement proposed by an ideas request on ASK, Ideas run 1; filed by the owner.',
    },
    {
      name: 'a finding',
      proposalKind: 'finding' as const,
      text: 'Proposed by an ideas request on ASK, Ideas run 1; filed by the owner.',
    },
  ])('builds the proposed-by line of $name of an ideas run', ({ proposalKind, text }) => {
    const input = { taskKey: 'ASK', kind: 'ideas', proposalKind, runNumber: 1, phase: '' }
    expect(proposedByLine({ ...input, outcome: 'file' })).toBe(text)
    expect(runLabel('ideas', 3)).toBe('Ideas run 3')
    expect(runLabel('mockup', 4)).toBe('Mockup run 4')
    expect(descriptionLength('x', input)).toBe(`x\n\n${text}`.length)
  })

  it('names the form of each kind in a refusal', () => {
    expect(labelsError(['Idea'], 'improvement')).toContain(
      '**Where:** …, **Found:** …, **Idea:** …, **Benefit:** …',
    )
    expect(labelsError(['Impact'])).toContain(
      '**Where:** …, **Found:** …, **Problem:** …, **Impact:** …',
    )
  })

  const resume: { outcome: 'file' | 'workaround' | 'dismiss'; phase: string; text: string }[] = [
    {
      outcome: 'file',
      phase: 'spec',
      text: 'The owner filed AIDP-7: T. Go on with the task unchanged, and name AIDP-7 in your summary.',
    },
    {
      outcome: 'workaround',
      phase: 'plan',
      text: 'The owner filed AIDP-7: T, and chose your workaround. Carry it in the plan, naming AIDP-7. The workaround: W',
    },
    {
      outcome: 'dismiss',
      phase: 'spec',
      text: 'The owner dismissed the proposal "T"; nothing was filed. Go on with the task unchanged.',
    },
  ]
  it.each(resume)('resume $outcome', ({ outcome, phase, text }) => {
    expect(resumeText({ outcome, phase, key: 'AIDP-7', title: 'T', workaround: 'W' })).toBe(text)
  })

  it('summarises settles', () => {
    expect(settledSummary('file', 'AIDP-7', 'T')).toBe('Filed AIDP-7: T')
    expect(settledSummary('workaround', 'AIDP-7', 'T')).toBe('Filed AIDP-7 with the workaround: T')
    expect(settledSummary('dismiss', null, 'T')).toBe('Dismissed: T')
  })
})
