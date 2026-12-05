import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

// Root-owned deployment mounts this wrapper and the profile bundle read-only.
// DSH prints an ephemeral launch URL; only publish the token to a private file.
const [host, port, publicUrl, tokenFile] = process.argv.slice(2)
if (!host || !port || !publicUrl || !tokenFile) throw new Error('Expected host, port, public URL, and private token path')
const publicEntry = new URL(publicUrl)
const child = spawn('/usr/local/bin/dsh', ['--profile', 'web', '--host', host, '--port', port,
  '--trusted-host', publicEntry.host, '--public-url', publicEntry.href, '--no-open'], { stdio: ['ignore', 'pipe', 'pipe'] })
for (const stream of [child.stdout, child.stderr]) {
  createInterface({ input: stream }).on('line', line => {
    const clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    if (!/\btoken=/i.test(clean)) {
      console.log(clean)
      return
    }
    for (const hit of clean.matchAll(/https?:\/\/[^\s<>"']+/g)) {
      const url = new URL(hit[0])
      const token = url.searchParams.get('token')
      if (token && token.length >= 32 && url.origin === publicEntry.origin && url.pathname === publicEntry.pathname) {
        const staging = `${tokenFile}.next`
        writeFileSync(staging, `${token}\n`, { mode: 0o600, flag: 'wx' })
        renameSync(staging, tokenFile)
        console.log('Mais native DSH launch credential published to private file')
      }
    }
  })
}
child.once('error', () => { console.error('Could not launch native DSH'); process.exitCode = 1 })
child.once('exit', code => { process.exitCode = code ?? 0 })
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
