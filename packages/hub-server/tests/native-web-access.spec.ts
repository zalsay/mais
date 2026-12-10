import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'
import { createNativeWebAccess } from '../src/native-web-access.js'

const publicOrigin = 'https://mais.example.test'
const authority = new URL(publicOrigin).host
const sentinel = 'fixture-proxy-secret-'.padEnd(40, 'x')
const alphaToken = 'fixture-alpha-'.padEnd(40, 'a')
const betaToken = 'fixture-beta-'.padEnd(40, 'b')
const alphaId = 'fixture-alpha-route'
const betaId = 'fixture-beta-route'
const alphaPath = `/mais-dsh/${alphaId}/`
const betaPath = `/mais-dsh/${betaId}/`
const alphaSession = 'session-11111111-1111-4111-8111-111111111111'
const betaSession = 'session-22222222-2222-4222-8222-222222222222'

async function startNative(token: string, cookie: string) {
  const calls: string[] = []
  const server = createServer((req, res) => {
    calls.push(req.url ?? '')
    if (req.url === `/?token=${token}` && req.headers.host === authority) {
      res.writeHead(303, { 'Set-Cookie': `${cookie}; Path=/; HttpOnly`, Location: './' }).end()
    }
    else res.writeHead(401).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  return { server, calls, origin: `http://127.0.0.1:${address.port}` }
}

const close = (server: Server) => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))

afterEach(() => vi.unstubAllEnvs())

