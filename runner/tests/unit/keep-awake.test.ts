import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createKeepAwake, type KeepAwakeSpawn } from '../../src/keep-awake.js'

/** A fake child: records kills and unrefs, and can emit `error`. */
function fakeChild() {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true), unref: vi.fn() })
  return child
}

function setUp(platform: string, spawn?: KeepAwakeSpawn) {
  const child = fakeChild()
  const calls: { command: string; args: readonly string[]; options: unknown }[] = []
  const log: string[] = []
  const fake: KeepAwakeSpawn =
    spawn ??
    ((command, args, options) => {
      calls.push({ command, args, options })
      return child
    })
  const hold = createKeepAwake({ platform, spawn: fake, pid: 4242, log: (l) => void log.push(l) })
  return { hold, child, calls, log }
}

describe('the idle-sleep hold on macOS', () => {
  it('spawns caffeinate -i -w <pid> once, unref’d, with stdio ignored (AC1)', () => {
    const { hold, calls, child } = setUp('darwin')
    hold.take()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe('caffeinate')
    expect(calls[0]?.args).toEqual(['-i', '-w', '4242'])
    expect(calls[0]?.options).toMatchObject({ stdio: 'ignore' })
    expect(child.unref).toHaveBeenCalledTimes(1)
  })

  it('kills the child once on release, and a second release does nothing (AC2)', () => {
    const { hold, child } = setUp('darwin')
    const release = hold.take()
    release()
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(() => release()).not.toThrow()
    expect(child.kill).toHaveBeenCalledTimes(1)
  })
})

describe('the hold off macOS', () => {
  const rows: { platform: string }[] = [{ platform: 'linux' }, { platform: 'win32' }]
  it.each(rows)('spawns nothing and logs nothing on $platform (AC3)', ({ platform }) => {
    const { hold, calls, log } = setUp(platform)
    expect(() => hold.take()()).not.toThrow()
    expect(calls).toHaveLength(0)
    expect(log).toEqual([])
  })
})

describe('a hold that cannot be taken', () => {
  const rows: { name: string; fail: 'throw' | 'error'; message: string }[] = [
    { name: 'the spawn throws', fail: 'throw', message: 'spawn exploded' },
    { name: 'the child emits ENOENT', fail: 'error', message: 'spawn caffeinate ENOENT' },
  ]
  it.each(rows)('logs one line with the message when $name (AC4)', ({ fail, message }) => {
    const child = fakeChild()
    const spawn: KeepAwakeSpawn = () => {
      if (fail === 'throw') throw new Error(message)
      return child
    }
    const { hold, log } = setUp('darwin', spawn)
    let release = () => {}
    expect(() => {
      release = hold.take()
      if (fail === 'error')
        child.emit('error', Object.assign(new Error(message), { code: 'ENOENT' }))
      release()
    }).not.toThrow()
    expect(log).toHaveLength(1)
    expect(log[0]).toContain(message)
  })
})
