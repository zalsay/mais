import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'
import { buildJoinedBotsList } from '../src/utils/botWorkspace.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function setupFetch(listImpl: () => { items: unknown[]; errors: unknown[] } | Promise<{ items: unknown[]; errors: unknown[] }>) {
  const sessionUrls: string[] = []
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const raw = typeof input === 'string' || input instanceof URL ? input : input.url
    const url = new URL(raw, 'http://localhost:5173')
    if (url.pathname === '/api/auth/status') return Response.json({ userAuthEnabled: false })
    if (url.pathname === '/api/nodes') {
      return Response.json({
        nodes: [
          { serverId: 'n1', displayName: '节点1', transport: 'reverse', status: 'online' },
          { serverId: 'n2', displayName: '节点2', transport: 'reverse', status: 'online' },
        ],
      })
    }
    if (url.pathname === '/api/sessions') {
      sessionUrls.push(`${url.pathname}${url.search}`)
      return Response.json(await listImpl())
    }
    return Response.json({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return sessionUrls
}

const onlineItems = [
  { serverId: 'n1', serverName: '节点1', sessionId: 's1', updatedAt: 200, running: true, blank: false, title: 'Bot 一号' },
  { serverId: 'n2', serverName: '节点2', sessionId: 's2', updatedAt: 100, running: true, blank: false, title: 'Bot 二号' },
]

describe('unified session running-state sync in workbench', () => {
  it('keeps connectHub lazy and restores running status across nodes in one unified query on workbench sync', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
    vi.stubGlobal('WebSocket', class extends EventTarget { close() {} })
    const sessionUrls = setupFetch(() => ({ items: onlineItems, errors: [] }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.connectHub()
      expect(sessionUrls).toEqual([])

      await store.loadAllServerSessions(true)
      expect(sessionUrls).toEqual(['/api/sessions'])
      expect(store.sessions.map(s => [s.key, s.statusCategory]).sort()).toEqual([
        ['n1::s1', 'running'],
        ['n2::s2', 'running'],
      ])

      const joined = buildJoinedBotsList(
        [
          { shareId: 'sh1', serverId: 'n1', sessionId: 's1', canSend: true, online: true },
          { shareId: 'sh2', serverId: 'n2', sessionId: 's2', canSend: true, online: true },
        ],
        store.sessions,
        store.nodes,
        () => ({}),
      )
      expect(joined.map(bot => bot.statusCategory)).toEqual(['running', 'running'])

      await store.loadServerSessions('n1')
      expect(sessionUrls).toEqual(['/api/sessions'])
    } finally {
      disposePinia(pinia)
    }
  })

  it('debounces scheduled refreshes into one batch and coalesces concurrent callers into the in-flight batch', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
    vi.stubGlobal('WebSocket', class extends EventTarget { close() {} })
    vi.useFakeTimers()

    let releaseBatch: (() => void) | undefined
    let pendingGate: Promise<void> | undefined
    const sessionUrls = setupFetch(async () => {
      const gate = pendingGate
      pendingGate = undefined
      if (gate) await gate
      return { items: onlineItems, errors: [] }
    })

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.connectHub()

      store.scheduleAllSessionsRefresh(500)
      store.scheduleAllSessionsRefresh(500)
      store.scheduleAllSessionsRefresh(500)
      await vi.advanceTimersByTimeAsync(300)
      expect(sessionUrls).toEqual([])
      await vi.advanceTimersByTimeAsync(300)
      expect(sessionUrls).toEqual(['/api/sessions'])

      pendingGate = new Promise<void>(resolve => { releaseBatch = resolve })
      const first = store.loadAllServerSessions(true)
      const second = store.loadAllServerSessions(true)
      const perNode = store.loadServerSessions('n1')
      await vi.advanceTimersByTimeAsync(10)
      expect(sessionUrls).toEqual(['/api/sessions', '/api/sessions'])
      releaseBatch?.()
      await Promise.all([first, second, perNode])
      expect(sessionUrls).toHaveLength(2)
    } finally {
      disposePinia(pinia)
    }
  })

  it('wires the unified session sync to the workbench view in App.vue without touching global connectHub', async () => {
    const appSource = await readFile(resolve(process.cwd(), 'packages/web-ui/src/App.vue'), 'utf8')
    expect(appSource).toContain("if (mode === 'workspace' && connected) store.scheduleAllSessionsRefresh(300)")
    const storeSource = await readFile(resolve(process.cwd(), 'packages/web-ui/src/stores/hubStore.ts'), 'utf8')
    const connectStart = storeSource.indexOf('async function connectHub(')
    const connectEnd = storeSource.indexOf('async function setupInitialAdmin(', connectStart)
    expect(storeSource.slice(connectStart, connectEnd)).not.toContain('loadAllServerSessions(')
  })
})
