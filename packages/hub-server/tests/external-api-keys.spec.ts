import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExternalApiKeyStore, extractExternalApiKey, hasExternalApiKeyCredential } from '../src/external-api-key-store.js'
import { GroupChatStore } from '../src/group-chat-store.js'
import { nativeWebOwner } from '../src/native-web-access.js'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'

const MAIN_SESSION = 'session-11111111-1111-4111-8111-111111111111'
const HOST_SESSION_ID = 'session-33333333-3333-4333-8333-333333333333'
const GROUP_ID = 'grp-external-1'
const OTHER_GROUP_ID = 'grp-other-1'

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllEnvs()
})

describe('ExternalApiKeyStore', () => {
  it('creates msk_ keys storing only SHA-256 digests, isolates by creator, verifies and revokes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mais-eak-store-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'external-keys.yaml')
    const store = new ExternalApiKeyStore(file)

    const a = store.create({ name: '脚本A', username: 'alice', creatorOwner: 'owner-a' })
    const b = store.create({ name: '脚本B', username: 'bob', creatorOwner: 'owner-b' })
    expect(a.apiKey.startsWith('msk_')).toBe(true)
    expect(a.apiKey.length).toBeGreaterThan(30)

    const onDisk = await readFile(file, 'utf8')
    expect(onDisk).not.toContain(a.apiKey)
    expect(onDisk).toContain(a.info.prefix.slice(0, 8))

    expect(store.verify(a.apiKey)?.username).toBe('alice')
    expect(store.verify('msk_wrong-key')).toBeUndefined()
    expect(store.verify(undefined)).toBeUndefined()
    expect(store.listForCreator('owner-a').map(k => k.id)).toEqual([a.info.id])

    const reloaded = new ExternalApiKeyStore(file)
    expect(reloaded.verify(a.apiKey)?.name).toBe('脚本A')
    expect(reloaded.deleteForCreator(a.info.id, 'owner-b')).toBe(false)
    expect(reloaded.deleteForCreator(a.info.id, 'owner-a')).toBe(true)
    expect(new ExternalApiKeyStore(file).verify(a.apiKey)).toBeUndefined()
    expect(new ExternalApiKeyStore(file).verify(b.apiKey)?.username).toBe('bob')
  })

  it('extracts credentials from x-api-key or Bearer msk_ only', () => {
    expect(extractExternalApiKey({ 'x-api-key': ' msk_abc ' })).toBe('msk_abc')
    expect(extractExternalApiKey({ authorization: 'Bearer msk_xyz' })).toBe('msk_xyz')
    expect(extractExternalApiKey({ authorization: 'Bearer session-token' })).toBeUndefined()
    expect(hasExternalApiKeyCredential({ 'x-api-key': 'msk_abc' })).toBe(true)
    expect(hasExternalApiKeyCredential({ authorization: 'Bearer msk_abc' })).toBe(true)
    expect(hasExternalApiKeyCredential({ authorization: 'Bearer session-token' })).toBe(false)
    expect(hasExternalApiKeyCredential({ cookie: 'dsh_hub_session=abc' })).toBe(false)
  })
})

interface HostSessionMock {
  sessionId: string
  cursor: number
  running: boolean
  records: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>
}

