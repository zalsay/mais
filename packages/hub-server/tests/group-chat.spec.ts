import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { createWebSocketMessageStream } from '@dsh-hub/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { BotDispatchLedger } from '../src/bot-dispatch-ledger.js'
import { builtinBotRosterId } from '../src/bot-session-access.js'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'
import { nativeWebOwner } from '../src/native-web-access.js'

const MAIN_SESSION = 'session-11111111-1111-4111-8111-111111111111'
const ROTATED_SESSION = 'session-99999999-9999-4999-8999-999999999999'
const PUBLIC_ORIGIN = 'https://mais.example.test'

interface RpcEvent {
  event: {
    seq: number
    time: number
    type: string
    data: Record<string, unknown>
  }
}

interface RemoteSessionState {
  serverId: string
  sessionId: string
  title: string
  cwd: string
  running: boolean
  turn: number
  nextSeq: number
  events: RpcEvent[]
  pureAcp?: boolean
}

interface HostSessionState {
  sessionId: string
  cwd: string
  agentPreset?: string
  title: string
  running: boolean
  cursor: number
  model: { provider: string; model: string; reasoningEffort?: string }
  records: RpcEvent[]
}

interface HostPromptRecord {
  readonly sessionId: string
  readonly requestId: string
  readonly text: string
}

interface MemberPromptRecord {
  readonly serverId: string
  readonly sessionId: string
  readonly text: string
  readonly rpcId: string
}

const waitFor: typeof vi.waitFor = (fn, opts) => vi.waitFor(async () => {
  const value = await fn()
  if (value === false) throw new Error('wait condition still false')
  return value
}, { timeout: 8000, interval: 50, ...opts })
let fixtureSeq = 0
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllEnvs()
})

