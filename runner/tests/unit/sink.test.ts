import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BoardApi } from '../../src/api.js'
import { EventSink, dropSpooledRunEnds, newEvent } from '../../src/sink.js'

const RUN = '00000000-0000-4000-8000-0000000000aa'

function fakeBoard(down: { value: boolean }) {
  const received: string[] = []
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (down.value) throw new TypeError('fetch failed')
    const body = JSON.parse(String(init?.body)) as { events: { id: string }[] }
    received.push(...body.events.map((e) => e.id))
    return new Response(JSON.stringify({ accepted: body.events.length }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { api: new BoardApi('http://board', 'k'.repeat(32), fetchImpl), received }
}

describe('EventSink', () => {
  it('sends events straight through while the board answers', async () => {
    const { api, received } = fakeBoard({ value: false })
    const file = join(mkdtempSync(join(tmpdir(), 'sink-')), 'events.ndjson')
    const event = newEvent({ runId: RUN, phaseId: null, type: 'message' })
    await new EventSink(api, file, () => 't').send([event])
    expect(received).toEqual([event.id])
    expect(existsSync(file)).toBe(false)
  })

  // Review Focus 3: the board is down, then back; the buffer replays once, in order.
  it('buffers while the board is down and replays in order before the next send', async () => {
    const down = { value: true }
    const { api, received } = fakeBoard(down)
    const file = join(mkdtempSync(join(tmpdir(), 'sink-')), 'events.ndjson')
    const sink = new EventSink(api, file, () => 't')
    const [a, b, c] = [1, 2, 3].map(() => newEvent({ runId: RUN, phaseId: null, type: 'message' }))

    await sink.send([a!])
    await sink.send([b!])
    expect(received).toEqual([])
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2)

    down.value = false
    await sink.send([c!])
    expect(received).toEqual([a!.id, b!.id, c!.id])
    expect(readFileSync(file, 'utf8')).toBe('')
  })
})

describe('dropSpooledRunEnds', () => {
  const line = (type: string, id: string) =>
    JSON.stringify(
      newEvent({ runId: RUN, phaseId: null, type: type as 'message' }, {}, undefined, () => id),
    )
  const MSG = line('message', 'm1')
  const END = line('run_end', 'e1')
  const PHASE = line('phase_start', 'p1')
  const TORN = '{"id":"t1","type":"run_e'
  const rows: { name: string; spool: string | null; kept: string; sent: string[] }[] = [
    {
      name: 'a run_end between two events',
      spool: `${MSG}\n${END}\n${PHASE}\n`,
      kept: `${MSG}\n${PHASE}\n`,
      sent: ['m1', 'p1', 'x'],
    },
    { name: 'only run_end events', spool: `${END}\n${END}\n`, kept: '', sent: ['x'] },
    { name: 'a missing file', spool: null, kept: '', sent: ['x'] },
    {
      name: 'a torn line, kept as it is',
      spool: `${MSG}\n${END}\n${TORN}`,
      kept: `${MSG}\n${TORN}`,
      sent: [],
    },
  ]
  it.each(rows)('with $name', async (row) => {
    const file = join(mkdtempSync(join(tmpdir(), 'sink-')), 'events.ndjson')
    if (row.spool !== null) writeFileSync(file, row.spool)
    expect(() => dropSpooledRunEnds(file)).not.toThrow()
    if (row.spool === null) expect(existsSync(file)).toBe(false)
    else if (row.kept === '')
      expect(!existsSync(file) || readFileSync(file, 'utf8') === '').toBe(true)
    else expect(readFileSync(file, 'utf8')).toBe(row.kept)
    if (row.sent.length === 0) return
    const { api, received } = fakeBoard({ value: false })
    await new EventSink(api, file, () => 't').send([
      newEvent({ runId: RUN, phaseId: null, type: 'message' }, {}, undefined, () => 'x'),
    ])
    expect(received).toEqual(row.sent)
  })
})
