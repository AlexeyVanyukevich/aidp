import { describe, expect, it, vi } from 'vitest'
import { shutdownOnSigterm } from '../../src/shutdown.js'

const setup = (close: () => Promise<void>) => {
  const exit = vi.fn()
  const error = vi.fn()
  const handle = shutdownOnSigterm({ close, exit, error })
  return { handle, exit, error }
}

describe('shutdownOnSigterm', () => {
  it('closes once and exits 0', async () => {
    const close = vi.fn(async () => undefined)
    const { handle, exit } = setup(close)
    await handle()
    expect(close).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('logs a close that throws and exits 1', async () => {
    const failure = new Error('boom')
    const { handle, exit, error } = setup(async () => {
      throw failure
    })
    await handle()
    expect(error).toHaveBeenCalledWith(failure)
    expect(exit).toHaveBeenCalledWith(1)
    expect(exit).not.toHaveBeenCalledWith(0)
  })

  it('does not start a second close on a second SIGTERM', async () => {
    let release: () => void = () => undefined
    const close = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    const { handle, exit } = setup(close)
    const first = handle()
    await handle()
    release()
    await first
    expect(close).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledTimes(1)
  })
})
