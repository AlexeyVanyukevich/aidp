// Stands in for `gh`. `pr create` swallows the body from stdin, records the call and prints a
// URL; `pr list` answers the open pull requests FAKE_GH_OPEN names, as JSON — none by default.
import { appendFileSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2)
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${args.join(' ')}\n`)
if (args[0] === 'pr' && args[1] === 'list') {
  process.stdout.write(`${process.env.FAKE_GH_OPEN || '[]'}\n`)
  process.exit(0)
}
try {
  readFileSync(0)
} catch {
  // No stdin to swallow.
}
process.stdout.write(`https://github.com/owner/pay/pull/${process.env.FAKE_GH_PR_NUMBER || '7'}\n`)
