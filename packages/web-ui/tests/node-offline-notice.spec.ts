import type { HubNodeInfo } from '@dsh-hub/protocol'
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const active = { serverId: 'node-a', displayName: 'Agent A', transport: 'reverse', status: 'online' } as const
const other = { ...active, serverId: 'node-b' }
let initialNodes: HubNodeInfo[]
let joinedSessions: Array<Record<string, unknown>>
let rpcFailure: { status: number; code: string } | undefined
let nodesUnauthorized: boolean
let nodesFailureStatus: number | undefined
let userAuthEnabled: boolean
let hasSessionUser: boolean
let socketCount: number
let tokenStorage: Map<string, string>
let replaceHome: ReturnType<typeof vi.fn>
let socket: MockWebSocket
let pinia: Pinia

class MockWebSocket extends EventTarget {
  constructor(_url: string) {
    super()
    socket = this
    socketCount++
  }

  emitOpen(): void {
    this.dispatchEvent(new Event('open'))
  }

  close(): void {
    this.dispatchEvent(new Event('close'))
  }

  emitNodeStatus(node: HubNodeInfo): void {
    this.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ serverId: node.serverId, channel: 'hub', frame: { type: 'hub/node-status', node } }),
    }))
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  pinia = createPinia()
  setActivePinia(pinia)
  initialNodes = [active, other]
  joinedSessions = []
  rpcFailure = undefined
  nodesUnauthorized = false
  nodesFailureStatus = undefined
  userAuthEnabled = false
  hasSessionUser = false
  socketCount = 0
  tokenStorage = new Map()
  replaceHome = vi.fn()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => tokenStorage.get(key) ?? null,
    setItem: (key: string, value: string) => tokenStorage.set(key, value),
    removeItem: (key: string) => tokenStorage.delete(key),
  })
  vi.stubGlobal('location', { protocol: 'https:', host: 'hub.example.test', pathname: '/dsh-hub/', replace: replaceHome })
  vi.stubGlobal('WebSocket', MockWebSocket)
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'https://ui.example.test').pathname.replace(/^\/dsh-hub(?=\/)/, '')
    if (path === '/api/auth/status') {
      const user = hasSessionUser ? { username: 'tester', displayName: 'Tester', role: 'user' } : null
      return Response.json({ userAuthEnabled, hasUsers: userAuthEnabled, user })
    }
    if (path === '/api/auth/login') return Response.json({ error: 'invalid_credentials' }, { status: 401 })
    if (path === '/api/nodes') {
      if (nodesFailureStatus !== undefined) return Response.json({ error: 'not_found' }, { status: nodesFailureStatus })
      if (nodesUnauthorized) return Response.json({ error: 'unauthorized' }, { status: 401 })
      return Response.json({ nodes: initialNodes })
    }
    if (path === '/api/sessions') return Response.json({ items: [{
      serverId: active.serverId, serverName: active.displayName, sessionId: 'session-a', updatedAt: 1, running: false, blank: false,
    }], errors: [] })
    if (path === '/api/mais-bot/sessions') return Response.json({ botId: 'mais-bot', sessions: joinedSessions })
    if (path === '/api/nodes/node-a/rpc') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
      if (rpcFailure) return Response.json({ error: rpcFailure.code, status: 'offline' }, { status: rpcFailure.status })
      if (body.method === 'session.history') return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
      if (body.method === 'session.models') return Response.json({ result: { ok: true, value: { current: { provider: 'test', model: 'test-model' }, routable: true, groups: [] } } })
      if (body.method === 'agentPreset.list') return Response.json({ result: { ok: true, value: { presets: [] } } })
      return Response.json({ result: { ok: true, value: {} } })
    }
    throw new Error(`Unexpected test request: ${path}`)
  })
})

