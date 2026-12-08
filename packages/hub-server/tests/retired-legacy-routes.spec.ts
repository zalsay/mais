import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { resolveHubConfig, startHubServer } from '../src/index.js'

it('does not register the retired coordinator chat or legacy model routes', async () => {
  const work = await mkdtemp(join(tmpdir(), 'dsh-hub-native-only-'))
  const hub = await startHubServer(resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile: join(work, 'users.yaml') }))
  try {
    for (const [method, path] of [
      ['POST', '/api/coordinator/turn'], ['POST', '/api/coordinator/turn/active/cancel'],
      ['GET', '/api/mais-bot/models'], ['GET', '/api/mais-bot/model-config'], ['PUT', '/api/mais-bot/model-config'],
    ]) expect((await fetch(`${hub.url}${path}`, { method })).status, `${method} ${path}`).toBe(404)
    expect((await fetch(`${hub.url}/api/mais-bot/chat/default-model`)).status).toBe(401)
    for (const resource of ['tasks', 'state', 'schedules', 'memory', 'usage']) {
      expect((await fetch(`${hub.url}/api/coordinator/${resource}`)).status).toBe(401)
    }
  } finally { await hub.close(); await rm(work, { recursive: true, force: true }) }
})
