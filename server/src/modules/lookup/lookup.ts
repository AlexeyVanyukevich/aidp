// Versions and deprecations from the public registries and the runtimes' own release lists. Every
// request goes to one fixed host, and only the fields below come back: what a source says is data.

export const TIME_LIMIT_MS = 10_000
export const SIZE_LIMIT_BYTES = 10 * 1024 * 1024
const REDIRECT_LIMIT = 3
const RELEASE_LIMIT = 30
const MESSAGE_LIMIT = 500
/** crates.io refuses clients that do not say who they are. */
const USER_AGENT = 'aidp-board (+https://github.com/AlexeyVanyukevich/aidp)'

export const REGISTRIES = ['npm', 'pypi', 'crates'] as const
export type Registry = (typeof REGISTRIES)[number]
export const RUNTIMES = ['node', 'python', 'rust'] as const
export type Runtime = (typeof RUNTIMES)[number]

export type PackageAnswer =
  | { found: false }
  | {
      found: true
      latest_version: string
      deprecated: boolean | 'not_reported'
      deprecation_message: string | null
    }

export interface Release {
  version: string
  date: string
  /** Node only: the LTS line's name, or false. */
  lts?: string | false
}

export interface Lookup {
  package(registry: Registry, name: string): Promise<PackageAnswer>
  runtime(runtime: Runtime): Promise<{ releases: Release[] }>
}

/** A lookup that could not be answered: the message names the source. */
export class LookupError extends Error {}

interface Source {
  pattern: RegExp
  url(name: string): string
  read(body: string): Exclude<PackageAnswer, { found: false }>
}

const answer = (
  version: unknown,
  deprecated: boolean | 'not_reported',
  message: unknown = null,
): Exclude<PackageAnswer, { found: false }> => {
  if (typeof version !== 'string') throw new Error('no version')
  return {
    found: true,
    latest_version: version,
    deprecated,
    deprecation_message: typeof message === 'string' ? message.slice(0, MESSAGE_LIMIT) : null,
  }
}

const PACKAGES: Record<Registry, Source> = {
  npm: {
    pattern: /^(?=.{1,214}$)(@[A-Za-z0-9~-][\w.~-]*\/)?[A-Za-z0-9~-][\w.~-]*$/,
    url: (name) => `https://registry.npmjs.org/${name}/latest`,
    read: (body) => {
      const { version, deprecated } = JSON.parse(body) as Record<string, unknown>
      return answer(version, Boolean(deprecated), deprecated)
    },
  },
  pypi: {
    pattern: /^(?=.{1,200}$)[A-Za-z0-9]([\w.-]*[A-Za-z0-9])?$/,
    url: (name) => `https://pypi.org/pypi/${name}/json`,
    read: (body) => {
      const { info } = JSON.parse(body) as {
        info: {
          version: unknown
          yanked?: boolean
          yanked_reason?: unknown
          classifiers?: string[]
        }
      }
      const inactive = info.classifiers?.includes('Development Status :: 7 - Inactive') ?? false
      return answer(info.version, info.yanked === true || inactive, info.yanked_reason)
    },
  },
  crates: {
    pattern: /^[A-Za-z][\w-]{0,63}$/,
    // `include=` leaves out the version list, which runs to hundreds of kilobytes.
    url: (name) => `https://crates.io/api/v1/crates/${name}?include=`,
    read: (body) => {
      const { crate } = JSON.parse(body) as { crate: { max_stable_version: unknown } }
      return answer(crate.max_stable_version, 'not_reported')
    },
  },
}

const newest = (releases: Release[]) =>
  [...releases].sort((a, b) => b.date.localeCompare(a.date)).slice(0, RELEASE_LIMIT)

const RELEASES: Record<Runtime, { url: string; read(body: string): Release[] }> = {
  node: {
    url: 'https://nodejs.org/dist/index.json',
    read: (body) =>
      newest(
        (JSON.parse(body) as { version: string; date: string; lts: string | false }[])
          // A pre-release carries a suffix: `v27.0.0-alpha.0`.
          .filter((release) => !release.version.includes('-'))
          .map(({ version, date, lts }) => ({ version: version.replace(/^v/, ''), date, lts })),
      ),
  },
  python: {
    url: 'https://www.python.org/api/v2/downloads/release/?is_published=true',
    read: (body) =>
      newest(
        (JSON.parse(body) as { name: string; release_date: string; pre_release: boolean }[])
          .filter((release) => !release.pre_release)
          // By the whole timestamp: two releases often share a day.
          .sort((a, b) => b.release_date.localeCompare(a.release_date))
          // The list also holds releases of the install manager.
          .flatMap((release) => {
            const version = /^Python (\d+\.\d+\.\d+)$/.exec(release.name)?.[1]
            return version === undefined
              ? []
              : [{ version, date: release.release_date.slice(0, 10) }]
          }),
      ),
  },
  rust: {
    url: 'https://static.rust-lang.org/dist/channel-rust-stable.toml',
    read: (body) => {
      const date = /^date = "([^"]+)"/m.exec(body)?.[1]
      const version = /^\[pkg\.rust\]\nversion = "(\d+\.\d+\.\d+)/m.exec(body)?.[1]
      if (date === undefined || version === undefined) throw new Error('no stable release')
      return [{ version, date }]
    },
  },
}

/** The body as text, or a throw once it passes the size limit. */
async function textWithin(response: Response): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > SIZE_LIMIT_BYTES) throw new Error('the answer is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createLookup({
  fetch = globalThis.fetch,
  timeLimitMs = TIME_LIMIT_MS,
}: { fetch?: typeof globalThis.fetch; timeLimitMs?: number } = {}): Lookup {
  /** The body at `url`, or null for a 404. A redirect is followed only on the same host. */
  async function get(url: string): Promise<string | null> {
    const { host } = new URL(url)
    const signal = AbortSignal.timeout(timeLimitMs)
    let next = url
    for (let hop = 0; hop <= REDIRECT_LIMIT; hop += 1) {
      const response = await fetch(next, {
        headers: { 'user-agent': USER_AGENT },
        redirect: 'manual',
        signal,
      })
      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location !== null) {
        const to = new URL(location, next)
        if (to.protocol !== 'https:' || to.host !== host) throw new Error('redirected elsewhere')
        next = to.href
        continue
      }
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`answered ${response.status}`)
      return textWithin(response)
    }
    throw new Error('redirected too often')
  }

  /** `read` of the body at `url`; every failure names the source's host. */
  async function from<T>(url: string, read: (body: string | null) => T): Promise<T> {
    try {
      return read(await get(url))
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      throw new LookupError(`Could not read ${new URL(url).host}: ${why}`)
    }
  }

  return {
    package: async (registry, name) => {
      const source = PACKAGES[registry]
      if (!source.pattern.test(name)) throw new LookupError(`Not a ${registry} package name`)
      return from(source.url(name), (body) =>
        body === null ? { found: false as const } : source.read(body),
      )
    },
    runtime: async (runtime) => {
      const source = RELEASES[runtime]
      return from(source.url, (body) => {
        if (body === null) throw new Error('answered 404')
        return { releases: source.read(body) }
      })
    },
  }
}
