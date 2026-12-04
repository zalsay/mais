import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'

it('redirects an authenticated Mais Bot user to native DSH settings without returning the token as JSON', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mais-native-settings-'))
  const previous = process.env.MAIS_DSH_WEB_TOKEN
  process.env.MAIS_DSH_WEB_TOKEN = 'fixture-native-launch-token'
  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  const dsh = createServer((request, reply) => {
    if (request.url?.startsWith('/?token=')) { reply.writeHead(303, { 'set-cookie': ['fixture=ok; Path=/'] }).end(); return }
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(Buffer.from(chunk)))
    request.on('end', () => reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rpcId: JSON.parse(Buffer.concat(chunks).toString()).rpcId, result: { ok: true, value: { default: { provider: 'fixture', model: 'fixture-model' }, groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: 'fixture-model', name: 'Fixture Model' }] }], failures: [] } } })))
  })
  await new Promise<void>(resolve => dsh.listen(0, '127.0.0.1', resolve))
  const dshPort = (dsh.address() as { port: number }).port
  try {
    const usersFile = join(work, 'users.yaml')
    const users = new UserStore(usersFile)
    users.createUser({ username: 'alice', password: 'test-password', role: 'admin' })
    hub = await startHubServer(resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile, coordinator: {
      transport: 'dsh-native', cwd: work, dshNative: { baseUrl: `http://127.0.0.1:${dshPort}`, tokenEnv: 'MAIS_DSH_WEB_TOKEN', settingsUrl: '/api/mais-bot/native-settings' },
      stateFile: join(work, 'coordinator.sqlite'), workers: [{ serverId: 'native-worker', cwd: work }],
    } }))
    const login = await fetch(`${hub.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'test-password' }) })
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
    expect(cookie).toBeTruthy()
    const response = await fetch(`${hub.url}/api/mais-bot/native-settings`, { headers: { cookie: cookie! }, redirect: 'manual' })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mais-dsh\/\?token=fixture-native-launch-token$/)
    expect(await response.text()).not.toContain('fixture-native-launch-token')
  } finally {
    if (previous === undefined) delete process.env.MAIS_DSH_WEB_TOKEN
    else process.env.MAIS_DSH_WEB_TOKEN = previous
    await hub?.close()
    await new Promise<void>(resolve => dsh.close(() => resolve()))
    await rm(work, { recursive: true, force: true })
    vi.restoreAllMocks()
  }
})
