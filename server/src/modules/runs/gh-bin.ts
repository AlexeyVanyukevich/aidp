import { ConfigurationError, resolveExecutable, type FileKind } from '@board/platform'

/**
 * The `gh` the server starts: `GH_BIN` resolved once, by the rules the runner uses for it, to the
 * absolute path of the program. A `gh` the server cannot find does not stop it starting: it warns
 * in one line and keeps the value as given, and each `gh` call then fails as it would with no `gh`.
 */
export function resolveGhBin(
  bin: string,
  options: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    stat?: (file: string) => FileKind | null
    warn: (line: string) => void
  },
): string {
  try {
    return resolveExecutable('GH_BIN', bin, {
      platform: options.platform,
      env: options.env,
      whose: 'server',
      ...(options.stat === undefined ? {} : { stat: options.stat }),
    })
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    options.warn(`${error.message}; pull requests cannot be read, opened, merged or closed`)
    return bin
  }
}