async function createFixture(options: {
  readonly batchWaitMs?: number
  readonly hostTurnTimeoutMs?: number
  readonly withSecondAccount?: boolean
  readonly withPureAcp?: boolean
} = {}) {
  const n = ++fixtureSeq
  const dir = await mkdtemp(join(tmpdir(), 'mais-group-chat-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))

  const proxyEnv = `GROUP_PROXY_${n}`
  const dshTokenEnv = `GROUP_DSH_TOKEN_${n}`
  const toolsTokenEnv = `GROUP_TOOLS_${n}`
  const toolsToken = `group-tools-token-${n}-`.padEnd(48, 'x')
  vi.stubEnv(proxyEnv, `group-proxy-secret-${n}-`.padEnd(48, 'p'))
  vi.stubEnv(dshTokenEnv, `group-dsh-token-${n}-`.padEnd(48, 't'))
  vi.stubEnv(toolsTokenEnv, toolsToken)

  const usersFile = join(dir, 'users.yaml')
  const users = new UserStore(usersFile)
  const hostUser = users.createUser({ username: 'host', password: 'fixture-password', role: 'admin' })
  const sharedUser = users.createUser({ username: 'shared', password: 'fixture-password', role: 'admin' })
  const otherUser = users.createUser({ username: 'other', password: 'fixture-password', role: 'admin' })

  const currentSessionFile = join(dir, 'current-session')
  await writeFile(currentSessionFile, `${MAIN_SESSION}\n`, { mode: 0o600 })

  // ---- Native DSH host mock ----
  const hostSessions = new Map<string, HostSessionState>()
  hostSessions.set(MAIN_SESSION, {
    sessionId: MAIN_SESSION, cwd: '/ws/main', agentPreset: 'mais-main-preset', title: '主 Bot',
    running: false, cursor: 0, model: { provider: 'prov-a', model: 'model-main' }, records: [],
  })
  const hostPrompts: HostPromptRecord[] = []
  let onHostPrompt: ((prompt: HostPromptRecord) => void) | undefined

  const pushHostRecord = (sessionId: string, type: string, data: Record<string, unknown>): void => {
    const s = hostSessions.get(sessionId)
    if (!s) return
    s.cursor++
    s.records.push({ event: { seq: s.cursor, time: Date.now(), type, data } })
  }
  const hostEmitText = (sessionId: string, text: string): void => {
    const s = hostSessions.get(sessionId)
    if (!s) throw new Error(`Unknown host session ${sessionId}`)
    pushHostRecord(sessionId, 'assistant/message', { message: { source: { kind: 'model' }, content: [{ type: 'text', text }] } })
    pushHostRecord(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.running = false
  }
  const hostFinishIdle = (sessionId: string): void => {
    const s = hostSessions.get(sessionId)
    if (!s) return
    pushHostRecord(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.running = false
  }

  const dshServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/' && url.searchParams.has('token')) {
      res.writeHead(200, { 'set-cookie': `dsh_auth=group-cookie-${n}; Path=/` })
      res.end('ok')
      return
    }
    if (!url.pathname.startsWith('/api/')) { res.writeHead(404).end(); return }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { rpcId: string; method: string; payload?: { args?: Record<string, unknown> } }
    const args = body.payload?.args ?? {}
    const request = ((args['request'] as Record<string, unknown> | undefined) ?? args)
    const rpcId = body.rpcId
    const ok = (value: unknown) => json(200, { type: 'server-response', rpcId, result: { ok: true, value } })
    const fail = (message: string) => json(200, { type: 'server-response', rpcId, result: { ok: false, error: { message } } })

    switch (url.pathname.slice(5)) {
      case 'session/list':
        return ok({ items: [...hostSessions.values()].map(s => ({
          sessionId: s.sessionId, updatedAt: Date.now(), running: s.running, blank: s.records.length === 0,
          cwd: s.cwd, projections: { kind: 'sequenced', asOfSeq: s.cursor, values: { title: s.title, agentPreset: s.agentPreset } },
        })) })
      case 'session/create': {
        const sessionId = `session-${randomUUID()}`
        hostSessions.set(sessionId, {
          sessionId, cwd: typeof request['cwd'] === 'string' ? request['cwd'] : '/ws/default',
          ...(typeof request['agentPreset'] === 'string' ? { agentPreset: request['agentPreset'] } : {}),
          title: '', running: false, cursor: 0, model: { ...hostSessions.get(MAIN_SESSION)!.model }, records: [],
        })
        return ok({ sessionId })
      }
      case 'session/projections': {
        const s = hostSessions.get(String(request['sessionId']))
        return ok(s ? { values: { modelSelection: { next: s.model }, agentPreset: s.agentPreset } } : null)
      }
      case 'session/selectModel': {
        const s = hostSessions.get(String(request['sessionId']))
        if (!s) return fail('session not found')
        s.model = { provider: String(request['provider']), model: String(request['model']),
          ...(typeof request['reasoningEffort'] === 'string' ? { reasoningEffort: request['reasoningEffort'] } : {}) }
        return ok({ selected: s.model })
      }
      case 'session/rename': {
        const s = hostSessions.get(String(request['sessionId']))
        if (!s) return fail('session not found')
        s.title = String(request['title'])
        return ok({ title: s.title, seq: 0 })
      }
      case 'session/state': {
        const s = hostSessions.get(String(request['sessionId']))
        if (!s) return fail('session not found')
        return ok({ cursor: s.cursor, running: s.running, queue: [], pendingInput: [] })
      }
      case 'session/prompt': {
        const sessionId = String(request['sessionId'])
        const s = hostSessions.get(sessionId)
        if (!s) return fail('session not found')
        const text = (request['content'] as Array<{ type?: string; text?: string }> | undefined)?.find(b => b.type === 'text')?.text ?? ''
        pushHostRecord(sessionId, 'user/message', { source: { kind: 'user', rpcId: request['requestId'] }, content: request['content'] })
        s.running = true
        const record: HostPromptRecord = { sessionId, requestId: String(request['requestId']), text }
        hostPrompts.push(record)
        ok({ accepted: true })
        queueMicrotask(() => {
          try { onHostPrompt?.(record) } catch { /* test handler error */ }
        })
        return
      }
      case 'session/wait': {
        const s = hostSessions.get(String(request['sessionId']))
        if (!s) return fail('session not found')
        const afterSeq = Number(request['afterSeq'] ?? 0)
        const maxMessages = Number(request['maxMessages'] ?? 64)
        const records = s.records.filter(r => r.event.seq > afterSeq).slice(0, maxMessages)
        return ok({ reason: s.running ? 'timeout' : 'idle', state: { cursor: s.cursor, running: s.running, pendingInput: [] },
          output: { records, truncated: false } })
      }
      case 'session/page': {
        const s = hostSessions.get(String(request['sessionId']))
        if (!s) return fail('session not found')
        const beforeSeq = request['beforeSeq'] !== undefined ? Number(request['beforeSeq']) : Infinity
        const maxMessages = Number(request['maxMessages'] ?? 50)
        const matched = s.records.filter(r => r.event.seq < beforeSeq)
        return ok({ records: matched.slice(-maxMessages), hasMore: matched.length > maxMessages })
      }
      case 'session/cancel': {
        const s = hostSessions.get(String(request['sessionId']))
        if (s) s.running = false
        return ok({ accepted: true })
      }
      default:
        return fail(`unexpected native method ${body.method}`)
    }
  })
  await new Promise<void>(resolve => dshServer.listen(0, '127.0.0.1', () => resolve()))
  const dshPort = (dshServer.address() as { port: number }).port
  cleanups.push(() => new Promise<void>(resolve => dshServer.close(() => resolve())))

  // ---- Remote node mocks (DSH nodes node-a / node-b and optional pure ACP node) ----
  const remoteSessions = new Map<string, RemoteSessionState>()
  const memberPrompts: MemberPromptRecord[] = []
  const seedRemote = (serverId: string, sessionId: string, title: string, pureAcp = false) => {
    remoteSessions.set(`${serverId}:${sessionId}`, {
      serverId, sessionId, title, cwd: '/ws/team', running: false, turn: 0, nextSeq: 0, events: [], pureAcp,
    })
  }
  seedRemote('node-a', 's-backend', '后端')
  seedRemote('node-a', 's-qa', '测试')
  seedRemote('node-a', 's-ops', '运维')
  seedRemote('node-a', 's-design', '设计')
  seedRemote('node-b', 's-be-2', '后端')
  seedRemote('node-a', 's-subbot', '子Bot成员')

  const nodePromptsDelayed = new Map<string, Array<() => void>>()
  const makeDshExtHandler = (serverId: string) => async (_name: string, params: Record<string, unknown>) => {
    const method = String(params['method'])
    const payload = (params['payload'] as Record<string, unknown>) ?? {}
    const rpcId = String(params['rpcId'])
    const ok = (value: unknown) => ({ rpcId, result: { ok: true as const, value } })
    if (method === 'session.list') {
      const items = [...remoteSessions.values()].filter(s => s.serverId === serverId).map(s => ({
        sessionId: s.sessionId, updatedAt: Date.now(), running: s.running, blank: false,
        title: s.title, cwd: s.cwd, projections: { values: { title: s.title } },
      }))
      return ok({ items })
    }
    if (method === 'session.create') {
      const sessionId = `s-created-${randomUUID().slice(0, 8)}`
      seedRemote(serverId, sessionId, '新会话')
      return ok({ sessionId })
    }
    if (method === 'session.rename') {
      const s = [...remoteSessions.values()].find(x => x.serverId === serverId && x.sessionId === payload['sessionId'])
      if (s) s.title = String(payload['title'])
      return ok({ title: payload['title'], seq: 1 })
    }
    if (method === 'session.prompt') {
      const sessionId = String(payload['sessionId'])
      const s = remoteSessions.get(`${serverId}:${sessionId}`)
      if (!s) return { rpcId, result: { ok: false as const, error: { code: 'not-found', message: 'session missing' } } }
      const content = (payload['content'] as Array<{ text?: string }> | undefined) ?? []
      const text = content.map(c => c.text ?? '').join('')
      s.turn++
      const turn = s.turn
      s.nextSeq++
      s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'turn/start', data: { turn } } })
      s.nextSeq++
      s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'user/message', data: { source: { kind: 'user', rpcId }, content: payload['content'] } } })
      s.running = true
      memberPrompts.push({ serverId, sessionId, text, rpcId })
      const hold = (payload['__hold'] === true)
      void hold
      return ok({ accepted: true })
    }
    if (method === 'session.history') {
      const sessionId = String(payload['sessionId'])
      const s = remoteSessions.get(`${serverId}:${sessionId}`)
      const maxMessages = Number(payload['maxMessages'] ?? 100)
      return ok({ events: (s?.events ?? []).slice(-maxMessages), hasMore: false })
    }
    return { rpcId, result: { ok: false as const, error: { code: 'bad-request', message: `unexpected ${method}` } } }
  }

  const startDshNodeServer = async (serverId: string) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    wss.on('connection', socket => {
      new AgentSideConnection(() => ({
        initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { _meta: { dsh: { version: 1 } } } }),
        authenticate: async () => {},
        newSession: async () => ({ sessionId: randomUUID() }),
        cancel: async () => {},
        prompt: async () => ({ stopReason: 'end_turn' as const }),
        extMethod: async (name, params) => {
          if (name === '_dsh/events.subscribe') return {}
          if (name === '_dsh/rpc') return makeDshExtHandler(serverId)(name, params as Record<string, unknown>)
          throw new Error(`unexpected ext ${name}`)
        },
      }), createWebSocketMessageStream(socket))
    })
    await new Promise(resolve => wss.once('listening', resolve))
    cleanups.push(() => new Promise<void>(resolve => {
      for (const client of wss.clients) client.terminate()
      wss.close(() => resolve())
    }))
    return `ws://127.0.0.1:${(wss.address() as { port: number }).port}`
  }

  const nodeAUrl = await startDshNodeServer('node-a')
  const nodeBUrl = await startDshNodeServer('node-b')
  const staticNodes = [
    { serverId: 'node-a', url: nodeAUrl, token: '' },
    { serverId: 'node-b', url: nodeBUrl, token: '' },
    { serverId: 'node-offline', url: 'ws://127.0.0.1:1', token: '', reconnectMinMs: 60000 },
  ] as Array<{ serverId: string; url: string; token: string }>

  // Pure ACP node with standard ACP prompt + listSessions.
  let pureAcpConn: AgentSideConnection | undefined
  const pureAcpQueue: Array<() => void> = []
  if (options.withPureAcp) {
    seedRemote('node-pure', 'p-worker', '纯 ACP 成员', true)
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    wss.on('connection', socket => {
      pureAcpConn = new AgentSideConnection(conn => ({
        initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }),
        authenticate: async () => {},
        newSession: async () => ({ sessionId: randomUUID() }),
        listSessions: async () => ({
          sessions: [{ sessionId: 'p-worker', cwd: '/ws/pure', title: '纯 ACP 成员', updatedAt: new Date().toISOString() }],
        }),
        loadSession: async () => ({}),
        cancel: async () => {},
        prompt: async ({ sessionId, prompt }) => {
          const text = prompt.map(b => ('text' in b ? b.text : '')).join('')
          memberPrompts.push({ serverId: 'node-pure', sessionId, text, rpcId: 'acp-standard' })
          const answer = `纯ACP回复：${text.slice(-24)}`
          const release = () => { void 0 }
          void release
          // Respond asynchronously so Hub's session.prompt RPC returns after ACP settle; tests can also await prompt pushes.
          await new Promise(resolve => setTimeout(resolve, 20))
          await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } })
          pureAcpQueue.push(() => undefined)
          return { stopReason: 'end_turn' as const }
        },
      }), createWebSocketMessageStream(socket))
    })
    await new Promise(resolve => wss.once('listening', resolve))
    cleanups.push(() => new Promise<void>(resolve => {
      for (const client of wss.clients) client.terminate()
      wss.close(() => resolve())
    }))
    staticNodes.push({ serverId: 'node-pure', url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, token: '' })
  }

  const accounts = [
    {
      username: 'host', userCreatedAt: hostUser.createdAt, routeId: 'host-route-1', mainSessionId: MAIN_SESSION,
      currentSessionFile, origin: `http://127.0.0.1:${dshPort}`, tokenEnv: dshTokenEnv, toolsTokenEnv,
      sharedAdmins: [{ username: 'shared', userCreatedAt: sharedUser.createdAt }],
    },
  ]
  let secondToolsToken: string | undefined
  let secondOrigin: string | undefined
  if (options.withSecondAccount) {
    const secondTokenEnv = `GROUP_DSH_TOKEN_B_${n}`
    const secondToolsEnv = `GROUP_TOOLS_B_${n}`
    secondToolsToken = `group-tools-b-${n}-`.padEnd(48, 'y')
    vi.stubEnv(secondTokenEnv, `group-dsh-b-${n}-`.padEnd(48, 'q'))
    vi.stubEnv(secondToolsEnv, secondToolsToken)
    const secondServer = createServer((req, res) => {
      if (req.url?.startsWith('/?token=')) {
        res.writeHead(200, { 'set-cookie': 'dsh_b=1; Path=/' }).end('ok')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'server-response', rpcId: 'r', result: { ok: true, value: {} } }))
    })
    await new Promise<void>(resolve => secondServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => secondServer.close(() => resolve())))
    secondOrigin = `http://127.0.0.1:${(secondServer.address() as { port: number }).port}`
    accounts.push({
      username: 'other', userCreatedAt: otherUser.createdAt, routeId: 'other-route-1', mainSessionId: 'session-22222222-2222-4222-8222-222222222222',
      currentSessionFile: join(dir, 'other-current'), origin: secondOrigin, tokenEnv: secondTokenEnv, toolsTokenEnv: secondToolsEnv,
      sharedAdmins: [],
    })
  }

  const config = resolveHubConfig({
    host: '127.0.0.1', port: 0,
    usersFile,
    botDispatchLedgerFile: join(dir, 'ledger.sqlite'),
    nodesFile: join(dir, 'nodes.json'),
    groupChat: {
      file: join(dir, 'groups.sqlite'),
      batchWaitMs: options.batchWaitMs ?? 800,
      pollIntervalMs: 80,
      collectWindowMs: 60_000,
      hostTurnTimeoutMs: options.hostTurnTimeoutMs ?? 4000,
    },
    staticNodes,
    nativeWeb: { proxySecretEnv: proxyEnv, publicOrigin: PUBLIC_ORIGIN, accounts },
  })

  // Pre-seed an offline member grant and a subBot grant (allowSubBots disabled on node-a) for isolation tests.
  if (remoteSessions.size > 0) {
    const ledger = await BotDispatchLedger.open(config.botDispatchLedgerFile!)
    const owner = nativeWebOwner(hostUser.username, hostUser.createdAt)
    ledger.saveGrant(builtinBotRosterId(owner), { serverId: 'node-offline', sessionId: 's-off' }, '离线助手', true)
    ledger.saveGrant(builtinBotRosterId(owner), { serverId: 'node-a', sessionId: 's-subbot' }, '子Bot设计', true, {
      role: '设计', instructions: '只做设计评审',
    })
    ledger.close()
  }

  let hub = await startHubServer(config)
  await waitFor(() => {
    expect(hub.registry.getConnection('node-a')?.isDshNode).toBe(true)
    expect(hub.registry.getConnection('node-b')?.isDshNode).toBe(true)
    if (options.withPureAcp) expect(hub.registry.getConnection('node-pure')).toBeDefined()
  })
  const trackHub = (h: typeof hub) => {
    let active = true
    cleanups.push(async () => {
      if (!active) return
      active = false
      await h.close()
    })
  }
  trackHub(hub)

  const cookies = new Map<string, string>()
  const login = async (username: string) => {
    if (cookies.has(username)) return cookies.get(username)!
    const res = await fetch(`${hub.url}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'fixture-password' }),
    })
    expect(res.ok).toBe(true)
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!
    cookies.set(username, cookie)
    return cookie
  }

  const api = async (username: string, method: string, path: string, body?: unknown) => {
    const cookie = await login(username)
    const res = await fetch(`${hub.url}${path}`, {
      method,
      headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(text) as Record<string, unknown> } catch { parsed = { raw: text } }
    return { status: res.status, body: parsed }
  }

  const joinBot = async (username: string, serverId: string, sessionId: string) => {
    const res = await api(username, 'POST', '/api/mais-bot/session-access', { serverId, sessionId })
    expect(res.status).toBe(200)
    return res.body['shareId'] as string
  }

  const replyAs = (serverId: string, sessionId: string, text: string) => {
    const s = remoteSessions.get(`${serverId}:${sessionId}`)!
    s.nextSeq++
    s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'assistant/message',
      data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text }] } } } })
    s.nextSeq++
    s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'turn/end', data: { turn: s.turn, reason: { kind: 'completed' } } } })
    s.running = false
  }

  const callGroupTool = async (sessionId: string, body: unknown, token = toolsToken) => {
    const res = await fetch(`${hub.url}/api/native-tools/group-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-mais-agent-session': sessionId },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  const getSnapshot = async (username: string, groupId: string) => {
    const res = await api(username, 'GET', `/api/mais-bot/groups/${groupId}`)
    expect(res.status).toBe(200)
    return res.body as unknown as GroupSnapshot
  }

  const restart = async () => {
    await hub.close()
    hub = await startHubServer(config)
    cookies.clear()
    await waitFor(() => {
      expect(hub.registry.getConnection('node-a')?.isDshNode).toBe(true)
      expect(hub.registry.getConnection('node-b')?.isDshNode).toBe(true)
    })
  }

  return {
    dir, config, toolsToken, secondToolsToken, getSecondOrigin: () => secondOrigin,
    getHub: () => hub,
    login, api, joinBot, callGroupTool, getSnapshot, restart, replyAs, hostEmitText, hostFinishIdle, pushHostRecord,
    hostSessions, hostPrompts, remoteSessions, memberPrompts,
    setOnHostPrompt: (fn: ((prompt: HostPromptRecord) => void) | undefined) => { onHostPrompt = fn },
    currentSessionFile, MAIN_SESSION,
  }
}

