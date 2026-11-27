import { beforeEach, describe, expect, it, vi } from 'vitest'

const execFile = vi.fn()
vi.mock('node:child_process', () => ({ execFile }))

const { makeGh } = await import('../../src/modules/runs/pr-poller.js')

beforeEach(() => {
  execFile.mockReset()
  execFile.mockImplementation((_cmd, _args, _opts, done) => done(null, '{}', ''))
})

const GH = 'C:\\Program Files\\GitHub CLI\\gh.exe'
const gh = makeGh(GH)

type Row = { args: string[]; allowed: boolean }
const rows: Row[] = [
  { args: ['pr', 'view', '7', '--repo', 'o/p', '--json', 'state'], allowed: true },
  { args: ['pr', 'list', '--repo', 'o/p'], allowed: true },
  { args: ['pr', 'create', '--repo', 'o/p'], allowed: true },
  { args: ['pr', 'merge', '7', '--repo', 'o/p', '--rebase'], allowed: true },
  { args: ['pr', 'close', '7', '--repo', 'o/p'], allowed: true },
  { args: ['pr', 'edit', '7', '--title', 'x'], allowed: false },
  { args: ['pr', 'comment', '7', '--body', 'x'], allowed: false },
  { args: ['pr', 'review', '7', '--approve'], allowed: false },
  { args: ['api', 'repos/o/p/issues'], allowed: false },
  { args: ['issue', 'comment', '1'], allowed: false },
  { args: [], allowed: false },
]

describe('makeGh', () => {
  it.each(rows)('args $args allowed: $allowed', async ({ args, allowed }) => {
    if (allowed) {
      await expect(gh(args)).resolves.toMatchObject({ code: 0 })
      expect(execFile).toHaveBeenCalledOnce()
    } else {
      await expect(gh(args)).rejects.toThrow(
        `the board does not run gh ${args[0] ?? ''} ${args[1] ?? ''}`,
      )
      expect(execFile).not.toHaveBeenCalled()
    }
  })

  // AC11: every call starts the path GH_BIN resolved to, with no window of its own on Windows.
  it('AC11: starts the resolved gh, hidden', async () => {
    await gh(['pr', 'view', '7', '--repo', 'o/p', '--json', 'state'])
    expect(execFile).toHaveBeenCalledWith(
      GH,
      ['pr', 'view', '7', '--repo', 'o/p', '--json', 'state'],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function),
    )
  })
})
