import { createRequire } from 'node:module'
import { apply as mountBotTools, Config as botToolsConfig, inject as botToolsInject } from '../../dsh-plugin-acp/src/bot-tools.js'
import { AgentSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { createWebSocketMessageStream, sha256Hex } from '@dsh-hub/protocol'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { resolveHubConfig, startHubServer } from '../src/index.js'
import { briefHistory, findTurnReply } from '../src/bot-session-access.js'
import { PureAcpSessionStore } from '../src/pure-acp-session.js'
import { BotDispatchLedger } from '../src/bot-dispatch-ledger.js'
import { UserStore } from '../src/user-store.js'

const writeToken = `mais_share_${'a'.repeat(64)}`
const readToken = `mais_share_${'b'.repeat(64)}`
const otherToken = `mais_share_${'c'.repeat(64)}`
const paths = '/api/bot-sessions'
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop() })

async function setup(mode: boolean | 'builtin' = false, extraConfig?: (usersFile: string) => Parameters<typeof resolveHubConfig>[0]) {
  const managed = mode === true
  const builtin = mode === 'builtin'
  const ledgerDir = await mkdtemp(join(tmpdir(), 'mais-bot-http-'))
  cleanups.push(() => rm(ledgerDir, { recursive: true, force: true }))
  const seen: Array<{ method: string; payload: unknown }> = []
  let joinedReplyId: string | undefined
  let joinedReplyFinished = false
  let createdTitle: string | undefined
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  cleanups.push(() => new Promise<void>(resolve => { for (const socket of wss.clients) socket.terminate(); wss.close(() => resolve()) }))
  wss.on('connection', socket => {
    new AgentSideConnection(() => ({
      initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { _meta: { dsh: { version: 1 } } } }),
      authenticate: async () => {},
      newSession: async () => { throw new Error('unexpected session/new') },
      cancel: async () => {},
      prompt: async () => { throw new Error('unexpected standard prompt') },
      extMethod: async (name, params) => {
        if (name === '_dsh/events.subscribe') return {}
        const method = String(params.method)
        seen.push({ method, payload: params.payload })
        const ok = (value: unknown) => ({ rpcId: params.rpcId, result: { ok: true, value } })
        if (method === 'session.list') return ok({ items: [
          { sessionId: 'existing', running: true, cwd: '/private/path', projections: { values: { title: 'test' } } },
          { sessionId: 'outside', running: false },
          ...(createdTitle ? [{ sessionId: 'created-session', running: false, projections: { values: { title: createdTitle } } }] : []),
        ] })
        if (method === 'session.create') return ok({ sessionId: 'created-session' })
        if (method === 'session.rename') {
          createdTitle = (params.payload as { title: string }).title
          return ok({ title: createdTitle })
        }
        if (method === 'session.history') {
          const { beforeSeq, maxMessages } = params.payload as { beforeSeq?: number; maxMessages: number }
          const events = [
            { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }, { type: 'image', url: 'hidden-image' }] } } },
            { event: { seq: 2, type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'answer' } } } },
            { event: { seq: 3, type: 'assistant/message', data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: 'answer' }, { type: 'reasoning', text: 'hidden-reasoning' }] } } } },
            { event: { seq: 4, type: 'tool/result', data: { text: 'hidden-tool-result' } } },
            { event: { seq: 5, type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'private' } } } },
          ].filter(({ event }) => beforeSeq === undefined || event.seq < beforeSeq)
          if (joinedReplyId) {
            events.push(
              { event: { seq: 6, type: 'turn/start', data: { turn: 1 } } },
              { event: { seq: 7, type: 'user/message', data: { source: { kind: 'user', rpcId: joinedReplyId } } } },
              { event: { seq: 8, type: 'assistant/message', data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: 'exact reply' }, { type: 'reasoning', text: 'private reasoning' }] } } } },
            )
            if (joinedReplyFinished) events.push(
              { event: { seq: 9, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
              { event: { seq: 10, type: 'turn/start', data: { turn: 2 } } },
              { event: { seq: 11, type: 'user/message', data: { source: { kind: 'user', rpcId: 'another request' } } } },
              { event: { seq: 12, type: 'assistant/message', data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: 'another reply' }] } } } },
              { event: { seq: 13, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } },
            )
          }
          return ok({ events: events.slice(-maxMessages), hasMore: events.length > maxMessages })
        }
        if (method === 'session.prompt') {
          const first = (params.payload as { content?: Array<{ text?: string }> }).content?.[0]?.text
          if (first === 'original session only') joinedReplyId = String(params.rpcId)
          return ok({ accepted: first !== 'no acknowledgement' })
        }
        throw new Error('unexpected RPC')
      },
    }), createWebSocketMessageStream(socket))
  })
  await new Promise(resolve => wss.once('listening', resolve))
  const address = wss.address() as { port: number }
  const shared = { shareId: 'my-task', serverId: 'node-a', sessionId: 'existing', label: 'Test task' }
  const usersFile = join(ledgerDir, 'users.yaml')
  const config = resolveHubConfig({ host: '127.0.0.1', port: 0,
    webTokens: [{ id: 'web', token: 'web-only' }],
    ...(managed || builtin ? { usersFile } : {}),
    staticNodes: [{ serverId: 'node-a', url: `ws://127.0.0.1:${address.port}`, token: '' }],
    ...(!builtin ? { botDispatchLedgerFile: join(ledgerDir, 'dispatch.sqlite'), botSessionAccess: [
      { id: 'writer', sha256: sha256Hex(writeToken), sessions: [{ ...shared, canSend: true }] },
      { id: 'reader', sha256: sha256Hex(readToken), ...(managed ? { manageFromWeb: true } : {}), sessions: [{ ...shared, shareId: 'read-task' }] },
      { id: 'other', sha256: sha256Hex(otherToken), sessions: [{ ...shared, shareId: 'expired', expiresAt: '2000-01-01T00:00:00.000Z' }] },
    ] } : {}),
    ...extraConfig?.(usersFile),
  })
  const legacyGrant = managed ? await (async () => {
    const ledger = await BotDispatchLedger.open(config.botDispatchLedgerFile!)
    try { return ledger.saveGrant('reader', { serverId: 'node-a', sessionId: 'outside' }, 'Legacy external share', false) }
    finally { ledger.close() }
  })() : undefined
  let hub = await startHubServer(config)
  cleanups.push(() => hub.close())
  await vi.waitFor(() => expect(hub.registry.getConnection('node-a')?.isDshNode).toBe(true))
  return { seen, url: hub.url, legacyGrant, finishJoinedReply: () => { joinedReplyFinished = true }, disconnectNode: async () => {
    await new Promise<void>((resolve, reject) => {
      wss.close(error => error ? reject(error) : resolve())
      for (const socket of wss.clients) socket.terminate()
    })
    await vi.waitFor(() => expect(hub.registry.getConnection('node-a')).toBeUndefined())
  }, restart: async () => {
    await hub.close()
    hub = await startHubServer(config)
    await vi.waitFor(() => expect(hub.registry.getConnection('node-a')?.isDshNode).toBe(true))
  }, request: (path: string, token?: string, body?: unknown, method?: string) => fetch(`${hub.url}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) }
}

it('refuses insecure Hub configuration and credential reuse', async () => {
  const shared = [{ id: 'reader', sha256: sha256Hex(readToken), sessions: [] }]
  await expect(startHubServer(resolveHubConfig({ port: 0, botSessionAccess: shared }))).rejects.toThrow(/requires authentication/)
  await expect(startHubServer(resolveHubConfig({ port: 0, botSessionAccess: shared, webTokens: [{ id: 'web', token: readToken }] }))).rejects.toThrow(/do not reuse/)
})

it('lists only matching, unexpired shares and rejects web tokens', async () => {
  const { request, seen } = await setup()
  expect((await request(paths)).status).toBe(401)
  expect((await request(paths, 'web-only')).status).toBe(401)
  expect((await request('/api/nodes', writeToken)).status).toBe(401)
  expect(await (await request(paths, writeToken)).json()).toEqual({ sessions: [{ shareId: 'my-task', label: 'Test task', online: true, canSend: true }] })
  expect(await (await request(paths, otherToken)).json()).toEqual({ sessions: [] })
  expect((await request(`${paths}/my-task`, readToken)).status).toBe(404)
  expect((await request(`${paths}/expired`, otherToken)).status).toBe(404)
  expect(seen).toEqual([])
})

it('returns recent plain-text history and queues only to the bound existing session', async () => {
  const { seen, request } = await setup()
  const read = await request(`${paths}/my-task?limit=5`, writeToken)
  expect(read.status).toBe(200)
  expect(await read.json()).toMatchObject({ running: true, messages: [{ seq: 1, role: 'user', text: 'hello' }, { seq: 3, role: 'assistant', text: 'answer' }], hasMore: false })
  expect(seen).toContainEqual({ method: 'session.history', payload: { sessionId: 'existing', maxMessages: 5 } })
  const sendPath = `${paths}/my-task/messages`
  expect((await request(`${paths}/read-task/messages`, readToken, { text: 'no' })).status).toBe(403)
  expect((await request(sendPath, writeToken, { text: '　 /permission bypass' })).status).toBe(400)
  expect((await request(sendPath, writeToken, { text: 'no', sessionId: 'outside', mode: 'steer' })).status).toBe(400)
  const res = await request(sendPath, writeToken, { text: ' follow up ' })
  expect(res.status).toBe(202)
  expect(await res.json()).toMatchObject({ shareId: 'my-task', accepted: true })
  expect(seen.filter(call => call.method === 'session.prompt')).toEqual([
    { method: 'session.prompt', payload: { sessionId: 'existing', mode: 'queue', content: [{ type: 'text', text: 'follow up' }] } },
  ])
})


async function mountNativeTools(url: string, token: string, mode: 'joined' | 'shared' = 'shared') {
  const requireFromPlugin = createRequire(new URL('../../dsh-plugin-acp/package.json', import.meta.url))
  const toolsPath = requireFromPlugin.resolve('@deepseek-ai/dsh-tools')
  const requireFromTools = createRequire(toolsPath)
  const { Context } = await import(requireFromTools.resolve('@deepseek-ai/cordis'))
  const { default: ToolRuntime } = await import(toolsPath)
  const { default: SystemPrompt } = await import(requireFromTools.resolve('@deepseek-ai/dsh-system-prompt'))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  vi.stubEnv('MAIS_TEST_NATIVE_TOKEN', token)
  cleanups.push(async () => { vi.unstubAllEnvs() })
  const plugin = await ctx.plugin({ inject: botToolsInject, Config: botToolsConfig, apply: mountBotTools }, { hubUrl: url, tokenEnv: 'MAIS_TEST_NATIVE_TOKEN', mode })
  const invoke = async (name: string, args: object) => {
    const result = await ctx.tools.execute({ name, arguments: args, callId: name, signal: new AbortController().signal })
    expect(result.isError).not.toBe(true)
    return JSON.parse(result.content[0].text)
  }
  return { ctx, plugin, invoke }
}

it('executes the three tools through the native DSH registry, Hub and ACP without starting a new session', async () => {
  const { seen, url } = await setup()
  const { ctx, plugin, invoke } = await mountNativeTools(url, writeToken)
  expect((await invoke('mais_list_shared_sessions', {})).sessions[0].shareId).toBe('my-task')
  expect((await invoke('mais_read_session', { shareId: 'my-task' })).messages.at(-1).text).toBe('answer')
  expect(await invoke('mais_send_message', { shareId: 'my-task', text: 'from native DSH' })).toMatchObject({ accepted: true })
  expect(seen.at(-1)).toEqual({ method: 'session.prompt', payload: { sessionId: 'existing', mode: 'queue', content: [{ type: 'text', text: 'from native DSH' }] } })
  await plugin.dispose()
  expect(ctx.tools.get('mais_send_message')).toBeUndefined()
})



it('deduplicates concurrent sends, returns saved receipts after restart and rejects ID reuse', async () => {
  const { request, seen, restart } = await setup()
  const endpoint = `${paths}/my-task/messages`
  const body = { requestId: 'task-1', text: 'original instruction' }
  const responses = await Promise.all([request(endpoint, writeToken, body), request(endpoint, writeToken, body)])
  expect(responses.map(r => r.status)).toContain(202)
  for (const response of responses) expect([202, 409]).toContain(response.status)
  expect(seen.filter(call => call.method === 'session.prompt')).toHaveLength(1)
  expect((await request(endpoint, writeToken, { ...body, text: 'changed instruction' })).status).toBe(409)
  expect((await request(`${paths}/read-task/messages/task-1`, readToken)).status).toBe(404)

  const ambiguous = { requestId: 'task-2', text: 'no acknowledgement' }
  expect(await (await request(endpoint, writeToken, ambiguous)).json()).toMatchObject({ status: 'unconfirmed' })
  expect(seen.filter(call => call.method === 'session.prompt')).toHaveLength(2)
  await restart()
  for (const [id, status] of [['task-1', 'accepted'], ['task-2', 'unconfirmed']]) {
    expect(await (await request(`${endpoint}/${id}`, writeToken)).json()).toMatchObject({ requestId: id, status })
  }
  expect((await request(endpoint, writeToken, body)).status).toBe(202)
  expect((await request(endpoint, writeToken, ambiguous)).status).toBe(502)
  expect(seen.filter(call => call.method === 'session.prompt')).toHaveLength(2)
})


it('keeps existing external grants separate from built-in memberships, even for the same session', async () => {
  const { request, legacyGrant } = await setup(true)
  const target = { serverId: 'node-a', sessionId: 'outside' }
  const endpoint = '/api/mais-bot/session-access'
  const { token } = await (await request('/api/auth/setup', undefined, { username: 'admin', password: 'test-password' })).json() as { token: string }
  expect(legacyGrant?.shareId).toBeTruthy()
  const external = `${paths}/${legacyGrant!.shareId}`
  expect((await request(external, readToken)).status).toBe(200)
  expect((await request(`${external}/messages`, readToken, { text: 'read only' })).status).toBe(403)
  expect((await request('/api/mais-bot/sessions', readToken)).status).toBe(401)
  expect(await (await request('/api/mais-bot/sessions', token)).json()).toMatchObject({ sessions: [] })
  expect((await request(endpoint, token, { ...target, botId: 'reader' })).status).toBe(400)
  const { shareId } = await (await request(endpoint, token, target)).json() as { shareId: string }
  expect(shareId).toBeTruthy()
  expect(shareId).not.toBe(legacyGrant!.shareId)
  expect((await request(`${paths}/${shareId}`, readToken)).status).toBe(404)
  expect((await request(`/api/mais-bot/sessions/${legacyGrant!.shareId}`, token)).status).toBe(404)
  expect((await request(`${endpoint}/revoke`, token, target)).status).toBe(200)
  expect((await request(external, readToken)).status).toBe(200)
})

it('joins the built-in Mais Bot with only a personal account, isolates members, and stops access when removed', async () => {
  const { request, restart, seen } = await setup('builtin')
  const base = '/api/mais-bot'
  const endpoint = `${base}/session-access`
  const target = { serverId: 'node-a', sessionId: 'existing' }
  const admin = { username: 'admin', password: 'test-password' }
  const member = { username: 'member', password: 'test-password' }
  const login = async (credentials: typeof member) => ((await (await request('/api/auth/login', undefined, credentials)).json()) as { token: string }).token
  const { token: adminToken } = await (await request('/api/auth/setup', undefined, admin)).json() as { token: string }
  expect((await request('/api/auth/users', adminToken, { ...member, role: 'user' })).ok).toBe(true)
  let token = await login(member)
  expect((await request(endpoint, undefined, target)).status).toBe(401)
  expect((await request(endpoint, 'web-only', target)).status).toBe(403)
  expect((await request(endpoint, token, { ...target, sessionId: 'not-found' })).status).toBe(404)
  const joined = await request(endpoint, token, target)
  expect(joined.status).toBe(200)
  const { shareId } = await joined.json() as { shareId: string }
  expect(shareId).toBeTruthy()
  expect(await (await request(endpoint, token, target)).json()).toMatchObject({ shareId, canSend: true })
  expect(await (await request(`${base}/sessions`, token)).json()).toMatchObject({ sessions: [{ ...target, shareId, canSend: true }] })
  expect(await (await request(`${base}/sessions`, adminToken)).json()).toMatchObject({ sessions: [] })
  const session = `${base}/sessions/${shareId}`
  expect((await request(session, adminToken)).status).toBe(404)
  expect((await request(`${session}/messages`, adminToken, { text: 'wrong account' })).status).toBe(404)
  expect((await request(`${paths}/${shareId}`, readToken)).status).toBe(401)
  expect(seen.some(call => call.method === 'session.prompt')).toBe(false)
  await restart()
  token = await login(member)
  expect(await (await request(session, token)).json()).toMatchObject({ messages: [{ text: 'hello' }, { text: 'answer' }] })
  const message = { text: 'follow up', requestId: 'test-send' }
  expect((await request(`${session}/messages`, token, message)).status).toBe(202)
  expect((await request(`${session}/messages`, token, message)).status).toBe(202)
  expect(seen.filter(call => call.method === 'session.prompt')).toEqual([
    { method: 'session.prompt', payload: { sessionId: 'existing', mode: 'queue', content: [{ type: 'text', text: 'follow up' }] } },
  ])

  // Renaming a Bot updates only the server ledger alias and never mutates the remote Agent title
  const renamed = await request(endpoint, token, { ...target, name: '新媒体小助手' }, 'PATCH')
  expect(renamed.status).toBe(200)
  expect(await renamed.json()).toMatchObject({
    session: { ...target, shareId, label: '新媒体小助手', alias: '新媒体小助手' },
  })
  expect((await request(endpoint, await login(admin), { ...target, name: '越权改名' }, 'PATCH')).status).toBe(404)
  expect(seen.some(call => call.method === 'session.rename')).toBe(false)
  await restart()
  token = await login(member)
  expect(await (await request(`${base}/sessions`, token)).json()).toMatchObject({
    sessions: [{ ...target, shareId, label: '新媒体小助手', alias: '新媒体小助手' }],
  })
  const cleared = await request(endpoint, token, { ...target, name: '   ' }, 'PATCH')
  expect(cleared.status).toBe(200)
  const clearedBody = await cleared.json() as { session: { label: string; alias?: string } }
  expect(clearedBody.session.alias).toBeUndefined()
  expect(clearedBody.session.label).toBe('test')

  expect((await request(`${endpoint}/revoke`, token, target)).status).toBe(200)
  expect(await (await request(`${base}/sessions`, token)).json()).toMatchObject({ sessions: [] })
  expect((await request(session, token)).status).toBe(404)
  expect((await request(`${session}/messages`, token, message)).status).toBe(404)

  // @Bot mention history persists on the server across restarts and stays owner-isolated
  const mentionUrl = `${base}/mention-history`
  expect((await request(mentionUrl, token, {
    items: [
      { id: 'coord-u-1', role: 'user', text: '继续', mentions: ['@🔍 Explore｜Greeting'], time: 1000 },
      {
        id: 'coord-a-1',
        role: 'assistant',
        text: '已经为你继续整理完。',
        badge: '🔍 Explore｜Greeting',
        thinkingAgent: '🔍 Explore｜Greeting',
        mentionState: 'done',
        shareId,
        promptText: '继续',
        sessionTarget: target,
        time: 1001,
      },
    ],
  }, 'PUT')).status).toBe(200)
  await restart()
  token = await login(member)
  const freshAdminToken = await login(admin)
  expect(await (await request(mentionUrl, token)).json()).toMatchObject({
    items: [
      { id: 'coord-u-1', role: 'user', text: '继续' },
      { id: 'coord-a-1', role: 'assistant', text: '已经为你继续整理完。', mentionState: 'done' },
    ],
  })
  expect(await (await request(mentionUrl, freshAdminToken)).json()).toEqual({ items: [] })
})

it('creates and dispatches team assistants only on an enabled server', async () => {
  const admin = { username: 'admin', password: 'test-password' }
  const member = { username: 'member', password: 'test-password' }
  const adminTools = 'a'.repeat(48)
  const memberTools = 'm'.repeat(48)
  vi.stubEnv('SUB_BOT_ADMIN', adminTools)
  vi.stubEnv('SUB_BOT_MEMBER', memberTools)
  cleanups.push(async () => { vi.unstubAllEnvs() })
  const { request, seen, restart } = await setup('builtin', usersFile => {
    const users = new UserStore(usersFile)
    return {
      nodesFile: join(usersFile, '..', 'nodes.json'),
      nativeWeb: { accounts: [
        { username: admin.username, userCreatedAt: users.createUser({ ...admin, role: 'admin' }).createdAt, toolsTokenEnv: 'SUB_BOT_ADMIN' },
        { username: member.username, userCreatedAt: users.createUser({ ...member, role: 'user' }).createdAt, toolsTokenEnv: 'SUB_BOT_MEMBER' },
      ] },
    }
  })
  const login = async (account: typeof admin) => (await (await request('/api/auth/login', undefined, account)).json() as { token: string }).token
  const adminLogin = await login(admin)
  const memberLogin = await login(member)
  const path = '/api/native-tools/bots'
  const nodePath = '/api/nodes/node-a'
  const assistant = { serverId: 'node-a', name: '编辑', role: '发布文案', instructions: '检查术语是否统一' }

  expect((await request(path, memberTools, assistant)).status).toBe(403)
  expect((await request(nodePath, memberLogin, { allowSubBots: true }, 'PATCH')).status).toBe(403)
  expect(seen).toEqual([])
  expect((await request(nodePath, adminLogin, { allowSubBots: true }, 'PATCH')).status).toBe(200)
  expect(await (await request(path, memberTools)).json()).toMatchObject({ servers: [{ serverId: 'node-a', online: true }] })
  const response = await request(path, memberTools, assistant)
  expect(response.status).toBe(201)
  const { shareId } = await response.json() as { shareId: string }
  expect((await request(path, memberTools, assistant)).status).toBe(409)
  expect(seen.filter(call => call.method === 'session.create')).toHaveLength(1)
  const messages = `${path}/${shareId}/messages`
  expect((await request(messages, adminTools, { text: '无权限的任务' })).status).toBe(404)
  await restart()
  expect((await request(messages, memberTools, { text: '检查草稿' })).status).toBe(202)
  expect(seen.at(-1)).toEqual({ method: 'session.prompt', payload: {
    sessionId: 'created-session', mode: 'queue', content: [{ type: 'text', text: '角色：发布文案\n角色指令：\n检查术语是否统一\n\n本次任务：\n检查草稿' }],
  } })
  expect((await request(nodePath, await login(admin), { allowSubBots: false }, 'PATCH')).status).toBe(200)
  expect((await request(messages, memberTools, { text: '暂停后的任务' })).status).toBe(403)
  expect(await (await request(path, memberTools)).json()).toMatchObject({ bots: [{ shareId, role: assistant.role, canSend: false }] })
})

it('serves joined Bot tools without MCP or a coordinator', async () => {
  const alice = { username: 'native-alice', password: 'test-password' }
  const bob = { username: 'native-bob', password: 'test-password' }
  const tokens = { ALICE: 'x'.repeat(48), BOB: 'y'.repeat(48), STALE: 'z'.repeat(48) }
  for (const [key, value] of Object.entries(tokens)) vi.stubEnv(`JOINED_NATIVE_${key}`, value)
  cleanups.push(async () => { vi.unstubAllEnvs() })
  const { url, request, seen, disconnectNode, finishJoinedReply, restart } = await setup('builtin', usersFile => {
    const users = new UserStore(usersFile)
    const accounts = ([[alice, 'ALICE'], [bob, 'BOB']] as const).map(([user, key]) => {
      return { username: user.username, userCreatedAt: users.createUser({ ...user, role: 'admin' }).createdAt,
        toolsTokenEnv: `JOINED_NATIVE_${key}` }
    })
    accounts.push({ username: alice.username, userCreatedAt: '2000-01-01T00:00:00.000Z', toolsTokenEnv: 'JOINED_NATIVE_STALE' })
    return { nativeWeb: { accounts } }
  })
  const login = async () => (await (await request('/api/auth/login', undefined, alice)).json() as { token: string }).token
  let token = await login()
  const target = { serverId: 'node-a', sessionId: 'existing' }
  const roster = '/api/mais-bot/session-access'
  expect((await request(roster, tokens.ALICE, target)).status).toBe(401)
  const joined = await request(roster, token, target)
  expect(joined.status).toBe(200)
  const { shareId } = await joined.json() as { shareId: string }
  const path = '/api/native-tools/bots'
  const remote = `${path}/${shareId}`
  const msg = { text: 'original session only', requestId: 'native-http-1' }
  const receipt = `${remote}/messages/${msg.requestId}`
  expect((await request(path)).status).toBe(401)
  expect((await request(path, token)).status).toBe(401)
  expect((await request(path, tokens.STALE)).status).toBe(401)
  expect((await request(path, 'web-only')).status).toBe(401)
  expect((await request('/api/native-tools/mcp', tokens.ALICE, {})).status).toBe(404)
  expect(await (await request(path, tokens.BOB)).json()).toEqual({ bots: [] })
  expect(await (await request(path, tokens.ALICE)).json()).toEqual({ bots: [{ shareId, label: expect.any(String), online: true, canSend: true }] })
  expect((await request(remote, tokens.BOB)).status).toBe(404)
  expect((await request(`${remote}/messages`, tokens.BOB, msg)).status).toBe(404)
  expect((await request(`${remote}/messages`, tokens.ALICE, { ...msg, text: '/reset' })).status).toBe(400)
  const { ctx, plugin, invoke } = await mountNativeTools(url, tokens.ALICE, 'joined')
  expect(ctx.tools.get('mcp__mais__send_message')).toBeUndefined()
  expect(ctx.tools.get('mais_delegate')).toBeUndefined()
  expect(ctx.tools.get('mais_list_shared_sessions')).toBeUndefined()
  expect(await invoke('mais_list_bots', {})).toEqual({ bots: [{ shareId, label: expect.any(String), online: true, canSend: true }] })
  expect(await invoke('mais_read_session', { shareId, limit: 7 })).toMatchObject({
    running: true, messages: [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'answer' }],
  })
  const tail = await invoke('mais_read_session', { shareId, limit: 2 })
  expect(tail).toMatchObject({ messages: [], hasMore: true, nextBeforeSeq: 4 })
  const mid = await invoke('mais_read_session', { shareId, limit: 2, beforeSeq: tail.nextBeforeSeq })
  expect(mid).toMatchObject({ messages: [{ role: 'assistant', text: 'answer' }], nextBeforeSeq: 2 })
  const first = await invoke('mais_read_session', { shareId, beforeSeq: mid.nextBeforeSeq })
  expect(first).toMatchObject({ messages: [{ role: 'user', text: 'hello' }], hasMore: false })
  expect(first).not.toHaveProperty('nextBeforeSeq')
  expect(await invoke('mais_send_message', { shareId, ...msg })).toMatchObject({ shareId, requestId: msg.requestId, accepted: true })
  expect(await invoke('mais_read_session', { shareId, requestId: msg.requestId })).toMatchObject({ shareId, requestId: msg.requestId, status: 'accepted' })
  expect(await (await request(receipt, tokens.ALICE)).json()).not.toHaveProperty('reply')
  expect((await request(`${receipt}?reply=1`, tokens.BOB)).status).toBe(404)
  expect(await (await request(`${receipt}?reply=1`, tokens.ALICE)).json()).toMatchObject({ accepted: true, reply: { status: 'pending' } })
  finishJoinedReply()
  await restart()
  token = await login()
  expect((await (await request(`${receipt}?reply=1`, tokens.ALICE)).json()).reply).toEqual({ status: 'completed', text: 'exact reply' })
  expect((await request(receipt, tokens.BOB)).status).toBe(404)
  expect((await request(`/api/mais-bot/sessions/${shareId}/messages`, token, msg)).status).toBe(202)
  expect(seen.filter(call => call.method === 'session.prompt').map(call => call.payload)).toEqual([
    { sessionId: 'existing', mode: 'queue', content: [{ type: 'text', text: msg.text }] },
  ])
  await disconnectNode()
  expect(await (await request(path, tokens.ALICE)).json()).toMatchObject({ bots: [{ online: false, canSend: true }] })
  expect(await (await request(`${remote}/messages`, tokens.ALICE, { ...msg, requestId: 'offline' })).json()).toMatchObject({ error: 'node_offline' })
  expect(seen.filter(call => call.method === 'session.prompt')).toHaveLength(1)
  expect((await request(`${roster}/revoke`, token, target)).status).toBe(200)
  expect((await request(receipt, tokens.ALICE)).status).toBe(404)
  await plugin.dispose()
  expect(ctx.tools.get('mais_send_message')).toBeUndefined()
})

it('projects only original public text from live and replayed pure ACP history', () => {
  for (const replay of [false, true]) {
    const store = new PureAcpSessionStore()
    const sessionId = 'muse'
    if (replay) store.beginCapture(sessionId)
    const text = (value: string) => ({ type: 'text' as const, text: value })
    const resource = { type: 'resource' as const, resource: { uri: 'file:///private', text: 'attachment' } }
    for (const update of [
      { sessionUpdate: 'user_message_chunk' as const, content: resource },
      { sessionUpdate: 'user_message_chunk' as const, content: text('question') },
      { sessionUpdate: 'agent_thought_chunk' as const, content: text('secret') },
      { sessionUpdate: 'agent_message_chunk' as const, content: resource },
      { sessionUpdate: 'agent_message_chunk' as const, messageId: 'one', content: text('first') },
      { sessionUpdate: 'agent_message_chunk' as const, messageId: 'one', content: text(' reply') },
      { sessionUpdate: 'agent_message_chunk' as const, messageId: 'two', content: text('second reply') },
    ]) store.recordNotification({ sessionId, update })
    if (replay) store.endCapture(sessionId)
    const page = briefHistory(store.getHistory(sessionId), 15, true)
    expect(page.messages.map(({ role, text }) => [role, text])).toEqual([
      ['user', 'question'], ['assistant', 'first reply'], ['assistant', 'second reply'],
    ])
  }
})

it('correlates a pure ACP reply to its prompt and ignores private chunks', () => {
  const store = new PureAcpSessionStore()
  const sessionId = 'muse'
  store.beginTurn(sessionId, [{ type: 'text', text: 'same text' }], 'dispatch-one')
  store.recordNotification({ sessionId, update: {
    sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' },
  } })
  store.recordNotification({ sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'resource', resource: { uri: 'file:///private', text: 'private attachment' } },
  } })
  store.recordNotification({ sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'public reply' },
  } })
  expect(findTurnReply(store.getHistory(sessionId), 'dispatch-one', true)).toEqual({ status: 'pending' })
  store.endTurn(sessionId, { kind: 'completed' })
  store.beginTurn(sessionId, [{ type: 'text', text: 'same text' }], 'dispatch-two')
  expect(findTurnReply(store.getHistory(sessionId), 'dispatch-one', true)).toEqual({ status: 'completed', text: 'public reply' })
  expect(findTurnReply(store.getHistory(sessionId), 'dispatch-two', true)).toEqual({ status: 'pending' })
})

it('persists and isolates /api/mais-bot/recent-bots per personal user across restarts', async () => {
  const hub = await setup('builtin')
  // Create two personal accounts via setup + login endpoints on the running Hub
  const setupRes = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'password-alice-1', displayName: 'Alice' }),
  })
  expect(setupRes.status).toBe(200)
  const aliceToken = ((await setupRes.json()) as { token: string }).token

  const createBob = await fetch(`${hub.url}/api/auth/users`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
    body: JSON.stringify({ username: 'bob', password: 'password-bob-1', displayName: 'Bob', role: 'user' }),
  })
  expect(createBob.status).toBe(200)
  const loginBob = await fetch(`${hub.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob', password: 'password-bob-1' }),
  })
  expect(loginBob.status).toBe(200)
  const bobToken = ((await loginBob.json()) as { token: string }).token

  // Unauthenticated and external bot tokens are rejected
  expect((await fetch(`${hub.url}/api/mais-bot/recent-bots`)).status).toBe(401)
  expect((await fetch(`${hub.url}/api/mais-bot/recent-bots`, {
    headers: { authorization: `Bearer ${writeToken}` },
  })).status).toBe(401)

  // Validation checks
  expect((await fetch(`${hub.url}/api/mais-bot/recent-bots`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'text/plain' },
    body: 'not json',
  })).status).toBe(415)
  expect((await fetch(`${hub.url}/api/mais-bot/recent-bots`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: 'node-a', sessionId: 's-1', openedAt: -1 }),
  })).status).toBe(400)

  // Save items for Alice and verify ordering + Bob isolation
  const put1 = await fetch(`${hub.url}/api/mais-bot/recent-bots`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: 'node-a', sessionId: 's-1', openedAt: 1000, title: '任务一', cwd: '/repo' }),
  })
  expect(put1.status).toBe(200)
  const put2 = await fetch(`${hub.url}/api/mais-bot/recent-bots`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: 'node-a', sessionId: 's-2', openedAt: 2000, title: '任务二', summaryText: '   ' }),
  })
  expect(put2.status).toBe(200)
  expect(await put2.json()).toEqual({
    items: [
      { serverId: 'node-a', sessionId: 's-2', openedAt: 2000, title: '任务二' },
      { serverId: 'node-a', sessionId: 's-1', openedAt: 1000, title: '任务一', cwd: '/repo' },
    ],
  })
  expect(await (await fetch(`${hub.url}/api/mais-bot/recent-bots`, {
    headers: { authorization: `Bearer ${bobToken}` },
  })).json()).toEqual({ items: [] })

  // Persists across hub restart
  await hub.restart()
  expect(await (await hub.request('/api/mais-bot/recent-bots', aliceToken)).json()).toEqual({
    items: [
      { serverId: 'node-a', sessionId: 's-2', openedAt: 2000, title: '任务二' },
      { serverId: 'node-a', sessionId: 's-1', openedAt: 1000, title: '任务一', cwd: '/repo' },
    ],
  })

  // Delete single entry and then clear all
  const delOne = await hub.request('/api/mais-bot/recent-bots?serverId=node-a&sessionId=s-2', aliceToken, undefined, 'DELETE')
  expect(delOne.status).toBe(200)
  expect(await delOne.json()).toEqual({
    items: [{ serverId: 'node-a', sessionId: 's-1', openedAt: 1000, title: '任务一', cwd: '/repo' }],
  })
  const delAll = await hub.request('/api/mais-bot/recent-bots', aliceToken, undefined, 'DELETE')
  expect(delAll.status).toBe(200)
  expect(await delAll.json()).toEqual({ items: [] })
})