interface GroupSnapshot {
  readonly group: { readonly groupId: string; readonly hostSessionId: string; readonly hostCwd?: string; readonly hostAgentPreset?: string; readonly hostGeneration: number; readonly name: string; readonly runtimeOwner: string }
  readonly members: ReadonlyArray<{ readonly memberId: string; readonly label: string; readonly sessionId: string; readonly serverId: string; readonly contextMode: string }>
  readonly rounds: ReadonlyArray<{
    readonly roundId: string; readonly status: string; readonly summaryVersion: number; readonly hasLateReplies: boolean
    readonly scopeKind: string; readonly autoFollowupUsed: boolean
  }>
  readonly calls: ReadonlyArray<{
    readonly callId: string; readonly roundId: string; readonly memberId: string; readonly status: string
    readonly memberReplyMessageId?: string; readonly late: boolean; readonly dispatchedAt?: number; readonly failureNote?: string
  }>
  readonly messages: ReadonlyArray<{
    readonly id: string; readonly seq: number; readonly authorKind: string; readonly kind: string; readonly text: string
    readonly callId?: string; readonly roundId?: string; readonly late: boolean; readonly summaryVersion?: number
    readonly quoteMessageIds: readonly string[]
    readonly quoteSnapshot: ReadonlyArray<{ readonly messageId: string; readonly authorLabel: string; readonly textPreview: string }>
  }>
  readonly lastEventId: number
}

