import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  MOCKUP_CALL_MAX_CHARACTERS,
  mockupToolsOf,
  offersLookup,
  registerBoardTools,
} from '../../src/modules/mcp/board-tools.js'
import type { Lookup } from '../../src/modules/lookup/lookup.js'
import { hashToken } from '../../src/shared/tokens.js'
import { seedTask } from './fixtures.js'
import { buildTestApp, closeTestDb, getTestDb, resetDb } from './helpers.js'
import { addMockupRun, mockupsProject, PAGE, seedMockup } from './mockups-world.js'

beforeEach(resetDb)
afterAll(closeTestDb)
const db = () => getTestDb()

const lookup: Lookup = {
  async package(_registry, name) {
    if (name === 'ghost') return { found: false }
    if (name === 'boom') throw new Error('registry down')
    return {
      found: true,
      latest_version: '9.9.9',
      deprecated: name === 'kit-b' ? true : name === 'kit-c' ? 'not_reported' : false,
      deprecation_message: name === 'kit-b' ? 'use kit-a' : null,
    }
  },
  async runtime() {
    return { releases: [] }
  },
}

interface Session {
  names: string[]
  call: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<{ isError: boolean; text: string }>
}

async function session(
  runId: string,
  taskId: string | null,
  projectId: string | null,
  helpId: string | null = null,
): Promise<Session> {
  const token = { runId, taskId, helpId }
  const server = new McpServer({ name: 'board', version: '1.0.0' })
  const tools = await mockupToolsOf(db(), token)
  registerBoardTools(server, {
    db: db(),
    runId,
    taskId,
    projectId,
    ...(helpId === null ? {} : { helpId }),
    clock: () => new Date(),
    ...((await offersLookup(db(), token)) ? { lookup } : {}),
    ...(tools === undefined ? {} : { mockupTools: tools }),
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(b)
  return {
    names: (await client.listTools()).tools.map((t) => t.name).sort(),
    call: async (name, args = {}) => {
      try {
        const out = (await client.callTool({ name, arguments: args })) as {
          isError?: boolean
          content: { text: string }[]
        }
        return { isError: out.isError === true, text: out.content[0]!.text }
      } catch (error) {
        return { isError: true, text: String(error) }
      }
    },
  }
}

const otherProject = async () =>
  db().selectFrom('projects').select('id').where('key', '=', 'OTH').executeTakeFirstOrThrow()

const kitsSession = async (known?: { id: string }) => {
  const project = known ?? (await mockupsProject()).project
  const runId = await addMockupRun(project.id, { request: 'kits', status: 'running' })
  return { project, runId, s: await session(runId, null, project.id) }
}
const suggestion = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  registry: 'npm',
  source: 'suggested',
  reason: 'claims 1.0.0',
  adoption_cost: 'small',
  ...extra,
})

const drawSession = async (
  options: {
    kit?: object | null
    rounds?: {
      status: 'queued' | 'running' | 'succeeded' | 'failed'
      labels: string[]
      note?: string | null
    }[]
    project?: { id: string }
  } = {},
) => {
  const project = options.project ?? (await mockupsProject()).project
  const taken = await db()
    .selectFrom('mockups')
    .select('id')
    .where('project_id', '=', project.id)
    .execute()
  const mockup = await seedMockup(project.id, {
    number: taken.length + 1,
    kit: options.kit ?? null,
    rounds: options.rounds ?? [{ status: 'running', labels: [] }],
  })
  const last = mockup.rounds[mockup.rounds.length - 1]!
  return { project, mockup, last, s: await session(last.runId, null, project.id) }
}
const variant = (label: string, html = PAGE) => ({
  label,
  html,
  states: ['State'],
  kit_gaps: [],
})

