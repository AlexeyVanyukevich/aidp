import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Claimed, HelpWork, IdeasWork, MockupWork, Work } from '../../src/contract.js'
import {
  helpWithOwnClones,
  ideasWithOwnClones,
  mockupWithOwnClones,
  withOwnClones,
} from '../../src/own-clone.js'

const HOME = join('home', 'boards', 'board.example.com')
const clone = (key: string) => ({ repo_path: join(HOME, 'repos', key), repo_kept: true })
const link = { key: 'LIB', repo_path: null, repo_kept: false }

/** The claim's answer, trimmed to what is filled and what names it. */
const work = (value: object) => value as unknown as Claimed<Work>

describe('the runner’s own clones (AC13)', () => {
  it.each([
    {
      name: 'a start’s project and links',
      claim: { kind: 'start', run: { project: { key: 'PAY', repo_path: null }, links: [link] } },
      expected: { kind: 'start', run: { project: clone('PAY'), links: [clone('LIB')] } },
    },
    {
      name: 'a resume’s project',
      claim: { kind: 'resume', run: { project: { key: 'PAY', repo_path: null } } },
      expected: { kind: 'resume', run: { project: clone('PAY') } },
    },
    {
      name: 'a cleanup, by its project key',
      claim: { kind: 'cleanup', run: { id: 'r', project_key: 'PAY', repo_path: null } },
      expected: { kind: 'cleanup', run: { repo_path: clone('PAY').repo_path } },
    },
  ])('fills $name', ({ claim, expected }) => {
    expect(withOwnClones(work(claim), HOME)).toMatchObject(expected)
  })

  it('keeps a path the board sent', () => {
    const project = { key: 'PAY', repo_path: '/srv/pay', repo_kept: false }
    const filled = withOwnClones(work({ kind: 'start', run: { project } }), HOME)
    expect(filled).toEqual({ kind: 'start', run: { project } })
  })

  it('fills a decision help’s checkout from the run’s project', () => {
    const help = {
      run: { project: { key: 'PAY' } },
      decision_work: { repo_path: null, links: [link] },
    } as unknown as Claimed<HelpWork>
    expect(helpWithOwnClones(help, HOME).decision_work).toMatchObject({
      ...clone('PAY'),
      links: [clone('LIB')],
    })
  })

  it('fills an ideas run’s project and links', () => {
    const ideas = {
      project: { key: 'PAY', repo_path: null },
      links: [link],
    } as unknown as Claimed<IdeasWork>
    expect(ideasWithOwnClones(ideas, HOME)).toMatchObject({
      project: clone('PAY'),
      links: [clone('LIB')],
    })
  })

  it('fills a mockup run’s project and links', () => {
    const mockup = {
      project: { key: 'PAY', repo_path: null },
      links: [link],
    } as unknown as Claimed<MockupWork>
    expect(mockupWithOwnClones(mockup, HOME)).toMatchObject({
      project: clone('PAY'),
      links: [clone('LIB')],
    })
  })
})