it('runs 4-choose-3 dispatch, ordered replies, cited summary, stream replay and dedup', async () => {
  const f = await createFixture({ batchWaitMs: 5000 })
  await f.joinBot('host', 'node-a', 's-backend')
  await f.joinBot('host', 'node-a', 's-qa')
  await f.joinBot('host', 'node-a', 's-ops')
  await f.joinBot('host', 'node-a', 's-design')

  const joined = (await f.api('host', 'GET', '/api/mais-bot/sessions')).body['sessions'] as Array<{ shareId: string; label: string }>
  const shareByLabel = (label: string) => joined.find(s => s.label === label)!.shareId
  const shares = ['后端', '测试', '运维', '设计'].map(shareByLabel)
  const created = await f.api('host', 'POST', '/api/mais-bot/groups', {
    
    name: '0.0.5 发布评估', members: shares.map(shareId => ({ shareId })),
  })
  expect(created.status).toBe(201)
  const group = created.body['group'] as GroupSnapshot['group']
  expect(group.hostSessionId).not.toBe(MAIN_SESSION)
  expect(group.hostCwd).toBe('/ws/main')
  expect(group.hostAgentPreset).toBe('mais-main-preset')
  const snap0 = await f.getSnapshot('host', group.groupId)
  expect(snap0.members).toHaveLength(4)

  // NDJSON stream from initial lastEventId; collect frames and verify replay cursor semantics.
  const streamEvents: Array<{ seq: number; type: string; [k: string]: unknown }> = []
  const ac = new AbortController()
  cleanups.push(async () => ac.abort())
  const streamRes = await fetch(`${f.getHub().url}/api/mais-bot/groups/${group.groupId}/events?after=${snap0.lastEventId}`, {
    headers: { cookie: await f.login('host') }, signal: ac.signal,
  })
  expect(streamRes.status).toBe(200)
  void (async () => {
    const reader = streamRes.body!.getReader()
    let buf = ''
    const dec = new TextDecoder()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) if (line.trim()) streamEvents.push(JSON.parse(line))
      }
    } catch { /* aborted */ }
  })()

  const first = await f.api('host', 'POST', `/api/mais-bot/groups/${group.groupId}/messages`, {
    clientMessageId: 'cm-1', text: '今晚能发布 0.0.5 吗？先评估，别部署。', scopeKind: 'auto',
  })
  expect(first.status).toBe(201)
  const roundId = (first.body['round'] as { roundId: string }).roundId
  const dup = await f.api('host', 'POST', `/api/mais-bot/groups/${group.groupId}/messages`, {
    clientMessageId: 'cm-1', text: '今晚能发布 0.0.5 吗？先评估，别部署。', scopeKind: 'auto',
  })
  expect(dup.status).toBe(200)
  expect(dup.body['deduped']).toBe(true)

  await waitFor(() => expect(f.hostPrompts.length).toBe(1))
  expect(f.hostPrompts[0]!.sessionId).toBe(group.hostSessionId)
  expect(f.hostPrompts[0]!.text).toContain('今晚能发布 0.0.5 吗')

  const members = snap0.members
  const byLabel = (label: string) => members.find(m => m.label === label)!.memberId
  const call = await f.callGroupTool(group.hostSessionId, {
    note: '我先核对三个发布条件。',
    calls: [
      { memberId: byLabel('后端'), question: '升级后旧配置能启动吗？' },
      { memberId: byLabel('测试'), question: '登录回归还有哪些缺口？' },
      { memberId: byLabel('运维'), question: '回滚包和数据备份准备好了吗？' },
    ],
  })
  expect(call.status).toBe(200)
  expect(call.body['acceptedCount']).toBe(3)
  f.hostFinishIdle(group.hostSessionId)

  await waitFor(() => expect(f.memberPrompts.length).toBe(3))
  expect(f.memberPrompts.some(p => p.sessionId === 's-design')).toBe(false)
  expect(f.memberPrompts.every(p => p.text.length <= 4000 && p.text.includes('0.0.5 发布评估'))).toBe(true)

  // Out-of-order replies, one at a time so confirmed arrival order is deterministic.
  f.replyAs('node-a', 's-ops', '上一版镜像已保留，数据库备份还在跑。')
  await waitFor(async () => (await f.getSnapshot('host', group.groupId)).calls.filter(c => c.status === 'replied').length === 1)
  f.replyAs('node-a', 's-backend', '已用带 sharedAdmins 的旧配置启动，健康检查通过。@测试 复核')
  await waitFor(async () => (await f.getSnapshot('host', group.groupId)).calls.filter(c => c.status === 'replied').length === 2)
  f.replyAs('node-a', 's-qa', 'Web 登录通过。iOS 登录后仍显示未连接。')
  // Note: member text contains "@测试" — must NOT dispatch to 测试.

  await waitFor(async () => (await f.getSnapshot('host', group.groupId)).rounds.find(r => r.roundId === roundId)?.status === 'collecting'
    && (await f.getSnapshot('host', group.groupId)).calls.filter(c => c.status === 'replied').length === 3)
  expect(f.memberPrompts.length).toBe(3)

  // Host gets followup_or_summary turn; emits conclusion.
  await waitFor(() => expect(f.hostPrompts.length).toBe(2))
  f.hostEmitText(group.hostSessionId, '建议暂缓发布：iOS 连接和数据库备份仍有两个缺口。')

  await waitFor(async () => {
    const snap = await f.getSnapshot('host', group.groupId)
    return snap.rounds.find(r => r.roundId === roundId)?.status === 'completed'
      && snap.messages.some(m => m.kind === 'summary' && m.summaryVersion === 1)
  })

  const finalSnap = await f.getSnapshot('host', group.groupId)
  const memberMsgs = finalSnap.messages.filter(m => m.authorKind === 'member')
  expect(memberMsgs.map(m => m.authorLabel)).toEqual(['运维', '后端', '测试'])
  expect(finalSnap.messages.filter(m => m.kind === 'summary')).toHaveLength(1)
  const summary = finalSnap.messages.find(m => m.kind === 'summary')!
  expect(summary.quoteMessageIds).toHaveLength(3)
  expect(summary.quoteSnapshot.every(q => memberMsgs.some(m => m.id === q.messageId))).toBe(true)

  // Stream saw monotonic event seqs with no gaps in what was sent after cursor, and reconnect replays nothing <= last seen.
  await waitFor(() => expect(streamEvents.map(e => `${e.type}:${(e['message'] as { kind?: string } | undefined)?.kind ?? ''}`)).toContain('message:summary'))
  const seqs = streamEvents.map(e => e.seq)
  expect([...seqs].sort((a, b) => a - b)).toEqual(seqs)
  expect(new Set(seqs).size).toBe(seqs.length)
  const lastSeq = Math.max(...seqs)
  const replayAbort = new AbortController()
  cleanups.push(() => replayAbort.abort())
  const replayRes = await fetch(`${f.getHub().url}/api/mais-bot/groups/${group.groupId}/events?after=${lastSeq}`, {
    headers: { cookie: await f.login('host') },
    signal: replayAbort.signal,
  })
  const reader = replayRes.body!.getReader()
  try {
    await f.api('host', 'PATCH', `/api/mais-bot/groups/${group.groupId}`, { pinned: true })
    const businessEvents: Array<{ seq: number; type: string }> = []
    while (businessEvents.length === 0) {
      const next = await reader.read()
      if (next.done) throw new Error('replay stream closed unexpectedly')
      for (const line of new TextDecoder().decode(next.value).split('\n').filter(Boolean)) {
        const parsed = JSON.parse(line) as { seq: number; type: string }
        if (parsed.type !== 'heartbeat') businessEvents.push(parsed)
      }
    }
    expect(businessEvents.every(e => e.seq > lastSeq)).toBe(true)
    expect(businessEvents.some(e => e.type === 'group')).toBe(true)
  } finally {
    await reader.cancel().catch(() => undefined)
    replayAbort.abort()
  }
})

