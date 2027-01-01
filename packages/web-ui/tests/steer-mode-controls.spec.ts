import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const readSource = (rel: string) => readFile(resolve(process.cwd(), rel), 'utf8')

afterEach(() => vi.unstubAllGlobals())

describe('steer and text sending guards removed, steer badge is an icon', () => {
  it('renders an icon instead of the STEER text badge on steered user bubbles', async () => {
    const scv = await readSource('packages/web-ui/src/components/SessionChatView.vue')
    expect(scv).not.toContain('>STEER</span>')
    expect(scv).toMatch(/v-if="m\.isSteer"[\s\S]*?subdirectory_arrow_right/)

    const bvw = await readSource('packages/web-ui/src/components/BotWorkspaceView.vue')
    expect(bvw).toContain('v-if="m.isSteer"')
    expect(bvw).toContain('bt-steer-badge')
    expect(bvw).toContain('subdirectory_arrow_right')

    const lcp = await readSource('packages/web-ui/src/components/LeftCoordinatorPanel.vue')
    expect(lcp).toContain('v-if="msg.isSteer"')
  })

  it('removes running-state interceptions on steer buttons and steer send mode', async () => {
    const dock = await readSource('packages/web-ui/src/components/MaisQueueDock.vue')
    expect(dock).not.toContain('!running')
    expect(dock).not.toContain('仅在运行中可用')
    expect(dock).toContain('title="立即引导发送"')
    expect(dock).toMatch(/<textarea[\s\S]*?data-queue-edit-input[\s\S]*?@keydown\.enter\.exact\.prevent="saveEdit\(item\.id\)"/)

    const composer = await readSource('packages/web-ui/src/components/DshComposer.vue')
    expect(composer).not.toContain("props.running ? props.sendMode : 'queue'")
    expect(composer).not.toContain(': \'queue\'\n    submitWithMode')
    expect(composer).not.toContain('v-if="running"\n              type="button"\n              class="dsh-composer-chip')
    expect(composer).toContain('submitWithMode(props.sendMode)')

    const scv = await readSource('packages/web-ui/src/components/SessionChatView.vue')
    expect(scv).not.toContain('session.value.running ? (overrideMode ?? sendMode.value)')
    expect(scv).not.toContain("session.value.running ? sendMode.value")
    expect(scv).not.toContain("sendMode.value = 'queue'")
  })

  it('uses steer as the default send mode for main Bot composers', async () => {
    const bvw = await readSource('packages/web-ui/src/components/BotWorkspaceView.vue')
    expect(bvw).not.toContain('isCurrentRunning.value && (event.metaKey || event.ctrlKey)')
    expect(bvw).toContain("const effectiveMode = mode ?? (selectedBotKey.value === 'main' ? 'steer' : 'queue')")
    expect(bvw).toContain("? (event.metaKey || event.ctrlKey ? 'queue' : 'steer')")
    expect(bvw).toContain('输入消息，默认插话发送（⌘/Ctrl+Enter 排队发送）…')

    const lcp = await readSource('packages/web-ui/src/components/LeftCoordinatorPanel.vue')
    expect(lcp).not.toContain("store.sendNativeMainMessage(val, 'queue')")
    expect(lcp).toContain("store.sendNativeMainMessage(val, 'steer')")
  })

  it('marks native optimistic steer bubbles with isSteer and never drops concurrent text prompts', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const initialHistory = {
        messages: [] as unknown[],
        queue: [{ id: 'q-steer-icon', placement: 'queued', text: '引导气泡图标' }],
        running: true,
        hasMore: false,
      }
      let activeController: ReadableStreamDefaultController<Uint8Array> | undefined
      const emit = (frame: unknown) => activeController!.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'))
      const promptBodies: Array<{ text?: string; requestId?: string; mode?: string }> = []
      const deferredPrompts: Array<PromiseWithResolvers<Response>> = []
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        switch (new URL(url, 'https://mais.test').pathname) {
          case '/api/mais-bot/native-web': return Response.json({ url: '/mais-dsh/opaque-owner_1234/' })
          case '/api/mais-bot/chat': return Response.json(initialHistory)
          case '/api/mais-bot/chat/events': {
            const opened = new ReadableStream<Uint8Array>({
              start(controller) {
                activeController = controller
                init?.signal?.addEventListener('abort', () => {
                  try { controller.close() } catch { /* already closed */ }
                }, { once: true })
              },
            })
            return new Response(opened, { headers: { 'content-type': 'application/x-ndjson' } })
          }
          case '/api/mais-bot/chat/queue':
            return Response.json({ accepted: true }, { status: 202 })
          case '/api/mais-bot/chat/prompt': {
            promptBodies.push(JSON.parse(String(init?.body ?? '{}')))
            const deferred = Promise.withResolvers<Response>()
            deferredPrompts.push(deferred)
            return deferred.promise
          }
          default: throw new Error(`Unexpected request: ${url}`)
        }
      })
      vi.stubGlobal('fetch', fetchMock)
      const store = useHubStore(pinia)
      store.currentUser = { username: 'alice', displayName: 'alice', role: 'user', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' }
      await store.refreshMaisNativeWeb()
      emit({ type: 'snapshot', ...initialHistory })
      await vi.waitFor(() => expect(store.nativeChat.queue).toHaveLength(1))

      await store.nativeChat.updateQueueItem('q-steer-icon', { kind: 'steer' })
      const steerBubble = store.nativeChat.messages.find(m => m.id === 'optimistic-user-steer-q-steer-icon')
      expect(steerBubble?.isSteer).toBe(true)
      expect(store.mainChatMessages.find(m => m.id === 'optimistic-user-steer-q-steer-icon')?.isSteer).toBe(true)

      const first = store.nativeChat.submit('第一条文字', 'req-first', 'steer')
      const second = store.nativeChat.submit('第二条文字', 'req-second', 'steer')
      expect(deferredPrompts).toHaveLength(2)
      expect(promptBodies.map(b => ({ text: b.text, mode: b.mode }))).toEqual([
        { text: '第一条文字', mode: 'steer' },
        { text: '第二条文字', mode: 'steer' },
      ])
      expect(store.nativeChat.submitting).toBe(true)
      expect(store.nativeChat.canSubmit).toBe(true)

      deferredPrompts[0]!.resolve(Response.json({ accepted: true }, { status: 202 }))
      await first
      expect(store.nativeChat.submitting).toBe(true)
      expect(store.nativeChat.canSubmit).toBe(true)
      deferredPrompts[1]!.resolve(Response.json({ accepted: true }, { status: 202 }))
      await second
      expect(store.nativeChat.submitting).toBe(false)
      expect(store.nativeChat.canSubmit).toBe(true)
    } finally {
      disposePinia(pinia)
    }
  })
})
