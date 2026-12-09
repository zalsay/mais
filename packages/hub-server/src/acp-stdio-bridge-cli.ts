#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { ACP_BRIDGE_TOKEN_ENV, acpStdioBridgeOptions, startAcpStdioBridge } from './acp-stdio-bridge.js'

const usage = `Usage: dsh-acp-stdio-bridge <config.json> (set ${ACP_BRIDGE_TOKEN_ENV})\n`

async function main(): Promise<void> {
  const [file, ...extra] = process.argv.slice(2)
  if (file === '--help' || file === '-h') {
    process.stdout.write(usage)
    return
  }
  if (!file || extra.length) throw new Error(usage.trimEnd())
  let data: unknown
  try {
    data = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    throw new Error('Unable to read ACP bridge configuration as JSON')
  }
  const config = acpStdioBridgeOptions.parse(data)
  const server = await startAcpStdioBridge({ ...config, token: process.env[ACP_BRIDGE_TOKEN_ENV] ?? '' })
  process.stderr.write(`ACP stdio bridge listening on ${server.url}\n`)
  let closing = false
  const shutdown = () => {
    if (closing) return
    closing = true
    void server.close().catch(() => {
      process.stderr.write('ACP stdio bridge failed to shut down cleanly\n')
      process.exitCode = 1
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