afterEach(() => {
  disposePinia(pinia)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('current agent offline notice', () => {
  it('shows on active node disconnect, dismisses automatically, and shows again after recovery', async () => {
    const store = useHubStore()
    await store.connectHub()
    await store.openSession(active.serverId, 'session-a')
    socket.emitNodeStatus({ ...other, status: 'offline' })
    expect(store.showOfflineNotice).toBeFalsy()
    socket.emitNodeStatus({ ...active, status: 'offline' })
    expect(store.showOfflineNotice).toBe(true)
    vi.advanceTimersByTime(2000)
    socket.emitNodeStatus({ ...active, status: 'offline' })
    vi.advanceTimersByTime(2000)
    expect(store.showOfflineNotice).toBe(false)
    socket.emitNodeStatus(active)
    socket.emitNodeStatus({ ...active, status: 'offline' })
    expect(store.showOfflineNotice).toBe(true)
  })

  it('does not toast the initial offline snapshot', async () => {
    const store = useHubStore()
    const offline = { ...active, status: 'offline' } as const
    initialNodes = [offline]
    await store.connectHub()
    socket.emitNodeStatus(offline)
    await store.openSession(active.serverId, 'session-a')
    expect(store.showOfflineNotice).toBeFalsy()
  })

  it('recognizes only node_offline RPC failures and deduplicates them against status events', async () => {
    const store = useHubStore()
    await store.connectHub()
    await store.openSession(active.serverId, 'session-a')
    rpcFailure = { status: 503, code: 'service_unavailable' }
    await expect(store.sendPrompt('test')).rejects.toMatchObject(rpcFailure)
    expect(store.showOfflineNotice).toBeFalsy()
    expect(replaceHome).not.toHaveBeenCalled()
    rpcFailure = { status: 503, code: 'node_offline' }
    await expect(store.sendPrompt('test')).rejects.toMatchObject(rpcFailure)
    expect(store.showOfflineNotice).toBe(true)
    vi.advanceTimersByTime(2000)
    socket.emitNodeStatus({ ...active, status: 'connecting' })
    socket.emitNodeStatus({ ...active, status: 'offline' })
    await expect(store.sendPrompt('test')).rejects.toMatchObject(rpcFailure)
    vi.advanceTimersByTime(2000)
    expect(store.showOfflineNotice).toBe(false)
    expect(replaceHome).not.toHaveBeenCalled()
  })

  it('opens and queues a message to an offline outbox-capable joined bot without fetching history', async () => {
    initialNodes = [{ ...active, status: 'offline', acceptsOfflinePrompts: true }]
    joinedSessions = [{
      shareId: 'offline-bot',
      serverId: active.serverId,
      sessionId: 'session-a',
      label: 'Muse',
      online: false,
      canSend: true,
      acceptsOfflinePrompts: true,
      source: 'web',
    }]
    const rpcMethods: string[] = []
    const baseFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith(`/api/nodes/${active.serverId}/rpc`)) {
        rpcMethods.push(JSON.parse(String(init?.body ?? '{}')).method)
      }
      return baseFetch(url, init)
    })

    const store = useHubStore()
    await store.connectHub()
    await store.refreshMaisBotSessions()
    await store.openSession(active.serverId, 'session-a')
    expect(store.activeSession?.historyError).toBeUndefined()

    await store.sendPrompt('queued while offline')
    expect(rpcMethods).toEqual(['session.prompt'])
    expect(store.activeSession?.messages.some(message => message.role === 'user' && message.text === 'queued while offline')).toBe(true)
  })
})