it('enforces user @ scope atomically, host session identity, and blocks direct send tools', async () => {
  const f = await createFixture({ batchWaitMs: 5000, withSecondAccount: true })
  const shareA = await f.joinBot('host', 'node-a', 's-backend')
  const shareB = await f.joinBot('host', 'node-b', 's-be-2')
  await f.api('host', 'PATCH', `/api/mais-bot/session-access`, { serverId: 'node-a', sessionId: 's-backend', name: '同名后端' })
  await f.api('host', 'PATCH', `/api/mais-bot/session-access`, { serverId: 'node-b', sessionId: 's-be-2', name: '同名后端' })

  // subBot grant on server without allowSubBots must not be usable as a group member.
  const allGrants = (await f.api('host', 'GET', '/api/mais-bot/sessions')).body['sessions'] as Array<{ shareId: string; label: string }>
  const subBotShare = allGrants.find(s => s.label === '子Bot设计')!.shareId
  const rejectedSub = await f.api('host', 'POST', '/api/mais-bot/groups', {
    name: '坏成员群', members: [{ shareId: subBotShare }],
  })
  expect(rejectedSub.status).toBe(400)
  expect(rejectedSub.body['error']).toBe('invalid_member_grant')

  const created = await f.api('host', 'POST', '/api/mais-bot/groups', {
    name: '同名限定群', members: [{ shareId: shareA }, { shareId: shareB }],
  })
  expect(created.status).toBe(201)
  const groupId = (created.body['group'] as { groupId: string }).groupId
  const hostSessionId = (created.body['group'] as { hostSessionId: string }).hostSessionId
  const snap = await f.getSnapshot('host', groupId)
  expect(snap.members[0]!.label).toBe(snap.members[1]!.label)
  const [mA, mB] = snap.members.map(m => m.memberId)

  const post = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, {
    clientMessageId: 'cm-a', text: '只让甲回答', scopeKind: 'members', memberIds: [mA],
  })
  expect(post.status).toBe(201)
  expect((post.body['round'] as { status: string }).status).toBe('collecting')
  await waitFor(() => expect(f.memberPrompts.length).toBe(1))
  expect(f.hostPrompts.length).toBe(0)

  // Scoped append_plan turn exercises mais_group_call member_out_of_user_scope enforcement.
  const appended = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, {
    clientMessageId: 'cm-a-append', text: '补充只让乙', scopeKind: 'members', memberIds: [mB], append: true,
  })
  expect(appended.status).toBe(201)
  await waitFor(() => expect(f.hostPrompts.length).toBe(1))

  // Scope violation rejects whole plan; nothing partial is persisted.
  const rejected = await f.callGroupTool(hostSessionId, {
    calls: [{ memberId: mB!, question: '乙回答' }, { memberId: mA!, question: '甲越权' }],
  })
  expect(rejected.status).toBe(400)
  expect(rejected.body['error']).toBe('member_out_of_user_scope')
  expect((await f.getSnapshot('host', groupId)).calls).toHaveLength(1)

  // Wrong caller session IDs and wrong account tool token are rejected.
  expect((await f.callGroupTool(MAIN_SESSION, { calls: [{ memberId: mB!, question: '私聊越权' }] })).status).toBe(403)
  expect((await f.callGroupTool(snap.members[0]!.sessionId, { calls: [{ memberId: mB!, question: '成员越权' }] })).status).toBe(403)
  expect((await f.callGroupTool(hostSessionId, { calls: [{ memberId: mB!, question: '别账号令牌' }] }, f.secondToolsToken!)).status).toBe(403)

  // Direct dispatch tools from group host session are blocked.
  const direct = await fetch(`${f.getHub().url}/api/native-tools/bots/${shareA}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${f.toolsToken}`, 'x-mais-agent-session': hostSessionId },
    body: JSON.stringify({ text: '绕过计划直发' }),
  })
  expect(direct.status).toBe(403)
  expect((await direct.json())).toMatchObject({ error: 'group_host_direct_send_forbidden' })

  // Host corrects within same turn: only mB.
  const ok = await f.callGroupTool(hostSessionId, { calls: [{ memberId: mB!, question: '只问乙' }] })
  expect(ok.status).toBe(200)
  f.hostFinishIdle(hostSessionId)
  await waitFor(() => expect(f.memberPrompts.length).toBe(2))
  expect(f.memberPrompts[1]!.serverId).toBe(snap.members.find(m => m.memberId === mB)!.serverId)
  expect(f.memberPrompts[1]!.sessionId).toBe(snap.members.find(m => m.memberId === mB)!.sessionId)

  // Both reply -> auto followup_or_summary prompt (allow follow-up). Host tries follow-up plan (allowed once), then summary.
  f.replyAs(snap.members.find(m => m.memberId === mB)!.serverId, snap.members.find(m => m.memberId === mB)!.sessionId, '乙可以')
  f.replyAs('node-a', snap.members.find(m => m.memberId === mA)!.sessionId, '甲补充说明')
  await waitFor(() => expect(f.hostPrompts.length).toBe(2))
  const fu = await f.callGroupTool(hostSessionId, { calls: [{ memberId: mA!, question: '甲再确认一次' }] })
  expect(fu.status).toBe(200)
  f.hostFinishIdle(hostSessionId)
  await waitFor(() => expect(f.memberPrompts.length).toBe(3))
  f.replyAs('node-a', snap.members.find(m => m.memberId === mA)!.sessionId, '甲确认无误')
  await waitFor(() => expect(f.hostPrompts.length).toBe(3))

  // Second automatic follow-up is rejected even though scope still allows mA.
  const extraFollowup = await f.callGroupTool(hostSessionId, { calls: [{ memberId: mA!, question: '第三次自动追问' }] })
  expect(extraFollowup.status).toBe(409)
  expect(extraFollowup.body['error']).toBe('auto_followup_exhausted')
  f.hostEmitText(hostSessionId, '结论：甲确认无误。')
  await waitFor(async () => (await f.getSnapshot('host', groupId)).rounds[0]!.status === 'completed')
  expect(f.memberPrompts).toHaveLength(3)

  // Stale turn cannot call mais_group_call after round completed.
  expect((await f.callGroupTool(hostSessionId, { calls: [{ memberId: mA!, question: '过期轮次' }] })).status).toBe(409)
})

