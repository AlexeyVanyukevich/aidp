/** What tells git itself never to prompt; `unattendedEnv` tells the rest. */
export const NO_PROMPT: readonly string[] = [
  '-c',
  'core.askPass=',
  '-c',
  'credential.interactive=false',
]
