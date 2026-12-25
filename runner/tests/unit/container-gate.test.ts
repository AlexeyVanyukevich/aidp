import { describe, expect, it } from 'vitest'
import { containerGate, type Gate } from '../integration/containers/gate.js'

const LINUX = { code: 0, stdout: 'linux\n', stderr: '' }
const WINDOWS = { code: 0, stdout: 'windows\n', stderr: '' }
const NONE = { code: 1, stdout: '', stderr: 'cannot connect to the Docker daemon\n' }

const WINDOWS_REASON = 'the engine runs windows containers, not Linux ones'
const NONE_REASON = 'no container engine answers: cannot connect to the Docker daemon'

const CASES: {
  name: string
  engine: typeof LINUX
  platform: NodeJS.Platform
  ci: string | undefined
  gate: Gate
}[] = [
  {
    name: 'Linux engine',
    engine: LINUX,
    platform: 'win32',
    ci: undefined,
    gate: { action: 'run' },
  },
  {
    name: 'Linux engine on CI',
    engine: LINUX,
    platform: 'linux',
    ci: 'true',
    gate: { action: 'run' },
  },
  {
    name: 'Windows engine',
    engine: WINDOWS,
    platform: 'win32',
    ci: undefined,
    gate: { action: 'skip', reason: WINDOWS_REASON },
  },
  {
    name: 'Windows engine on Windows CI',
    engine: WINDOWS,
    platform: 'win32',
    ci: 'true',
    gate: { action: 'skip', reason: WINDOWS_REASON },
  },
  {
    name: 'no engine on macOS CI',
    engine: NONE,
    platform: 'darwin',
    ci: 'true',
    gate: { action: 'skip', reason: NONE_REASON },
  },
  {
    name: 'no engine on Ubuntu',
    engine: NONE,
    platform: 'linux',
    ci: undefined,
    gate: { action: 'skip', reason: NONE_REASON },
  },
  {
    name: 'no engine on Ubuntu with CI=false',
    engine: NONE,
    platform: 'linux',
    ci: 'false',
    gate: { action: 'skip', reason: NONE_REASON },
  },
  {
    name: 'no engine on Ubuntu CI',
    engine: NONE,
    platform: 'linux',
    ci: 'true',
    gate: { action: 'fail', reason: NONE_REASON },
  },
  {
    name: 'Windows engine on Ubuntu CI',
    engine: WINDOWS,
    platform: 'linux',
    ci: 'true',
    gate: { action: 'fail', reason: WINDOWS_REASON },
  },
]

describe('the container suite’s gate (R27)', () => {
  it.each(CASES)('answers $name', ({ engine, platform, ci, gate }) => {
    expect(containerGate(engine, platform, ci)).toEqual(gate)
  })
})