describe('which tools a token lists (AC19)', () => {
  it('gives a kits run the kits tool and a draw run the draw tools, with lookup, and no proposals', async () => {
    const kits = await kitsSession()
    expect(kits.s.names).toEqual([
      'list_projects',
      'list_tasks',
      'log_step',
      'lookup_package',
      'lookup_runtime',
      'read_task',
      'save_kit_suggestions',
    ])
    const draw = await drawSession({ project: await otherProject() })
    expect(draw.s.names).toEqual([
      'get_mockup',
      'list_projects',
      'list_tasks',
      'log_step',
      'lookup_package',
      'lookup_runtime',
      'read_task',
      'save_mockup',
    ])
  })

  it('gives a spec run of a task with a mockup the lookup tools and get_mockup, and one with none neither', async () => {
    const { project } = await mockupsProject()
    const mockup = await seedMockup(project.id)
    const filed = await seedTask(db(), project.id, { state: 'spec_draft', number: 1 })
    await db()
      .updateTable('tasks')
      .set({ mockup_id: mockup.id })
      .where('id', '=', filed.id)
      .execute()
    const plain = await seedTask(db(), project.id, { state: 'spec_draft', number: 2 })
    const specRun = async (taskId: string, number: number) =>
      (
        await db()
          .insertInto('runs')
          .values({ task_id: taskId, kind: 'spec', number, status: 'running' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    const withMockup = await session(await specRun(filed.id, 1), filed.id, null)
    expect(withMockup.names).toContain('lookup_package')
    expect(withMockup.names).toContain('get_mockup')
    const without = await session(await specRun(plain.id, 1), plain.id, null)
    expect(without.names).not.toContain('lookup_package')
    expect(without.names).not.toContain('get_mockup')
    expect((await without.call('get_mockup')).isError).toBe(true)
  })

  it('gives the help of a mockup the lookup tools', async () => {
    const { project } = await mockupsProject()
    const mockup = await seedMockup(project.id)
    const run = await addMockupRun(project.id, { status: 'running', number: 9, request: 'draw' })
    await db()
      .updateTable('runs')
      .set({ kind: 'help', mockup_request: null })
      .where('id', '=', run)
      .execute()
    const help = await db()
      .insertInto('helps')
      .values({
        run_id: run,
        approval_id: null,
        question_index: null,
        decision: 'mockup',
        mode: 'advise',
        subject: JSON.stringify({ mockup_id: mockup.id }),
        status: 'running',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    expect(await offersLookup(db(), { runId: run, taskId: null, helpId: help.id })).toBe(true)
  })
})

describe('save_kit_suggestions (AC20)', () => {
  it('stores the versions and deprecations from the lookup, not from the call', async () => {
    const { s, runId } = await kitsSession()
    const out = await s.call('save_kit_suggestions', {
      kits: [suggestion('kit-a'), suggestion('kit-b'), suggestion('kit-c')],
    })
    expect(out.isError).toBe(false)
    const rows = await db()
      .selectFrom('kit_suggestions')
      .select(['name', 'version', 'deprecated', 'deprecation_message'])
      .where('run_id', '=', runId)
      .orderBy('position')
      .execute()
    expect(rows).toEqual([
      { name: 'kit-a', version: '9.9.9', deprecated: 'no', deprecation_message: null },
      { name: 'kit-b', version: '9.9.9', deprecated: 'yes', deprecation_message: 'use kit-a' },
      { name: 'kit-c', version: '9.9.9', deprecated: 'not_reported', deprecation_message: null },
    ])
  })

  const refused: { name: string; kits: object[]; says: string }[] = [
    {
      name: 'a package that is not found',
      kits: [suggestion('kit-a'), suggestion('ghost')],
      says: 'ghost',
    },
    { name: 'a lookup that fails', kits: [suggestion('boom')], says: 'boom' },
    {
      name: 'a suggested kit with no registry',
      kits: [suggestion('x', { registry: null })],
      says: 'registry',
    },
  ]
  it.each(refused)('refuses $name and saves nothing', async (row) => {
    const { s } = await kitsSession()
    const out = await s.call('save_kit_suggestions', { kits: row.kits })
    expect(out.isError).toBe(true)
    expect(out.text).toContain(row.says)
    expect(await db().selectFrom('kit_suggestions').select('id').execute()).toEqual([])
  })

  it('stores no version for a linked kit with no registry, and a later call replaces the first', async () => {
    const { s } = await kitsSession()
    await s.call('save_kit_suggestions', { kits: [suggestion('kit-a'), suggestion('kit-b')] })
    await s.call('save_kit_suggestions', {
      kits: [suggestion('ours', { registry: null, source: 'linked' })],
    })
    expect(await db().selectFrom('kit_suggestions').select(['name', 'version']).execute()).toEqual([
      { name: 'ours', version: null },
    ])
  })
})

describe('save_mockup (AC21, AC22)', () => {
  const pages: { name: string; html: string; ok: boolean; says?: string }[] = [
    { name: 'a static page', html: PAGE, ok: true },
    {
      name: 'a script',
      html: '<html><body><script>1</script></body></html>',
      ok: false,
      says: 'script',
    },
    {
      name: 'an onclick',
      html: '<html><body><b onclick="x()">a</b></body></html>',
      ok: false,
      says: 'onclick',
    },
    {
      name: 'a remote src',
      html: '<html><body><img src="https://e.test/a.png"></body></html>',
      ok: false,
      says: 'src',
    },
  ]
  it.each(pages)('$name', async (row) => {
    const { s } = await drawSession({ kit: { kind: 'plain' } })
    const out = await s.call('save_mockup', {
      kit: { plain: true },
      approximates: false,
      variants: [variant('A'), variant('B', row.html)],
    })
    expect(out.isError).toBe(!row.ok)
    if (!row.ok) {
      expect(out.text).toContain('"B"')
      expect(out.text.toLowerCase()).toContain(row.says)
    }
    expect((await db().selectFrom('mockup_variants').select('id').execute()).length).toBe(
      row.ok ? 2 : 0,
    )
  })

  const counts = [1, 2, 3, 4]
  it.each(counts)('a call of %i variants', async (n) => {
    const { s } = await drawSession({ kit: { kind: 'plain' } })
    const out = await s.call('save_mockup', {
      kit: { plain: true },
      approximates: false,
      variants: ['A', 'B', 'C', 'D'].slice(0, n).map((l) => variant(l)),
    })
    expect(out.isError).toBe(n === 1 || n === 4)
    expect((await db().selectFrom('mockup_variants').select('id').execute()).length).toBe(
      n === 2 || n === 3 ? n : 0,
    )
  })

  it('refuses duplicate labels', async () => {
    const { s } = await drawSession({ kit: { kind: 'plain' } })
    const out = await s.call('save_mockup', {
      kit: { plain: true },
      approximates: false,
      variants: [variant('A'), variant('A')],
    })
    expect(out.isError).toBe(true)
  })

  const kitCall = { name: 'kit-a', registry: 'npm', source: 'suggested' }
  it('stores a suggested kit on a null-kit mockup, approximates on every variant, with the registry version', async () => {
    const { s } = await drawSession()
    const out = await s.call('save_mockup', {
      kit: kitCall,
      approximates: false,
      variants: [variant('A'), variant('B')],
    })
    expect(out.isError).toBe(false)
    const mockup = await db().selectFrom('mockups').select('kit').executeTakeFirstOrThrow()
    expect(mockup.kit).toMatchObject({ kind: 'kit', name: 'kit-a', version: '9.9.9' })
    const rows = await db().selectFrom('mockup_variants').select('approximates').execute()
    expect(rows).toEqual([{ approximates: true }, { approximates: true }])
  })

  it('refuses a kit that differs from the mockup’s, by name, registry or source', async () => {
    const { s } = await drawSession({ kit: { kind: 'plain' } })
    expect(
      (
        await s.call('save_mockup', {
          kit: kitCall,
          approximates: false,
          variants: [variant('A'), variant('B')],
        })
      ).isError,
    ).toBe(true)
    const set = await drawSession({
      project: await otherProject(),
      kit: {
        kind: 'kit',
        name: 'kit-a',
        registry: 'npm',
        source: 'suggested',
        version: '1.0.0',
        deprecated: 'no',
      },
    })
    const other = { ...kitCall, registry: 'pypi' }
    expect(
      (
        await set.s.call('save_mockup', {
          kit: other,
          approximates: false,
          variants: [variant('A'), variant('B')],
        })
      ).isError,
    ).toBe(true)
    // The stored version is kept, whatever the lookup says now.
    expect(
      (
        await set.s.call('save_mockup', {
          kit: kitCall,
          approximates: false,
          variants: [variant('A'), variant('B')],
        })
      ).isError,
    ).toBe(false)
    const kit = await db()
      .selectFrom('mockups')
      .select('kit')
      .where('id', '=', set.mockup.id)
      .executeTakeFirstOrThrow()
    expect(kit.kit).toMatchObject({ version: '1.0.0' })
  })

  it('stores approximates false for plain, and refuses a kit the lookup cannot find or fails on', async () => {
    const { s } = await drawSession()
    for (const name of ['ghost', 'boom']) {
      const out = await s.call('save_mockup', {
        kit: { ...kitCall, name },
        approximates: false,
        variants: [variant('A'), variant('B')],
      })
      expect(out.isError).toBe(true)
      expect(out.text).toContain(name)
    }
    expect((await db().selectFrom('mockup_variants').select('id').execute()).length).toBe(0)
    await s.call('save_mockup', {
      kit: { plain: true },
      approximates: true,
      variants: [variant('A'), variant('B')],
    })
    expect(await db().selectFrom('mockup_variants').select('approximates').execute()).toEqual([
      { approximates: false },
      { approximates: false },
    ])
  })

  // Only the session knows whether it could read the project's or a linked project's kit.
  const read = [
    { source: 'project', approximates: true },
    { source: 'project', approximates: false },
    { source: 'linked', approximates: true },
    { source: 'linked', approximates: false },
  ]
  it.each(read)(
    'stores what the call says for a $source kit: approximates $approximates',
    async ({ source, approximates }) => {
      const { s } = await drawSession()
      const out = await s.call('save_mockup', {
        kit: { name: 'kit-a', registry: 'npm', source, version: '1.0.0' },
        approximates,
        variants: [variant('A'), variant('B')],
      })
      expect(out.isError).toBe(false)
      expect(await db().selectFrom('mockup_variants').select('approximates').execute()).toEqual([
        { approximates },
        { approximates },
      ])
    },
  )

  it('a later call replaces the round’s variants', async () => {
    const { s } = await drawSession({ kit: { kind: 'plain' } })
    const call = (labels: string[]) =>
      s.call('save_mockup', {
        kit: { plain: true },
        approximates: false,
        variants: labels.map((l) => variant(l)),
      })
    await call(['A', 'B', 'C'])
    await call(['X', 'Y'])
    expect(
      await db().selectFrom('mockup_variants').select('label').orderBy('position').execute(),
    ).toEqual([{ label: 'X' }, { label: 'Y' }])
  })
})

describe('the size of one save_mockup call, over HTTP', () => {
  let app: FastifyInstance
  let base = ''
  beforeAll(async () => {
    app = await buildTestApp()
    base = await app.listen({ port: 0, host: '127.0.0.1' })
  })
  afterAll(() => app.close())

  /** A page of exactly `length` characters, filled with `fill`. */
  const pageOf = (length: number, fill: string) => {
    const [open, close] = ['<!doctype html><html><body><p>', '</p></body></html>']
    return `${open}${fill.repeat(length - open.length - close.length)}${close}`
  }

  const sizes: { name: string; lengths: number[]; fill: string; ok: boolean }[] = [
    { name: 'the cap, in ASCII', lengths: [60_000, 60_000, 60_000], fill: 'a', ok: true },
    { name: 'the cap, at 3 bytes each', lengths: [60_000, 60_000, 60_000], fill: '界', ok: true },
    { name: 'one page over its share', lengths: [60_001, 60_000, 59_999], fill: 'a', ok: false },
  ]
  it.each(sizes)('$name: saved $ok', async ({ lengths, fill, ok }) => {
    expect(lengths.reduce((sum, length) => sum + length, 0)).toBe(MOCKUP_CALL_MAX_CHARACTERS)
    const { last } = await drawSession({ kit: { kind: 'plain' } })
    await db()
      .insertInto('run_tokens')
      .values({
        run_id: last.runId,
        help_id: null,
        token_hash: hashToken('t'),
        expires_at: new Date(Date.now() + 60_000),
      })
      .execute()
    const client = new Client({ name: 'test', version: '0.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer t' } },
    })
    await client.connect(transport as Transport)
    const out = await client.callTool({
      name: 'save_mockup',
      arguments: {
        kit: { plain: true },
        approximates: false,
        variants: lengths.map((length, at) => variant(`V${at}`, pageOf(length, fill))),
      },
    })
    await client.close()
    expect(out.isError === true).toBe(!ok)
    const rows = await db()
      .selectFrom('mockup_variants')
      .select('html')
      .orderBy('position')
      .execute()
    expect(rows.map((row) => row.html.length)).toEqual(ok ? lengths : [])
  })
})

describe('wrong-run calls and get_mockup (AC23)', () => {
  it('refuses each tool on the other request, and get_mockup on a kits run', async () => {
    const kits = await kitsSession()
    expect(
      (
        await kits.s.call('save_mockup', {
          kit: { plain: true },
          approximates: false,
          variants: [variant('A'), variant('B')],
        })
      ).isError,
    ).toBe(true)
    expect((await kits.s.call('get_mockup')).isError).toBe(true)
    const draw = await drawSession({ kit: { kind: 'plain' }, project: await otherProject() })
    expect(
      (await draw.s.call('save_kit_suggestions', { kits: [suggestion('kit-a')] })).isError,
    ).toBe(true)
  })

  it('gives a draw run of Round 2 the brief, kit, note, earlier labels and the base page', async () => {
    const { project } = await mockupsProject()
    const mockup = await seedMockup(project.id, {
      kit: { kind: 'plain' },
      rounds: [
        { status: 'succeeded', labels: ['A', 'B'] },
        { status: 'running', labels: [], note: 'warmer' },
      ],
    })
    const base = mockup.rounds[0]!.variantIds[1]!
    await db()
      .updateTable('mockup_rounds')
      .set({ based_on_variant_id: base })
      .where('id', '=', mockup.rounds[1]!.id)
      .execute()
    const s = await session(mockup.rounds[1]!.runId, null, project.id)
    const out = JSON.parse((await s.call('get_mockup')).text)
    expect(out).toMatchObject({
      brief: 'A brief',
      kit: { kind: 'plain' },
      note: 'warmer',
      earlier_rounds: [
        { round: 1, label: 'A', states: ['State'] },
        { round: 1, label: 'B', states: ['State'] },
      ],
      base_variant: { label: 'B', html: PAGE },
    })
  })

  it('gives a round with no base none', async () => {
    const draw = await drawSession({ kit: { kind: 'plain' } })
    expect(JSON.parse((await draw.s.call('get_mockup')).text).base_variant).toBeNull()
  })
})

describe('get_mockup on the spec run of a filed task (AC24)', () => {
  it('returns the picked variant, and is refused for a task with none', async () => {
    const { project } = await mockupsProject()
    const mockup = await seedMockup(project.id, { kit: { kind: 'plain' } })
    await db()
      .updateTable('mockups')
      .set({ picked_variant_id: mockup.rounds[0]!.variantIds[0]! })
      .execute()
    const task = await seedTask(db(), project.id, { state: 'spec_draft' })
    await db()
      .updateTable('tasks')
      .set({ mockup_id: mockup.id })
      .where('id', '=', task.id)
      .execute()
    const run = await db()
      .insertInto('runs')
      .values({ task_id: task.id, kind: 'spec', number: 1, status: 'running' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const s = await session(run.id, task.id, null)
    const out = JSON.parse((await s.call('get_mockup')).text)
    expect(out).toMatchObject({
      number: 1,
      kit: { kind: 'plain' },
      variant: { label: 'A', html: PAGE },
    })
  })
})
