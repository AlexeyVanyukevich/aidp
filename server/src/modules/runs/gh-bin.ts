import { ConfigurationError, resolveExecutable, type FileKind } from '@board/platform'

/**
 * The `gh` the server may start: `GH_BIN` resolved once, by the rules the runner uses for it, to the
 * absolute path of the program. A `gh` the server cannot find does not stop it starting: it warns
 * in one line and says it was not found, so no name that resolves to nothing is taken for a `gh`.
 */
export function resolveGhBin(
  bin: string,
  options: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    stat?: (file: string) => FileKind | null
    warn: (line: string) => void
  },
): { bin: string; found: boolean } {
  try {
    const resolved = resolveExecutable('GH_BIN', bin, {
      platform: options.platform,
      env: options.env,
      whose: 'server',
      ...(options.stat === undefined ? {} : { stat: options.stat }),
    })
    return { bin: resolved, found: true }
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    options.warn(`${error.message}; a project needs a GitHub token or git credential instead`)
    return { bin, found: false }
  }
}
