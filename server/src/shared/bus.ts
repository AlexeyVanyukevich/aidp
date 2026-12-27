import { sql, type Kysely, type Transaction } from 'kysely'
import pg from 'pg'
import type { Database } from '../db/schema.js'

export type BoardMessage =
  | { topic: 'task.updated'; taskId: string }
  | { topic: 'run.queued'; runId: string }
  | { topic: 'run.event'; runId: string; taskId: string }
  | { topic: 'approval.requested'; taskId: string }
  | { topic: 'approval.answered'; taskId: string }
  /** A help was asked for, or its state changed: the runner claims, the card refreshes. */
  | { topic: 'help.queued'; taskId: string | null }
  | { topic: 'help.updated'; taskId: string }
  /** A project's ideas request, an idea or an idea's help changed. */
  | { topic: 'ideas.updated'; key: string }
  /** A project's mockup request, mockup, round or kit choice changed. */
  | { topic: 'mockups.updated'; key: string }
  /** A project's test commands changed. */
  | { topic: 'project.updated'; key: string }
  /** Sent in-process after the listening connection comes back: notices meanwhile are lost. */
  | { topic: 'resync' }

const CHANNEL = 'board'

/** Delivered at commit when called inside a transaction, and never if it rolls back. */
export async function publish(
  db: Kysely<Database> | Transaction<Database>,
  message: BoardMessage,
): Promise<void> {
  await sql`select pg_notify(${CHANNEL}, ${JSON.stringify(message)})`.execute(db)
}

/**
 * Tells the board that a project's run slot changed, in the caller's transaction: a spec or
 * delivery run of the task's project stopped being `running`, or one was claimed. Every task of
 * the project with a queued spec or delivery run gets `task.updated`, so its card refetches
 * `waiting_for`. With `wake`, a waiting claim also wakes, as the slot is free for it to take.
 * A path that frees a slot makes this one call.
 */
export async function publishSlotChange(
  trx: Transaction<Database>,
  taskId: string,
  options: { wake: { runId: string } | null },
): Promise<void> {
  if (options.wake !== null) await publish(trx, { topic: 'run.queued', runId: options.wake.runId })
  const waiting = await trx
    .selectFrom('runs')
    .innerJoin('tasks', 'tasks.id', 'runs.task_id')
    .select('runs.task_id')
    .distinct()
    .where('tasks.project_id', '=', (eb) =>
      eb.selectFrom('tasks').select('project_id').where('id', '=', taskId),
    )
    .where('runs.status', '=', 'queued')
    .where('runs.queued_at', 'is not', null)
    .where('runs.kind', 'in', ['spec', 'delivery'])
    .execute()
  for (const row of waiting)
    if (row.task_id !== null) await publish(trx, { topic: 'task.updated', taskId: row.task_id })
}

/**
 * A project's `run_limit` changed, in the caller's transaction: every task of it with a queued
 * spec or delivery run gets `task.updated`, and waiting claims wake to take one the new limit
 * admits.
 */
export async function publishRunLimitChange(
  trx: Transaction<Database>,
  projectId: string,
): Promise<void> {
  const waiting = await trx
    .selectFrom('runs')
    .innerJoin('tasks', 'tasks.id', 'runs.task_id')
    .select(['runs.id', 'runs.task_id'])
    .where('tasks.project_id', '=', projectId)
    .where('runs.status', '=', 'queued')
    .where('runs.queued_at', 'is not', null)
    .where('runs.kind', 'in', ['spec', 'delivery'])
    .execute()
  const first = waiting[0]
  if (first === undefined) return
  await publish(trx, { topic: 'run.queued', runId: first.id })
  for (const taskId of new Set(waiting.map((row) => row.task_id)))
    if (taskId !== null) await publish(trx, { topic: 'task.updated', taskId })
}

/** Tells a project's Ideas page that something on it changed; delivered at commit like any notice. */
export async function publishIdeasUpdated(
  db: Kysely<Database> | Transaction<Database>,
  projectId: string,
): Promise<void> {
  const project = await db
    .selectFrom('projects')
    .select('key')
    .where('id', '=', projectId)
    .executeTakeFirst()
  if (project !== undefined) await publish(db, { topic: 'ideas.updated', key: project.key })
}

