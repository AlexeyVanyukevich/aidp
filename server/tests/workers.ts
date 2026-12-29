/** How many test files run at once: half the cores, at least 1 and at most 8. */
export function workerCount(cores: number): number {
  return Math.min(8, Math.max(1, Math.floor(cores / 2)))
}