it('handles offline, busy waiting, summarize-now, late supplements and versioned summary updates', async () => {
  const f = await createFixture({ batchWaitMs: 900 })
  await f.joinBot('host', 'node-a', 's-qa')
  await f.joinBot('host', 'node-a', 's-ops')
  const offlineShare = (await f.api('host', 'GET', '/api/mais-bot/sessions')).body['sessions'] as Array<{ shareId: string; label: string }>
  const offlineId = offlineShare.find(s => s.label === '离线助手')!.shareId
  const qaId = offlineShare.find(s => s.label === '测试')!.shareId
  const opsId = offlineShare.find(s => s.label === '运维')!.shareId

  const created = await f.api('host', 'POST', '/api/mais-bot/groups', {
    name: '超时与总结群', members: [{ shareId: offlineId }, { shareId: qaId }, { shareId: opsId }],
  })
  expect(created.status).toBe(201)
  const groupId = (created.body['group'] as { groupId: string }).groupId
  const hostSessionId = (created.body['group'] as { hostSessionId: string }).hostSessionId
  const snap = await f.getSnapshot('host', groupId)
  const offlineMember = snap.members.find(m => m.sessionId === 's-off')!.memberId
  const qaMember = snap.members.find(m => m.sessionId === 's-qa')!.memberId
  const opsMember = snap.members.find(m => m.sessionId === 's-ops')!.memberId

  // Make 运维 busy before batch starts.
  f.remoteSessions.get('node-a:s-ops')!.running = true

  const cmPost = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, {
    clientMessageId: 'cm-s', text: '评估备份', scopeKind: 'members', memberIds: [offlineMember, qaMember, opsMember],
  })
  const cmRoundId = (cmPost.body['round'] as { roundId: string }).roundId
  expect((cmPost.body['round'] as { status: string }).status).toBe('collecting')
  expect(f.hostPrompts).toHaveLength(0)

  // Offline skipped immediately (never sent), QA dispatched, Ops waits idle (no prompt yet).
  await waitFor(async () => {
    const s = await f.getSnapshot('host', groupId)
    const ops = s.calls.find(c => c.memberId === opsMember)!
    return s.calls.find(c => c.memberId === offlineMember)!.status === 'offline' && ops.status === 'waiting_idle'
  })
  expect(f.memberPrompts.some(p => p.sessionId === 's-off' || p.sessionId === 's-ops')).toBe(false)

  // User clicks 现在总结 before waiting full deadline -> stops Ops pending dispatch immediately and summarizes with QA missing.
  const sum = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/rounds/${cmRoundId}/summarize`)
  expect([200, 202]).toContain(sum.status)
  await waitFor(() => expect(f.hostPrompts.length).toBe(1))
  f.hostEmitText(hostSessionId, '当前结论：运维仍在忙碌未回复，测试未开始；建议暂缓。')
  await waitFor(async () => (await f.getSnapshot('host', groupId)).rounds[0]!.summaryVersion === 1)

  // Ops never received prompt even after original deadline passed.
  await new Promise(resolve => setTimeout(resolve, 1100))
  expect(f.memberPrompts.some(p => p.sessionId === 's-ops')).toBe(false)
  const stoppedSnap = await f.getSnapshot('host', groupId)
  const opsCall = stoppedSnap.calls.find(c => c.memberId === opsMember)!
  expect(opsCall.status).toBe('stopped')
  f.remoteSessions.get('node-a:s-ops')!.running = false

  // Free Ops and separately dispatch QA so QA times out, then late reply arrives after summary v1.
  // Simpler: continue-wait isn't for stopped; post a second round explicitly to Ops and let it reply after summary.
  const second = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, {
    clientMessageId: 'cm-late', text: '只问运维', scopeKind: 'members', memberIds: [opsMember],
  })
  const round2Id = (second.body['round'] as { roundId: string }).roundId
  await waitFor(() => expect(f.memberPrompts.some(p => p.sessionId === 's-ops')).toBe(true))

  // Summarize round2 early (0 member replies so far), then late reply arrives -> marked 补充, summary stays v1, manual update -> v2.
  await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/rounds/${round2Id}/summarize`)
  await waitFor(() => expect(f.hostPrompts.length).toBe(2))
  f.hostEmitText(hostSessionId, '第 1 版：运维尚未回复。')
  await waitFor(async () => (await f.getSnapshot('host', groupId)).rounds.find(r => r.roundId === round2Id)!.summaryVersion === 1)

  f.remoteSessions.get('node-a:s-ops')!.running = false
  f.replyAs('node-a', 's-ops', '运维迟到补充：备份已完成！')
  await waitFor(async () => {
    const s = await f.getSnapshot('host', groupId)
    const r2 = s.rounds.find(r => r.roundId === round2Id)!
    return r2.hasLateReplies && s.messages.some(m => m.roundId === round2Id && m.late && m.text.includes('备份已完成'))
  })
  let mid = await f.getSnapshot('host', groupId)
  expect(mid.rounds.find(r => r.roundId === round2Id)!.summaryVersion).toBe(1)

  const upd = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/rounds/${round2Id}/summarize`)
  expect(upd.status).toBe(202)
  await waitFor(() => expect(f.hostPrompts.length).toBe(3))
  f.hostEmitText(hostSessionId, '第 2 版：运维已补充确认备份完成。')
  await waitFor(async () => {
    const s = await f.getSnapshot('host', groupId)
    return s.rounds.find(r => r.roundId === round2Id)!.summaryVersion === 2
      && s.messages.filter(m => m.roundId === round2Id && m.kind === 'summary').length === 2
  })
  mid = await f.getSnapshot('host', groupId)
  const summaries = mid.messages.filter(m => m.roundId === round2Id && m.kind === 'summary')
  expect(summaries.map(m => m.summaryVersion)).toEqual([1, 2])
  expect(summaries[0]!.text).toContain('第 1 版')
})

it('queues next rounds FIFO with withdrawal, supports user append, end round and auto followup once', async () => {
  const f = await createFixture({ batchWaitMs: 6000 })
  await f.joinBot('host', 'node-a', 's-backend')
  await f.joinBot('host', 'node-a', 's-ops')
  const shares = ((await f.api('host', 'GET', '/api/mais-bot/sessions')).body['sessions'] as Array<{ shareId: string; label: string }>)
  const backendShare = shares.find(s => s.label === '后端')!.shareId
  const opsShare = shares.find(s => s.label === '运维')!.shareId
  const created = await f.api('host', 'POST', `/api/mais-bot/groups`, {
    name: '队列与干预', members: [{ shareId: backendShare }, { shareId: opsShare }],
  })
  const groupId = (created.body['group'] as { groupId: string }).groupId
  const hostSessionId = (created.body['group'] as { hostSessionId: string }).hostSessionId
  const snap0 = await f.getSnapshot('host', groupId)
  const be = snap0.members.find(m => m.label === '后端')!.memberId
  const ops = snap0.members.find(m => m.label === '运维')!.memberId

  const r1 = (await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, { clientMessageId: 'q1', text: '第一题', scopeKind: 'auto' })).body['round'] as { roundId: string }
  await waitFor(() => expect(f.hostPrompts.length).toBe(1))
  await f.callGroupTool(hostSessionId, { calls: [{ memberId: be, question: '后端第一题' }] })
  f.hostFinishIdle(hostSessionId)
  await waitFor(() => expect(f.memberPrompts.length).toBe(1))

  // Queue two next rounds; withdraw second one.
  const q2 = (await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, { clientMessageId: 'q2', text: '排队第二题', scopeKind: 'auto' })).body['round'] as { roundId: string; status: string }
  const q3 = (await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, { clientMessageId: 'q3', text: '排队撤回题', scopeKind: 'auto' })).body['round'] as { roundId: string; status: string }
  expect(q2.status).toBe('queued')
  expect(q3.status).toBe('queued')
  expect((await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/rounds/${q3.roundId}/withdraw`)).status).toBe(200)
  expect(f.hostPrompts.length).toBe(1)

  // User append 补充点名 into current round for 运维.
  const sup = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, {
    clientMessageId: 'sup-1', text: '补充让运维看下备份', append: true, scopeKind: 'members', memberIds: [ops],
  })
  expect(sup.status).toBe(201)
  await waitFor(() => expect(f.hostPrompts.length).toBe(2))
  expect(f.hostPrompts[1]!.text).toContain('补充让运维看下备份')
  const supCall = await f.callGroupTool(hostSessionId, { calls: [{ memberId: ops, question: '备份好了吗' }] })
  expect(supCall.status).toBe(200)
  f.hostFinishIdle(hostSessionId)
  await waitFor(() => expect(f.memberPrompts.length).toBe(2))

  f.replyAs('node-a', 's-backend', '后端答复完成')
  f.replyAs('node-a', 's-ops', '运维备份答复完成')
  // Both calls settle -> host followup_or_summary turn. Host gives summary directly.
  await waitFor(() => expect(f.hostPrompts.length).toBe(3))
  f.hostEmitText(hostSessionId, '第一议题结论')
  await waitFor(async () => (await f.getSnapshot('host', groupId)).rounds.find(r => r.roundId === r1.roundId)?.status === 'completed')

  // Queued q2 auto-promotes, withdrawn q3 never starts a host prompt.
  await waitFor(() => expect(f.hostPrompts.length).toBe(4))
  expect(f.hostPrompts[3]!.text).toContain('排队第二题')
  expect(f.hostPrompts.some(p => p.text.includes('排队撤回题'))).toBe(false)

  // End queued/active round 2 stops pending and releases slot.
  await f.callGroupTool(hostSessionId, { calls: [{ memberId: be, question: '第二题后端' }] })
  f.hostFinishIdle(hostSessionId)
  await waitFor(() => expect(f.memberPrompts.length).toBe(3))
  const ended = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/rounds/${q2.roundId}/end`)
  expect(ended.status).toBe(200)
  expect((ended.body['round'] as { status: string }).status).toBe('ended')
})

it('recovers across Hub restart without duplicate dispatch, keeps group host across main session rotation, recreates missing host', async () => {
  const f = await createFixture({ batchWaitMs: 10_000 })
  const share = await f.joinBot('host', 'node-a', 's-backend')
  const created = await f.api('host', 'POST', '/api/mais-bot/groups', { name: '重启恢复群', members: [{ shareId: share }] })
  const groupId = (created.body['group'] as { groupId: string }).groupId
  const hostSessionId = (created.body['group'] as { hostSessionId: string }).hostSessionId

  await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, { clientMessageId: 're-1', text: '持久议题', scopeKind: 'auto' })
  await waitFor(() => expect(f.hostPrompts.length).toBe(1))
  await f.callGroupTool(hostSessionId, { calls: [{ memberId: (await f.getSnapshot('host', groupId)).members[0]!.memberId, question: '核对配置' }] })
  f.hostFinishIdle(hostSessionId)
  await waitFor(() => expect(f.memberPrompts.length).toBe(1))

  // Rotate main session file while group is active.
  await writeFile(f.currentSessionFile, `${ROTATED_SESSION}\n`, { mode: 0o600 })
  const mainAfterRotate = await f.api('host', 'GET', '/api/mais-bot/native-web/session?routeId=host-route-1')
  expect(mainAfterRotate.body['sessionId']).toBe(ROTATED_SESSION)

  const promptsBeforeRestart = f.memberPrompts.length
  await f.restart()

  // Host session still bound to group, no duplicate member dispatch after restart.
  const afterRestart = await f.getSnapshot('host', groupId)
  expect(afterRestart.group.hostSessionId).toBe(hostSessionId)
  expect(afterRestart.calls[0]!.status).toBe('dispatched')
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(f.memberPrompts.length).toBe(promptsBeforeRestart)

  // Member replies after restart -> collected once, round summarizes.
  f.replyAs('node-a', 's-backend', '重启后回复仍被准确收集')
  await waitFor(() => expect(f.hostPrompts.length).toBeGreaterThanOrEqual(2))
  expect(f.hostPrompts.at(-1)!.sessionId).toBe(hostSessionId)
  f.hostEmitText(hostSessionId, '重启后总结完成')
  await waitFor(async () => {
    const s = await f.getSnapshot('host', groupId)
    return s.rounds[0]!.status === 'completed' && s.messages.filter(m => m.authorKind === 'member').length === 1
  })

  // Simulate member call mixed turn -> unconfirmed (待核实), never substitutes other reply.
  await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, { clientMessageId: 'mix-1', text: '追问后端', scopeKind: 'members', memberIds: [(afterRestart.members[0]!).memberId] })
  await waitFor(() => expect(f.memberPrompts.length).toBe(promptsBeforeRestart + 1))

  const memberPromptRpc = f.memberPrompts.at(-1)!.rpcId
  const s = f.remoteSessions.get('node-a:s-backend')!
  s.turn++
  const turn = s.turn
  s.nextSeq++
  s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'turn/start', data: { turn } } })
  s.nextSeq++
  s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'user/message', data: { source: { kind: 'user', rpcId: memberPromptRpc } } } })
  s.nextSeq++
  s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'user/message', data: { source: { kind: 'user', rpcId: 'someone-else-rpc' } } } })
  s.nextSeq++
  s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'assistant/message', data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: '这不是本次点名答案' }] } } } })
  s.nextSeq++
  s.events.push({ event: { seq: s.nextSeq, time: Date.now(), type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } })

  await waitFor(async () => {
    const snap = await f.getSnapshot('host', groupId)
    return snap.calls.some(c => c.status === 'unconfirmed')
  })
  const mixedSnap = await f.getSnapshot('host', groupId)
  expect(mixedSnap.messages.some(m => m.text.includes('这不是本次点名答案'))).toBe(false)
  const mixedCall = mixedSnap.calls.find(c => c.status === 'unconfirmed')!
  const refreshed = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/calls/${mixedCall.callId}/refresh`)
  expect(refreshed.body['call']).toMatchObject({ status: 'unconfirmed' })

  // Destroy host session on native DSH -> group recreates new host session and resumes.
  f.hostSessions.delete(hostSessionId)
  // End mixed round manually to let next round start cleanly.
  const mixRoundId = mixedCall ? mixedSnap.calls.find(c => c.callId === mixedCall.callId)!.roundId : ''
  await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/rounds/${mixRoundId}/end`)
  const afterHostRecreate = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, { clientMessageId: 're-host', text: '新议题', scopeKind: 'host' })
  expect(afterHostRecreate.status).toBe(201)
  await waitFor(async () => {
    const snap = await f.getSnapshot('host', groupId)
    return snap.group.hostGeneration >= 2 && snap.group.hostSessionId !== hostSessionId
  })
  const snapFinal = await f.getSnapshot('host', groupId)
  await waitFor(() => expect(f.hostPrompts.some(p => p.sessionId === snapFinal.group.hostSessionId && p.text.includes('新议题'))).toBe(true))
  f.hostEmitText(snapFinal.group.hostSessionId, '主 Bot 独立答复')
  await waitFor(async () => (await f.getSnapshot('host', groupId)).rounds.find(r => r.roundId === (afterHostRecreate.body['round'] as { roundId: string }).roundId)!.status === 'completed')
  const completed = await f.getSnapshot('host', groupId)
  expect(completed.messages.some(m => m.text === '主 Bot 独立答复')).toBe(true)
  expect(f.memberPrompts.length).toBe(promptsBeforeRestart + 1) // scopeKind host never dispatched to member
})

it('shares groups across sharedAdmins under the same runtimeOwner while isolating other accounts, stops collection on revoke/remove, supports dedicated context and pure ACP', async () => {
  const f = await createFixture({ withPureAcp: true, batchWaitMs: 8000 })
  const share = await f.joinBot('host', 'node-a', 's-backend')
  // shared admin joins bot into the shared runtime roster (same shareId scope for shared runtime owner).
  const sharedShare = await f.joinBot('shared', 'node-a', 's-qa')
  expect(sharedShare).toBeTruthy()

  const hostCreated = await f.api('host', 'POST', '/api/mais-bot/groups', { name: '宿主机主账号的群', members: [{ shareId: share }] })
  expect(hostCreated.status).toBe(201)
  const hostGroup = hostCreated.body['group'] as { groupId: string; hostSessionId: string }

  const created = await f.api('shared', 'POST', '/api/mais-bot/groups', { name: '共享管理员的群', members: [{ shareId: sharedShare }] })
  expect(created.status).toBe(201)
  const group = created.body['group'] as { groupId: string; hostSessionId: string }

  // Host and shared admin share the same runtimeOwner, so both list and read each other's groups.
  const sharedList = await f.api('shared', 'GET', '/api/mais-bot/groups')
  expect(sharedList.status).toBe(200)
  const sharedGroupIds = (sharedList.body['groups'] as Array<{ groupId: string }>).map(g => g.groupId)
  expect(sharedGroupIds).toContain(hostGroup.groupId)
  expect(sharedGroupIds).toContain(group.groupId)
  expect((await f.api('shared', 'GET', `/api/mais-bot/groups/${hostGroup.groupId}`)).status).toBe(200)
  expect((await f.api('shared', 'GET', `/api/mais-bot/groups/${hostGroup.groupId}/messages`)).status).toBe(200)

  const hostList = await f.api('host', 'GET', '/api/mais-bot/groups')
  expect(hostList.status).toBe(200)
  const hostGroupIds = (hostList.body['groups'] as Array<{ groupId: string }>).map(g => g.groupId)
  expect(hostGroupIds).toContain(hostGroup.groupId)
  expect(hostGroupIds).toContain(group.groupId)
  expect((await f.api('host', 'GET', `/api/mais-bot/groups/${group.groupId}`)).status).toBe(200)

  // Unrelated account remains strictly isolated (404) for both host's and shared admin's groups.
  for (const targetId of [hostGroup.groupId, group.groupId]) {
    expect((await f.api('other', 'GET', `/api/mais-bot/groups/${targetId}`)).status).toBe(404)
    expect((await f.api('other', 'GET', `/api/mais-bot/groups/${targetId}/messages`)).status).toBe(404)
    expect((await f.api('other', 'POST', `/api/mais-bot/groups/${targetId}/messages`, { clientMessageId: 'hack', text: 'x' })).status).toBe(404)
    expect((await f.api('other', 'GET', `/api/mais-bot/groups/${targetId}/events`)).status).toBe(404)
  }

  // Owner (shared admin) can create round, then revoke grant -> late reply is not collected.
  const snap = await f.getSnapshot('shared', group.groupId)
  await f.api('shared', 'POST', `/api/mais-bot/groups/${group.groupId}/messages`, {
    clientMessageId: 'rev-1', text: '问测试', scopeKind: 'members', memberIds: [snap.members[0]!.memberId],
  })
  await waitFor(() => expect(f.memberPrompts.some(p => p.sessionId === 's-qa')).toBe(true))

  await f.api('shared', 'POST', '/api/mais-bot/session-access/revoke', { serverId: 'node-a', sessionId: 's-qa' })
  f.replyAs('node-a', 's-qa', '撤销授权后的回复不应进群')
  await new Promise(resolve => setTimeout(resolve, 1600))
  const afterRevoke = await f.getSnapshot('shared', group.groupId)
  expect(afterRevoke.messages.some(m => m.text.includes('撤销授权后的回复'))).toBe(false)

  // Dedicated context member: creates new session on node-a, never writes to original session.
  const dedCreated = await f.api('host', 'POST', '/api/mais-bot/groups', {
    name: '独立上下文群', members: [{ shareId: share, contextMode: 'dedicated' }],
  })
  expect(dedCreated.status).toBe(201)
  const dedGroup = dedCreated.body['group'] as { groupId: string; hostSessionId: string }
  const dedSnap = await f.getSnapshot('host', dedGroup.groupId)
  expect(dedSnap.members[0]!.sessionId).not.toBe('s-backend')
  await f.api('host', 'POST', `/api/mais-bot/groups/${dedGroup.groupId}/messages`, {
    clientMessageId: 'ded-1', text: '独立上下文问题', scopeKind: 'members', memberIds: [dedSnap.members[0]!.memberId],
  })
  await waitFor(() => expect(f.memberPrompts.some(p => p.sessionId === dedSnap.members[0]!.sessionId)).toBe(true))
  expect(f.memberPrompts.some(p => p.sessionId === dedSnap.members[0]!.sessionId && p.text.includes('独立上下文问题'))).toBe(true)
  expect(f.memberPrompts.some(p => p.sessionId === 's-backend' && p.text.includes('独立上下文问题'))).toBe(false)

  // Pure ACP member end-to-end reply extraction.
  const pureCreated = await f.api('host', 'POST', '/api/mais-bot/groups', {
    name: '纯ACP群', members: [{ shareId: await f.joinBot('host', 'node-pure', 'p-worker') }],
  })
  expect(pureCreated.status).toBe(201)
  const pureGroup = pureCreated.body['group'] as { groupId: string; hostSessionId: string }
  const pureSnap = await f.getSnapshot('host', pureGroup.groupId)
  await f.api('host', 'POST', `/api/mais-bot/groups/${pureGroup.groupId}/messages`, {
    clientMessageId: 'pure-1', text: '纯 ACP 测试', scopeKind: 'members', memberIds: [pureSnap.members[0]!.memberId],
  })
  await waitFor(async () => {
    const s = await f.getSnapshot('host', pureGroup.groupId)
    return s.calls.some(c => c.status === 'replied')
  }, { timeout: 10000 })
  const pureFinal = await f.getSnapshot('host', pureGroup.groupId)
  expect(pureFinal.messages.some(m => m.authorKind === 'member' && m.text.includes('纯ACP回复：'))).toBe(true)
})

it('dispatches @members directly in collecting without initial planning, including queued promotion and final summary', async () => {
  const f = await createFixture({ batchWaitMs: 8000 })
  await f.joinBot('host', 'node-a', 's-backend')
  await f.joinBot('host', 'node-a', 's-qa')
  await f.joinBot('host', 'node-a', 's-ops')
  const sessions = ((await f.api('host', 'GET', '/api/mais-bot/sessions')).body['sessions']) as Array<{ shareId: string; label: string }>
  const created = await f.api('host', 'POST', '/api/mais-bot/groups', {
    name: '直接点名群',
    members: ['后端', '测试', '运维'].map(label => ({ shareId: sessions.find(s => s.label === label)!.shareId })),
  })
  expect(created.status).toBe(201)
  const groupId = (created.body['group'] as { groupId: string }).groupId
  const hostSessionId = (created.body['group'] as { hostSessionId: string }).hostSessionId
  const snap = await f.getSnapshot('host', groupId)
  const beMember = snap.members.find(m => m.sessionId === 's-backend')!
  const qaMember = snap.members.find(m => m.sessionId === 's-qa')!

  const observedStatuses = new Set<string>()

  const first = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, {
    clientMessageId: 'direct-1', text: '@后端 帮忙看下接口耗时', scopeKind: 'members', memberIds: [beMember.memberId],
  })
  expect(first.status).toBe(201)
  expect((first.body['round'] as { status: string }).status).toBe('collecting')
  const firstRoundId = (first.body['round'] as { roundId: string }).roundId

  await waitFor(() => expect(f.memberPrompts.length).toBe(1))
  expect(f.memberPrompts[0]!.sessionId).toBe('s-backend')
  expect(f.memberPrompts[0]!.text).toContain('帮忙看下接口耗时')
  expect(f.hostPrompts).toHaveLength(0)

  // While round 1 is collecting, queue another explicit @members round; it must promote straight to collecting.
  const queued = await f.api('host', 'POST', `/api/mais-bot/groups/${groupId}/messages`, {
    clientMessageId: 'direct-2', text: '@测试 跑一下回归', scopeKind: 'members', memberIds: [qaMember.memberId],
  })
  expect((queued.body['round'] as { status: string }).status).toBe('queued')
  const queuedRoundId = (queued.body['round'] as { roundId: string }).roundId

  const trackTimer = setInterval(() => {
    void f.getSnapshot('host', groupId).then(s => {
      for (const r of s.rounds) observedStatuses.add(`${r.roundId}:${r.status}`)
    }).catch(() => undefined)
  }, 15)

  f.replyAs('node-a', 's-backend', '接口耗时 32ms，正常')
  await waitFor(() => expect(f.hostPrompts.length).toBe(1))
  expect(f.hostPrompts[0]!.text).not.toContain('本轮分工如下')
  f.hostEmitText(hostSessionId, '后端反馈接口耗时 32ms。')
  await waitFor(async () => (await f.getSnapshot('host', groupId)).rounds.find(r => r.roundId === firstRoundId)?.status === 'completed')

  await waitFor(() => expect(f.memberPrompts.some(p => p.sessionId === 's-qa')).toBe(true))
  const promotedSnap = await f.getSnapshot('host', groupId)
  expect(promotedSnap.rounds.find(r => r.roundId === queuedRoundId)!.status).toBe('collecting')
  expect(promotedSnap.calls.filter(c => c.roundId === queuedRoundId).map(c => c.memberId)).toEqual([qaMember.memberId])
  expect(promotedSnap.messages.some(m => m.roundId === queuedRoundId && m.kind === 'call_card' && m.roleLabel === '点名')).toBe(true)
  expect(f.hostPrompts).toHaveLength(1) // no plan turn for queued promotion
  expect(f.memberPrompts.every(p => p.sessionId !== 's-ops')).toBe(true)

  f.replyAs('node-a', 's-qa', '回归全部通过')
  await waitFor(() => expect(f.hostPrompts.length).toBe(2))
  f.hostEmitText(hostSessionId, '测试回归通过，议题完成。')
  await waitFor(async () => (await f.getSnapshot('host', groupId)).rounds.find(r => r.roundId === queuedRoundId)?.status === 'completed')
  clearInterval(trackTimer)
  await new Promise(resolve => setTimeout(resolve, 40))

  for (const entry of observedStatuses) {
    if (entry.startsWith(`${firstRoundId}:`)) expect(entry).not.toBe(`${firstRoundId}:planning`)
    if (entry.startsWith(`${queuedRoundId}:`)) expect(entry).not.toBe(`${queuedRoundId}:planning`)
  }
  const finalSnap = await f.getSnapshot('host', groupId)
  expect(finalSnap.messages.some(m => m.roundId === firstRoundId && m.authorKind === 'host' && m.roleLabel !== '点名' && m.kind === 'summary')).toBe(true)
})
