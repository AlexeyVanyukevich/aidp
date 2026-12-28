/** How long a daemon process is given to claim, plan and build a run and reach a phase. */
export const DAEMON_WAIT_MS = 90_000

export async function until(check: () => Promise<boolean>, what: string, ms = 20_000) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((done) => setTimeout(done, 100))
  }
}
