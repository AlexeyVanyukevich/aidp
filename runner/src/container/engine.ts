import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { childEnv } from '../child-env.js'
import { StartFailure } from '../phases/process.js'

/** A run that cannot be isolated: it blocks, naming the cause, and never runs on this machine. */
export class IsolationError extends StartFailure {
  constructor(message: string) {
    super('isolate the run', message)
  }
}

export interface EngineResult {
  code: number
  stdout: string
  stderr: string
}

/** A process of the engine whose stdio is the caller's. */
export type EngineProcess = ChildProcessByStdio<Writable, Readable, Readable>

/** The container engine, driven through its command line; a test gives a fake one. */
export interface ContainerEngine {
  /** One `docker` command run to its end. Never rejects. */
  run(args: string[], options?: { timeoutMs?: number }): Promise<EngineResult>
  /** A `docker` command that stays. */
  spawn(args: string[]): EngineProcess
}

export function dockerEngine(bin = 'docker'): ContainerEngine {
  return {
    run: (args, options = {}) =>
      new Promise((resolve) => {
        execFile(
          bin,
          args,
          {
            timeout: options.timeoutMs ?? 120_000,
            maxBuffer: 50 * 1024 * 1024,
            env: childEnv(process.env),
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
            resolve({
              code,
              stdout,
              stderr: error !== null && stderr === '' ? error.message : stderr,
            })
          },
        )
      }),
    spawn: (args) =>
      spawn(bin, args, {
        env: childEnv(process.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      }),
  }
}
