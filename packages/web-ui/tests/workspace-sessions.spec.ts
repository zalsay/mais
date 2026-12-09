import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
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
    if (url === '/api/nodes') return Response.json({ nodes: ['node', 'acp-node'].map(serverId => ({ serverId, displayName: serverId, status: 'online', transport: 'reverse' })) })
    if (url === '/api/sessions?serverId=node') return Response.json({ items: [parent, child, childWithParent], errors: [] })
    if (url === '/api/sessions?serverId=acp-node') return Response.json({ items: [acp], errors: [] })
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
  await store.refreshNodes()
  await store.loadServerSessions('node')

  await store.loadServerSessions('acp-node')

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
  await store.refreshNodes()
  await store.loadServerSessions('node')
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

it('merges running execution status into the header capsule pill with loading animation', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8')
  const headerStart = source.indexOf('<!-- Desktop Session context and actions -->')
  const scrollIdx = source.indexOf('ref="scrollContainerEl"')
  expect(headerStart).toBeGreaterThan(-1)
  expect(scrollIdx).toBeGreaterThan(headerStart)
  const headerSection = source.slice(headerStart, scrollIdx)
  expect(headerSection).toContain('thinking-glass')
  expect(headerSection).toContain('progress_activity')
  expect(headerSection).toContain('animate-spin')
  expect(headerSection).toContain('session.summaryText')
  expect(headerSection).not.toContain('实时执行状态')
  expect(headerSection).not.toContain('中断轮次')
})
