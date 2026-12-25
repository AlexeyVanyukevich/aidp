import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { TESTED_CLAUDE_SERIES } from '../claude-version.js'
import { IsolationError, type ContainerEngine } from './engine.js'

export const DEFAULT_IMAGE = 'aidp-run-default'
/** Says what a default image was built from; an image built on it inherits it. */
export const IMAGE_LABEL = 'board.image'

/** The folder that is the default image's whole build context. */
const CONTEXT = join(import.meta.dirname, '..', '..', 'container')
/** A first build fetches a base image, Docker, Chromium's libraries and Claude Code. */
const BUILD_TIMEOUT_MS = 30 * 60_000

export interface ImageOptions {
  /** The default image's tag; a test gives its own. */
  tag?: string
  /** Labels to add to what is built, so a test can remove it. */
  labels?: Record<string, string>
}

const tsxVersion = (): string =>
  (createRequire(import.meta.url)('tsx/package.json') as { version: string }).version

/** What the default image is made of: its definition, the Claude series and the hooks' loader. */
export function defaultImageHash(): string {
  return createHash('sha256')
    .update(readFileSync(join(CONTEXT, 'Dockerfile'), 'utf8').replaceAll('\r\n', '\n'))
    .update(`\0${TESTED_CLAUDE_SERIES}\0${tsxVersion()}`)
    .digest('hex')
    .slice(0, 16)
}

/** An image of the local store: its id and the default it was built from, or null when absent. */
async function inspect(
  engine: ContainerEngine,
  ref: string,
): Promise<{ id: string; hash: string } | null> {
  const found = await engine.run([
    'image',
    'inspect',
    '--format',
    `{{.Id}} {{index .Config.Labels "${IMAGE_LABEL}"}}`,
    ref,
  ])
  if (found.code !== 0) return null
  const [id = '', hash = ''] = found.stdout.trim().split(' ')
  return { id, hash }
}

/** One build at a time, whatever engine or tag it is for. */
let building: Promise<unknown> = Promise.resolve()

/** The default image, built when it is absent or its inputs changed. */
export function ensureDefaultImage(
  engine: ContainerEngine,
  options: ImageOptions = {},
): Promise<{ hash: string; id: string }> {
  const tag = options.tag ?? DEFAULT_IMAGE
  const step = async () => {
    const hash = defaultImageHash()
    const stored = await inspect(engine, tag)
    if (stored !== null && stored.hash === hash) return stored
    const built = await engine.run(
      [
        'build',
        '-t',
        tag,
        '--label',
        `${IMAGE_LABEL}=${hash}`,
        ...Object.entries(options.labels ?? {}).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
        '--build-arg',
        `CLAUDE_SERIES=${TESTED_CLAUDE_SERIES}`,
        '--build-arg',
        `TSX_VERSION=${tsxVersion()}`,
        CONTEXT,
      ],
      { timeoutMs: BUILD_TIMEOUT_MS },
    )
    const made = built.code === 0 ? await inspect(engine, tag) : null
    if (made === null)
      throw new IsolationError(
        `The default image could not be built (docker build of ${tag}):\n${built.stderr.slice(-4_096)}`,
      )
    return made
  }
  const result = building.then(step)
  building = result.catch(() => undefined)
  return result
}

/**
 * The id of the image a run's container is made from: the default, or the project's, taken from
 * the local store or pulled. One not built on the current default is pulled once more, then
 * refused.
 */
export async function resolveImage(
  engine: ContainerEngine,
  runImage: string | null,
  options: ImageOptions = {},
): Promise<string> {
  const base = await ensureDefaultImage(engine, options)
  if (runImage === null) return base.id
  const pull = () => engine.run(['pull', runImage], { timeoutMs: BUILD_TIMEOUT_MS })
  let stored = await inspect(engine, runImage)
  if (stored === null) {
    const pulled = await pull()
    stored = pulled.code === 0 ? await inspect(engine, runImage) : null
    if (stored === null)
      throw new IsolationError(
        `The project's image ${runImage} could not be pulled:\n${pulled.stderr.slice(-4_096)}`,
      )
  } else if (stored.hash !== base.hash && (await pull()).code === 0) {
    stored = (await inspect(engine, runImage)) ?? stored
  }
  if (stored.hash !== base.hash)
    throw new IsolationError(
      `The project's image ${runImage} is not built on the board's current default image, ${options.tag ?? DEFAULT_IMAGE}. Rebuild it FROM ${options.tag ?? DEFAULT_IMAGE}, or clear the project's image, then Resume.`,
    )
  return stored.id
}
