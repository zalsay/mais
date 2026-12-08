import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { projectNativeMessage, registerNativeChatRoutes } from '../src/native-chat.js'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'

const boundId = 'session-11111111-1111-4111-8111-111111111111'
const token = 'test-native-dsh-credential-long-enough'
const reqId = 'test-turn-request'
const event = (type: string, seq: number, data: object = {}) => ({ type: 'event', event: { type, seq, time: 1780000000000 + seq, data } })
const text = (value: string) => [{ type: 'text', text: value }]
const user = event('user/message', 1, { source: { kind: 'user', rpcId: reqId }, content: text('a message') })
const answer = event('assistant/message', 3, { message: { source: { kind: 'model' }, content: [...text('a reply'), { type: 'reasoning', text: 'PRIVATE' }] } })
const internal = event('user/message', 0, { source: { kind: 'runtime-context' }, content: text('PRIVATE') })

it('projects durable chat without operational records or hidden reasoning', () => {
  expect(projectNativeMessage(internal)).toBeUndefined()
  expect(projectNativeMessage(user)).toMatchObject({ role: 'user', text: 'a message', requestId: reqId, seq: 1 })
  expect(projectNativeMessage(answer)).toMatchObject({ role: 'assistant', text: 'a reply', seq: 3 })
})

