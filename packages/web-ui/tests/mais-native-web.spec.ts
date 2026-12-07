import { readFile } from 'node:fs/promises'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchMaisNativeWeb, maisNativeWebEndpoint, parseMaisNativeWebPath } from '../src/api/maisNativeWeb.js'
import { useHubStore } from '../src/stores/hubStore.js'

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
      expect(JSON.parse(String(prompt?.[1]?.body))).toEqual({ text: 'hi', requestId: expect.any(String) })
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/api/coordinator/turn'))).toBe(false)
      emit({ type: 'state', running: true })
      emit({ type: 'message', message: { id: 'reply-1', seq: 2, time: 2, role: 'assistant', text: '收到' } })
      emit({ type: 'message', message: { id: 'reply-2', seq: 3, time: 3, role: 'assistant', text: '处理完成' } })
      emit({ type: 'state', running: false })
      await vi.waitFor(() => {
        expect(store.mainChatMessages.map(message => message.text)).toEqual(['已有上下文', '收到', '处理完成'])
        expect(store.nativeChat.running).toBe(false)
      })
    } finally { disposePinia(pinia) }
  })

  it('keeps the original composer and transcript without an iframe or DSH navigation in either surface', async () => {
    const component = (file: string) => readFile(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
    const [left, workspace, entry] = await Promise.all([
      component('LeftCoordinatorPanel.vue'), component('BotWorkspaceView.vue'), component('MaisNativeChatEntry.vue'),
    ])
    expect(left).toContain('v-else-if="!mainChatAvailable"')
    expect(left).toContain('v-if="!mainChatAvailable && !selectedAgent"')
    expect(left).toContain("view === 'tasks'")
    expect(left).toContain('store.sendMaisBotSessionMessage')
    for (const source of [left, workspace]) {
      expect(source).toContain('store.sendNativeMainMessage')
      expect(source).toContain('store.mainChatMessages')
      expect(source).toContain('store.nativeChat.loadOlder()')
      expect(source).not.toContain('<iframe')
    }
    expect(entry).not.toContain('target="_blank"')
    expect(entry).not.toContain('<iframe')
  })
})