it('admits only the matching Mais user and route, hides upstream credentials from browsers, and rejects stale logins', async () => {
  vi.stubEnv('TEST_NATIVE_PROXY', sentinel)
  vi.stubEnv('TEST_NATIVE_ALPHA', alphaToken)
  vi.stubEnv('TEST_NATIVE_BETA', betaToken)
  const directory = await mkdtemp(join(tmpdir(), 'mais-native-web-'))
  const alpha = await startNative(alphaToken, 'dsh=alpha-session')
  const beta = await startNative(betaToken, 'dsh=beta-session')
  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  try {
    const usersFile = join(directory, 'users.yaml')
    const users = new UserStore(usersFile)
    users.createUser({ username: 'alice', password: 'test-password', role: 'admin' })
    users.createUser({ username: 'bob', password: 'test-password', role: 'user' })
    users.createUser({ username: 'carol', password: 'test-password', role: 'user' })
    hub = await startHubServer(resolveHubConfig({ usersFile, port: 0, nativeWeb: {
      proxySecretEnv: 'TEST_NATIVE_PROXY', publicOrigin, accounts: [
        { username: 'alice', userCreatedAt: users.getUser('alice')!.createdAt, routeId: alphaId, mainSessionId: alphaSession, origin: alpha.origin, tokenEnv: 'TEST_NATIVE_ALPHA' },
        { username: 'bob', userCreatedAt: users.getUser('bob')!.createdAt, routeId: betaId, mainSessionId: betaSession, origin: beta.origin, tokenEnv: 'TEST_NATIVE_BETA' },
      ],
    } }))
    const base = hub.url
    async function login(username: string) {
      const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'test-password' }) })
      expect(login.status).toBe(200)
      return login.headers.get('set-cookie')!.split(';')[0]!
    }
    const alice = await login('alice')
    const bob = await login('bob')
    const carol = await login('carol')
    const entry = (cookie: string) => fetch(`${base}/api/mais-bot/native-web`, { headers: { cookie } })
    const authorize = (cookie: string, route: string, key = sentinel) => fetch(`${base}/_mais_internal/native-web`, {
      headers: { cookie, 'x-mais-native-proxy': key, 'x-mais-native-route': route },
    })
    const entryResponse = await entry(alice)
    expect(entryResponse.headers.get('cache-control')).toBe('no-store')
    expect(entryResponse.headers.get('x-mais-native-cookie')).toBeNull()
    expect(await entryResponse.json()).toEqual({ url: alphaPath })
    expect(await (await entry(bob)).json()).toEqual({ url: betaPath })
    expect(await (await entry(carol)).json()).toEqual({ url: null })
    expect((await entry('')).status).toBe(401)
    expect((await entry('dsh_hub_session=%FF')).status).toBe(401)
    const unassigned = await fetch(`${base}/api/mais-bot/native-settings`, { headers: { cookie: carol }, redirect: 'manual' })
    expect(unassigned.status).toBe(403)
    expect(unassigned.headers.get('location')).toBeNull()
    const session = (cookie: string, id: string) => fetch(`${base}/api/mais-bot/native-web/session?routeId=${id}`, { headers: { cookie } })
    expect(await (await session(alice, alphaId)).json()).toEqual({ sessionId: alphaSession })
    expect(await (await session(bob, betaId)).json()).toEqual({ sessionId: betaSession })
    expect((await session(alice, betaId)).status).toBe(403)
    expect((await session('', alphaId)).status).toBe(401)

    expect((await authorize(alice, betaId)).status).toBe(403)
    expect((await authorize(bob, alphaId)).status).toBe(403)
    expect((await authorize(carol, betaId)).status).toBe(403)
    expect((await authorize('', alphaId)).status).toBe(401)
    expect((await authorize(alice, alphaId, 'bad proxy secret')).status).toBe(404)
    expect(alpha.calls).toHaveLength(0)
    expect(beta.calls).toHaveLength(0)

    const first = await authorize(alice, alphaId)
    const second = await authorize(bob, betaId)
    expect(first.status).toBe(204)
    expect(first.headers.get('x-mais-native-origin')).toBe(alpha.origin)
    expect(first.headers.get('x-mais-native-authority')).toBe(authority)
    expect(first.headers.get('x-mais-native-cookie')).toBe('dsh=alpha-session')
    expect(second.status).toBe(204)
    expect(second.headers.get('x-mais-native-origin')).toBe(beta.origin)
    expect(second.headers.get('x-mais-native-cookie')).toBe('dsh=beta-session')
    expect(alpha.calls).toHaveLength(1)
    expect(beta.calls).toHaveLength(1)
    const settings = await fetch(`${base}/api/mais-bot/native-settings`, { headers: { cookie: bob }, redirect: 'manual' })
    expect(settings.status).toBe(302)
    expect(settings.headers.get('location')).toBe(betaPath)
    expect(settings.headers.get('x-mais-native-cookie')).toBeNull()

    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: alice } })
    expect((await authorize(alice, alphaId)).status).toBe(401)

    const previousBob = users.getUser('bob')!
    expect(users.deleteUser('bob')).toBe(true)
    const replacementBob = users.createUser({ username: 'bob', password: 'test-password', role: 'user' })
    expect(replacementBob.createdAt).not.toBe(previousBob.createdAt)
    expect((await authorize(bob, betaId)).status).toBe(401)
    const newBob = await login('bob')
    expect(await (await entry(newBob)).json()).toEqual({ url: null })
    expect((await authorize(newBob, betaId)).status).toBe(403)
    expect(beta.calls).toHaveLength(1)
  } finally {
    await hub?.close()
    await Promise.all([close(alpha.server), close(beta.server)])
    await rm(directory, { recursive: true, force: true })
  }
})

it('refuses shared upstream ports, duplicate URLs, credentials and public upstreams', () => {
  const defaults = {
    username: 'alice', userCreatedAt: '2026-12-04T00:00:00.000Z', routeId: alphaId, mainSessionId: alphaSession, origin: 'http://127.0.0.1:4081', tokenEnv: 'ALPHA',
  }
  const env = { PROXY: sentinel, ALPHA: alphaToken, BETA: betaToken }
  const pair = { ...defaults, username: 'bob', routeId: betaId, mainSessionId: betaSession, origin: 'http://172.18.0.1:4082', tokenEnv: 'BETA' }
  const make = (overrides: Partial<typeof pair>) => createNativeWebAccess(resolveHubConfig({ nativeWeb: {
    proxySecretEnv: 'PROXY', publicOrigin, accounts: [defaults, { ...pair, ...overrides }],
  } }), env)
  expect(() => make({})).not.toThrow()
  expect(() => make({ origin: 'http://172.18.0.1:4081' })).toThrow(/distinct/)
  expect(() => make({ routeId: alphaId })).toThrow(/distinct/)
  expect(() => make({ mainSessionId: alphaSession })).toThrow(/distinct/)
  expect(() => make({ tokenEnv: 'ALPHA' })).toThrow(/distinct/)
  expect(() => make({ origin: 'http://example.com:4082' })).toThrow(/private IPv4/)
})
