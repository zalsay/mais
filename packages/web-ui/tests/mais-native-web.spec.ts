import { readFile } from 'node:fs/promises'
import { createPinia, disposePinia } from 'pinia'
import { computed, effectScope } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchMaisNativeWeb, maisNativeWebEndpoint, parseMaisNativeWebPath } from '../src/api/maisNativeWeb.js'
import { useHubStore } from '../src/stores/hubStore.js'
import { useMaisNativeChat } from '../src/stores/maisNativeChat.js'

const nativePath = '/mais-dsh/opaque-owner_1234/'
const otherPath = '/mais-dsh/opaque-owner_5678/'
const createdAt = '2026-12-04T12:00:00.000Z'
const user = (username: string) => ({ username, displayName: username, role: 'user' as const, createdAt, updatedAt: createdAt })

afterEach(() => vi.unstubAllGlobals())

describe('Mais native Web access', () => {
  it('requires a literal same-origin opaque-account path without URL syntax or normalization', () => {
    expect(parseMaisNativeWebPath(nativePath)).toBe(nativePath)
    for (const value of [null, false, {}, `https://mais.test${nativePath}`, `//mais.test${nativePath}`, `${nativePath}?token=value`,
      `${nativePath}#session`, `${nativePath}\n`, `/unexpected/..${nativePath}`, '/mais-dsh/opaque%2fowner/',
      '/mais-dsh/aaaaaaaa/extra/', '/mais-dsh/short/', `/mais-dsh/${'x'.repeat(81)}/`]) {
      expect(parseMaisNativeWebPath(value)).toBeUndefined()
    }
  })

  it('sends only same-origin cookie credentials and never follows redirects', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/dsh-hub/'))
    const endpoint = maisNativeWebEndpoint('')!
    expect(endpoint.href).toBe('https://mais.test/dsh-hub/api/mais-bot/native-web')
    expect(maisNativeWebEndpoint('https://mais.test').href).toBe('https://mais.test/api/mais-bot/native-web')
    expect(maisNativeWebEndpoint('https://remote.test')).toBeUndefined()
    expect(maisNativeWebEndpoint('https://user:secret@mais.test')).toBeUndefined()
    const fetch = vi.fn(async () => Response.json({ url: nativePath }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await expect(fetchMaisNativeWeb(endpoint, signal)).resolves.toEqual({ kind: 'native', url: nativePath })
    expect(fetch).toHaveBeenCalledWith(endpoint, {
      signal, credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { accept: 'application/json' },
    })
  })

  it('falls back only on an explicit unprovisioned response or an older Hub', async () => {
    const endpoint = new URL('https://mais.test/api/mais-bot/native-web')
    const signal = new AbortController().signal
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const res of [Response.json({ url: null }), new Response(null, { status: 404 })]) {
      fetch.mockResolvedValueOnce(res)
      await expect(fetchMaisNativeWeb(endpoint, signal)).resolves.toEqual({ kind: 'legacy' })
    }
    for (const res of [new Response(null, { status: 503 }), new Response(null, { status: 401 }),
      Response.json({}), Response.json({ url: 'https://foreign.test/mais-dsh/foreign-owner/' })]) {
      fetch.mockResolvedValueOnce(res)
      await expect(fetchMaisNativeWeb(endpoint, signal)).resolves.toEqual({ kind: 'error' })
    }
  })

  it('discards a stale response after account switching even if fetch races with abort', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const firstResponse = Promise.withResolvers<Response>()
      const fetch = vi.fn<(endpoint: URL, init: RequestInit) => Promise<Response>>()
        .mockReturnValueOnce(firstResponse.promise).mockResolvedValueOnce(Response.json({ url: otherPath }))
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      store.currentUser = user('alice')
      const first = store.refreshMaisNativeWeb()
      expect(store.maisNativeWeb).toEqual({ kind: 'pending' })
      store.currentUser = user('bob')
      expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
      await store.refreshMaisNativeWeb()
      firstResponse.resolve(Response.json({ url: nativePath }))
      await first
      expect(store.maisNativeWeb).toEqual({ kind: 'native', url: otherPath })
      store.currentUser = null
      expect(store.maisNativeWeb).toEqual({ kind: 'pending' })
      await store.refreshMaisNativeWeb()
      expect(store.maisNativeWeb).toEqual({ kind: 'unavailable', reason: 'signin' })
    } finally { disposePinia(pinia) }
  })

  it('does not keep an old native path or enable fallback after a temporary network failure', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const fetch = vi.fn().mockResolvedValueOnce(Response.json({ url: nativePath })).mockRejectedValueOnce(new TypeError('network'))
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      store.currentUser = user('alice')
      await store.refreshMaisNativeWeb()
      expect(store.maisNativeWeb).toEqual({ kind: 'native', url: nativePath })
      await store.refreshMaisNativeWeb()
      expect(store.maisNativeWeb).toEqual({ kind: 'error' })
    } finally { disposePinia(pinia) }
  })

  it('sends to the native prompt endpoint and displays every durable reply from the same session', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const history = { messages: [{ id: 'original', seq: 1, role: 'assistant', text: '已有上下文', time: 1 }], running: false, hasMore: false }
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const events = new ReadableStream<Uint8Array>({ start: controller => { stream = controller } })
      const emit = (frame: unknown) => stream.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'))
      const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        switch (new URL(url, 'https://mais.test').pathname) {
          case '/api/mais-bot/native-web': return Response.json({ url: nativePath })
          case '/api/mais-bot/chat': return Response.json(history)
          case '/api/mais-bot/chat/events':
            init?.signal?.addEventListener('abort', () => stream.close(), { once: true })
            return new Response(events, { headers: { 'content-type': 'application/x-ndjson' } })
          case '/api/mais-bot/chat/prompt': return Response.json({ accepted: true }, { status: 202 })
          case '/api/mais-bot/chat/queue': return Response.json({ accepted: true }, { status: 202 })
          case '/api/mais-bot/chat/goal': return Response.json({
            accepted: true,
            goal: { id: 'goal-1', revision: 2, objective: '已更新目标', phase: 'paused', activation: 'disarmed' },
          })
          default: throw new Error(`Unexpected request: ${url}`)
        }
      })
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      store.currentUser = user('alice')
      await store.refreshMaisNativeWeb()
      emit({ type: 'snapshot', ...history })
      await vi.waitFor(() => expect(store.nativeChat.connected).toBe(true))
      await store.sendNativeMainMessage('hi')
      const prompt = fetch.mock.calls.find(([url]) => String(url).endsWith('/chat/prompt'))
      expect(prompt?.[1]?.method).toBe('POST')
      expect(JSON.parse(String(prompt?.[1]?.body))).toEqual({ text: 'hi', requestId: expect.any(String), mode: 'queue' })
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/api/coordinator/turn'))).toBe(false)
      emit({ type: 'state', running: true })
      await vi.waitFor(() => expect(store.nativeChat.running).toBe(true))
      const pendingSend = store.sendNativeMainMessage('排队第一条')
      await vi.waitFor(() => {
        expect(store.nativeChat.queue).toEqual([expect.objectContaining({ placement: 'queued', text: '排队第一条', pending: true })])
      })
      await pendingSend
      emit({ type: 'queue', queue: [{ id: 'q-1', placement: 'queued', text: '排队第一条' }] })
      await vi.waitFor(() => {
        expect(store.nativeChat.queue).toEqual([{ id: 'q-1', placement: 'queued', text: '排队第一条' }])
      })
      const steerPromise = store.nativeChat.updateQueueItem('q-1', { kind: 'steer' })
      expect(store.nativeChat.queue).toEqual([])
      expect(store.nativeChat.messages.at(-1)).toMatchObject({ role: 'user', text: '排队第一条' })
      expect(store.nativeChat.messages.at(-1)?.steerError).toBeUndefined()
      expect(store.mainChatMessages.some(message => message.text === '排队第一条' && message.role === 'user')).toBe(true)
      await steerPromise
      emit({ type: 'queue', queue: [{ id: 'q-1', placement: 'steering', text: '排队第一条' }] })
      expect(store.nativeChat.queue).toEqual([])
      const queueCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/chat/queue'))
      expect(queueCall?.[1]?.method).toBe('POST')
      expect(JSON.parse(String(queueCall?.[1]?.body))).toEqual({ itemId: 'q-1', action: { kind: 'steer' } })
      emit({ type: 'goal', goal: { id: 'goal-1', revision: 1, objective: '持续对齐排期', phase: 'active', activation: 'armed' } })
      await vi.waitFor(() => {
        expect(store.nativeChat.goal).toEqual({
          id: 'goal-1',
          revision: 1,
          objective: '持续对齐排期',
          phase: 'active',
          activation: 'armed',
        })
      })
      await store.nativeChat.updateGoal({ kind: 'pause' })
      expect(store.nativeChat.goal?.phase).toBe('paused')
      emit({ type: 'message', message: { id: 'user-q1', seq: 2, time: 2, role: 'user', text: '排队第一条', requestId: 'req-q1' } })
      emit({ type: 'message', message: { id: 'reply-1', seq: 3, time: 3, role: 'assistant', text: '收到' } })
      emit({ type: 'message', message: { id: 'reply-2', seq: 4, time: 4, role: 'assistant', text: '处理完成' } })
      emit({ type: 'queue', queue: [] })
      emit({ type: 'state', running: false })
      await vi.waitFor(() => {
        expect(store.mainChatMessages.map(message => message.text)).toEqual(['已有上下文', '排队第一条', '收到', '处理完成'])
        expect(store.nativeChat.running).toBe(false)
      })
    } finally { disposePinia(pinia) }
  })

  it('shows optimistic steer bubble immediately and adds an error marker only when the backend rejects steer', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const initialHistory = {
        messages: [{ id: 'ctx', seq: 1, role: 'assistant', text: '上下文', time: 1 }],
        queue: [{ id: 'q-9', placement: 'queued', text: '稍后插话' }],
        running: true,
        hasMore: false,
      }
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const openStream = () => {
        const body = new ReadableStream<Uint8Array>({ start: controller => { stream = controller } })
        return { body, controller: stream }
      }
      let activeController: ReadableStreamDefaultController<Uint8Array> | undefined
      const emit = (frame: unknown) => activeController!.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'))
      const steerResponse = Promise.withResolvers<Response>()
      let rejectSteer = true
      const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        switch (new URL(url, 'https://mais.test').pathname) {
          case '/api/mais-bot/native-web': return Response.json({ url: nativePath })
          case '/api/mais-bot/chat': return Response.json(initialHistory)
          case '/api/mais-bot/chat/events': {
            const opened = openStream()
            activeController = opened.controller
            init?.signal?.addEventListener('abort', () => {
              try { opened.controller.close() } catch { /* already closed */ }
            }, { once: true })
            return new Response(opened.body, { headers: { 'content-type': 'application/x-ndjson' } })
          }
          case '/api/mais-bot/chat/queue':
            return rejectSteer ? steerResponse.promise : Response.json({ accepted: true }, { status: 202 })
          default: throw new Error(`Unexpected request: ${url}`)
        }
      })
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      store.currentUser = user('alice')
      await store.refreshMaisNativeWeb()
      emit({ type: 'snapshot', ...initialHistory })
      await vi.waitFor(() => expect(store.nativeChat.connected).toBe(true))
      await vi.waitFor(() => expect(store.nativeChat.queue).toHaveLength(1))

      const firstAttempt = store.nativeChat.updateQueueItem('q-9', { kind: 'steer' })
      expect(store.nativeChat.queue).toEqual([])
      const optimistic = store.mainChatMessages.find(m => m.text === '稍后插话' && m.role === 'user')
      expect(optimistic).toBeDefined()
      expect(optimistic?.steerError).toBeUndefined()

      steerResponse.resolve(Response.json({ error: 'steer_unavailable' }, { status: 409 }))
      await firstAttempt
      const failed = store.mainChatMessages.find(m => m.id === optimistic!.id)
      expect(failed?.steerError).toContain('409')
      await vi.waitFor(() => {
        expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/chat/events')).length).toBeGreaterThanOrEqual(2)
      })
      emit({ type: 'snapshot', ...initialHistory })
      await vi.waitFor(() => {
        expect(store.nativeChat.connected).toBe(true)
        expect(store.nativeChat.queue).toEqual([expect.objectContaining({ id: 'q-9', text: '稍后插话' })])
      })

      rejectSteer = false
      await store.nativeChat.updateQueueItem('q-9', { kind: 'steer' })
      expect(store.nativeChat.queue).toEqual([])
      const bubbles = store.mainChatMessages.filter(m => m.text === '稍后插话' && m.role === 'user')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0]?.steerError).toBeUndefined()

      emit({ type: 'message', message: { id: 'u-q9', seq: 2, role: 'user', text: '稍后插话', time: 2, requestId: 'rpc-q9' } })
      await vi.waitFor(() => {
        expect(store.nativeChat.messages.some(m => m.id === bubbles[0]!.id)).toBe(false)
      })
      expect(store.mainChatMessages.filter(m => m.text === '稍后插话')).toHaveLength(1)
    } finally { disposePinia(pinia) }
  })

  it('shows idle user messages immediately in mainChatMessages, deduplicates on server echo, and rolls back on failure', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const history = { messages: [{ id: 'original', seq: 1, role: 'assistant', text: '已有上下文', time: 1 }], running: false, hasMore: false }
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const events = new ReadableStream<Uint8Array>({ start: controller => { stream = controller } })
      const emit = (frame: unknown) => stream.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'))
      let promptCalls = 0
      let resolveFirstPrompt!: (res: Response) => void
      const firstPromptPromise = new Promise<Response>((resolve) => { resolveFirstPrompt = resolve })
      let resolveSecondPrompt!: (res: Response) => void
      const secondPromptPromise = new Promise<Response>((resolve) => { resolveSecondPrompt = resolve })

      const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        switch (new URL(url, 'https://mais.test').pathname) {
          case '/api/mais-bot/native-web': return Response.json({ url: nativePath })
          case '/api/mais-bot/chat': return Response.json(history)
          case '/api/mais-bot/chat/events':
            init?.signal?.addEventListener('abort', () => stream.close(), { once: true })
            return new Response(events, { headers: { 'content-type': 'application/x-ndjson' } })
          case '/api/mais-bot/chat/prompt': {
            promptCalls += 1
            return promptCalls === 1 ? firstPromptPromise : secondPromptPromise
          }
          default: throw new Error(`Unexpected request: ${url}`)
        }
      })
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      store.currentUser = user('alice')
      await store.refreshMaisNativeWeb()
      emit({ type: 'snapshot', ...history })
      await vi.waitFor(() => expect(store.nativeChat.connected).toBe(true))

      const sendOk = store.sendNativeMainMessage('立即上屏')
      await vi.waitFor(() => {
        expect(store.mainChatMessages.map(message => [message.role, message.text])).toEqual([
          ['assistant', '已有上下文'],
          ['user', '立即上屏'],
        ])
      })
      const promptCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/chat/prompt'))
      const sentRequestId = JSON.parse(String(promptCall?.[1]?.body)).requestId as string
      resolveFirstPrompt(Response.json({ accepted: true }, { status: 202 }))
      await sendOk

      emit({ type: 'message', message: { id: 'srv-u-1', seq: 2, time: 2, role: 'user', text: '立即上屏', requestId: sentRequestId } })
      await vi.waitFor(() => {
        expect(store.mainChatMessages.map(message => [message.id, message.text])).toEqual([
          ['original', '已有上下文'],
          ['srv-u-1', '立即上屏'],
        ])
      })

      const sendFail = store.sendNativeMainMessage('发送失败消息')
      await vi.waitFor(() => {
        expect(store.mainChatMessages.map(message => message.text)).toEqual(['已有上下文', '立即上屏', '发送失败消息'])
      })
      resolveSecondPrompt(Response.json({ message: 'Server Error' }, { status: 500 }))
      await sendFail
      await vi.waitFor(() => {
        expect(store.mainChatMessages.map(message => message.text)).toEqual(['已有上下文', '立即上屏'])
      })
    } finally { disposePinia(pinia) }
  })

  it('hydrates and resolves Main Bot Ask-User questions and approval prompts via /chat/respond', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const pendingQuestion = {
        id: 'evt-q-live',
        eventId: 'evt-q-live',
        questions: [{
          id: 'next',
          header: '下一步',
          question: 'EP 进度这件事，你想怎么继续？',
          options: [{ label: '方案 A', description: '说明 A' }],
        }],
      }
      const history = { messages: [], running: true, hasMore: false, pendingQuestion }
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const events = new ReadableStream<Uint8Array>({ start: controller => { stream = controller } })
      const emit = (frame: unknown) => stream.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'))
      const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        switch (new URL(url, 'https://mais.test').pathname) {
          case '/api/mais-bot/native-web': return Response.json({ url: nativePath })
          case '/api/mais-bot/chat': return Response.json(history)
          case '/api/mais-bot/chat/events':
            init?.signal?.addEventListener('abort', () => stream.close(), { once: true })
            return new Response(events, { headers: { 'content-type': 'application/x-ndjson' } })
          case '/api/mais-bot/chat/respond': return Response.json({ accepted: true }, { status: 202 })
          default: throw new Error(`Unexpected request: ${url}`)
        }
      })
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      store.currentUser = user('alice')
      await store.refreshMaisNativeWeb()
      emit({ type: 'snapshot', ...history })
      await vi.waitFor(() => {
        expect(store.nativeChat.connected).toBe(true)
        expect(store.nativeChat.pendingQuestion).toEqual(pendingQuestion)
      })

      await store.nativeChat.respondQuestion([{ id: 'next', selected: ['方案 A'] }])
      const qRespond = fetch.mock.calls.find(([url]) => String(url).endsWith('/chat/respond'))
      expect(qRespond?.[1]?.method).toBe('POST')
      expect(JSON.parse(String(qRespond?.[1]?.body))).toEqual({
        kind: 'question',
        eventId: 'evt-q-live',
        answers: [{ id: 'next', selected: ['方案 A'] }],
      })
      expect(store.nativeChat.pendingQuestion).toBeUndefined()

      // Live approval requested + approved
      const approval = { id: 'evt-appr-live', eventId: 'evt-appr-live', toolName: 'bash', reason: 'Run checks' }
      emit({ type: 'approval/requested', approval })
      await vi.waitFor(() => expect(store.nativeChat.pendingApproval).toEqual(approval))
      await store.nativeChat.respondApproval('allowed-once')
      expect(store.nativeChat.pendingApproval).toBeUndefined()
    } finally { disposePinia(pinia) }
  })

  it('keeps the original composer and transcript without an iframe or DSH navigation in either surface', async () => {
    const component = (file: string) => readFile(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
    const [left, workspace, entry, cards, queueDock, goalBar] = await Promise.all([
      component('LeftCoordinatorPanel.vue'),
      component('BotWorkspaceView.vue'),
      component('MaisNativeChatEntry.vue'),
      component('MaisInteractionCards.vue'),
      component('MaisQueueDock.vue'),
      component('MaisGoalBar.vue'),
    ])
    expect(left).toContain('v-if="!mainChatAvailable"')
    expect(left).toContain('v-if="!mainChatAvailable && !selectedAgent"')
    expect(left).toContain('store.sendMaisBotSessionMessage')
    for (const source of [left, workspace]) {
      expect(source).toContain('store.sendNativeMainMessage')
      expect(source).toContain('store.mainChatMessages')
      expect(source).toContain('store.nativeChat.loadOlder()')
      expect(source).toContain('MaisInteractionCards')
      expect(source).toContain('MaisQueueDock')
      expect(source).toContain('MaisGoalBar')
      expect(source).toContain('store.nativeChat.pendingQuestion')
      expect(source).not.toContain('<iframe')
    }
    expect(queueDock).toContain('排队中')
    expect(queueDock).toContain('引导')
    expect(queueDock).toContain('更多排队操作')
    expect(queueDock).toContain('编辑排队消息')
    expect(queueDock).toContain('立即插队发送')
    expect(goalBar).toContain('进行中的目标')
    expect(goalBar).toContain('暂停目标')
    expect(goalBar).toContain('清除目标')
    expect(workspace).toContain('v-if="hasVisibleQueue"')
    expect(workspace).not.toContain('queue-mode-dock')
    expect(workspace).not.toContain('dsb-mode-chip')
    expect(cards).toContain('想向你确认')
    expect(cards).toContain('需要授权')
    expect(entry).not.toContain('target="_blank"')
    expect(entry).not.toContain('<iframe')
  })

  it('hydrates joined Bot goal and queue from session projections and projection downlink events', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const fetch = vi.fn(async (url: string | URL) => {
        const pathname = new URL(url, 'https://mais.test').pathname
        if (pathname === '/api/sessions') {
          return Response.json({
            items: [{
              serverId: 'node_macbook',
              serverName: 'MacBook',
              sessionId: 'sess-joined-1',
              updatedAt: 100,
              running: true,
              blank: false,
              title: '新媒体运营负责人',
              projections: {
                values: {
                  goal: {
                    goal: {
                      id: 'g-1',
                      revision: 3,
                      objective: '将织界 LoomOS 排期对齐',
                      phase: 'active',
                      maxGoalRounds: 10,
                    },
                    roundsStarted: 2,
                  },
                  inbox: {
                    'next-turn': [{ id: 'q-joined-1', content: [{ type: 'text', text: '排队消息 A' }] }],
                    'next-step': [],
                  },
                  modelSelection: {
                    next: { provider: 'rs', model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
                  },
                },
              },
            }],
            errors: [],
          })
        }
        if (pathname === '/api/nodes') return Response.json({ nodes: [{ serverId: 'node_macbook', displayName: 'MacBook', status: 'online', transport: 'reverse' }] })
        if (pathname === '/api/auth/status') return Response.json({ authenticated: true, user: user('sisu') })
        if (pathname === '/api/mais-bot/sessions') return Response.json({ items: [], available: true })
        return Response.json({ ok: true })
      })
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      store.currentUser = user('sisu')
      await store.refreshNodes()
      await store.loadServerSessions('node_macbook')
      const joined = store.sessions.find(s => s.sessionId === 'sess-joined-1')
      expect(joined?.goal).toEqual({
        id: 'g-1',
        revision: 3,
        objective: '将织界 LoomOS 排期对齐',
        phase: 'active',
        roundsStarted: 2,
        maxGoalRounds: 10,
      })
      expect(joined?.queue).toEqual([
        { id: 'q-joined-1', placement: 'queued', text: '排队消息 A' },
      ])
      expect(joined?.modelLabel).toBe('gpt-6.2-sol')
      expect(joined?.models?.current).toEqual({
        provider: 'rs',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'medium',
      })
    } finally { disposePinia(pinia) }
  })

  it('records thinkingAgent on @mention dispatch, syncs Agent reply, and persists @Bot history', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v) },
      removeItem: (k: string) => { storage.delete(k) },
    })
    const pinia = createPinia()
    try {
      let replied = false
      const fetch = vi.fn(async (url: string) => {
        const pathname = new URL(url, 'https://mais.test').pathname
        if (pathname === '/api/mais-bot/sessions/share-1/messages') {
          return Response.json({ accepted: true })
        }
        if (pathname === '/api/mais-bot/sessions/share-1') {
          if (!replied) {
            return Response.json({ shareId: 'share-1', label: '🔍 Explore｜Greeting', running: true, messages: [], hasMore: false })
          }
          return Response.json({
            shareId: 'share-1',
            label: '🔍 Explore｜Greeting',
            running: false,
            messages: [
              { seq: 1, role: 'user', text: '你好' },
              { seq: 2, role: 'assistant', text: '你好！我已经查看完毕。' },
            ],
            hasMore: false,
          })
        }
        return Response.json({ items: [], nodes: [], errors: [] })
      })
      vi.stubGlobal('fetch', fetch)
      const store = useHubStore(pinia)
      await store.sendMaisBotSessionMessage(
        { serverId: 'node_1', sessionId: 'sess-1', label: '🔍 Explore｜Greeting', shareId: 'share-1' },
        '你好',
        '🔍 Explore｜Greeting',
      )
      expect(store.coordinatorRemoteMessages.at(-1)).toMatchObject({
        role: 'assistant',
        badge: '🔍 Explore｜Greeting',
        text: '🔍 Explore｜Greeting 正在思考…',
        thinkingAgent: '🔍 Explore｜Greeting',
        mentionState: 'thinking',
        sessionTarget: { serverId: 'node_1', sessionId: 'sess-1' },
      })

      replied = true
      await store.syncPendingMentionMessages()
      expect(store.coordinatorRemoteMessages.at(-1)).toMatchObject({
        role: 'assistant',
        badge: '🔍 Explore｜Greeting',
        text: '你好！我已经查看完毕。',
        mentionState: 'done',
      })

      // Persisted locally across reload
      store.coordinatorRemoteMessages.splice(0)
      store.loadMentionHistory(true)
      expect(store.coordinatorRemoteMessages).toHaveLength(2)
      expect(store.coordinatorRemoteMessages.at(-1)?.text).toBe('你好！我已经查看完毕。')

      // Hydrates from server mention-history even when browser localStorage is cleared
      storage.clear()
      store.coordinatorRemoteMessages.splice(0)
      store.currentUser = user('alice')
      const serverFetch = vi.fn(async (url: string, init?: RequestInit) => {
        const pathname = new URL(url, 'https://mais.test').pathname
        if (pathname === '/api/mais-bot/mention-history' && (!init?.method || init.method === 'GET')) {
          return Response.json({
            items: [
              { id: 'srv-u-1', role: 'user', text: '跨设备记录', mentions: ['@🔍 Explore｜Greeting'], time: 2000 },
              { id: 'srv-a-1', role: 'assistant', text: '服务端已同步的回复', badge: '🔍 Explore｜Greeting', thinkingAgent: '🔍 Explore｜Greeting', mentionState: 'done', time: 2001 },
            ],
          })
        }
        return Response.json({ ok: true })
      })
      vi.stubGlobal('fetch', serverFetch)
      await store.refreshMentionHistoryFromServer()
      expect(store.coordinatorRemoteMessages.map(m => m.text)).toEqual(['跨设备记录', '服务端已同步的回复'])

      const left = await readFile('packages/web-ui/src/components/LeftCoordinatorPanel.vue', 'utf8')
      const botView = await readFile('packages/web-ui/src/components/BotWorkspaceView.vue', 'utf8')
      expect(left).toContain("msg.thinkingAgent || 'Mais Bot'")
      expect(left).toContain('`${msg.thinkingAgent} 正在思考…`')
      expect(left).toContain('botTextColorStyle')
      expect(botView).toContain('m.thinkingAgent || m.badge')
      expect(botView).toContain('store.nodeAppearance(m.sessionTarget.serverId).botColor')
      expect(botView).toContain('botTextColorStyle')
    } finally { disposePinia(pinia) }
  })

  it('ignores the legacy pre-native mention cache so old @Bot records do not leak into the main chat', () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const storage = new Map<string, string>()
    storage.set('dsh_mais_remote_msgs:same-origin:anon', JSON.stringify([
      { id: 'coord-u-old', role: 'user', text: '测试5', time: 1 },
      { id: 'coord-a-old', role: 'assistant', text: '测试 5 收到', time: 2 },
    ]))
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v) },
      removeItem: (k: string) => { storage.delete(k) },
    })
    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      store.loadMentionHistory(true)
      expect(store.coordinatorRemoteMessages).toEqual([])
      expect(storage.has('dsh_mais_remote_msgs:same-origin:anon')).toBe(false)
    } finally { disposePinia(pinia) }
  })

  it('replaces old main Bot history when a reconnect opens a different session', async () => {
    let sessionId = 'old-session'
    const page = () => ({
      sessionId, running: false, hasMore: sessionId === 'old-session',
      messages: [{ id: 'native-3', seq: 3, time: 1, role: 'assistant', text: sessionId }],
    })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!url.endsWith('/events')) return Response.json(page())
      const body = new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'snapshot', ...page() })}\n`))
      } })
      return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
    }))
    const scope = effectScope()
    try {
      const chat = scope.run(() => useMaisNativeChat(computed(() => 'https://mais.test/api/mais-bot/chat')))!
      await vi.waitFor(() => expect(chat.connected.value).toBe(true))
      expect(chat.messages.value.map(message => message.text)).toEqual(['old-session'])
      sessionId = 'new-session'
      chat.retryConnection()
      await vi.waitFor(() => expect(chat.connected.value).toBe(true))
      expect(chat.messages.value.map(message => message.text)).toEqual(['new-session'])
      expect(chat.hasMore.value).toBe(false)
    } finally { scope.stop() }
  })

  it('loads and updates native main Bot session-model details via useMaisNativeChat', async () => {
    const initialDetails = {
      default: { provider: 'sub', model: 'deepseek-v4.1-flash', reasoningEffort: 'medium' },
      current: { provider: 'sub', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      models: [
        {
          provider: 'sub',
          model: 'deepseek-v4.1-flash',
          label: 'Sub / DeepSeek Flash',
          reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] },
        },
        {
          provider: 'sub',
          model: 'gpt-6.2-sol',
          label: 'Sub / GPT 6.2 Sol',
          reasoning: { defaultEffort: 'high', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
        },
      ],
    }
    const updatedDetails = {
      ...initialDetails,
      current: { provider: 'sub', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
    }
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/chat/default-model')) return Response.json(initialDetails)
      if (target.endsWith('/chat/session-model') && init?.method === 'PUT') return Response.json(updatedDetails)
      if (target.endsWith('/chat')) return Response.json({ messages: [], running: false, hasMore: false })
      if (target.endsWith('/chat/events')) {
        return new Response(null, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
      }
      throw new Error(`Unexpected fetch: ${target}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const scope = effectScope()
    try {
      const chat = scope.run(() => useMaisNativeChat(computed(() => `https://mais.test${nativePath}chat`), () => true))!
      await chat.loadModels()
      expect(chat.modelDetails.value).toEqual(initialDetails)

      await chat.updateModel('session-model', { provider: 'sub', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' })
      expect(chat.modelDetails.value).toEqual(updatedDetails)
      const putCall = fetchMock.mock.calls.find(([u, init]) => String(u).endsWith('/chat/session-model') && init?.method === 'PUT')
      expect(putCall).toBeDefined()
      expect(JSON.parse(String(putCall![1]?.body))).toEqual({
        provider: 'sub',
        model: 'deepseek-v4.1-flash',
        reasoningEffort: 'low',
      })
    } finally {
      scope.stop()
    }
  })
})
