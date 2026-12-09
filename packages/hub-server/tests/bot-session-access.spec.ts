import { createRequire } from 'node:module'
import { apply as mountBotTools, Config as botToolsConfig, inject as botToolsInject } from '../../dsh-plugin-acp/src/bot-tools.js'
import { AgentSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { createWebSocketMessageStream, sha256Hex } from '@dsh-hub/protocol'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'
import { BotDispatchLedger } from '../src/bot-dispatch-ledger.js'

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
        ] })
        if (method === 'session.history') return ok({ events: [
          { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }, { type: 'image', url: 'hidden-image' }] } } },
          { event: { seq: 2, type: 'tool/result', data: { secret: 'hidden-tool-result' } } },
          { event: { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'answer' }, { type: 'reasoning', text: 'hidden-reasoning' }] } } } },
        ], hasMore: true })
        if (method === 'session.prompt') {
          const first = (params.payload as { content?: Array<{ text?: string }> }).content?.[0]?.text
          return ok({ accepted: first !== 'no acknowledgement' })
        }
        throw new Error('unexpected RPC')
      },
    }), createWebSocketMessageStream(socket))
  })
  await new Promise(resolve => wss.once('listening', resolve))
  const address = wss.address() as { port: number }
  const shared = { shareId: 'my-task', serverId: 'node-a', sessionId: 'existing', label: 'Test task' }
  const config = resolveHubConfig({ host: '127.0.0.1', port: 0,
    webTokens: [{ id: 'web', token: 'web-only' }],
    ...extraConfig?.(join(ledgerDir, 'users.yaml')),
    ...(managed || builtin ? { usersFile: join(ledgerDir, 'users.yaml') } : {}),
    staticNodes: [{ serverId: 'node-a', url: `ws://127.0.0.1:${address.port}`, token: '' }],
    ...(!builtin ? { botDispatchLedgerFile: join(ledgerDir, 'dispatch.sqlite'), botSessionAccess: [
      { id: 'writer', sha256: sha256Hex(writeToken), sessions: [{ ...shared, canSend: true }] },
      { id: 'reader', sha256: sha256Hex(readToken), ...(managed ? { manageFromWeb: true } : {}), sessions: [{ ...shared, shareId: 'read-task' }] },
      { id: 'other', sha256: sha256Hex(otherToken), sessions: [{ ...shared, shareId: 'expired', expiresAt: '2000-01-01T00:00:00.000Z' }] },
    ] } : {}),
  })
  const legacyGrant = managed ? await (async () => {
    const ledger = await BotDispatchLedger.open(config.botDispatchLedgerFile!)
    try { return ledger.saveGrant('reader', { serverId: 'node-a', sessionId: 'outside' }, 'Legacy external share', false) }
    finally { ledger.close() }
  })() : undefined
  let hub = await startHubServer(config)
  cleanups.push(() => hub.close())
  await vi.waitFor(() => expect(hub.registry.getConnection('node-a')?.isDshNode).toBe(true))
  return { seen, url: hub.url, legacyGrant, disconnectNode: async () => {
    await new Promise<void>((resolve, reject) => {
      wss.close(error => error ? reject(error) : resolve())
      for (const socket of wss.clients) socket.terminate()
    })
    await vi.waitFor(() => expect(hub.registry.getConnection('node-a')).toBeUndefined())
  }, restart: async () => {
    await hub.close()
    hub = await startHubServer(config)
    await vi.waitFor(() => expect(hub.registry.getConnection('node-a')?.isDshNode).toBe(true))
  }, request: (path: string, token?: string, body?: unknown) => fetch(`${hub.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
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
  expect(await read.json()).toMatchObject({ running: true, messages: [{ seq: 1, role: 'user', text: 'hello' }, { seq: 3, role: 'assistant', text: 'answer' }], hasMore: true })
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
  expect((await request(`${endpoint}/revoke`, token, target)).status).toBe(200)
  expect(await (await request(`${base}/sessions`, token)).json()).toMatchObject({ sessions: [] })
  expect((await request(session, token)).status).toBe(404)
  expect((await request(`${session}/messages`, token, message)).status).toBe(404)
})

it('sends to the joined original session from native Mais MCP using the same grant and dispatch receipt as Web', async () => {
  const alice = { username: 'alice', password: 'test-password' }
  const bob = { username: 'bob', password: 'test-password' }
  const aliceTools = 'a'.repeat(48)
  const bobTools = 'b'.repeat(48)
  const env = { MA_TEST_A_TOOLS: aliceTools, MA_TEST_B_TOOLS: bobTools,
    MA_TEST_A_DSH: 'c'.repeat(48), MA_TEST_B_DSH: 'd'.repeat(48), MA_TEST_PROXY: 'p'.repeat(48) }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  cleanups.push(async () => { vi.unstubAllEnvs() })
  const { url, request, seen, disconnectNode } = await setup('builtin', usersFile => {
    const users = new UserStore(usersFile)
    const aliceUser = users.createUser({ ...alice, role: 'admin' })
    const bobUser = users.createUser({ ...bob, role: 'user' })
    return {
      nativeWeb: {
        proxySecretEnv: 'MA_TEST_PROXY', publicOrigin: 'https://mais.example.test',
        accounts: [
          { username: alice.username, userCreatedAt: aliceUser.createdAt, routeId: 'send-fixture-alice',
            mainSessionId: 'session-11111111-1111-4111-8111-111111111111', origin: 'http://127.0.0.1:65531',
            tokenEnv: 'MA_TEST_A_DSH', toolsTokenEnv: 'MA_TEST_A_TOOLS' },
          { username: bob.username, userCreatedAt: bobUser.createdAt, routeId: 'send-fixture-bob',
            mainSessionId: 'session-22222222-2222-4222-8222-222222222222', origin: 'http://127.0.0.1:65532',
            tokenEnv: 'MA_TEST_B_DSH', toolsTokenEnv: 'MA_TEST_B_TOOLS' },
        ],
      },
      coordinator: { workers: [{ serverId: 'another-worker', cwd: '/tmp' }] },
    }
  })
  const account = await (await request('/api/auth/login', undefined, alice)).json() as { token: string }
  const target = { serverId: 'node-a', sessionId: 'existing' }
  const roster = '/api/mais-bot/session-access'
  const joinResponse = await request(roster, account.token, target)
  expect(joinResponse.status).toBe(200)
  const { shareId } = await joinResponse.json() as { shareId: string }
  async function callTool(token: string, name: string, args: object) {
    const response = await fetch(`${url}/api/native-tools/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    expect(response.status).toBe(200)
    return (await response.json()).result
  }
  async function tool(token: string, name: string, args: object) {
    const result = await callTool(token, name, args)
    return { isError: result.isError ?? false, body: JSON.parse(result.content[0].text) }
  }
  expect((await tool(aliceTools, 'list_bots', {})).body.bots).toMatchObject([{ ...target, shareId, online: true, canSend: true }])
  const message = { text: 'test to the original session', requestId: 'native-send-1' }
  const args = { shareId, ...message }
  expect(await tool(bobTools, 'send_message', args)).toMatchObject({ isError: true, body: { error: 'bot_session_not_found' } })
  expect(await callTool(aliceTools, 'send_message', { ...args, text: '/reset' })).toMatchObject({ isError: true })
  expect(await tool(aliceTools, 'send_message', args)).toMatchObject({
    isError: false, body: { accepted: true, status: 'accepted', shareId, requestId: message.requestId },
  })
  expect((await request(`/api/mais-bot/sessions/${shareId}/messages`, account.token, message)).status).toBe(202)
  const missingAck = { shareId, text: 'no acknowledgement', requestId: 'native-send-2' }
  for (let i = 0; i < 2; i++) {
    expect(await tool(aliceTools, 'send_message', missingAck)).toMatchObject({
      isError: true, body: { accepted: false, status: 'unconfirmed', requestId: 'native-send-2' },
    })
  }
  await disconnectNode()
  expect(await tool(aliceTools, 'send_message', { ...args, requestId: 'native-send-offline' })).toMatchObject({
    isError: true, body: { error: 'node_offline' },
  })
  expect((await request(`${roster}/revoke`, account.token, target)).status).toBe(200)
  expect(await tool(aliceTools, 'send_message', args)).toMatchObject({ isError: true, body: { error: 'bot_session_not_found' } })
  expect(seen.filter(call => call.method === 'session.prompt').map(call => call.payload)).toEqual([
    { sessionId: 'existing', mode: 'queue', content: [{ type: 'text', text: message.text }] },
    { sessionId: 'existing', mode: 'queue', content: [{ type: 'text', text: missingAck.text }] },
  ])
})

