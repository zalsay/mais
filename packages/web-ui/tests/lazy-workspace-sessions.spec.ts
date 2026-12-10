import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const nodes = ['a', 'b', 'offline'].map(serverId => ({
  serverId, displayName: serverId, transport: 'reverse', status: serverId === 'offline' ? 'offline' : 'online',
}))
const summary = (serverId: string) => ({
  serverId, serverName: serverId, sessionId: `session-${serverId}`, updatedAt: 1, running: false, blank: false,
})
let pinia: ReturnType<typeof createPinia>
let sessionResponse: (serverId: string) => Response | Promise<Response>
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === '/api/auth/status') return Response.json({ userAuthEnabled: false })
  if (url === '/api/nodes') return Response.json({ nodes })
  if (url === '/api/sessions') return Response.json({ items: [summary('a'), summary('b')], errors: [] })
  if (url.startsWith('/api/sessions?serverId=')) return sessionResponse(new URL(url, 'https://hub.test').searchParams.get('serverId')!)
  if (url === '/api/nodes/b/rpc') {
    const { method } = JSON.parse(String(init?.body))
    return Response.json({ result: { ok: true, value: method === 'session.history' ? { events: [], hasMore: false } : null } })
  }
  throw new Error(`Unexpected request: ${url}`)
})

beforeEach(() => {
  pinia = createPinia()
  fetchMock.mockClear()
  sessionResponse = serverId => Response.json({ items: [summary(serverId)], errors: [] })
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  vi.stubGlobal('location', new URL('https://hub.test/'))
  vi.stubGlobal('WebSocket', class extends EventTarget { close() {} })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
})

const sessionRequests = () => fetchMock.mock.calls.map(([url]) => url).filter(url => url.startsWith('/api/sessions'))

it('connects and refreshes server management without loading any session lists', async () => {
  const store = useHubStore(pinia)
  await store.connectHub()
  expect(store.nodes.map(node => node.serverId)).toEqual(['a', 'b', 'offline'])
  expect(sessionRequests()).toEqual([])
  expect(store.sessions).toEqual([])
  await store.refreshNodes()
  expect(sessionRequests()).toEqual([])
})

it('loads only expanded nodes independently, coalesces pending requests, and reuses the loaded result', async () => {
  const store = useHubStore(pinia)
  await store.connectHub()
  const slow = Promise.withResolvers<Response>()
  sessionResponse = serverId => serverId === 'a' ? slow.promise : Response.json({ items: [summary(serverId)], errors: [] })
  const a = store.loadServerSessions('a')
  expect(store.serverSessionLoads.get('a')?.status).toBe('loading')
  const duplicate = store.loadServerSessions('a')
  await store.loadServerSessions('b')
  await store.loadServerSessions('offline')
  expect(store.sessions.map(s => s.serverId)).toEqual(['b'])
  expect(store.serverSessionLoads.get('b')?.status).toBe('loaded')
  expect(store.serverSessionLoads.get('a')?.status).toBe('loading')
  slow.resolve(Response.json({ items: [summary('a')], errors: [] }))
  await Promise.all([a, duplicate])
  await store.loadServerSessions('a')
  expect(sessionRequests()).toEqual(['/api/sessions?serverId=a', '/api/sessions?serverId=b'])
})

it('distinguishes a node error from a loaded empty result and permits an explicit retry', async () => {
  const store = useHubStore(pinia)
  await store.connectHub()
  sessionResponse = serverId => Response.json({ items: [], errors: [{ serverId, message: 'node busy' }] })
  await store.loadServerSessions('a')
  expect(store.serverSessionLoads.get('a')).toEqual({ status: 'error', message: 'node busy' })
  sessionResponse = () => Response.json({ items: [], errors: [] })
  await store.loadServerSessions('a')
  expect(store.serverSessionLoads.get('a')?.status).toBe('loaded')
  expect(store.sessions).toEqual([])
})

it('can open a known session directly before its server group has been expanded', async () => {
  const store = useHubStore(pinia)
  await store.connectHub()
  await store.openSession('b', 'session-b')
  expect(store.activeSession).toMatchObject({ serverId: 'b', sessionId: 'session-b', historyLoaded: true })
  expect(sessionRequests()).toEqual(['/api/sessions?serverId=b'])
})
