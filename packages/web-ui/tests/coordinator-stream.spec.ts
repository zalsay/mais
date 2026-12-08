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

it('loads the read-only task board and persisted dispatch records', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  const task = { taskId: 'task-1', title: 'Check build', details: '', status: 'in_progress', updatedAt: 1,
    runs: [{ runId: 'run-1', kind: 'delegate', serverId: 'worker', sessionId: 'original', status: 'completed' }] }
  const fetch = vi.fn(async (path: string) => {
    if (path === '/api/coordinator/tasks') return Response.json({ tasks: [task] })
    if (path === '/api/coordinator/state') return Response.json({ turns: [{ requestId: 'dispatch-1', status: 'completed' }], activeRequestId: null })
    throw new Error(`Unexpected path: ${path}`)
  })
  vi.stubGlobal('fetch', fetch)
  const store = createStore()
  await Promise.all([store.refreshCoordinatorTasks(), store.refreshCoordinatorRuns()])
  expect(store.coordinatorTasks).toEqual([task])
  expect(store.coordinatorState?.turns).toMatchObject([{ requestId: 'dispatch-1', status: 'completed' }])
  expect(fetch.mock.calls).toEqual([['/api/coordinator/tasks', expect.anything()], ['/api/coordinator/state', expect.anything()]])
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
