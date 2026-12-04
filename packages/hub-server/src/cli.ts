#!/usr/bin/env node
import { ApiKeyStore } from './api-key-store.js'
import { loadHubConfigFromEnv } from './config.js'
import { startHubServer } from './index.js'
import { runMaisCli } from './mais-cli.js'
import { UserStore } from './user-store.js'

function parseFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name)
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1]
  return undefined
}

async function handleApiKeyCli(argv: readonly string[]): Promise<boolean> {
  if (argv[0] !== 'api-key') return false
  const apiKeysFile = parseFlag(argv, '--api-keys-file')
    ?? process.env['DSH_HUB_API_KEYS_FILE']
    ?? './data/api-keys.yaml'
  const store = new ApiKeyStore(apiKeysFile)
  const sub = argv[1]

  if (sub === 'create') {
    const name = argv[2]
    if (!name) {
      process.stderr.write('Usage: dsh-hub api-key create <name> [--display-name <label>] [--api-keys-file <path>]\n')
      process.exit(1)
    }
    const displayName = parseFlag(argv, '--display-name')
    const created = store.createKey({ name, displayName })
    process.stdout.write(`Created API key "${created.info.name}" (${created.info.id}, nodeId=${created.info.nodeId}) in ${apiKeysFile}:\n${created.apiKey}\n`)
    return true
  }

  if (sub === 'list') {
    for (const k of store.listKeys()) {
      process.stdout.write(`${k.id}\t${k.nodeId}\t${k.name}\t${k.prefix}\t${k.createdAt}\t${k.lastUsedAt ?? '-'}\n`)
    }
    return true
  }

  if (sub === 'revoke' || sub === 'delete') {
    const id = argv[2]
    if (!id) {
      process.stderr.write('Usage: dsh-hub api-key revoke <id> [--api-keys-file <path>]\n')
      process.exit(1)
    }
    const ok = store.deleteKey(id)
    process.stdout.write(ok ? `Revoked API key "${id}"\n` : `API key "${id}" not found\n`)
    return true
  }

  process.stderr.write('Usage: dsh-hub api-key <create|list|revoke> ...\n')
  process.exit(1)
}

async function handleUserCli(argv: readonly string[]): Promise<boolean> {
  if (argv[0] !== 'user') return false
  const usersFile = parseFlag(argv, '--users-file')
    ?? process.env['DSH_HUB_USERS_FILE']
    ?? './data/users.yaml'
  const store = new UserStore(usersFile)
  const sub = argv[1]

  if (sub === 'add') {
    const username = argv[2]
    const password = argv[3]
    if (!username || !password) {
      process.stderr.write('Usage: dsh-hub user add <username> <password> [--admin] [--users-file <path>]\n')
      process.exit(1)
    }
    const role = argv.includes('--admin') ? 'admin' : 'user'
    const created = store.createUser({ username, password, role })
    process.stdout.write(`Created ${created.role} user "${created.username}" in ${usersFile}\n`)
    return true
  }

  if (sub === 'list') {
    const list = store.listUsers()
    for (const u of list) {
      process.stdout.write(`${u.username}\t${u.role}\t${u.displayName}\n`)
    }
    return true
  }

  if (sub === 'delete') {
    const username = argv[2]
    if (!username) {
      process.stderr.write('Usage: dsh-hub user delete <username> [--users-file <path>]\n')
      process.exit(1)
    }
    const ok = store.deleteUser(username)
    process.stdout.write(ok ? `Deleted user "${username}"\n` : `User "${username}" not found\n`)
    return true
  }

  process.stderr.write('Usage: dsh-hub user <add|list|delete> ...\n')
  process.exit(1)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv[0] === 'mais') {
    await runMaisCli(argv.slice(1), {
      env: process.env, stdin: process.stdin,
      write: line => { process.stdout.write(line) }, notice: line => { process.stderr.write(line) },
    })
    return
  }
  if (await handleUserCli(argv)) return
  if (await handleApiKeyCli(argv)) return

  const configPath = parseFlag(argv, '--config') ?? process.env['DSH_HUB_CONFIG']
  const config = loadHubConfigFromEnv(configPath)
  const server = await startHubServer(config)
  process.stdout.write(`dsh-hub listening on ${server.url}\n`)

  if (server.apiKeyStore.enabled && !server.apiKeyStore.hasKeys() && config.apiKeyDigests.length === 0) {
    const initial = server.apiKeyStore.createKey({ name: 'default' })
    process.stdout.write(`Generated initial node registration API Key (${initial.info.id}, nodeId=${initial.info.nodeId}): ${initial.apiKey}\n`)
  }

  const shutdown = async () => {
    await server.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}

void main().catch((error: unknown) => {
  process.stderr.write(`dsh-hub: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