async function startFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'mais-ext-api-hub-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))

  const usersFile = join(dir, 'users.yaml')
  const users = new UserStore(usersFile)
  const hostUser = users.createUser({ username: 'host', password: 'fixture-password', role: 'admin' })
  const otherUser = users.createUser({ username: 'other', password: 'fixture-password', role: 'admin' })
  const hostCreatorOwner = nativeWebOwner(hostUser.username, hostUser.createdAt)
  const otherCreatorOwner = nativeWebOwner(otherUser.username, otherUser.createdAt)

  const currentSessionFile = join(dir, 'current-session')
  await writeFile(currentSessionFile, `${MAIN_SESSION}\n`, { mode: 0o600 })

  const proxyEnv = 'EXT_API_PROXY_SECRET'
  const dshTokenEnv = 'EXT_API_DSH_TOKEN'
  const toolsTokenEnv = 'EXT_API_TOOLS_TOKEN'
  vi.stubEnv(proxyEnv, 'ext-api-proxy-secret-'.padEnd(48, 'p'))
  vi.stubEnv(dshTokenEnv, 'ext-api-dsh-token-'.padEnd(48, 't'))
  vi.stubEnv(toolsTokenEnv, 'ext-api-tools-token-'.padEnd(48, 'x'))

  const hostSessions = new Map<string, HostSessionMock>()
  for (const id of [MAIN_SESSION, HOST_SESSION_ID]) {
    hostSessions.set(id, { sessionId: id, cursor: 0, running: false, records: [] })
  }
  const pushHostRecord = (sessionId: string, type: string, data: Record<string, unknown>): void => {
    const s = hostSessions.get(sessionId)!
    s.cursor++
    s.records.push({ event: { seq: s.cursor, time: Date.now(), type, data } })
  }
  const hostEmitText = (sessionId: string, text: string): void => {
    const s = hostSessions.get(sessionId)!
    pushHostRecord(sessionId, 'assistant/message', { message: { source: { kind: 'model' }, content: [{ type: 'text', text }] } })
    pushHostRecord(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.running = false
  }

  const hostReplyText = '主 Bot 自动答复：外部会话已收到'
  let autoReply = true
  const hostPromptTexts: string[] = []
  const timers = new Set<NodeJS.Timeout>()

  const dshServer: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/' && url.searchParams.has('token')) {
      res.writeHead(200, { 'set-cookie': 'dsh_auth=ext-api-cookie; Path=/' })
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
        return ok({ items: [...hostSessions.values()].map(s => ({ sessionId: s.sessionId, running: s.running, cwd: '/ws', projections: { values: {} } })) })
      case 'session/projections':
        return ok({ values: { modelSelection: { next: { provider: 'p', model: 'm' } } } })
      case 'session/state': {
        const s = hostSessions.get(String(request['sessionId']))
        return s ? ok({ cursor: s.cursor, running: s.running, queue: [], pendingInput: [] }) : fail('session not found')
      }
      case 'session/prompt': {
        const sessionId = String(request['sessionId'])
        const s = hostSessions.get(sessionId)
        if (!s) return fail('session not found')
        const text = (request['content'] as Array<{ type?: string; text?: string }> | undefined)?.find(b => b.type === 'text')?.text ?? ''
        pushHostRecord(sessionId, 'user/message', { source: { kind: 'user', rpcId: request['requestId'] }, content: request['content'] })
        s.running = true
        hostPromptTexts.push(text)
        ok({ accepted: true })
        if (autoReply) {
          const t = setTimeout(() => {
            timers.delete(t)
            hostEmitText(sessionId, hostReplyText)
          }, 30)
          timers.add(t)
        }
        return
      }
      case 'session/wait': {
        const s = hostSessions.get(String(request['sessionId']))
        if (!s) return fail('session not found')
        const afterSeq = Number(request['afterSeq'] ?? 0)
        const records = s.records.filter(r => r.event.seq > afterSeq).slice(0, Number(request['maxMessages'] ?? 64))
        return ok({ reason: s.running ? 'timeout' : 'idle', state: { cursor: s.cursor, running: s.running, pendingInput: [] }, output: { records, truncated: false } })
      }
      case 'session/page': {
        const s = hostSessions.get(String(request['sessionId']))
        if (!s) return fail('session not found')
        const beforeSeq = request['beforeSeq'] !== undefined ? Number(request['beforeSeq']) : Infinity
        const matched = s.records.filter(r => r.event.seq < beforeSeq)
        return ok({ records: matched.slice(-Number(request['maxMessages'] ?? 50)), hasMore: false })
      }
      case 'session/cancel': {
        const s = hostSessions.get(String(request['sessionId']))
        if (s) s.running = false
        return ok({ accepted: true })
      }
      default:
        return ok({})
    }
  })
  await new Promise<void>(resolve => dshServer.listen(0, '127.0.0.1', () => resolve()))
  cleanups.push(() => new Promise<void>(resolve => {
    for (const t of timers) clearTimeout(t)
    dshServer.close(() => resolve())
  }))
  const dshOrigin = `http://127.0.0.1:${(dshServer.address() as { port: number }).port}`

  const groupDbFile = join(dir, 'groups.sqlite')
  const seedStore = await GroupChatStore.open(groupDbFile)
  const now = Date.now()
  seedStore.createGroup({
    groupId: GROUP_ID, creatorOwner: hostCreatorOwner, runtimeOwner: hostCreatorOwner, name: '外部接入群',
    hostSessionId: HOST_SESSION_ID, hostGeneration: 1, pinned: false, memberVersion: 1,
    lastActivityAt: now, createdAt: now, updatedAt: now,
  }, [{ shareId: 'sh_seed_1', serverId: 'node-a', sessionId: 's-a1', contextMode: 'original', label: '成员甲' }])
  seedStore.createGroup({
    groupId: OTHER_GROUP_ID, creatorOwner: otherCreatorOwner, runtimeOwner: otherCreatorOwner, name: '他人的群',
    hostSessionId: HOST_SESSION_ID, hostGeneration: 1, pinned: false, memberVersion: 1,
    lastActivityAt: now, createdAt: now, updatedAt: now,
  }, [])
  seedStore.close()

  const config = resolveHubConfig({
    host: '127.0.0.1', port: 0,
    usersFile,
    botDispatchLedgerFile: join(dir, 'ledger.sqlite'),
    nodesFile: join(dir, 'nodes.json'),
    groupChat: { file: groupDbFile, pollIntervalMs: 60, batchWaitMs: 300, hostTurnTimeoutMs: 5000, collectWindowMs: 30_000 },
    nativeWeb: {
      proxySecretEnv: proxyEnv, publicOrigin: 'https://mais.example.test',
      accounts: [{
        username: 'host', userCreatedAt: hostUser.createdAt, routeId: 'host-route-1', mainSessionId: MAIN_SESSION,
        currentSessionFile, origin: dshOrigin, tokenEnv: dshTokenEnv, toolsTokenEnv, sharedAdmins: [],
      }],
    },
  })
  const hub = await startHubServer(config)
  cleanups.push(() => hub.close())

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
  const api = async (method: string, path: string, opts: { cookie?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const res = await fetch(`${hub.url}${path}`, {
      method,
      headers: {
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.headers ?? {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    })
    const text = await res.text()
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(text) as Record<string, unknown> } catch { parsed = { raw: text } }
    return { status: res.status, body: parsed }
  }

  return { hub, login, api, hostEmitText, setAutoReply: (v: boolean) => { autoReply = v }, hostPromptTexts }
}

describe('External API key integration', () => {
  it('lets an external key call Main Bot group chat while keeping key management and other APIs locked', async () => {
    const f = await startFixture()
    const hostCookie = await f.login('host')
    const otherCookie = await f.login('other')

    expect((await f.api('POST', '/api/external-api-keys', { body: { name: '无登录' } })).status).toBe(401)

    const created = await f.api('POST', '/api/external-api-keys', { cookie: hostCookie, body: { name: '外部脚本' } })
    expect(created.status).toBe(201)
    const apiKey = created.body['apiKey'] as string
    const keyId = (created.body['key'] as { id: string }).id
    expect(apiKey.startsWith('msk_')).toBe(true)

    const otherKey = await f.api('POST', '/api/external-api-keys', { cookie: otherCookie, body: { name: '他人的Key' } })
    const otherApiKey = otherKey.body['apiKey'] as string
    const otherKeyId = (otherKey.body['key'] as { id: string }).id

    const listHost = await f.api('GET', '/api/external-api-keys', { cookie: hostCookie })
    expect(listHost.status).toBe(200)
    expect((listHost.body['keys'] as Array<{ id: string }>).map(k => k.id)).toEqual([keyId])
    expect(JSON.stringify(listHost.body)).not.toContain(apiKey)
    expect(JSON.stringify(listHost.body)).not.toContain(otherKeyId)

    // An external key cannot list/mint/revoke keys or access admin APIs.
    expect((await f.api('GET', '/api/external-api-keys', { headers: { authorization: `Bearer ${apiKey}` } })).status).toBe(401)
    expect((await f.api('POST', '/api/external-api-keys', { headers: { authorization: `Bearer ${apiKey}` }, body: { name: 'self-mint' } })).status).toBe(401)
    expect((await f.api('GET', '/api/api-keys', { headers: { authorization: `Bearer ${apiKey}` } })).status).toBeGreaterThanOrEqual(400)
    // Another user cannot revoke host's key.
    expect((await f.api('DELETE', `/api/external-api-keys/${keyId}`, { cookie: otherCookie })).status).toBe(404)

    const bearer = { authorization: `Bearer ${apiKey}` }

    // Groups list & ownership isolation.
    const groups = await f.api('GET', '/api/mais-bot/groups', { headers: bearer })
    expect(groups.status).toBe(200)
    expect(groups.body['available']).toBe(true)
    expect((groups.body['groups'] as Array<{ groupId: string }>).map(g => g.groupId)).toContain(GROUP_ID)
    expect((await f.api('GET', `/api/mais-bot/groups/${OTHER_GROUP_ID}`, { headers: bearer })).status).toBe(404)
    expect((await f.api('GET', '/api/mais-bot/groups', { headers: { authorization: `Bearer ${otherApiKey}` } })).body['groups']).toHaveLength(1)

    // Cross-origin header is fine with API key (not cookie CSRF), while bad keys get 401.
    const crossOrigin = await f.api('POST', `/api/mais-bot/groups/${GROUP_ID}/chat`, {
      headers: { ...bearer, origin: 'https://external-script.example' },
      body: { text: '跨域测试', scopeKind: 'host', waitMs: 8000 },
    })
    expect(crossOrigin.status).toBe(200)
    const badKey = await f.api('GET', '/api/mais-bot/groups', { headers: { authorization: 'Bearer msk_not-a-real-key' } })
    expect(badKey.status).toBe(401)
    expect(badKey.body['error']).toBe('invalid_api_key')

    // Synchronous chat via x-api-key header: waits for Main Bot reply and returns reply text.
    const chat = await f.api('POST', `/api/mais-bot/groups/${GROUP_ID}/chat`, {
      headers: { 'x-api-key': apiKey },
      body: { text: '你好，主 Bot，请汇报当前状态。', scopeKind: 'host', clientMessageId: 'ext-req-001', waitMs: 8000 },
    })
    expect(chat.status).toBe(200)
    expect(chat.body['done']).toBe(true)
    expect(chat.body['timedOut']).toBe(false)
    expect(chat.body['status']).toBe('completed')
    expect(chat.body['reply']).toBe('主 Bot 自动答复：外部会话已收到')
    const replyMessage = chat.body['replyMessage'] as { authorKind: string; text: string }
    expect(replyMessage.authorKind).toBe('host')
    const msgs = chat.body['messages'] as Array<{ authorKind: string; authorLabel: string; text: string }>
    expect(msgs.every(m => m.authorKind !== 'user')).toBe(true)
    expect(msgs.some(m => m.authorKind === 'host' && m.text === '主 Bot 自动答复：外部会话已收到')).toBe(true)
    const roundId = chat.body['roundId'] as string
    const history = await f.api('GET', `/api/mais-bot/groups/${GROUP_ID}/messages?limit=20`, { headers: bearer })
    expect(history.status).toBe(200)
    const userMsg = (history.body['items'] as Array<{ authorKind: string; authorLabel: string; text: string }>)
      .find(m => m.authorKind === 'user' && m.text === '你好，主 Bot，请汇报当前状态。')
    expect(userMsg?.authorLabel).toContain('API')

    // Retry with same clientMessageId dedupes and returns the same round.
    const retry = await f.api('POST', `/api/mais-bot/groups/${GROUP_ID}/chat`, {
      headers: bearer,
      body: { text: '你好，主 Bot，请汇报当前状态。', scopeKind: 'host', clientMessageId: 'ext-req-001', waitMs: 5000 },
    })
    expect(retry.status).toBe(200)
    expect(retry.body['roundId']).toBe(roundId)
    expect(retry.body['deduped']).toBe(true)

    // Round query endpoint works with key.
    const roundGet = await f.api('GET', `/api/mais-bot/groups/${GROUP_ID}/rounds/${roundId}`, { headers: bearer })
    expect(roundGet.status).toBe(200)
    expect(roundGet.body['done']).toBe(true)
    expect(roundGet.body['reply']).toBe('主 Bot 自动答复：外部会话已收到')
    expect(Array.isArray(roundGet.body['calls'])).toBe(true)
    expect((await f.api('GET', `/api/mais-bot/groups/${GROUP_ID}/rounds/nonexistent-round`, { headers: bearer })).status).toBe(404)

    // Timeout path (waitMs small while host does not reply) returns done:false + timedOut:true, then later round query sees answer.
    f.setAutoReply(false)
    const slow = await f.api('POST', `/api/mais-bot/groups/${GROUP_ID}/chat`, {
      headers: bearer,
      body: { text: '慢一点的问题', scopeKind: 'host', waitMs: 400 },
    })
    expect(slow.status).toBe(200)
    expect(slow.body['done']).toBe(false)
    expect(slow.body['timedOut']).toBe(true)
    const slowRoundId = slow.body['roundId'] as string
    f.hostEmitText(HOST_SESSION_ID, '稍后的主 Bot 答复')
    let afterSlow = await f.api('GET', `/api/mais-bot/groups/${GROUP_ID}/rounds/${slowRoundId}`, { headers: bearer })
    await vi.waitFor(async () => {
      afterSlow = await f.api('GET', `/api/mais-bot/groups/${GROUP_ID}/rounds/${slowRoundId}`, { headers: bearer })
      expect(afterSlow.body['done']).toBe(true)
    }, { timeout: 5000 })
    expect(afterSlow.status).toBe(200)
    expect(afterSlow.body['reply']).toBe('稍后的主 Bot 答复')
    f.setAutoReply(true)

    // Validation and revocation.
    expect((await f.api('POST', `/api/mais-bot/groups/${GROUP_ID}/chat`, { headers: bearer, body: { text: '' } })).status).toBe(400)
    expect((await f.api('DELETE', `/api/external-api-keys/${keyId}`, { cookie: hostCookie })).body['ok']).toBe(true)
    const revoked = await f.api('GET', '/api/mais-bot/groups', { headers: bearer })
    expect(revoked.status).toBe(401)
    expect(revoked.body['error']).toBe('invalid_api_key')
    expect((await f.api('DELETE', `/api/external-api-keys/${keyId}`, { cookie: hostCookie })).status).toBe(404)
    expect((await f.api('GET', '/api/mais-bot/groups', { headers: { authorization: `Bearer ${otherApiKey}` } })).status).toBe(200)
  }, 30_000)
})