describe('return to the app home', () => {
  it('stops reconnecting after an established Hub connection drops and uses the UI path, not the Hub URL', async () => {
    const store = useHubStore()
    await store.connectHub({ baseUrl: 'https://hub.example.test', token: 'test-token' })
    await store.openSession(active.serverId, 'session-a')
    socket.emitOpen()
    socket.close()
    expect(store.activeSession).toBeNull()
    expect(store.hubConnected).toBe(false)
    expect(store.homeRedirectNotice).toBe('连接已断开，正在返回首页…')
    expect(store.webToken).toBe('test-token')
    expect(replaceHome).not.toHaveBeenCalled()
    vi.advanceTimersByTime(3000)
    expect(replaceHome).toHaveBeenCalledExactlyOnceWith('/dsh-hub/')
    expect(socketCount).toBe(1)
  })

  it('keeps the initial WebSocket retry and does not redirect when reconnecting manually', async () => {
    const store = useHubStore()
    await store.connectHub()
    socket.close()
    vi.advanceTimersByTime(2000)
    expect(socketCount).toBe(2)
    socket.emitOpen()
    await store.connectHub()
    vi.advanceTimersByTime(3000)
    expect(socketCount).toBe(3)
    expect(replaceHome).not.toHaveBeenCalled()
  })

  it('clears an expired token once when protected requests return 401', async () => {
    const store = useHubStore()
    await store.connectHub({ token: 'stale-token' })
    await store.openSession(active.serverId, 'session-a')
    socket.emitOpen()
    rpcFailure = { status: 401, code: 'unauthorized' }
    const results = await Promise.allSettled([store.sendPrompt('one'), store.sendPrompt('two')])
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(store.webToken).toBe('')
    expect(tokenStorage.has('dsh_hub_token')).toBe(false)
    expect(store.activeSession).toBeNull()
    expect(store.authRequiresLogin).toBe(true)
    expect(store.homeRedirectNotice).toBe('登录状态已失效，正在返回首页…')
    vi.advanceTimersByTime(3000)
    expect(replaceHome).toHaveBeenCalledExactlyOnceWith('/dsh-hub/')
    expect(socketCount).toBe(1)
  })

  it('redirects after a cookie-authenticated session expires', async () => {
    userAuthEnabled = true
    hasSessionUser = true
    const store = useHubStore()
    await store.connectHub()
    await store.openSession(active.serverId, 'session-a')
    rpcFailure = { status: 401, code: 'unauthorized' }
    await expect(store.sendPrompt('test')).rejects.toMatchObject(rpcFailure)
    expect(store.currentUser).toBeNull()
    vi.advanceTimersByTime(3000)
    expect(replaceHome).toHaveBeenCalledExactlyOnceWith('/dsh-hub/')
  })

  it('clears a rejected saved token on startup even when auth status itself returns 200', async () => {
    userAuthEnabled = true
    nodesUnauthorized = true
    tokenStorage.set('dsh_hub_token', 'stale-token')
    const store = useHubStore()
    await store.connectHub()
    expect(store.authRequiresLogin).toBe(true)
    expect(tokenStorage.has('dsh_hub_token')).toBe(false)
    vi.advanceTimersByTime(3000)
    expect(replaceHome).toHaveBeenCalledExactlyOnceWith('/dsh-hub/')
  })

  it('clears an expired saved token and redirects to login when the protected request fails without 401', async () => {
    userAuthEnabled = true
    nodesFailureStatus = 404
    tokenStorage.set('dsh_hub_token', 'stale-token')
    const store = useHubStore()
    await store.connectHub()
    expect(store.authRequiresLogin).toBe(true)
    expect(store.webToken).toBe('')
    expect(tokenStorage.has('dsh_hub_token')).toBe(false)
    vi.advanceTimersByTime(3000)
    expect(replaceHome).toHaveBeenCalledExactlyOnceWith('/dsh-hub/')
  })

  it('does not discard an accepted access token just because it has no user profile', async () => {
    userAuthEnabled = true
    const store = useHubStore()
    await store.connectHub({ token: 'valid-access-token' })
    expect(store.authRequiresLogin).toBe(false)
    expect(store.webToken).toBe('valid-access-token')
    vi.advanceTimersByTime(3000)
    expect(replaceHome).not.toHaveBeenCalled()
  })

  it('shows login without redirecting an anonymous startup or a failed login', async () => {
    nodesUnauthorized = true
    const store = useHubStore()
    await store.connectHub()
    expect(store.authRequiresLogin).toBe(true)
    await expect(store.loginWithPassword('tester', 'incorrect')).rejects.toMatchObject({ code: 'invalid_credentials' })
    vi.advanceTimersByTime(3000)
    expect(replaceHome).not.toHaveBeenCalled()
  })

  it('tracks historyLoading while opening a session until history finishes loading', async () => {
    const store = useHubStore()
    await store.connectHub()
    await store.loadServerSessions(active.serverId)
    const origFetch = globalThis.fetch
    let resolveHistory!: () => void
    vi.stubGlobal('fetch', async (rawPath: string, init?: RequestInit) => {
      if (rawPath.endsWith('/api/nodes/node-a/rpc')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
        if (body.method === 'session.history') {
          await new Promise<void>(resolve => { resolveHistory = resolve })
        }
      }
      return origFetch(rawPath, init)
    })

    const opening = store.openSession(active.serverId, 'session-a')
    await Promise.resolve()
    expect(store.activeSession?.historyLoading).toBe(true)
    expect(store.activeSession?.historyLoaded).toBe(false)

    resolveHistory()
    await opening
    expect(store.activeSession?.historyLoading).toBe(false)
    expect(store.activeSession?.historyLoaded).toBe(true)
  })
})