it('separates submit from follow, replays persisted replies on reconnect, and isolates the owner', async () => {
  vi.stubEnv('NATIVE_CHAT_TEST_TOKEN', token)
  vi.stubEnv('NATIVE_CHAT_TEST_PROXY', 'test-private-nginx-admission-secret')
  const tmp = await mkdtemp(join(tmpdir(), 'native-chat-fixture-'))
  let persisted = [internal, user]
  let running = false
  const calls: Array<{ method: string; args: any }> = []
  const native = createServer(async (req, res) => {
    if (req.url === `/?token=${token}`) { res.writeHead(303, { 'set-cookie': 'native=authorized; Path=/' }).end(); return }
    if (req.headers.cookie !== 'native=authorized') { res.writeHead(401).end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const frame = JSON.parse(Buffer.concat(chunks).toString())
    const args = frame.payload.args.request
    calls.push({ method: frame.method, args })
    let value: object
    if (frame.method === 'session/page') value = { records: persisted, hasMore: false }
    else if (frame.method === 'session/state') value = { running }
    else {
      running = frame.method === 'session/prompt'
      value = { accepted: true }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rpcId: frame.rpcId, result: { ok: true, value } }))
  })
  const remote = new WebSocketServer({ server: native, path: '/api/remote.mux' })
  const openFrames: any[] = []
  remote.on('connection', (socket, request) => {
    if (request.headers.cookie !== 'native=authorized') { socket.close(); return }
    socket.on('message', raw => {
      const f = JSON.parse(raw.toString())
      if (f.type !== 'open' || f.endpoint !== 'session/follow') return
      openFrames.push(f)
      const emit = (value: object) => socket.send(JSON.stringify({ type: 'item', streamId: f.streamId, value }))
      emit({ type: 'snapshot', cursor: persisted.at(-1)?.event.seq, records: persisted, assistantStream: { revision: 0 }, hasMore: false })
      if (running) {
        emit({ type: 'assistant-stream', frame: { type: 'start', attemptId: 'attempt-1', startedAfterSeq: 1 } })
        emit({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-1', chunk: { type: 'text-delta', text: 'draft' } } })
      }
    })
  })
  await new Promise<void>(resolve => native.listen(0, '127.0.0.1', resolve))
  const usersFile = join(tmp, 'users.yaml')
  const users = new UserStore(usersFile)
  users.createUser({ username: 'alice', password: 'fixture-password', role: 'admin' })
  users.createUser({ username: 'bob', password: 'fixture-password', role: 'user' })
  const service = await startHubServer(resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile,
    nativeWeb: { publicOrigin: 'https://mais.example.test', proxySecretEnv: 'NATIVE_CHAT_TEST_PROXY', accounts: [{ username: 'alice',
      userCreatedAt: users.getUser('alice')!.createdAt, routeId: 'test-owner-route', mainSessionId: boundId,
      origin: `http://127.0.0.1:${(native.address() as {port:number}).port}`, tokenEnv: 'NATIVE_CHAT_TEST_TOKEN' }] },
  }))
  const chat = `${service.url}/api/mais-bot/chat`
  const login = async (username: string) => {
    const res = await fetch(`${service.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'fixture-password' }) })
    return res.headers.get('set-cookie')!.split(';')[0]!
  }
  const readFrames = async (cookie: string, count: number) => {
    const conn = new AbortController()
    const res = await fetch(`${chat}/events`, { headers: { cookie }, signal: conn.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    let lines: string[] = [], buffer = ''
    try {
      while (lines.length < count) {
        const item = await reader.read()
        if (item.done) throw new Error('Native test stream ended before expected frames')
        buffer += Buffer.from(item.value).toString('utf8')
        const parts = buffer.split('\n'); buffer = parts.pop()!; lines = lines.concat(parts)
      }
      return lines.map(line => JSON.parse(line))
    } finally { conn.abort(); await reader.cancel().catch(() => {}) }
  }
  try {
    const alice = await login('alice'), bob = await login('bob')
    expect((await fetch(chat)).status).toBe(401)
    expect((await fetch(chat, { headers: { cookie: bob } })).status).toBe(404)
    expect((await fetch(`${chat}?sessionId=other`, { headers: { cookie: alice } })).status).toBe(400)
    const send = (cookie: string, origin?: string) => fetch(`${chat}/prompt`, { method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ text: 'one prompt', requestId: reqId }) })
    expect((await send(alice, 'https://not-mais.example')).status).toBe(403)
    expect((await send(alice)).status).toBe(202)
    const opened = await readFrames(alice, 2)
    expect(opened[0]).toMatchObject({ type: 'snapshot', messages: [{ text: 'a message' }], running: true })
    expect(opened[1]).toMatchObject({ type: 'transient', message: { text: 'draft' } })
    // Simulate DSH committing a result while the browser has no stream.
    persisted = [internal, user, answer]; running = false
    const retry = await readFrames(alice, 1)
    expect(retry[0]).toMatchObject({ type: 'snapshot', running: false, messages: [{ seq: 1 }, { seq: 3, text: 'a reply' }] })
    expect(JSON.stringify(retry)).not.toContain('PRIVATE')
    const page = await fetch(`${chat}?beforeSeq=8`, { headers: { cookie: alice } })
    expect(await page.json()).toMatchObject({ earliestSeq: 0, messages: [{ seq: 1 }, { seq: 3 }] })
    expect(calls.find(c => c.method === 'session/page')?.args).toMatchObject({ address: { sessionId: boundId }, beforeSeq: 8 })
    expect(calls.filter(item => item.method === 'session/prompt')).toEqual([{ method: 'session/prompt', args: {
      sessionId: boundId, requestId: reqId, mode: 'queue', content: [{ type: 'text', text: 'one prompt' }],
    } }])
    expect(openFrames).toHaveLength(2)
    expect(openFrames[0]).toMatchObject({ endpoint: 'session/follow', payload: { args: { request: { address: { sessionId: boundId } } } } })
    expect((await fetch(`${chat}/cancel`, { method: 'POST', headers: { cookie: alice, 'content-type': 'application/json' }, body: '{}' })).status).toBe(202)
  } finally {
    await service.close()
    for (const socket of remote.clients) socket.terminate()
    remote.close()
    await new Promise<void>(resolve => native.close(() => resolve()))
    await rm(tmp, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
})

interface MockDshHarness {
  baseUrl: string
  respondPayloads: Array<{ method: string; args: Record<string, unknown> }>
  sendEventsFrame: (frame: Record<string, unknown>) => void
  sendFollowFrame: (frame: Record<string, unknown>) => void
  close: () => Promise<void>
}

async function startMockDsh(options?: {
  bufferedQuestion?: boolean
  rejectEventsEndpoint?: boolean
  initialQueue?: Array<{ id: string; placement: 'queued' | 'steering' | 'context'; content: Array<{ type: string; text: string }> }>
}): Promise<MockDshHarness & { sendStateFrame: (frame: Record<string, unknown>) => void }> {
  const respondPayloads: Array<{ method: string; args: Record<string, unknown> }> = []
  let eventsStreamId = ''
  let stateStreamId = ''
  let followStreamId = ''
  let activeSocket: WebSocket | undefined

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.has('token')) {
      res.writeHead(200, { 'set-cookie': 'dsh_auth=test-cookie; Path=/; HttpOnly' })
      res.end('ok')
      return
    }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      rpcId: string
      method: string
      payload?: { args?: Record<string, unknown> }
    }
    const rpcId = body.rpcId
    if (url.pathname === '/api/session/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: {
          ok: true,
          value: {
            cursor: 10,
            running: true,
            queue: options?.initialQueue ?? [],
          },
        },
      }))
      return
    }
    if (url.pathname === '/api/session/prompt' || url.pathname === '/api/session/updateQueue') {
      const reqPayload = body.payload?.args?.request as Record<string, unknown> | undefined
      respondPayloads.push({ method: body.method, args: reqPayload ?? {} })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { accepted: true } } }))
      return
    }
    if (url.pathname === '/api/session/page') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { records: [], hasMore: false } } }))
      return
    }
    if (url.pathname === '/api/$events/result') {
      const args = body.payload?.args ?? {}
      respondPayloads.push({ method: body.method, args })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: null } }))
      if (activeSocket && eventsStreamId && typeof args.eventId === 'string') {
        activeSocket.send(JSON.stringify({
          type: 'item',
          streamId: eventsStreamId,
          value: { type: 'cancel', eventId: args.eventId },
        }))
      }
      return
    }
    res.writeHead(404).end('not found')
  })

  const wss = new WebSocketServer({ server, path: '/api/remote.mux' })
  wss.on('connection', (socket) => {
    activeSocket = socket
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; streamId: string; endpoint: string }
      if (msg.type !== 'open') return
      if (msg.endpoint === '$events') {
        eventsStreamId = msg.streamId
        if (options?.rejectEventsEndpoint) {
          socket.send(JSON.stringify({
            type: 'error',
            streamId: msg.streamId,
            error: { code: 'gateway/invocation-unavailable', message: 'no $events' },
          }))
          return
        }
        socket.send(JSON.stringify({
          type: 'item',
          streamId: msg.streamId,
          value: { type: 'ready', clientId: 'client-1', host: { home: '/tmp' } },
        }))
        if (options?.bufferedQuestion) {
          socket.send(JSON.stringify({
            type: 'item',
            streamId: msg.streamId,
            value: {
              type: 'waterfall',
              event: 'user-questions/request',
              eventId: 'evt-q-1',
              agentId: 'sess-main',
              request: {
                questions: [{
                  id: 'next',
                  question: 'EP 进度这件事，你想怎么继续？',
                  options: [{ label: '方案 A', description: '说明 A' }],
                }],
              },
            },
          }))
        }
      } else if (msg.endpoint === 'session/observeState') {
        stateStreamId = msg.streamId
      } else if (msg.endpoint === 'session/follow') {
        followStreamId = msg.streamId
        socket.send(JSON.stringify({
          type: 'item',
          streamId: msg.streamId,
          value: { type: 'snapshot', cursor: 10, records: [], hasMore: false },
        }))
      }
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    respondPayloads,
    sendEventsFrame: (value) => {
      activeSocket?.send(JSON.stringify({ type: 'item', streamId: eventsStreamId, value }))
    },
    sendStateFrame: (value) => {
      activeSocket?.send(JSON.stringify({ type: 'item', streamId: stateStreamId, value }))
    },
    sendFollowFrame: (value) => {
      activeSocket?.send(JSON.stringify({ type: 'item', streamId: followStreamId, value }))
    },
    close: async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

async function readNdjsonUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (frames: Array<Record<string, unknown>>) => boolean,
): Promise<Array<Record<string, unknown>>> {
  const frames: Array<Record<string, unknown>> = []
  const dec = new TextDecoder()
  let buf = ''
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>)
    }
    if (predicate(frames)) return frames
  }
  return frames
}

describe('native-chat Ask-User & Approval bridge', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('embeds buffered pendingQuestion into snapshot and settles it via /api/mais-bot/chat/respond', async () => {
    const dsh = await startMockDsh({ bufferedQuestion: true })
    cleanups.push(dsh.close)

    const app = Fastify()
    registerNativeChatRoutes(app, () => 'sisu', () => ({
      baseUrl: dsh.baseUrl,
      token: 'secret',
      sessionId: 'sess-main',
    }))
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const hubAddr = app.server.address() as { port: number }
    const hubUrl = `http://127.0.0.1:${hubAddr.port}`

    const abort = new AbortController()
    cleanups.push(async () => abort.abort())
    const streamRes = await fetch(`${hubUrl}/api/mais-bot/chat/events`, { signal: abort.signal })
    expect(streamRes.status).toBe(200)
    const reader = streamRes.body!.getReader()

    const initialFrames = await readNdjsonUntil(reader, frames => frames.some(f => f.type === 'snapshot'))
    const snap = initialFrames.find(f => f.type === 'snapshot') as {
      pendingQuestion?: { id: string; eventId: string; questions: Array<{ id: string }> }
    }
    expect(snap?.pendingQuestion).toMatchObject({
      id: 'evt-q-1',
      eventId: 'evt-q-1',
      questions: [{ id: 'next' }],
    })

    // Initial REST fetch sees the same live pendingQuestion while events stream is open
    const chatRes = await fetch(`${hubUrl}/api/mais-bot/chat`)
    expect(chatRes.status).toBe(200)
    const chatJson = await chatRes.json() as { pendingQuestion?: { eventId: string } }
    expect(chatJson.pendingQuestion?.eventId).toBe('evt-q-1')

    // Submit answer via /api/mais-bot/chat/respond
    const respondRes = await fetch(`${hubUrl}/api/mais-bot/chat/respond`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'question',
        eventId: 'evt-q-1',
        answers: [{ id: 'next', selected: ['方案 A'] }],
      }),
    })
    expect(respondRes.status).toBe(202)
    expect(dsh.respondPayloads).toEqual([
      {
        method: '$events/result',
        args: {
          clientId: 'client-1',
          eventId: 'evt-q-1',
          outcome: { kind: 'result', value: { answers: [{ id: 'next', selected: ['方案 A'] }] } },
        },
      },
    ])

    const resolvedFrames = await readNdjsonUntil(reader, frames => frames.some(f => f.type === 'question/resolved'))
    expect(resolvedFrames.find(f => f.type === 'question/resolved')).toEqual({
      type: 'question/resolved',
      eventId: 'evt-q-1',
    })
  })

  it('forwards live approval/request and question/requested while ignoring other sessions', async () => {
    const dsh = await startMockDsh()
    cleanups.push(dsh.close)

    const app = Fastify()
    registerNativeChatRoutes(app, () => 'sisu', () => ({
      baseUrl: dsh.baseUrl,
      token: 'secret',
      sessionId: 'sess-main',
    }))
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const hubAddr = app.server.address() as { port: number }
    const hubUrl = `http://127.0.0.1:${hubAddr.port}`

    const abort = new AbortController()
    cleanups.push(async () => abort.abort())
    const streamRes = await fetch(`${hubUrl}/api/mais-bot/chat/events`, { signal: abort.signal })
    const reader = streamRes.body!.getReader()
    await readNdjsonUntil(reader, frames => frames.some(f => f.type === 'snapshot'))

    // Other session must be ignored
    dsh.sendEventsFrame({
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'evt-other',
      agentId: 'sess-other',
      request: { questions: [{ id: 'q', question: 'Wrong' }] },
    })

    // Main session approval
    dsh.sendEventsFrame({
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'evt-appr-1',
      agentId: 'sess-main',
      request: { toolName: 'bash', reason: 'Run command' },
    })

    const apprFrames = await readNdjsonUntil(reader, frames => frames.some(f => f.type === 'approval/requested'))
    expect(apprFrames.some(f => (f.question as { eventId?: string } | undefined)?.eventId === 'evt-other')).toBe(false)
    expect(apprFrames.find(f => f.type === 'approval/requested')).toEqual({
      type: 'approval/requested',
      approval: { id: 'evt-appr-1', eventId: 'evt-appr-1', toolName: 'bash', reason: 'Run command' },
    })

    const approveRes = await fetch(`${hubUrl}/api/mais-bot/chat/respond`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'approval', eventId: 'evt-appr-1', outcome: 'allowed-once' }),
    })
    expect(approveRes.status).toBe(202)
    const resolved = await readNdjsonUntil(reader, frames => frames.some(f => f.type === 'approval/resolved'))
    expect(resolved.find(f => f.type === 'approval/resolved')).toEqual({
      type: 'approval/resolved',
      eventId: 'evt-appr-1',
    })
  })

  it('keeps session/follow streaming if gateway rejects $events', async () => {
    const dsh = await startMockDsh({ rejectEventsEndpoint: true })
    cleanups.push(dsh.close)

    const app = Fastify()
    registerNativeChatRoutes(app, () => 'sisu', () => ({
      baseUrl: dsh.baseUrl,
      token: 'secret',
      sessionId: 'sess-main',
    }))
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const hubAddr = app.server.address() as { port: number }
    const hubUrl = `http://127.0.0.1:${hubAddr.port}`

    const abort = new AbortController()
    cleanups.push(async () => abort.abort())
    const streamRes = await fetch(`${hubUrl}/api/mais-bot/chat/events`, { signal: abort.signal })
    const reader = streamRes.body!.getReader()
    const frames = await readNdjsonUntil(reader, list => list.some(f => f.type === 'snapshot'))
    expect(frames.some(f => f.type === 'snapshot')).toBe(true)
  })

  it('hydrates queued items, streams session/observeState queue updates, and mutates via /chat/queue', async () => {
    const dsh = await startMockDsh({
      initialQueue: [
        { id: 'q-1', placement: 'queued', content: [{ type: 'text', text: '排队第一条' }] },
        { id: 'ctx-1', placement: 'context', content: [{ type: 'text', text: '内部上下文' }] },
      ],
    })
    cleanups.push(dsh.close)

    const app = Fastify()
    registerNativeChatRoutes(app, () => 'sisu', () => ({
      baseUrl: dsh.baseUrl,
      token: 'secret',
      sessionId: 'sess-main',
    }))
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const hubAddr = app.server.address() as { port: number }
    const hubUrl = `http://127.0.0.1:${hubAddr.port}`

    const abort = new AbortController()
    cleanups.push(async () => abort.abort())
    const streamRes = await fetch(`${hubUrl}/api/mais-bot/chat/events`, { signal: abort.signal })
    const reader = streamRes.body!.getReader()
    const snapFrames = await readNdjsonUntil(reader, list => list.some(f => f.type === 'snapshot'))
    const snap = snapFrames.find(f => f.type === 'snapshot') as { queue?: unknown[] }
    expect(snap.queue).toEqual([{ id: 'q-1', placement: 'queued', text: '排队第一条' }])

    // Update queue live from DSH observeState
    dsh.sendStateFrame({
      queue: [
        { id: 'q-1', placement: 'queued', content: [{ type: 'text', text: '已更新内容' }] },
      ],
    })
    const qFrames = await readNdjsonUntil(reader, list => list.some(f => f.type === 'queue'))
    expect(qFrames.find(f => f.type === 'queue')).toEqual({
      type: 'queue',
      queue: [{ id: 'q-1', placement: 'queued', text: '已更新内容' }],
    })

    // Steer and Edit via /api/mais-bot/chat/queue and steer mode prompt
    const editRes = await fetch(`${hubUrl}/api/mais-bot/chat/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId: 'q-1', action: { kind: 'edit', text: '编辑后消息' } }),
    })
    expect(editRes.status).toBe(202)
    const steerRes = await fetch(`${hubUrl}/api/mais-bot/chat/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId: 'q-1', action: { kind: 'steer' } }),
    })
    expect(steerRes.status).toBe(202)
    const promptRes = await fetch(`${hubUrl}/api/mais-bot/chat/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-steer-1', text: '直接插话', mode: 'steer' }),
    })
    expect(promptRes.status).toBe(202)

    expect(dsh.respondPayloads).toEqual([
      {
        method: 'session/updateQueue',
        args: { sessionId: 'sess-main', itemId: 'q-1', action: { kind: 'edit', content: [{ type: 'text', text: '编辑后消息' }] } },
      },
      {
        method: 'session/updateQueue',
        args: { sessionId: 'sess-main', itemId: 'q-1', action: { kind: 'steer' } },
      },
      {
        method: 'session/prompt',
        args: { sessionId: 'sess-main', requestId: 'req-steer-1', mode: 'steer', content: [{ type: 'text', text: '直接插话' }] },
      },
    ])
  })
})

it('saves only the signed-in owner’s DSH default and does not switch the bound session', async () => {
  vi.stubEnv('NATIVE_CHAT_TEST_TOKEN', token)
  vi.stubEnv('NATIVE_CHAT_TEST_PROXY', 'test-private-nginx-admission-secret')
  const tmp = await mkdtemp(join(tmpdir(), 'native-default-model-'))
  const current = { provider: 'first', model: 'shared-model' }
  let stored = { ...current }
  let persist = true
  const calls: string[] = []
  const native = createServer(async (req, res) => {
    if (req.url === `/?token=${token}`) { res.writeHead(303, { 'set-cookie': 'native=authorized; Path=/' }).end(); return }
    if (req.headers.cookie !== 'native=authorized') { res.writeHead(401).end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { rpcId, method, payload: { args } } = JSON.parse(Buffer.concat(chunks).toString())
    calls.push(method)
    let value: object
    if (method === 'session/modelCatalog') value = { default: stored, groups: ['first', 'second'].map(id => ({
      id, name: id, models: [{ id: 'shared-model', name: 'Shared', reasoning: { defaultEffort: 'high' } }],
    })) }
    else if (method === 'session/projections' && args.request.sessionId === boundId) value = { values: { modelSelection: { next: current } } }
    else if (method === 'settings/describe') value = { writable: true, namespaces: [{ ns: 'agent-default-model', autoGenerate: false, revision: 2 }], private: 'must not leak' }
    else if (method === 'settings/replace' && args.ns === 'agent-default-model' && args.expectedRevision === 2) {
      if (persist) stored = args.section
      value = { value: args.section }
    } else { res.writeHead(500).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rpcId, result: { ok: true, value } }))
  })
  let service: Awaited<ReturnType<typeof startHubServer>> | undefined
  try {
    await new Promise<void>(resolve => native.listen(0, '127.0.0.1', resolve))
    const usersFile = join(tmp, 'users.yaml')
    const users = new UserStore(usersFile)
    const alice = users.createUser({ username: 'alice', password: 'fixture-password', role: 'user' })
    users.createUser({ username: 'bob', password: 'fixture-password', role: 'user' })
    service = await startHubServer(resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile,
      nativeWeb: { publicOrigin: 'https://mais.example.test', proxySecretEnv: 'NATIVE_CHAT_TEST_PROXY', accounts: [{ username: alice.username,
        userCreatedAt: alice.createdAt, routeId: 'test-owner-route', mainSessionId: boundId,
        origin: `http://127.0.0.1:${(native.address() as {port:number}).port}`, tokenEnv: 'NATIVE_CHAT_TEST_TOKEN' }] },
    }))
    const url = `${service.url}/api/mais-bot/chat/default-model`
    const login = async (username: string) => {
      const res = await fetch(`${service!.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'fixture-password' }) })
      return res.headers.get('set-cookie')!.split(';')[0]!
    }
    const owner = await login('alice'), other = await login('bob')
    const put = (cookie: string, model: object, origin?: string) => fetch(url, { method: 'PUT',
      headers: { cookie, 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(model) })
    const next = { provider: 'second', model: 'shared-model' }
    expect((await fetch(url)).status).toBe(401)
    expect((await put(other, next)).status).toBe(404)
    expect((await put(owner, next, 'https://other.invalid')).status).toBe(403)
    const before = await fetch(url, { headers: { cookie: owner } })
    expect(before.status).toBe(200)
    expect(await before.json()).toMatchObject({ default: current, current })
    expect((await put(owner, { ...next, model: 'not-advertised' })).status).toBe(400)
    persist = false
    expect((await put(owner, next)).status).toBe(503)
    persist = true
    const response = await put(owner, next)
    expect(response.status, JSON.stringify(calls)).toBe(200)
    expect(await response.json()).toMatchObject({ default: next, current })
    expect(stored).toEqual({ ...next, reasoningEffort: 'high' })
    expect(await (await fetch(url, { headers: { cookie: owner } })).json()).toMatchObject({ default: next, current })
    expect(calls).not.toContain('session/selectModel')
    expect(calls).not.toContain('session/create')
  } finally {
    await service?.close()
    await new Promise<void>(resolve => native.close(() => resolve()))
    await rm(tmp, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
})
