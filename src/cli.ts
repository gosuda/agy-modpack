import { NODE_HOST } from './core/host'
import { PROCESS_ENV } from './core/key-variable'
import { loopbackRouteOverrides } from './core/routes'
import { executeConfigAction, formatStatus, runProbe } from './core/status'
import { resolveDataDir } from './core/store'

function usage(): string {
  return [
    'agy-modpack CLI',
    '',
    'Usage:',
    '  node dist/cli.mjs status',
    '  node dist/cli.mjs config get [key]',
    '  node dist/cli.mjs config set <key> <value>',
    '  node dist/cli.mjs config reset [key]',
    '  node dist/cli.mjs probe [--confirm]',
  ].join('\n')
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const dataDir = resolveDataDir(process.env)
  const command = args[0]

  if (command === undefined || command === '-h' || command === '--help') {
    process.stdout.write(usage() + '\n')
    return 0
  }

  if (command === 'status') {
    process.stdout.write((await formatStatus(dataDir, PROCESS_ENV)) + '\n')
    return 0
  }

  if (command === 'config') {
    const sub = args[1]
    if (sub === 'get') {
      const res = await executeConfigAction(dataDir, 'get', args[2])
      process.stdout.write(res.text + '\n')
      return res.isError ? 1 : 0
    }
    if (sub === 'set') {
      const key = args[2]
      const value = args[3]
      const res = await executeConfigAction(dataDir, 'set', key, value)
      process.stdout.write(res.text + '\n')
      return res.isError ? 1 : 0
    }
    if (sub === 'reset') {
      const res = await executeConfigAction(dataDir, 'reset', args[2])
      process.stdout.write(res.text + '\n')
      return res.isError ? 1 : 0
    }
    process.stderr.write(usage() + '\n')
    return 1
  }

  if (command === 'probe') {
    const confirmed = args.includes('--confirm')
    const out = await runProbe(
      dataDir,
      { http: NODE_HOST.http, clock: { now: NODE_HOST.clock.now }, env: PROCESS_ENV },
      confirmed,
      loopbackRouteOverrides(PROCESS_ENV),
    )
    process.stdout.write(out + '\n')
    return 0
  }

  process.stderr.write(`Unknown command: ${command}\n\n${usage()}\n`)
  return 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    process.stderr.write(`[agy-modpack cli] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
