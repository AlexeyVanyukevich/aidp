import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import { NotFoundError, ValidationError } from '../../shared/errors.js'
import { CostService, loadPrices, priceDays } from '../costs/cost.service.js'
import type { PullResults } from './pull-results.js'
import { reportFigures, type Figures, type PullStanding, type Range } from './report.figures.js'
import { reportTasks, spentUsage, storedPulls } from './report.repository.js'

export interface ProjectReport extends Figures {
  costPerMergedPullRequest: { usd: number | null; complete: boolean }
  totalSpend: { usd: number; complete: boolean }
}

/** An ISO 8601 date and time with its offset. */
const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/

function instant(field: 'from' | 'to', value: string | undefined): Date | null {
  if (value === undefined) return null
  const parts = INSTANT.exec(value)
  const at = new Date(value)
  if (parts !== null && !Number.isNaN(at.getTime())) {
    // `Date` rolls 30 February over to March, so the day is checked on its own.
    const day = new Date(`${parts[1]}-${parts[2]}-${parts[3]}T00:00:00Z`)
    if (day.getUTCDate() === Number(parts[3])) return at
  }
  throw new ValidationError(`${field} is not an instant`, { field })
}

export class ReportService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly pullResults: PullResults,
  ) {}

  /** Reads nothing from GitHub: what is not stored is as the background reading left it. */
  async forProject(key: string, query: { from?: string; to?: string }): Promise<ProjectReport> {
    const range: Range = { from: instant('from', query.from), to: instant('to', query.to) }
    if (range.from !== null && range.to !== null && range.from >= range.to)
      throw new ValidationError('from must be before to', { field: 'from' })
    const project = await this.db
      .selectFrom('projects')
      .select('id')
      .where('key', '=', key)
      .executeTakeFirst()
    if (project === undefined) throw new NotFoundError(`No project ${key}`)

    const tasks = await reportTasks(this.db, project.id)
    const pulls = new Map<number, PullStanding>(await storedPulls(this.db, project.id))
    for (const run of tasks.flatMap((task) => task.runs))
      if (run.prNumber !== null && !pulls.has(run.prNumber))
        pulls.set(run.prNumber, {
          state: this.pullResults.isOpen(project.id, run.prNumber) ? 'open' : 'unknown',
        })
    const { figures, merged } = reportFigures(tasks, pulls, range)

    const totals = [...(await new CostService(this.db).totals(merged.taskIds)).values()]
    const spent = await spentUsage(this.db, project.id, range)
    return {
      ...figures,
      costPerMergedPullRequest: {
        usd:
          merged.pullRequests === 0
            ? null
            : totals.reduce((sum, total) => sum + total.usd, 0) / merged.pullRequests,
        complete: totals.every((total) => total.complete),
      },
      totalSpend: priceDays(spent, await loadPrices(this.db)),
    }
  }
}