/** Tells a project's Mockups pages that something on them changed. */
export async function publishMockupsUpdated(
  db: Kysely<Database> | Transaction<Database>,
  projectId: string,
): Promise<void> {
  const project = await db
    .selectFrom('projects')
    .select('key')
    .where('id', '=', projectId)
    .executeTakeFirst()
  if (project !== undefined) await publish(db, { topic: 'mockups.updated', key: project.key })
}

/** The same, for the project a run with no task belongs to. */
export async function publishIdeasUpdatedForRun(
  db: Kysely<Database> | Transaction<Database>,
  runId: string,
): Promise<void> {
  const run = await db
    .selectFrom('runs')
    .select('project_id')
    .where('id', '=', runId)
    .executeTakeFirst()
  if (run?.project_id != null) await publishIdeasUpdated(db, run.project_id)
}

/** The same, for a mockup run: the project the run with no task belongs to. */
export async function publishMockupsUpdatedForRun(
  db: Kysely<Database> | Transaction<Database>,
  runId: string,
): Promise<void> {
  const run = await db
    .selectFrom('runs')
    .select('project_id')
    .where('id', '=', runId)
    .executeTakeFirst()
  if (run?.project_id != null) await publishMockupsUpdated(db, run.project_id)
}

export interface BusOptions {
  /** The first wait before reconnecting; it doubles on each failure, up to `maxDelayMs`. */
  firstDelayMs?: number
  maxDelayMs?: number
  log?: (message: string, error?: unknown) => void
}

/**
 * One dedicated connection listening on the channel, fanned out to in-process subscribers. When
 * the database ends the connection — a restart, an administrator — it reconnects with backoff
 * and listens again, rather than letting the connection's `error` stop the process.
 */
export class Bus {
  private client: pg.Client | undefined
  private stopped = false
  private timer: NodeJS.Timeout | undefined
  private delayMs: number
  private readonly subscribers = new Set<(message: BoardMessage) => void>()

  constructor(
    private readonly databaseUrl: string,
    private readonly options: BusOptions = {},
  ) {
    this.delayMs = options.firstDelayMs ?? 1_000
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.connect()
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    const client = this.client
    this.client = undefined
    await client?.end().catch(() => undefined)
  }

  private async connect(): Promise<void> {
    const client = new pg.Client({ connectionString: this.databaseUrl })
    // Both can fire for one loss; `lost` acts on the current client once.
    client.on('error', (error) => this.lost(client, error))
    client.on('end', () => this.lost(client))
    client.on('notification', (notification) => {
      if (notification.channel !== CHANNEL || notification.payload === undefined) return
      this.emit(JSON.parse(notification.payload) as BoardMessage)
    })
    try {
      await client.connect()
      await client.query(`listen ${CHANNEL}`)
    } catch (error) {
      await client.end().catch(() => undefined)
      throw error
    }
    this.client = client
    this.delayMs = this.options.firstDelayMs ?? 1_000
  }

  private lost(client: pg.Client, error?: unknown): void {
    if (client !== this.client) return
    this.client = undefined
    client.end().catch(() => undefined)
    if (this.stopped) return
    this.options.log?.('the bus lost its database connection; reconnecting', error)
    this.reconnect()
  }

  private reconnect(): void {
    const wait = this.delayMs
    this.delayMs = Math.min(this.delayMs * 2, this.options.maxDelayMs ?? 30_000)
    this.timer = setTimeout(() => {
      if (this.stopped) return
      this.connect().then(
        () => this.emit({ topic: 'resync' }),
        (error: unknown) => {
          this.options.log?.('the bus could not reconnect yet', error)
          this.reconnect()
        },
      )
    }, wait)
  }

  private emit(message: BoardMessage): void {
    for (const subscriber of this.subscribers) subscriber(message)
  }

  subscribe(subscriber: (message: BoardMessage) => void): () => void {
    this.subscribers.add(subscriber)
    return () => this.subscribers.delete(subscriber)
  }

  /** The next message on `topic`, or `undefined` once `timeoutMs` passes. */
  next(topic: BoardMessage['topic'], timeoutMs: number): Promise<BoardMessage | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe()
        resolve(undefined)
      }, timeoutMs)
      const unsubscribe = this.subscribe((message) => {
        if (message.topic !== topic) return
        clearTimeout(timer)
        unsubscribe()
        resolve(message)
      })
    })
  }
}
