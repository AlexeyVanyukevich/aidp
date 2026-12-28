export interface ShutdownDeps {
  close: () => Promise<void>
  exit: (code: number) => void
  error: (error: unknown) => void
}

/** The SIGTERM handler: closes once, exits 0 when that finishes and 1 when it throws. */
export function shutdownOnSigterm(deps: ShutdownDeps): () => Promise<void> {
  let closing = false
  return async () => {
    if (closing) return
    closing = true
    try {
      await deps.close()
    } catch (error) {
      deps.error(error)
      deps.exit(1)
      return
    }
    deps.exit(0)
  }
}
