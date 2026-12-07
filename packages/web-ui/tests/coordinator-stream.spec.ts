import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { foldRawEventsToTimeline, useHubStore } from '../src/stores/hubStore.js'

let pinia: ReturnType<typeof createPinia>
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals() })

function createStore() {
  pinia = createPinia()
  setActivePinia(pinia)
  return useHubStore()
}

it('keeps the coordinator in the left panel and consumes streaming worker and reply frames', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  const encoder = new TextEncoder()
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(encoder.encode('{"type":"worker","serverId":"worker","sessionId":"child-1","status":"running"}\n{"type":"tex'))
      stream.enqueue(encoder.encode('t","text":"第一段"}\n{"type":"text","text":" 第二段"}\n{"type":"worker","serverId":"worker","sessionId":"child-1","status":"finished"}\n{"type":"done"}\n'))
      stream.close()
    },
  }), { headers: { 'content-type': 'application/x-ndjson' } }))
  vi.stubGlobal('fetch', fetch)
  const store = createStore()
  await store.sendCoordinatorDispatch('continue')
  expect(fetch.mock.calls).toHaveLength(1)
  expect(fetch.mock.calls[0]?.[0]).toBe('/api/coordinator/turn')
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ text: 'continue', requestId: expect.stringMatching(/^[A-Za-z0-9_-]+$/) })
  expect(store.activeSession).toBeNull()
  expect(store.coordinatorMessages.map(msg => msg.text)).toEqual(['continue', '第一段 第二段'])
  expect(store.coordinatorDispatchedKeys.size).toBe(0)
  expect(store.coordinatorBusy).toBe(false)
})


it('shows a read-only task board and sends a cancellation request for the active turn after reload', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  const task = { taskId: 'task-1', title: 'Check build', details: '', status: 'in_progress', updatedAt: 1,
    runs: [{ runId: 'run-1', kind: 'delegate', serverId: 'worker', sessionId: 'original', status: 'completed' }] }
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/coordinator/tasks') return Response.json({ tasks: [task] })
    if (path === '/api/coordinator/state') return Response.json({ turns: [], activeRequestId: 'active' })
    if (path === '/api/coordinator/turn/active/cancel' && init?.method === 'POST') {
      return Response.json({ requestId: 'active', cancellationRequested: true }, { status: 202 })
    }
    throw new Error(`Unexpected path: ${path}`)
  })
  vi.stubGlobal('fetch', fetch)
  const store = createStore()
  await Promise.all([store.refreshCoordinatorTasks(), store.refreshCoordinatorRuns()])
  expect(store.coordinatorTasks).toEqual([task])
  expect(store.coordinatorActiveId).toBe('active')
  await store.cancelCoordinatorTurn()
  expect(store.coordinatorCancelNotice).toContain('已请求取消')
  expect(store.coordinatorActiveId).toBe('active')
  expect(store.coordinatorTasks[0]?.status).toBe('in_progress')
})

it('omits whitespace-only assistant messages when folding raw DSH timeline events', () => {
  const folded = foldRawEventsToTimeline([
    { event: { seq: 1, time: 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
    { event: { seq: 2, time: 1001, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '\n' }] } } } },
    { event: { seq: 3, time: 1002, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '\n' }, { type: 'reasoning', text: 'checking' }] } } } },
  ], false)
  expect(folded.messages.map(m => ({ role: m.role, text: m.text, reasoning: m.reasoning }))).toEqual([
    { role: 'user', text: 'hi', reasoning: undefined },
    { role: 'assistant', text: '', reasoning: 'checking' },
  ])
})
