import { sql, type Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { costOf, priceAt, type PriceRow } from './pricing.js'
import { summarizeCosts, type CostSummary } from './summarize.js'

export async function loadPrices(db: Kysely<Database>): Promise<PriceRow[]> {
  const rows = await db.selectFrom('prices').selectAll().execute()
  return rows.map((row) => ({
    model: row.model,
    effectiveFrom: row.effective_from.toISOString().slice(0, 10),
    input: Number(row.input),
    output: Number(row.output),
    cacheRead: Number(row.cache_read),
    cacheWrite: Number(row.cache_write),
    cacheWrite5m: Number(row.cache_write_5m),
  }))
}

/** One model's usage of one day, as SQL sums it. */
export interface DayUsage {
  model: string | null
  day: Date
  input: number
  output: number
  cache_read: number
  cache_write: number
  cache_write_5m: number
}

/** Each day's usage at that day's price; incomplete when a model has none. */
export function priceDays(rows: DayUsage[], prices: PriceRow[]) {
  let usd = 0
  let complete = true
  for (const row of rows) {
    const price = priceAt(prices, row.model ?? '', new Date(row.day))
    if (price === undefined) complete = false
    else
      usd += costOf(
        {
          input: Number(row.input),
          output: Number(row.output),
          cacheRead: Number(row.cache_read),
          cacheWrite: Number(row.cache_write),
          cacheWrite5m: Number(row.cache_write_5m),
        },
        price,
      )
  }
  return { usd, complete }
}

export class CostService {
  constructor(private readonly db: Kysely<Database>) {}

  async forTask(taskId: string): Promise<CostSummary> {
    const events = await this.db
      .selectFrom('events')
      .innerJoin('runs', 'runs.id', 'events.run_id')
      .select([
        'events.phase_id',
        'events.agent',
        'events.model',
        'events.ts',
        'events.input',
        'events.output',
        'events.cache_read',
        'events.cache_write',
        'events.cache_write_5m',
        'events.payload',
      ])
      .where('runs.task_id', '=', taskId)
      .where('events.model', 'is not', null)
      .execute()
    const phases = await this.db
      .selectFrom('phases')
      .innerJoin('runs', 'runs.id', 'phases.run_id')
      .select([
        'phases.id',
        'phases.name',
        'phases.attempt',
        'phases.reported_cost',
        'phases.interrupted',
        'runs.kind as run_kind',
        'runs.number as run_number',
      ])
      .where('runs.task_id', '=', taskId)
      .orderBy('phases.started_at')
      .execute()
    return summarizeCosts({
      events: events.map((e) => ({
        phaseId: e.phase_id,
        agent: e.agent,
        model: e.model,
        ts: e.ts,
        usage: {
          input: e.input,
          output: e.output,
          cacheRead: e.cache_read,
          cacheWrite: e.cache_write,
          cacheWrite5m: Number(e.cache_write_5m),
        },
        cut: e.payload.cut === true,
      })),
      phases: phases.map((p) => ({
        id: p.id,
        name: p.name,
        attempt: p.attempt,
        reportedCost: p.reported_cost,
        interrupted: p.interrupted,
        run: { kind: p.run_kind, number: p.run_number },
      })),
      prices: await loadPrices(this.db),
    })
  }

  /** Dollars per task for the board: usage summed per model and day, then priced. */
  async totals(
    taskIds: string[],
  ): Promise<Map<string, { usd: number; complete: boolean; models: string[] }>> {
    const result = new Map<string, { usd: number; complete: boolean; models: string[] }>()
    if (taskIds.length === 0) return result
    const rows = await this.db
      .selectFrom('events')
      .innerJoin('runs', 'runs.id', 'events.run_id')
      .select((eb) => [
        'runs.task_id',
        'events.model',
        eb.fn<Date>('date_trunc', [eb.val('day'), eb.ref('events.ts')]).as('day'),
        eb.fn.sum<number>('events.input').as('input'),
        eb.fn.sum<number>('events.output').as('output'),
        eb.fn.sum<number>('events.cache_read').as('cache_read'),
        eb.fn.sum<number>('events.cache_write').as('cache_write'),
        eb.fn.sum<number>('events.cache_write_5m').as('cache_write_5m'),
      ])
      .where('runs.task_id', 'in', taskIds)
      .where('events.model', 'is not', null)
      // As in summarizeCosts: a phase_start names its configured alias and used no tokens.
      .where(sql`events.input + events.output + events.cache_read + events.cache_write`, '>', 0)
      .groupBy(['runs.task_id', 'events.model', 'day'])
      .execute()
    const prices = await loadPrices(this.db)
    for (const row of rows) {
      if (row.task_id === null) continue
      const entry = result.get(row.task_id) ?? { usd: 0, complete: true, models: [] }
      const model = row.model ?? ''
      const { usd, complete } = priceDays([row], prices)
      entry.usd += usd
      entry.complete &&= complete
      if (!entry.models.includes(model)) entry.models.push(model)
      result.set(row.task_id, entry)
    }
    return result
  }

  /** Dollars per starter of a project's runs, priced as `totals` prices a task. */
  async byUser(projectId: string): Promise<
    {
      user: { id: string; email: string | null } | null
      usd: number
      complete: boolean
      runs: number
    }[]
  > {
    const runs = await this.db
      .selectFrom('runs')
      .innerJoin('tasks', 'tasks.id', 'runs.task_id')
      .select(['runs.started_by', sql<number>`count(*)::int`.as('n')])
      .where('tasks.project_id', '=', projectId)
      .groupBy('runs.started_by')
      .execute()
    const rows = await this.db
      .selectFrom('events')
      .innerJoin('runs', 'runs.id', 'events.run_id')
      .innerJoin('tasks', 'tasks.id', 'runs.task_id')
      .select((eb) => [
        'runs.started_by',
        'events.model',
        eb.fn<Date>('date_trunc', [eb.val('day'), eb.ref('events.ts')]).as('day'),
        eb.fn.sum<number>('events.input').as('input'),
        eb.fn.sum<number>('events.output').as('output'),
        eb.fn.sum<number>('events.cache_read').as('cache_read'),
        eb.fn.sum<number>('events.cache_write').as('cache_write'),
        eb.fn.sum<number>('events.cache_write_5m').as('cache_write_5m'),
      ])
      .where('tasks.project_id', '=', projectId)
      .where('events.model', 'is not', null)
      .where(sql`events.input + events.output + events.cache_read + events.cache_write`, '>', 0)
      .groupBy(['runs.started_by', 'events.model', 'day'])
      .execute()
    const prices = await loadPrices(this.db)
    const sums = new Map<string | null, { usd: number; complete: boolean }>()
    for (const row of rows) {
      const entry = sums.get(row.started_by) ?? { usd: 0, complete: true }
      const price = priceAt(prices, row.model ?? '', new Date(row.day))
      if (price === undefined) entry.complete = false
      else
        entry.usd += costOf(
          {
            input: Number(row.input),
            output: Number(row.output),
            cacheRead: Number(row.cache_read),
            cacheWrite: Number(row.cache_write),
            cacheWrite5m: Number(row.cache_write_5m),
          },
          price,
        )
      sums.set(row.started_by, entry)
    }
    const ids = runs.flatMap((run) => (run.started_by === null ? [] : [run.started_by]))
    const users =
      ids.length === 0
        ? []
        : await this.db.selectFrom('users').select(['id', 'email']).where('id', 'in', ids).execute()
    return runs
      .map((run) => ({
        user:
          run.started_by === null
            ? null
            : {
                id: run.started_by,
                email: users.find((u) => u.id === run.started_by)?.email ?? null,
              },
        usd: sums.get(run.started_by)?.usd ?? 0,
        complete: sums.get(run.started_by)?.complete ?? true,
        runs: Number(run.n),
      }))
      .sort((a, b) => (a.user?.email ?? '￿').localeCompare(b.user?.email ?? '￿'))
  }
}
