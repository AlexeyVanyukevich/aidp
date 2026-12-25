/** Whether the real-container suite runs, is skipped, or fails the check. */
export type Gate = { action: 'run' } | { action: 'skip' | 'fail'; reason: string }

/**
 * The suite runs wherever a Linux container engine answers. Otherwise it is skipped, except on
 * Ubuntu CI, where a skip would let it go unrun for good.
 */
export function containerGate(
  engine: { code: number; stdout: string; stderr: string },
  platform: NodeJS.Platform,
  ci: string | undefined,
): Gate {
  const os = engine.stdout.trim()
  if (engine.code === 0 && os === 'linux') return { action: 'run' }
  const reason =
    engine.code === 0
      ? `the engine runs ${os} containers, not Linux ones`
      : `no container engine answers: ${engine.stderr.trim()}`
  const onCi = ci !== undefined && ci !== '' && ci !== 'false'
  return { action: platform === 'linux' && onCi ? 'fail' : 'skip', reason }
}
