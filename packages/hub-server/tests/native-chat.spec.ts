import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { projectNativeMessage } from '../src/native-chat.js'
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
    socket.once('message', raw => {
      const f = JSON.parse(raw.toString()); openFrames.push(f)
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
