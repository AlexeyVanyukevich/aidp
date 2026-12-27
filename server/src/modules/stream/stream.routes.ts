import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.js'
import type { BoardMessage } from '../../shared/bus.js'
import { isHosted } from '../auth/access.js'

const FORWARDED = new Set([
  'task.updated',
  'run.event',
  'approval.requested',
  'approval.answered',
  'help.updated',
  'project.updated',
  'ideas.updated',
  'mockups.updated',
  'resync',
])

/**
 * Whether the user belongs to the project a message is about, asked as the message arrives so a
 * removed member stops receiving at once. A message about no project that exists reaches nobody.
 */
async function isAbout(
  db: Kysely<Database>,
  userId: string,
  message: BoardMessage,
): Promise<boolean> {
  if (message.topic === 'resync') return true
  let query = db
    .selectFrom('project_members')
    .innerJoin('tasks', 'tasks.project_id', 'project_members.project_id')
    .select('project_members.user_id')
    .where('project_members.user_id', '=', userId)
  if ('taskId' in message) query = query.where('tasks.id', '=', message.taskId)
  else if ('key' in message) {
    return (
      (await db
        .selectFrom('project_members')
        .innerJoin('projects', 'projects.id', 'project_members.project_id')
        .select('project_members.user_id')
        .where('project_members.user_id', '=', userId)
        .where('projects.key', '=', message.key)
        .executeTakeFirst()) !== undefined
    )
  } else return false
  return (await query.executeTakeFirst()) !== undefined
}

export function registerStream(app: FastifyInstance): void {
  app.get('/api/stream', (request, reply) => {
    const userId = isHosted(app) ? (request.actor?.id ?? null) : null
    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    raw.write(': connected\n\n')

    const send = (message: BoardMessage): void => {
      raw.write(`event: ${message.topic}\ndata: ${JSON.stringify(message)}\n\n`)
    }
    // Messages of one connection keep their order, though each waits on its membership check.
    let queue: Promise<void> = Promise.resolve()
    const unsubscribe = app.bus.subscribe((message) => {
      if (!FORWARDED.has(message.topic)) return
      if (userId === null) {
        send(message)
        return
      }
      queue = queue.then(async () => {
        try {
          if (await isAbout(app.db, userId, message)) send(message)
        } catch (error) {
          app.log.warn({ err: error }, 'stream membership check failed')
        }
      })
    })
    // A comment line every 15 s keeps proxies and the browser from timing the stream out.
    const keepAlive = setInterval(() => raw.write(': keep-alive\n\n'), 15_000)

    request.raw.on('close', () => {
      clearInterval(keepAlive)
      unsubscribe()
    })
  })
}
