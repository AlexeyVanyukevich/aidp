import { describe, expect, it } from 'vitest'
import {
  DEFAULT_IMAGE,
  defaultImageHash,
  ensureDefaultImage,
  resolveImage,
} from '../../src/container/image.js'
import { FakeEngine } from '../fake/fake-engine.js'

const builds = (engine: FakeEngine) => engine.calls.filter((c) => c[0] === 'build').length

describe('the default image', () => {
  it('is built once, and again only when its inputs change (R15)', async () => {
    const engine = new FakeEngine()
    await Promise.all([ensureDefaultImage(engine), ensureDefaultImage(engine)])
    expect(builds(engine)).toBe(1)
    engine.images.set(DEFAULT_IMAGE, { id: 'sha256:old', hash: 'other' })
    const made = await ensureDefaultImage(engine)
    expect(builds(engine)).toBe(2)
    expect(made.hash).toBe(defaultImageHash())
  })
})

/** What the store and the registry hold of `acme/one`, and what resolving it comes to. */
const CASES = [
  { name: 'built on the default', stored: 'current', pulled: null, outcome: 'sha256:stored' },
  { name: 'absent, and pulled', stored: null, pulled: 'current', outcome: 'sha256:pulled' },
  { name: 'outdated, and pulled anew', stored: 'old', pulled: 'current', outcome: 'sha256:pulled' },
  {
    name: 'outdated everywhere',
    stored: 'old',
    pulled: 'old',
    outcome: /acme\/one.*aidp-run-default/s,
  },
  {
    name: 'built on something else',
    stored: '',
    pulled: null,
    outcome: /acme\/one.*aidp-run-default/s,
  },
  { name: 'nowhere', stored: null, pulled: null, outcome: /acme\/one.*not found/s },
] as const

describe('a project’s image', () => {
  it.each(CASES)('$name (R16)', async ({ stored, pulled, outcome }) => {
    const engine = new FakeEngine()
    const hash = (which: string) => (which === 'current' ? defaultImageHash() : which)
    if (stored !== null) engine.images.set('acme/one', { id: 'sha256:stored', hash: hash(stored) })
    if (pulled !== null)
      engine.registry.set('acme/one', { id: 'sha256:pulled', hash: hash(pulled) })
    const resolved = resolveImage(engine, 'acme/one')
    if (typeof outcome === 'string') await expect(resolved).resolves.toBe(outcome)
    else await expect(resolved).rejects.toMatchObject({ output: expect.stringMatching(outcome) })
  })

  it('is the default when the project names none', async () => {
    const engine = new FakeEngine()
    await expect(resolveImage(engine, null)).resolves.toBe('sha256:built1')
  })
})
