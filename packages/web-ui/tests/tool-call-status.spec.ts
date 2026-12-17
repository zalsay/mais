import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

let pinia: ReturnType<typeof createPinia>
let stream: EventTarget
const event = (seq: number, type: string, data: Record<string, unknown> = {}) => ({ seq, time: seq, type, data })
const call = (seq: number, callId: string) => event(seq, 'tool/call', { callId, name: 'grep', arguments: '{}' })
const result = (seq: number, callId: string, isError = false) => event(seq, 'tool/result', {
  message: { source: { kind: 'tool', callId }, content: [{ type: 'tool-result', toolCallId: callId, isError, content: [{ type: 'text', text: 'grep output' }] }] },
})

async function setup(events: ReturnType<typeof event>[] = []) {
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
  vi.stubGlobal('WebSocket', class extends EventTarget {
    constructor() { super(); stream = this }
    close() {}
  })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/status') return Response.json({ userAuthEnabled: false })
    if (url === '/api/nodes') return Response.json({ nodes: [{ serverId: 'node', displayName: 'DSH', status: 'online', transport: 'reverse' }] })
    if (url === '/api/sessions?serverId=node') return Response.json({ items: [{ serverId: 'node', serverName: 'DSH', sessionId: 'session', updatedAt: 0, running: false, blank: false }], errors: [] })
    const method = JSON.parse(String(init?.body)).method
    const value = method === 'session.history' ? { events: events.map(event => ({ event })), hasMore: false } : null
    return Response.json({ result: { ok: true, value } })
  })
  pinia = createPinia()
  setActivePinia(pinia)
  const store = useHubStore()
  await store.connectHub()
  await store.openSession('node', 'session')
  return store
}

afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals() })

function emit(ev: ReturnType<typeof event>) {
  stream.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ serverId: 'node', channel: 'mux', frame: { type: 'session/event', sessionId: 'session', event: ev } }) }))
}

it('replays current DSH tool results as completed or failed and does not mark missing results successful', async () => {
  const store = await setup([call(1, 'success'), call(2, 'failure'), call(3, 'missing'), result(4, 'success'), result(5, 'failure', true), event(6, 'turn/end')])
  expect(store.activeSession?.messages[0]?.toolCalls).toMatchObject([
    { callId: 'success', status: 'completed', output: 'grep output' },
    { callId: 'failure', status: 'failed', output: 'grep output' },
    { callId: 'missing', status: 'unconfirmed' },
  ])
})

it('updates an already streamed call in place without affecting another running call', async () => {
  const store = await setup()
  emit(event(1, 'turn/start'))
  emit(call(2, 'first'))
  emit(call(3, 'second'))
  emit(result(4, 'first'))
  expect(store.activeSession?.messages).toHaveLength(1)
  expect(store.activeSession?.messages[0]?.toolCalls).toMatchObject([
    { callId: 'first', status: 'completed' }, { callId: 'second', status: 'running' },
  ])
  emit(event(5, 'turn/end'))
  expect(store.activeSession?.messages[0]?.toolCalls?.[1]?.status).toBe('unconfirmed')
})

it('starts a separate assistant message in round 2 and keeps round 1 finalized', async () => {
  const store = await setup()
  emit(event(1, 'turn/start'))
  emit(call(2, 'r1-call'))
  emit(event(3, 'turn/end'))
  expect(store.activeSession?.messages[0]).toMatchObject({
    isStreaming: false,
    turnEnded: true,
    toolCalls: [{ callId: 'r1-call', status: 'unconfirmed' }],
  })

  emit(event(4, 'turn/start'))
  emit(event(5, 'assistant/chunk', { chunk: { type: 'reasoning-delta', text: 'round 2 thought' } }))
  expect(store.activeSession?.messages).toHaveLength(2)
  expect(store.activeSession?.messages[0]?.toolCalls?.[0]?.status).toBe('unconfirmed')
  expect(store.activeSession?.messages[1]).toMatchObject({
    role: 'assistant',
    reasoning: 'round 2 thought',
    isStreaming: true,
  })
})
