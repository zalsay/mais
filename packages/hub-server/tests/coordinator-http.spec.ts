import { runMaisCli } from '../src/mais-cli.js'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { createWebSocketMessageStream } from '@dsh-hub/protocol'
import { expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { resolveHubConfig, startHubServer } from '../src/index.js'
import { UserStore } from '../src/user-store.js'

it('dispatches two turns over one real ACP WebSocket and an authenticated private MCP tool, and reattaches both original sessions after a Hub restart', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mais-coordinator-'))
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  const replies: unknown[] = []
  const callback = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    replies.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.writeHead(204).end()
  })
  const childSessions = new Map<string, string>()
  const attachedChildren: string[] = []
  let paused = false
  let release = () => {}
  const hold = new Promise<void>(resolve => { release = resolve })
  listener.on('connection', ws => new AgentSideConnection(conn => ({
    initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }),
    authenticate: async () => {},
    newSession: async ({ cwd }) => {
      expect(cwd).toBe(work)
      const id = `child-${childSessions.size + 1}`
      childSessions.set(id, '')
      return { sessionId: id }
    },
    loadSession: async ({ sessionId }) => {
      if (!childSessions.has(sessionId)) throw new Error('Missing saved worker session')
      attachedChildren.push(sessionId)
      return {}
    },
    cancel: async () => {},
    prompt: async ({ sessionId, prompt }) => {
      const first = childSessions.get(sessionId)
      const text = prompt[0]?.type === 'text' ? prompt[0].text : ''
      if (text === 'hold the child') { paused = true; await hold }
      if (first === '') childSessions.set(sessionId, text)
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: first || text } } })
      return { stopReason: 'end_turn' }
    },
  }), createWebSocketMessageStream(ws)))

  try {
    await new Promise(resolve => listener.once('listening', resolve))
    const address = listener.address() as { port: number }
    await new Promise<void>(resolve => callback.listen(0, '127.0.0.1', resolve))
    const replyAddress = callback.address() as { port: number }
    const users = new UserStore(join(work, 'users.yaml'))
    const alice = users.createUser({ username: 'alice', password: 'test-password', role: 'admin' })
    const config = resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile: join(work, 'users.yaml'),
      staticNodes: [{ serverId: 'worker-a', url: `ws://127.0.0.1:${address.port}`, token: '' }],
      webhookConnectors: [{ id: 'generic', secretEnv: 'MAIS_TEST_WEBHOOK_SECRET', user: 'alice', userCreatedAt: alice.createdAt, senderAllowlist: ['im-user'], replyUrl: `http://127.0.0.1:${replyAddress.port}/reply` }],
      coordinator: { command: process.execPath, cwd: work, model: 'mais-test', stateFile: join(work, 'coordinator.sqlite'), args: [fileURLToPath(new URL('./fixtures/coordinator-main.mjs', import.meta.url))], workers: [{ serverId: 'worker-a', cwd: work }] },
    })
    process.env.MAIS_TEST_WEBHOOK_SECRET = 'webhook-secret-012345678901234567890123456789'
    hub = await startHubServer(config)
    let app = hub
    await vi.waitFor(() => expect(app.registry.getConnection('worker-a')).toBeTruthy())
    const post = (path: string, body: object, token?: string) => fetch(`${app.url}${path}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    })
    const path = '/api/coordinator/turn'
    expect((await post(path, { text: 'anonymous' })).status).toBe(401)
    const initialLogin = await post('/api/auth/login', { username: 'alice', password: 'test-password' })
    expect(initialLogin.ok).toBe(true)
    let { token } = await initialLogin.json() as { token: string }
    const run = async (text: string, requestId?: string) => {
      const res = await post(path, { text, requestId }, token)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/x-ndjson')
      return (await res.text()).trim().split('\n').map(line => JSON.parse(line))
    }
    const first = await run('remember the test value', 'remember')
    expect(first).toContainEqual({ type: 'text', text: 'main-1/1: remember the test value' })
    const follow = await run('recall the previous turn')
    expect(follow).toContainEqual({ type: 'text', text: 'main-1/2: remember the test value' })
    for (const events of [first, follow]) {
      expect(events).toContainEqual({ type: 'worker', serverId: 'worker-a', sessionId: 'child-1', status: 'running' })
      expect(events.at(-1)).toEqual({ type: 'done' })
    }
    const denied = await run('bad target')
    expect(denied).toContainEqual({ type: 'text', text: 'main-1/3: Execution node is not allow-listed or offline' })
    expect(childSessions.size).toBe(1)

    const active = run('hold the child')
    try {
      await vi.waitFor(() => expect(paused).toBe(true))
      expect((await post(path, { text: 'overlap' }, token)).status).toBe(409)
      const direct = await post('/api/nodes/worker-a/rpc', { method: 'session.prompt', payload: { sessionId: 'child-1', content: [{ type: 'text', text: 'overlap' }] } }, token)
      expect(direct.status).toBe(409)
      expect(await direct.json()).toMatchObject({ error: 'session_busy' })
    } finally { release(); await active }

    await app.close()
    hub = app = await startHubServer(config)
    await vi.waitFor(() => expect(app.registry.getConnection('worker-a')).toBeTruthy())
    const login = await post('/api/auth/login', { username: 'alice', password: 'test-password' })
    expect(login.ok).toBe(true)
    token = ((await login.json()) as { token: string }).token
    const state = await fetch(`${app.url}/api/coordinator/state?requestId=remember`, { headers: { authorization: `Bearer ${token}` } })
    expect(await state.json()).toMatchObject({ main: { sessionId: 'main-1', connected: false }, turns: [{ requestId: 'remember', status: 'completed', children: [{ sessionId: 'child-1', status: 'completed' }] }] })
    expect((await post(path, { text: 'remember the test value', requestId: 'remember' }, token)).status).toBe(409)
    const restored = await run('continue after restart', 'restored')
    expect(restored).toContainEqual({ type: 'text', text: 'main-1/5: remember the test value' })
    const sse = await fetch(`${app.url}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ text: 'follow up over SSE', requestId: 'sse' }),
    })
    expect(sse.headers.get('content-type')).toContain('text/event-stream')
    expect(sse.headers.get('x-coordinator-request-id')).toBe('sse')
    expect(await sse.text()).toMatch(/event: text\ndata: .*main-1\/6: remember the test value[\s\S]*event: done\ndata: \{"type":"done"\}/)
    const cliOutput: string[] = []
    const cli = (args: string[], text?: string) => runMaisCli(args, {
      env: { MAIS_URL: app.url, MAIS_USER_TOKEN: token }, write: line => cliOutput.push(line),
      stdin: (async function* () { if (text) yield Buffer.from(text) })(),
    })
    await cli(['send', 'cli-test'], 'follow up from CLI')
    expect(cliOutput.join('')).toContain('main-1/7: remember the test value')
    cliOutput.length = 0
    await cli(['state', 'cli-test'])
    expect(JSON.parse(cliOutput.join(''))).toMatchObject({ turns: [{ requestId: 'cli-test', status: 'completed' }] })
    const holding = await post(path, { text: 'hold the main', requestId: 'cancel-main' }, token)
    const holdingReader = holding.body!.getReader()
    const begun = await holdingReader.read()
    expect(new TextDecoder().decode(begun.value)).toContain('main is waiting')
    const cancel = await post(`${path}/cancel-main/cancel`, {}, token)
    expect(cancel.status).toBe(202)
    const result = await holdingReader.read()
    expect(new TextDecoder().decode(result.value)).toContain('主 Agent 已取消本轮')
    await holdingReader.cancel()
    const afterCancel = await run('continue after cancellation')
    expect(afterCancel).toContainEqual({ type: 'text', text: 'main-1/9: remember the test value' })
    const usage = await fetch(`${app.url}/api/coordinator/usage`, { headers: { authorization: `Bearer ${token}` } })
    expect(await usage.json()).toMatchObject({
      turns: { completed: 8, cancelled: 1 },
      remoteRuns: { completed: 7 },
    })
    expect((await run('draft schedule and remember')).at(-1)).toEqual({ type: 'done' })
    cliOutput.length = 0
    await cli(['schedules'])
    const { schedules: [schedule] } = JSON.parse(cliOutput.join(''))
    expect(schedule).toMatchObject({ prompt: 'check the board', status: 'paused' })
    cliOutput.length = 0
    await cli(['schedule', 'activate', schedule.scheduleId])
    expect(JSON.parse(cliOutput.join(''))).toMatchObject({ schedule: { status: 'active' } })
    cliOutput.length = 0
    await cli(['memory', 'project'])
    expect(JSON.parse(cliOutput.join(''))).toMatchObject({ entries: [{ key: 'project', value: 'Mais' }] })

    const imMessage = { eventId: 'im-event-1', senderId: 'im-user', conversationType: 'direct', text: 'webhook task' }
    const sendIm = (message: typeof imMessage) => {
      const body = JSON.stringify(message)
      const timestamp = String(Date.now())
      const signature = `sha256=${createHmac('sha256', process.env.MAIS_TEST_WEBHOOK_SECRET!).update(`generic.${timestamp}.`).update(body).digest('hex')}`
      return fetch(`${app.url}/api/connectors/generic/webhook`, { method: 'POST', headers: {
        'content-type': 'application/vnd.mais.webhook+json', 'x-mais-timestamp': timestamp, 'x-mais-signature': signature,
      }, body })
    }
    const webhook = await sendIm(imMessage)
    expect(webhook.status).toBe(202)
    const receipt = await webhook.json() as { requestId: string }
    await vi.waitFor(async () => {
      const duplicate = await sendIm(imMessage)
      expect(await duplicate.json()).toMatchObject({ duplicate: true, requestId: receipt.requestId, status: 'completed', callbackStatus: 'sent' })
    })
    expect(replies).toEqual([{ connectorId: 'generic', eventId: 'im-event-1', senderId: 'im-user', requestId: receipt.requestId,
      status: 'completed', text: 'main-1/11: remember the test value' }])
    expect((await sendIm({ ...imMessage, text: 'changed' })).status).toBe(409)
    expect((await sendIm({ ...imMessage, senderId: 'unauthorized' })).status).toBe(403)
    expect((await sendIm({ ...imMessage, conversationType: 'group' })).status).toBe(400)
    expect(attachedChildren).toEqual(['child-1'])
    expect(childSessions.size).toBe(1)

  } finally {
    release()
    await hub?.close()
    for (const client of listener.clients) client.terminate()
    await new Promise(resolve => listener.close(resolve))
    if (callback.listening) await new Promise<void>(resolve => callback.close(() => resolve()))
    delete process.env.MAIS_TEST_WEBHOOK_SECRET
    await rm(work, { recursive: true, force: true })
  }
})
