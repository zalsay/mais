import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const nativePath = '/mais-dsh/opaque-owner_1234/'
const readSource = (rel: string) => readFile(resolve(process.cwd(), rel), 'utf8')

afterEach(() => vi.unstubAllGlobals())

describe('steer pending bubble instead of queue tag', () => {
  it('shows native main chat steering items as user bubbles with steerPending and never in queue', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const history = { messages: [{ id: 'ctx', seq: 1, role: 'assistant', text: '上下文', time: 1 }], running: true, hasMore: false }
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const emit = (frame: unknown) => stream.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'))
      let failNextPrompt = false
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        switch (new URL(url, 'https://mais.test').pathname) {
          case '/api/mais-bot/native-web': return Response.json({ url: nativePath })
          case '/api/mais-bot/chat': return Response.json(history)
          case '/api/mais-bot/chat/events':
            return new Response(new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller
                init?.signal?.addEventListener('abort', () => {
                  try { controller.close() } catch { /* closed */ }
                }, { once: true })
              },
            }), { headers: { 'content-type': 'application/x-ndjson' } })
          case '/api/mais-bot/chat/prompt':
            if (failNextPrompt) return Response.json({ message: '插队未被受理' }, { status: 409 })
            return Response.json({ accepted: true }, { status: 202 })
          default: throw new Error(`Unexpected request: ${url}`)
        }
      })
      vi.stubGlobal('fetch', fetchMock)
      const store = useHubStore(pinia)
      store.currentUser = { username: 'alice', displayName: 'alice', role: 'user', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' }
      await store.refreshMaisNativeWeb()
      emit({ type: 'snapshot', ...history })
      await vi.waitFor(() => expect(store.nativeChat.connected).toBe(true))

      await store.sendNativeMainMessage('运行中插话', 'steer')
      expect(store.nativeChat.queue).toEqual([])
      const bubble = store.nativeChat.messages.find(m => m.text === '运行中插话')
      expect(bubble).toMatchObject({ role: 'user', isSteer: true, steerPending: true })
      expect(store.mainChatMessages.find(m => m.text === '运行中插话')).toMatchObject({ isSteer: true, steerPending: true })

      emit({ type: 'queue', queue: [{ id: 'sq-1', rpcId: bubble?.requestId, placement: 'steering', text: '运行中插话' }] })
      expect(store.nativeChat.queue).toEqual([])
      expect(store.nativeChat.messages.filter(m => m.text === '运行中插话')).toHaveLength(1)

      emit({ type: 'message', message: { id: 'u-steer-1', seq: 2, role: 'user', text: '运行中插话', requestId: bubble?.requestId, time: 2 } })
      emit({ type: 'queue', queue: [] })
      await vi.waitFor(() => {
        const matches = store.mainChatMessages.filter(m => m.text === '运行中插话')
        expect(matches).toHaveLength(1)
        expect(matches[0]).toMatchObject({ id: 'u-steer-1' })
        expect(matches[0]?.steerPending).toBeFalsy()
      })

      // Steering item arriving from another client via queue event still renders as a bubble
      emit({ type: 'queue', queue: [{ id: 'sq-remote', placement: 'steering', text: '远端插队' }] })
      await vi.waitFor(() => {
        expect(store.nativeChat.queue).toEqual([])
        expect(store.nativeChat.messages.find(m => m.text === '远端插队')).toMatchObject({ role: 'user', isSteer: true, steerPending: true })
      })
      emit({ type: 'queue', queue: [] })
      await vi.waitFor(() => {
        expect(store.nativeChat.messages.some(m => m.text === '远端插队')).toBe(false)
      })

      failNextPrompt = true
      await store.sendNativeMainMessage('会失败的插队', 'steer')
      const failed = store.mainChatMessages.find(m => m.text === '会失败的插队')
      expect(failed?.steerError).toBeTruthy()
      expect(failed?.steerPending).toBeFalsy()
      expect(store.nativeChat.queue).toEqual([])
    } finally {
      disposePinia(pinia)
    }
  })

  it('shows hub session steering queue items and running steer prompts as pending bubbles', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
    let socket: (EventTarget & { close: () => void }) | undefined
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor() { super(); socket = this }
      close() {}
    })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/auth/status') return Response.json({ userAuthEnabled: false })
      if (path === '/api/mais-bot/native-web') return new Response(null, { status: 404 })
      if (path === '/api/nodes') {
        return Response.json({ nodes: [{ serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' }] })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{ serverId: 'n1', serverName: 'MacBook', sessionId: 's-1', updatedAt: 5000, running: true, blank: false }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
        if (body.method === 'session.history') return Response.json({ result: { ok: true, value: { hasMore: false, events: [] } } })
        if (body.method === 'session.models') return Response.json({ result: { ok: true, value: { current: { provider: 'p', model: 'm' }, routable: true, groups: [] } } })
        if (body.method === 'agentPreset.list') return Response.json({ result: { ok: true, value: { presets: [] } } })
        return Response.json({ result: { ok: true, value: {} } })
      }
      return Response.json({})
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.connectHub()
      await store.openSession('n1', 's-1')
      const sendWs = (frame: Record<string, unknown>) => {
        socket?.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ serverId: 'n1', channel: 'mux', rpcId: 'rpc-1', frame }),
        }))
      }

      sendWs({
        type: 'session/queue',
        sessionId: 's-1',
        items: [
          { id: 'q-keep', placement: 'queued', message: { content: [{ type: 'text', text: '普通排队' }] } },
          { id: 'q-steer', placement: 'steering', message: { content: [{ type: 'text', text: '队列插队' }] } },
        ],
      })
      expect(store.activeSession?.queue.map(q => q.id)).toEqual(['q-keep'])
      const qb = store.activeSession?.messages.find(m => m.id === 'optimistic-user-steer-q-steer')
      expect(qb).toMatchObject({ role: 'user', text: '队列插队', isSteer: true, steerPending: true })

      // Inbox projection with next-step user item also maps to bubble, not queue
      sendWs({
        type: 'session/projection',
        sessionId: 's-1',
        key: 'inbox',
        value: { 'next-turn': [{ id: 'q-keep', content: [{ type: 'text', text: '普通排队' }] }], 'next-step': [{ id: 'q-steer', content: [{ type: 'text', text: '队列插队' }], source: { kind: 'user' } }] },
      })
      expect(store.activeSession?.queue.map(q => q.id)).toEqual(['q-keep'])
      expect(store.activeSession?.messages.filter(m => m.text === '队列插队')).toHaveLength(1)

      sendWs({
        type: 'session/event',
        sessionId: 's-1',
        event: { seq: 1, time: 101, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '队列插队' }] } },
      })
      sendWs({ type: 'session/queue', sessionId: 's-1', items: [{ id: 'q-keep', placement: 'queued', message: { content: [{ type: 'text', text: '普通排队' }] } }] })
      const settled = store.activeSession?.messages.filter(m => m.text === '队列插队') ?? []
      expect(settled).toHaveLength(1)
      expect(settled[0]?.steerPending).toBeFalsy()
      expect(settled[0]?.id).not.toContain('optimistic-')

      // Composer steer while session is running creates bubble immediately before queue echo
      await store.sendPrompt('运行中直接插队', 'steer')
      const immediate = store.activeSession?.messages.filter(m => m.text === '运行中直接插队') ?? []
      expect(immediate).toHaveLength(1)
      expect(immediate[0]).toMatchObject({ isSteer: true, steerPending: true })

      sendWs({
        type: 'session/queue',
        sessionId: 's-1',
        items: [
          { id: 'q-keep', placement: 'queued', message: { content: [{ type: 'text', text: '普通排队' }] } },
          { id: 'q-live', placement: 'steering', message: { content: [{ type: 'text', text: '运行中直接插队' }] } },
        ],
      })
      expect(store.activeSession?.queue.map(q => q.id)).toEqual(['q-keep'])
      const afterEcho = store.activeSession?.messages.filter(m => m.text === '运行中直接插队') ?? []
      expect(afterEcho).toHaveLength(1)
      expect(afterEcho[0]?.id).toBe('optimistic-user-steer-q-live')
      expect(afterEcho[0]?.steerPending).toBe(true)

      sendWs({
        type: 'session/event',
        sessionId: 's-1',
        event: { seq: 2, time: 102, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '运行中直接插队' }] } },
      })
      sendWs({ type: 'session/queue', sessionId: 's-1', items: [{ id: 'q-keep', placement: 'queued', message: { content: [{ type: 'text', text: '普通排队' }] } }] })
      const settledLive = store.activeSession?.messages.filter(m => m.text === '运行中直接插队') ?? []
      expect(settledLive).toHaveLength(1)
      expect(settledLive[0]?.steerPending).toBeFalsy()
    } finally {
      disposePinia(pinia)
    }
  })

  it('renders left-side spinner on steerPending bubbles in bot, session, and coordinator views', async () => {
    const bvw = await readSource('packages/web-ui/src/components/BotWorkspaceView.vue')
    const scv = await readSource('packages/web-ui/src/components/SessionChatView.vue')
    const lcp = await readSource('packages/web-ui/src/components/LeftCoordinatorPanel.vue')

    expect(bvw.match(/v-if="m\.steerPending && !m\.steerError"/g)).toHaveLength(2)
    expect(bvw).toContain('aria-label="正在插队等待响应"')
    expect(bvw).toContain('bt-steer-loading')
    expect(bvw).toContain('progress_activity')
    expect(scv).toContain('v-if="m.steerPending && !m.steerError"')
    expect(scv).toContain('aria-label="正在插队等待响应"')
    expect(lcp).toContain('v-if="msg.steerPending && !msg.steerError"')
    expect(lcp).toContain('aria-label="正在插队等待响应"')
  })
})
