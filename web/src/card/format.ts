export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

/** A wait or lead time: days and hours once it passes a day. */
export function formatSpan(ms: number | null): string {
  if (ms === null) return '—'
  if (ms >= 86_400_000) {
    const hours = Math.round(ms / 3_600_000)
    return `${Math.floor(hours / 24)} d ${hours % 24} h`
  }
  if (ms >= 3_600_000) {
    const minutes = Math.round(ms / 60_000)
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
  }
  return formatDuration(ms)
}

export function formatPercent(ratio: number | null): string {
  return ratio === null ? '—' : `${(ratio * 100).toFixed(1)}%`
}