it('serves only joined Bot list, read and send to native tools without MCP or a coordinator', async () => {
  const alice = { username: 'native-alice', password: 'test-password' }
  const bob = { username: 'native-bob', password: 'test-password' }
  const tokens = { ALICE: 'x'.repeat(48), BOB: 'y'.repeat(48), LAUNCH_ALICE: 'a'.repeat(48), LAUNCH_BOB: 'b'.repeat(48), PROXY: 'p'.repeat(48) }
  for (const [key, value] of Object.entries(tokens)) vi.stubEnv(`JOINED_NATIVE_${key}`, value)
  cleanups.push(async () => { vi.unstubAllEnvs() })
  const { url, request, seen, disconnectNode } = await setup('builtin', usersFile => {
    const users = new UserStore(usersFile)
    return { nativeWeb: { proxySecretEnv: 'JOINED_NATIVE_PROXY', publicOrigin: 'https://mais.example.test', accounts:
      [alice, bob].map((user, index) => ({
        username: user.username, userCreatedAt: users.createUser({ ...user, role: 'admin' }).createdAt,
        routeId: `joined-fixture-${index}`, mainSessionId: `session-11111111-1111-4111-8111-11111111111${index}`,
        origin: `http://127.0.0.1:${65531 + index}`, tokenEnv: `JOINED_NATIVE_LAUNCH_${index === 0 ? 'ALICE' : 'BOB'}`,
        toolsTokenEnv: `JOINED_NATIVE_${index === 0 ? 'ALICE' : 'BOB'}`,
      })),
    } }
  })
  const { token } = await (await request('/api/auth/login', undefined, alice)).json() as { token: string }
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
  expect(await invoke('mais_send_message', { shareId, ...msg })).toMatchObject({ shareId, requestId: msg.requestId, accepted: true })
  expect(await invoke('mais_read_session', { shareId, requestId: msg.requestId })).toMatchObject({ shareId, requestId: msg.requestId, status: 'accepted' })
  expect((await request(receipt, tokens.BOB)).status).toBe(404)
  expect((await request(`/api/mais-bot/sessions/${shareId}/messages`, token, msg)).status).toBe(202)
  expect(seen.filter(call => call.method === 'session.prompt').map(call => call.payload)).toEqual([
    { sessionId: 'existing', mode: 'queue', content: [{ type: 'text', text: msg.text }] },
  ])
  await disconnectNode()
  expect(await invoke('mais_list_bots', {})).toMatchObject({ bots: [{ online: false, canSend: true }] })
  expect(await invoke('mais_send_message', { shareId, ...msg, requestId: 'offline' })).toMatchObject({ error: 'node_offline' })
  expect(seen.filter(call => call.method === 'session.prompt')).toHaveLength(1)
  expect((await request(`${roster}/revoke`, token, target)).status).toBe(200)
  expect((await request(receipt, tokens.ALICE)).status).toBe(404)
  await plugin.dispose()
  expect(ctx.tools.get('mais_send_message')).toBeUndefined()
})
