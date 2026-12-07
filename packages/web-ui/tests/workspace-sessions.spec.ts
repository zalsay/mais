import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const parent = {
  serverId: 'node', serverName: 'DSH', sessionId: 'parent', title: '项目',
  updatedAt: 1, running: false, blank: false,
}
const child = { ...parent, sessionId: 'child', origin: 'subagent', updatedAt: 2, running: true }
const childWithParent = { ...parent, sessionId: 'child-with-parent', parentSessionId: 'parent', title: '内部任务' }
const acp = { ...parent, serverId: 'acp-node', serverName: 'ACP', sessionId: 'acp', title: 'ACP 会话' }

let pinia: ReturnType<typeof createPinia>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  pinia = createPinia()
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/nodes') return Response.json({ nodes: [] })
    if (url === '/api/sessions') return Response.json({ items: [parent, child, childWithParent, acp], errors: [] })
    if (url === '/api/nodes/node/rpc') {
      const { method, payload } = JSON.parse(String(init?.body))
      if (method === 'session.history' && payload.sessionId !== 'parent') {
        return Response.json({ result: { ok: false, error: { message: 'subagent Sessions require their durable parent address' } } })
      }
      const value = method === 'session.history' ? { events: [], hasMore: false } : undefined
      return Response.json({ result: { ok: true, value } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
})

it('excludes subagents before grouping, searching and counting workspace sessions', async () => {
  const store = useHubStore(pinia)
  await store.refreshAll()

  expect(store.filteredSessionGroups.map(group => group.sessions.map(session => session.sessionId)))
    .toEqual([['parent'], ['acp']])
  expect(store.workspaceSessions.map(session => session.sessionId)).toEqual(['parent', 'acp'])
  expect(store.statusCounts).toMatchObject({ all: 2, running: 0 })
  expect(store.titleGroupStatusCounts).toMatchObject({ all: 2, running: 0 })
  expect(store.sessions.map(session => session.sessionId)).toEqual(['child', 'parent', 'child-with-parent', 'acp'])

  store.searchQuery = '内部任务'
  expect(store.filteredSessionGroups).toEqual([])
})

it('does not open known subagents or fetch their history from a direct entry', async () => {
  const store = useHubStore(pinia)
  await store.refreshAll()
  await store.openSession('node', 'parent')
  expect(store.activeSession).toMatchObject({ sessionId: 'parent', historyLoaded: true })
  expect(fetchMock).toHaveBeenCalledWith('/api/nodes/node/rpc', expect.objectContaining({
    body: JSON.stringify({ method: 'session.history', payload: { sessionId: 'parent', maxMessages: 50 } }),
  }))
  fetchMock.mockClear()

  await store.openSession('node', 'child')
  await store.openSession('node', 'child-with-parent')

  expect(fetchMock).not.toHaveBeenCalled()
  expect(store.activeSession?.sessionId).toBe('parent')
})
