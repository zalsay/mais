import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256Hex } from '@dsh-hub/protocol'
import { BotDispatchLedger } from '../src/bot-dispatch-ledger.js'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'
import { createNativeWebAccess, nativeWebOwner } from '../src/native-web-access.js'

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

it('serves Mais todos only to the account whose native Bot created them', async () => {
  vi.stubEnv('TEST_NATIVE_PROXY', sentinel)
  vi.stubEnv('TEST_NATIVE_ALPHA', alphaToken)
  const toolsToken = 'fixture-alpha-tools-'.padEnd(40, 'c')
  vi.stubEnv('TEST_NATIVE_TOOLS', toolsToken)
  const directory = await mkdtemp(join(tmpdir(), 'mais-todo-accounts-'))
  const usersFile = join(directory, 'users.yaml')
  const users = new UserStore(usersFile)
  const alice = users.createUser({ username: 'alice', password: 'test-password', role: 'admin' })
  users.createUser({ username: 'bob', password: 'test-password', role: 'user' })
  const config = resolveHubConfig({
    port: 0, usersFile, coordinator: { stateFile: join(directory, 'coordinator.sqlite'), workers: [] },
    nativeWeb: {
      proxySecretEnv: 'TEST_NATIVE_PROXY', publicOrigin,
      accounts: [{
        username: 'alice', userCreatedAt: alice.createdAt, routeId: alphaId, mainSessionId: alphaSession,
        origin: 'http://127.0.0.1:3099', tokenEnv: 'TEST_NATIVE_ALPHA', toolsTokenEnv: 'TEST_NATIVE_TOOLS',
      }],
    },
  })
  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  try {
    hub = await startHubServer(config)
    const base = hub.url
    const login = async (username: string) => {
      const response = await fetch(base + '/api/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'test-password' }),
      })
      expect(response.ok).toBe(true)
      return response.headers.get('set-cookie')!.split(';')[0]!
    }
    const toolsPath = base + '/api/native-tools/tasks'
    const todoPath = base + '/api/mais-bot/todos'
    const userCookie = await login('alice')
    const body = JSON.stringify({ title: '请选择部署窗口', confirmation: 'ask_user' })
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${toolsToken}` }
    expect((await fetch(toolsPath, { method: 'POST', body, headers: { 'content-type': 'application/json', cookie: userCookie } })).status).toBe(401)
    expect((await fetch(todoPath, { headers })).status).toBe(401)
    const create = await fetch(toolsPath, { method: 'POST', body, headers })
    expect(create.status).toBe(201)
    const { task } = await create.json() as { task: { taskId: string } }
    const own = await fetch(todoPath, { headers: { cookie: userCookie } })
    expect(await own.json()).toMatchObject({ tasks: [{ taskId: task.taskId, confirmation: 'ask_user' }] })
    const other = await fetch(todoPath, { headers: { cookie: await login('bob') } })
    expect(await other.json()).toEqual({ tasks: [] })
    const update = await fetch(`${toolsPath}/${task.taskId}`, {
      method: 'PATCH', headers, body: JSON.stringify({ status: 'done' }),
    })
    expect(update.status).toBe(200)
    expect(await (await fetch(todoPath, { headers: { cookie: userCookie } })).json()).toEqual({ tasks: [] })
  } finally {
    await hub?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('admits only the matching Mais user and route, hides upstream credentials from browsers, and rejects stale logins', async () => {
  vi.stubEnv('TEST_NATIVE_PROXY', sentinel)
  vi.stubEnv('TEST_NATIVE_ALPHA', alphaToken)
  vi.stubEnv('TEST_NATIVE_BETA', betaToken)
  const directory = await mkdtemp(join(tmpdir(), 'mais-native-web-'))
  const currentSessionFile = join(directory, 'current-session')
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
        { username: 'alice', userCreatedAt: users.getUser('alice')!.createdAt, routeId: alphaId, mainSessionId: alphaSession, currentSessionFile, origin: alpha.origin, tokenEnv: 'TEST_NATIVE_ALPHA' },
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
    const rotatedSession = 'session-33333333-3333-4333-8333-333333333333'
    await writeFile(currentSessionFile, `${rotatedSession}\n`)
    expect(await (await session(alice, alphaId)).json()).toEqual({ sessionId: rotatedSession })
    expect(await (await session(bob, betaId)).json()).toEqual({ sessionId: betaSession })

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

it('maps listed shared admins to the host native Bot and rejects overlapping bindings', async () => {
  vi.stubEnv('TEST_NATIVE_PROXY', sentinel)
  vi.stubEnv('TEST_NATIVE_ALPHA', alphaToken)
  const directory = await mkdtemp(join(tmpdir(), 'mais-shared-admins-'))
  const alpha = await startNative(alphaToken, 'dsh=alpha-session')
  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  try {
    const usersFile = join(directory, 'users.yaml')
    const users = new UserStore(usersFile)
    users.createUser({ username: 'alice', password: 'test-password', role: 'admin' })
    const sisu = users.createUser({ username: 'sisu', password: 'test-password', role: 'admin' })
    users.createUser({ username: 'bob', password: 'test-password', role: 'admin' })
    const host = { username: 'alice', userCreatedAt: users.getUser('alice')!.createdAt, routeId: alphaId, mainSessionId: alphaSession, origin: alpha.origin, tokenEnv: 'TEST_NATIVE_ALPHA' }
    const ledger = await BotDispatchLedger.open(`${usersFile}.mais-bot.sqlite`)
    const hostRosterId = `mais_builtin:${sha256Hex(nativeWebOwner('alice', host.userCreatedAt))}`
    const seededGrant = ledger.saveGrant(hostRosterId, { serverId: 'node-a', sessionId: 'sess-1' }, 'Shared Bot', true)!
    ledger.close()
    const config = resolveHubConfig({ usersFile, port: 0, nativeWeb: {
      proxySecretEnv: 'TEST_NATIVE_PROXY', publicOrigin,
      accounts: [{ ...host, sharedAdmins: [{ username: 'sisu', userCreatedAt: sisu.createdAt }] }],
    } })
    hub = await startHubServer(config)
    const base = hub.url
    const login = async (username: string) => {
      const response = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'test-password' }) })
      return response.headers.get('set-cookie')!.split(';')[0]!
    }
    const entry = async (cookie: string) => (await fetch(`${base}/api/mais-bot/native-web`, { headers: { cookie } })).json()
    const aliceCookie = await login('alice')
    const sisuCookie = await login('sisu')
    const bobCookie = await login('bob')
    expect(await entry(sisuCookie)).toEqual({ url: alphaPath })
    expect(await (await fetch(`${base}/api/mais-bot/native-web/session?routeId=${alphaId}`, { headers: { cookie: sisuCookie } })).json()).toEqual({ sessionId: alphaSession })
    expect((await fetch(`${base}/_mais_internal/native-web`, { headers: { cookie: sisuCookie, 'x-mais-native-proxy': sentinel, 'x-mais-native-route': alphaId } })).status).toBe(204)
    expect(await entry(bobCookie)).toEqual({ url: null })

    // Shared admin shares the host Bot roster, session-access, and recent-bots while unlisted admin stays isolated.
    const joinedFor = async (cookie: string) => (await fetch(`${base}/api/mais-bot/sessions`, { headers: { cookie } })).json() as Promise<{ sessions: Array<{ shareId: string }> }>
    const accessFor = async (cookie: string) => (await fetch(`${base}/api/mais-bot/session-access?serverId=node-a&sessionId=sess-1`, { headers: { cookie } })).json() as Promise<{ shareId: string | null }>
    expect((await joinedFor(aliceCookie)).sessions.map(s => s.shareId)).toEqual([seededGrant.shareId])
    expect((await joinedFor(sisuCookie)).sessions.map(s => s.shareId)).toEqual([seededGrant.shareId])
    expect((await joinedFor(bobCookie)).sessions).toEqual([])
    expect((await accessFor(aliceCookie)).shareId).toBe(seededGrant.shareId)
    expect((await accessFor(sisuCookie)).shareId).toBe(seededGrant.shareId)
    expect((await accessFor(bobCookie)).shareId).toBeNull()

    const putRecent = await fetch(`${base}/api/mais-bot/recent-bots`, {
      method: 'PUT',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ serverId: 'node-a', sessionId: 'sess-1', openedAt: 1700000000000, title: 'Shared Bot' }),
    })
    expect(putRecent.status).toBe(200)
    const recentFor = async (cookie: string) => (await fetch(`${base}/api/mais-bot/recent-bots`, { headers: { cookie } })).json() as Promise<{ items: Array<{ sessionId: string }> }>
    expect((await recentFor(sisuCookie)).items.map(i => i.sessionId)).toEqual(['sess-1'])
    expect((await recentFor(bobCookie)).items).toEqual([])

    const revoke = await fetch(`${base}/api/mais-bot/session-access/revoke`, {
      method: 'POST',
      headers: { cookie: sisuCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ serverId: 'node-a', sessionId: 'sess-1' }),
    })
    expect(revoke.status).toBe(200)
    expect((await joinedFor(aliceCookie)).sessions).toEqual([])
    expect((await joinedFor(sisuCookie)).sessions).toEqual([])

    const other = { ...host, username: 'bob', userCreatedAt: users.getUser('bob')!.createdAt, routeId: betaId, mainSessionId: betaSession, origin: 'http://127.0.0.1:4099', tokenEnv: 'TEST_NATIVE_BETA', sharedAdmins: [{ username: 'sisu', userCreatedAt: sisu.createdAt }] }
    expect(() => createNativeWebAccess(resolveHubConfig({ nativeWeb: {
      proxySecretEnv: 'TEST_NATIVE_PROXY', publicOrigin, accounts: [{ ...host, sharedAdmins: [{ username: 'sisu', userCreatedAt: sisu.createdAt }] }, other],
    } }), { TEST_NATIVE_PROXY: sentinel, TEST_NATIVE_ALPHA: alphaToken, TEST_NATIVE_BETA: betaToken })).toThrow(/sharedAdmins/)
  } finally {
    await hub?.close()
    await close(alpha.server)
    await rm(directory, { recursive: true, force: true })
  }
})
