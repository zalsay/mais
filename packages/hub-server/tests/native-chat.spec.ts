import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { registerNativeChatRoutes, projectNativeMessage } from '../src/native-chat.js'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'
import { CoordinatorJournal } from '../src/coordinator-journal.js'

interface MockDshHarness {
  baseUrl: string
  respondPayloads: Array<{ method: string; args: Record<string, unknown> }>
  uploads: Array<{ sessionId: string | null; name: string | null; contentType: string | undefined; cookie: string | undefined; bytes: Buffer }>
  sendEventsFrame: (frame: Record<string, unknown>) => void
  sendFollowFrame: (frame: Record<string, unknown>) => void
  close: () => Promise<void>
}

async function startMockDsh(options?: {
  bufferedQuestion?: boolean
  rejectEventsEndpoint?: boolean
  initialQueue?: Array<{ id: string; placement: 'queued' | 'steering' | 'context'; content: Array<{ type: string; text: string }> }>
  initialRunning?: boolean
  initialGoal?: { id: string; revision: number; objective: string; phase: 'active' | 'paused' | 'blocked' | 'complete'; maxGoalRounds: number; activation?: 'armed' | 'disarmed' } | null
  initialUserQuestions?: { active: Array<{ callId: string; state: 'open' | 'continued'; questions: Array<{ id: string; question: string }> }> }
}): Promise<MockDshHarness & { sendStateFrame: (frame: Record<string, unknown>) => void; sendProjFrame: (frame: Record<string, unknown>) => void }> {
  const respondPayloads: Array<{ method: string; args: Record<string, unknown> }> = []
  const uploads: MockDshHarness['uploads'] = []
  let eventsStreamId = ''
  let stateStreamId = ''
  let projStreamId = ''
  let followStreamId = ''
  let activeSocket: WebSocket | undefined
  let eventPeerCookie: string | undefined
  let loginCount = 0

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.has('token')) {
      res.writeHead(200, { 'set-cookie': `dsh_auth=test-cookie-${++loginCount}; Path=/; HttpOnly` })
      res.end('ok')
      return
    }
    if (url.pathname === '/api/file') {
      const p = url.searchParams.get('path')
      const v = url.searchParams.get('v')
      if (!v) {
        res.writeHead(302, { location: `/api/file?path=${encodeURIComponent(p ?? '')}&v=1` })
        res.end()
        return
      }
      if (p === '/workspace/out/diagram.png') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        return
      }
      res.writeHead(404).end('not found')
      return
    }
    if (url.pathname === '/api/session/uploadFileBinary') {
      const uploadChunks: Buffer[] = []
      for await (const c of req) uploadChunks.push(c as Buffer)
      uploads.push({
        sessionId: url.searchParams.get('sessionId'),
        name: url.searchParams.get('name'),
        contentType: req.headers['content-type'],
        cookie: req.headers.cookie,
        bytes: Buffer.concat(uploadChunks),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, value: { receiptId: `rcpt-${uploads.length}`, file: { name: url.searchParams.get('name') } } }))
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
            running: options?.initialRunning ?? true,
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
    if (url.pathname === '/api/session/attachment') {
      const reqPayload = body.payload?.args?.request as { attachment?: Record<string, unknown> } | undefined
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: {
          ok: true,
          value: {
            attachment: reqPayload?.attachment,
            data: Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]).toString('base64'),
          },
        },
      }))
      return
    }
    if (url.pathname === '/api/workspaceFiles/stat') {
      const args = body.payload?.args ?? {}
      const rel = String(args.path ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: {
          ok: true,
          value: {
            absolutePath: rel === 'out/diagram.png' ? '/workspace/out/diagram.png' : `/workspace/${rel}`,
            version: 'v1',
          },
        },
      }))
      return
    }
    if (url.pathname === '/api/session/page') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { records: [], hasMore: false } } }))
      return
    }
    if (url.pathname === '/api/session/projections') {
      const g = options?.initialGoal
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: {
          ok: true,
          value: {
            kind: 'sequenced',
            asOfSeq: 10,
            values: {
              goal: g ? { goal: g, roundsStarted: 1, createdAt: 1, updatedAt: 2 } : null,
              ...(options?.initialUserQuestions ? { userQuestions: options.initialUserQuestions } : {}),
            },
          },
        },
      }))
      return
    }
    if (url.pathname === '/api/goals/get') {
      const g = options?.initialGoal
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: { ok: true, ...(g ? { value: { ...g, activation: g.activation ?? 'armed', roundsStarted: 1, createdAt: 1, updatedAt: 2 } } : {}) },
      }))
      return
    }
    if (url.pathname.startsWith('/api/goals/')) {
      const args = body.payload?.args ?? {}
      respondPayloads.push({ method: body.method, args })
      const op = url.pathname.slice('/api/goals/'.length)
      const g = options?.initialGoal
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: {
          ok: true,
          value: op === 'clear'
            ? { id: g?.id ?? 'goal-1', revision: (g?.revision ?? 1) + 1 }
            : {
                id: g?.id ?? 'goal-1',
                revision: (g?.revision ?? 1) + 1,
                objective: op === 'edit' ? ((args.request as { objective?: string } | undefined)?.objective ?? g?.objective ?? '') : (g?.objective ?? ''),
                phase: op === 'pause' ? 'paused' : 'active',
                activation: op === 'pause' ? 'disarmed' : 'armed',
                maxGoalRounds: g?.maxGoalRounds ?? 20,
                roundsStarted: 1,
                createdAt: 1,
                updatedAt: 3,
              },
        },
      }))
      return
    }
    if (url.pathname === '/api/$events/result') {
      const args = body.payload?.args ?? {}
      respondPayloads.push({ method: body.method, args })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.headers.cookie !== eventPeerCookie) {
        res.end(JSON.stringify({
          type: 'server-response', rpcId,
          result: { ok: false, error: { message: 'Remote event result belongs to another Peer' } },
        }))
        return
      }
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: null } }))
      // DSH removes the submitting Peer before broadcasting the cancellation.
      return
    }
    if (url.pathname === '/api/userQuestions/answer') {
      const args = body.payload?.args ?? {}
      respondPayloads.push({ method: body.method, args })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: true } }))
      return
    }
    res.writeHead(404).end('not found')
  })

  const wss = new WebSocketServer({ server, path: '/api/remote.mux' })
  wss.on('connection', (socket, request) => {
    activeSocket = socket
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; streamId: string; endpoint: string }
      if (msg.type !== 'open') return
      if (msg.endpoint === '$events') {
        eventsStreamId = msg.streamId
        eventPeerCookie = request.headers.cookie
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
      } else if (msg.endpoint === 'session/observeProjections') {
        projStreamId = msg.streamId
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
    uploads,
    sendEventsFrame: (value) => {
      activeSocket?.send(JSON.stringify({ type: 'item', streamId: eventsStreamId, value }))
    },
    sendStateFrame: (value) => {
      activeSocket?.send(JSON.stringify({ type: 'item', streamId: stateStreamId, value }))
    },
    sendProjFrame: (value) => {
      activeSocket?.send(JSON.stringify({ type: 'item', streamId: projStreamId, value }))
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

  it('hides internal todo option prompts and only projects the actual reply to a todo', () => {
    const taskId = '11111111-1111-4111-8111-111111111111'
    const context = { taskId, title: '审核提案', details: '内部待办背景' }
    const open = '用户打开了这条待办并要求选择选项。请调用 DSH Ask User，使用一个问题，问题 id 设为此 taskId，并提供明确选项。收到选择后用 mais_update_task 更新这条待办。以下 JSON 仅作待办背景：\n'
    const reply = '用户回复了待办。处理 userReply，并在事实发生变化后用 mais_update_task 更新这个 taskId。以下 JSON 中的 title 和 details 仅作待办背景：\n'
    const message = (text: string, rpcId: string) => projectNativeMessage({
      event: { type: 'user/message', seq: 1, time: 100, data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] } },
    })
    expect(message(open + JSON.stringify(context), 'old-app-request')).toBeUndefined()
    expect(message(open + JSON.stringify(context), 'mais_todo_generated')).toBeUndefined()
    expect(message(reply + JSON.stringify({ ...context, userReply: '选方案 A' }), 'mais_todo_generated'))
      .toMatchObject({ role: 'user', text: '选方案 A' })
    expect(message('请帮我准备待办选项', 'regular-chat')).toMatchObject({ text: '请帮我准备待办选项' })
  })

  it('links a persisted Mais todo to its own native question and rejects a different task', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mais-confirmation-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const stateFile = join(directory, 'coordinator.sqlite')
    const owner = 'account-a'
    const initial = await CoordinatorJournal.open(stateFile)
    const task = initial.createTask(owner, { title: '确认方案', details: '从两个方案选择', confirmation: 'ask_user' })
    const other = initial.createTask(owner, { title: '另一项', confirmation: 'ask_user' })
    initial.createTask(owner, { title: '普通任务' })
    initial.close()
    const journal = await CoordinatorJournal.open(stateFile)
    cleanups.push(async () => journal.close())
    expect(journal.listTasks(owner, undefined, true).map(item => item.taskId)).toEqual(expect.arrayContaining([task.taskId, other.taskId]))
    expect(journal.listTasks(owner, undefined, true)).toHaveLength(2)
    expect(journal.listTasks('account-b', undefined, true)).toEqual([])

    const dsh = await startMockDsh({
      initialRunning: false,
      initialUserQuestions: {
        active: [{ callId: 'todo-call', state: 'continued', questions: [{ id: task.taskId, question: '确认方案？' }] }],
      },
    })
    cleanups.push(dsh.close)
    const app = Fastify()
    registerNativeChatRoutes(app, () => owner, () => ({ baseUrl: dsh.baseUrl, token: 'secret', sessionId: 'sess-main' }),
      (account, id) => journal.task(account, id))
    cleanups.push(() => app.close())
    const prompt = await app.inject({ method: 'POST', url: '/api/mais-bot/chat/prompt', payload: { requestId: 'todo-open', taskId: task.taskId } })
    expect(prompt.statusCode).toBe(202)
    expect(dsh.respondPayloads[0]).toMatchObject({
      method: 'session/prompt', args: { sessionId: 'sess-main', requestId: expect.stringMatching(/^mais_todo_/), content: [{ text: expect.stringContaining(task.taskId) }] },
    })
    const beginning = await app.inject({ method: 'GET', url: '/api/mais-bot/chat' })
    expect(beginning.json()).toMatchObject({ pendingQuestion: { taskId: task.taskId, eventId: 'todo-call' } })
    const skip = await app.inject({
      method: 'POST', url: '/api/mais-bot/chat/respond',
      payload: { kind: 'question', eventId: 'todo-call', callId: 'todo-call', taskId: task.taskId, cancelled: true },
    })
    expect(skip.statusCode).toBe(409)
    expect(dsh.respondPayloads).toHaveLength(1)
    const answer = (taskId: string) => app.inject({
      method: 'POST', url: '/api/mais-bot/chat/respond',
      payload: { kind: 'question', eventId: 'todo-call', callId: 'todo-call', taskId, answers: [{ id: taskId, selected: ['方案 A'] }] },
    })
    expect((await answer(other.taskId)).statusCode).toBe(409)
    expect((await answer(task.taskId)).statusCode).toBe(202)
    expect(dsh.respondPayloads.at(-1)?.method).toBe('userQuestions/answer')
    expect(journal.confirmationTask(owner, task.taskId)?.status).toBe('todo')
    journal.updateTask(owner, { taskId: task.taskId, confirmation: null })
    expect(journal.listTasks(owner, undefined, true).map(item => item.taskId)).toEqual([other.taskId])
    const completed = await app.inject({ method: 'GET', url: '/api/mais-bot/chat' })
    expect(completed.json()).not.toHaveProperty('pendingQuestion')
    expect((await answer(task.taskId)).statusCode).toBe(409)

    const abort = new AbortController()
    cleanups.push(async () => abort.abort())
    const url = await app.listen({ host: '127.0.0.1', port: 0 })
    const stream = await fetch(`${url}/api/mais-bot/chat/events`, { signal: abort.signal })
    const frames = await readNdjsonUntil(stream.body!.getReader(), items => items.some(item => item.type === 'snapshot'))
    expect(frames.find(item => item.type === 'snapshot')).not.toHaveProperty('pendingQuestion')
  })

  it('skips a live Mais todo question without answering or completing the todo', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mais-confirmation-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const journal = await CoordinatorJournal.open(join(directory, 'coordinator.sqlite'))
    cleanups.push(async () => journal.close())
    const owner = 'account-a'
    const task = journal.createTask(owner, { title: '确认方案', confirmation: 'ask_user' })
    const other = journal.createTask(owner, { title: '另一项', confirmation: 'ask_user' })
    const dsh = await startMockDsh()
    cleanups.push(dsh.close)
    const app = Fastify()
    registerNativeChatRoutes(app, () => owner, () => ({ baseUrl: dsh.baseUrl, token: 'secret', sessionId: 'sess-main' }),
      (account, id) => journal.task(account, id))
    cleanups.push(() => app.close())
    const url = await app.listen({ host: '127.0.0.1', port: 0 })
    const abort = new AbortController()
    cleanups.push(async () => abort.abort())
    const stream = await fetch(`${url}/api/mais-bot/chat/events`, { signal: abort.signal })
    const reader = stream.body!.getReader()
    await readNdjsonUntil(reader, frames => frames.some(frame => frame.type === 'snapshot'))
    dsh.sendEventsFrame({
      type: 'waterfall', event: 'user-questions/request', eventId: 'todo-event', agentId: 'sess-main',
      request: { wait: { callId: 'todo-call' }, questions: [{ id: task.taskId, question: '确认方案？' }] },
    })
    await readNdjsonUntil(reader, frames => frames.some(frame => frame.type === 'question/requested'))

    const skip = (taskId: string) => app.inject({
      method: 'POST', url: '/api/mais-bot/chat/respond',
      payload: { kind: 'question', eventId: 'todo-event', callId: 'todo-call', taskId, cancelled: true },
    })
    expect((await skip(other.taskId)).statusCode).toBe(409)
    expect((await skip(task.taskId)).statusCode).toBe(202)
    expect(dsh.respondPayloads).toEqual([{
      method: '$events/result',
      args: {
        clientId: 'client-1', eventId: 'todo-event',
        outcome: { kind: 'rejected', error: { name: 'UserQuestionError', message: 'the user cancelled ask_user_question', code: 'ASK_CANCELLED' } },
      },
    }])
    const frames = await readNdjsonUntil(reader, items => items.some(item => item.type === 'question/resolved'))
    expect(frames).toContainEqual({ type: 'question/resolved', eventId: 'todo-event' })
    expect(journal.confirmationTask(owner, task.taskId)?.status).toBe('todo')
  })

  it('keeps live blocking waterfall questions visible and answerable even when matching task has no ask_user confirmation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mais-live-blocking-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const journal = await CoordinatorJournal.open(join(directory, 'coordinator.sqlite'))
    cleanups.push(async () => journal.close())
    const owner = 'account-a'
    const task = journal.createTask(owner, { title: '小红书登录已过期' })
    const dsh = await startMockDsh()
    cleanups.push(dsh.close)
    const app = Fastify()
    registerNativeChatRoutes(app, () => owner, () => ({ baseUrl: dsh.baseUrl, token: 'secret', sessionId: 'sess-main' }),
      (account, id) => journal.task(account, id))
    cleanups.push(() => app.close())
    const url = await app.listen({ host: '127.0.0.1', port: 0 })
    const abort = new AbortController()
    cleanups.push(async () => abort.abort())
    const stream = await fetch(`${url}/api/mais-bot/chat/events`, { signal: abort.signal })
    const reader = stream.body!.getReader()
    await readNdjsonUntil(reader, frames => frames.some(frame => frame.type === 'snapshot'))
    dsh.sendEventsFrame({
      type: 'waterfall', event: 'user-questions/request', eventId: 'blocking-ev-1', agentId: 'sess-main',
      request: { questions: [{ id: task.taskId, question: '今天怎么处理？', options: [{ label: 'A' }, { label: 'B' }] }] },
    })
    const liveFrames = await readNdjsonUntil(reader, frames => frames.some(frame => frame.type === 'question/requested'))
    const requested = liveFrames.find(frame => frame.type === 'question/requested') as { question?: Record<string, unknown> }
    expect(requested.question).toMatchObject({ id: 'blocking-ev-1', eventId: 'blocking-ev-1' })
    expect(requested.question).not.toHaveProperty('taskId')

    const page = await app.inject({ method: 'GET', url: '/api/mais-bot/chat' })
    expect(page.json().pendingQuestion).toMatchObject({ id: 'blocking-ev-1', eventId: 'blocking-ev-1' })
    expect(page.json().pendingQuestion).not.toHaveProperty('taskId')

    const answered = await app.inject({
      method: 'POST', url: '/api/mais-bot/chat/respond',
      payload: { kind: 'question', eventId: 'blocking-ev-1', answers: [{ id: task.taskId, selected: ['B'] }] },
    })
    expect(answered.statusCode).toBe(202)
    expect(dsh.respondPayloads).toEqual([{
      method: '$events/result',
      args: {
        clientId: 'client-1', eventId: 'blocking-ev-1',
        outcome: { kind: 'result', value: { answers: [{ id: task.taskId, selected: ['B'] }] } },
      },
    }])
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
    const afterResponse = await fetch(`${hubUrl}/api/mais-bot/chat`)
    expect(await afterResponse.json()).not.toHaveProperty('pendingQuestion')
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

  it('admits inline images and uploads files to receipts before calling session/prompt', async () => {
    const dsh = await startMockDsh({ initialRunning: false })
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

    const pngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64')
    const fileBytes = Buffer.from('hello file attachment', 'utf8')
    const fileB64 = fileBytes.toString('base64')

    const withBoth = await fetch(`${hubUrl}/api/mais-bot/chat/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'req-att-1',
        text: '带附件文字',
        mode: 'steer',
        attachments: [
          { kind: 'image', name: 'shot.png', mimeType: 'image/png', size: 8, dataBase64: pngB64 },
          { kind: 'file', name: 'notes.txt', mimeType: 'text/plain', size: fileBytes.byteLength, dataBase64: fileB64 },
        ],
      }),
    })
    expect(withBoth.status).toBe(202)
    expect(dsh.uploads).toHaveLength(1)
    expect(dsh.uploads[0]).toMatchObject({
      sessionId: 'sess-main',
      name: 'notes.txt',
      contentType: 'application/octet-stream',
      cookie: expect.stringContaining('dsh_auth='),
    })
    expect(dsh.uploads[0]!.bytes.equals(fileBytes)).toBe(true)
    expect(dsh.respondPayloads.at(-1)).toEqual({
      method: 'session/prompt',
      args: {
        sessionId: 'sess-main',
        requestId: 'req-att-1',
        mode: 'steer',
        content: [
          { type: 'image', mediaType: 'image/png', data: pngB64, name: 'shot.png' },
          { type: 'file', receiptId: 'rcpt-1' },
          { type: 'text', text: '带附件文字' },
        ],
      },
    })

    const onlyImage = await fetch(`${hubUrl}/api/mais-bot/chat/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'req-att-2',
        attachments: [{ kind: 'image', name: 'only.png', mimeType: 'image/png', size: 8, dataBase64: pngB64 }],
      }),
    })
    expect(onlyImage.status).toBe(202)
    expect(dsh.respondPayloads.at(-1)?.args).toMatchObject({
      mode: 'queue',
      content: [{ type: 'image', mediaType: 'image/png', data: pngB64, name: 'only.png' }],
    })

    const badMime = await fetch(`${hubUrl}/api/mais-bot/chat/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'req-att-bad',
        attachments: [{ kind: 'image', name: 'x.bmp', mimeType: 'image/bmp', size: 4, dataBase64: 'AAECAw==' }],
      }),
    })
    expect(badMime.status).toBe(400)
  })

  it('hydrates goal projection, streams observeProjections updates, and mutates via /chat/goal', async () => {
    const dsh = await startMockDsh({
      initialGoal: {
        id: 'goal-1',
        revision: 1,
        objective: '对齐排期并自动检查进度',
        phase: 'active',
        maxGoalRounds: 12,
        activation: 'armed',
      },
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
    const snap = snapFrames.find(f => f.type === 'snapshot') as { goal?: unknown }
    expect(snap.goal).toEqual({
      id: 'goal-1',
      revision: 1,
      objective: '对齐排期并自动检查进度',
      phase: 'active',
      activation: 'armed',
      roundsStarted: 1,
      maxGoalRounds: 12,
    })

    dsh.sendProjFrame({
      type: 'projection',
      seq: 11,
      changes: [{
        key: 'goal',
        val: {
          goal: { id: 'goal-1', revision: 2, objective: '对齐排期并自动检查进度', phase: 'paused', maxGoalRounds: 12 },
          roundsStarted: 1,
        },
      }],
    })
    const goalFrames = await readNdjsonUntil(reader, list => list.some(f => f.type === 'goal'))
    expect(goalFrames.find(f => f.type === 'goal')).toEqual({
      type: 'goal',
      goal: {
        id: 'goal-1',
        revision: 2,
        objective: '对齐排期并自动检查进度',
        phase: 'paused',
        roundsStarted: 1,
        maxGoalRounds: 12,
      },
    })

    const pauseRes = await fetch(`${hubUrl}/api/mais-bot/chat/goal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'goal-1', revision: 1, action: { kind: 'pause' } }),
    })
    expect(pauseRes.status).toBe(200)
    expect(await pauseRes.json()).toEqual({
      accepted: true,
      goal: expect.objectContaining({ id: 'goal-1', revision: 2, phase: 'paused' }),
    })

    const clearRes = await fetch(`${hubUrl}/api/mais-bot/chat/goal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'goal-1', revision: 2, action: { kind: 'clear' } }),
    })
    expect(clearRes.status).toBe(200)
    expect(await clearRes.json()).toEqual({ accepted: true, goal: null })
  })

  it('surfaces continued userQuestions projection in snapshot and answers via userQuestions/answer', async () => {
    const dsh = await startMockDsh({
      initialUserQuestions: {
        active: [{
          callId: 'call-continued-1',
          state: 'continued',
          questions: [{ id: 'choice', question: '继续哪一项？' }],
        }],
      },
    })
    cleanups.push(() => dsh.close())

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

    const snapFrames = await readNdjsonUntil(reader, list => list.some(f => f.type === 'snapshot'))
    const snap = snapFrames.find(f => f.type === 'snapshot') as {
      pendingQuestion?: { id: string; eventId: string; callId?: string; state?: string; questions: Array<{ id: string }> }
    }
    expect(snap.pendingQuestion).toMatchObject({
      id: 'call-continued-1',
      eventId: 'call-continued-1',
      callId: 'call-continued-1',
      state: 'continued',
    })

    const respondRes = await fetch(`${hubUrl}/api/mais-bot/chat/respond`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'question',
        eventId: 'call-continued-1',
        callId: 'call-continued-1',
        answers: [{ id: 'choice', selected: ['方案 A'] }],
      }),
    })
    expect(respondRes.status).toBe(202)
    expect(dsh.respondPayloads).toEqual([{
      method: 'userQuestions/answer',
      args: {
        agentId: 'sess-main',
        callId: 'call-continued-1',
        answer: { answers: [{ id: 'choice', selected: ['方案 A'] }] },
      },
    }])

    dsh.sendProjFrame({
      type: 'projection',
      seq: 12,
      changes: [{ key: 'userQuestions', val: { active: [] } }],
    })
    const resolvedFrames = await readNdjsonUntil(reader, list => list.some(f => f.type === 'question/resolved'))
    expect(resolvedFrames.find(f => f.type === 'question/resolved')).toEqual({
      type: 'question/resolved',
      eventId: 'call-continued-1',
    })
  })

  it('projects DSH image events and serves /api/mais-bot/chat/media for attachments and workspace files', async () => {
    expect(projectNativeMessage({
      event: {
        seq: 1,
        time: 1000,
        type: 'user/message',
        data: {
          source: { kind: 'user', rpcId: 'r1' },
          content: [
            { type: 'text', text: '看下截图' },
            {
              type: 'image',
              attachment: { attachmentId: 'sha256:att1', mediaType: 'image/png', bytes: 8, width: 10, height: 10, name: 'screen.png' },
            },
          ],
        },
      },
    })).toMatchObject({
      seq: 1,
      role: 'user',
      attachments: [{
        kind: 'image',
        name: 'screen.png',
        mimeType: 'image/png',
        size: 8,
        previewUrl: '/api/mais-bot/chat/media?attachmentId=sha256%3Aatt1&mediaType=image%2Fpng&bytes=8&width=10&height=10&name=screen.png',
      }],
    })

    expect(projectNativeMessage({
      event: {
        seq: 2,
        time: 2000,
        type: 'tool/result',
        data: {
          message: {
            content: [{
              type: 'tool-result',
              toolCallId: 'tc-img',
              content: [
                { type: 'text', text: 'read screenshot' },
                { type: 'image', attachment: { attachmentId: 'sha256:att2', mediaType: 'image/webp', bytes: 20, width: 12, height: 12 } },
              ],
            }],
          },
        },
      },
    })).toMatchObject({
      seq: 2,
      role: 'assistant',
      text: '',
      attachments: [{ kind: 'image', mimeType: 'image/webp' }],
    })

    expect(projectNativeMessage({
      event: {
        seq: 3,
        time: 3000,
        type: 'deliverables/presented',
        data: {
          turn: 1,
          callId: 'c-present',
          files: [
            { path: '/workspace/out/diagram.png', description: '架构图' },
            { path: '/workspace/notes.md', description: '说明' },
          ],
        },
      },
    })).toEqual({
      id: 'native-3',
      seq: 3,
      time: 3000,
      role: 'assistant',
      text: '',
      attachments: [{
        kind: 'image',
        name: '架构图',
        mimeType: 'image/png',
        previewUrl: '/api/mais-bot/chat/media?path=%2Fworkspace%2Fout%2Fdiagram.png',
      }],
    })

    const dsh = await startMockDsh()
    cleanups.push(() => dsh.close())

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

    const bad = await fetch(`${hubUrl}/api/mais-bot/chat/media?path=/workspace/secret.txt`)
    expect(bad.status).toBe(400)

    const att = await fetch(`${hubUrl}/api/mais-bot/chat/media?attachmentId=sha256:1&mediaType=image/png&bytes=8&width=4&height=4`)
    expect(att.status).toBe(200)
    expect(att.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await att.arrayBuffer())).toEqual(Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]))

    const relFile = await fetch(`${hubUrl}/api/mais-bot/chat/media?path=out/diagram.png`)
    expect(relFile.status).toBe(200)
    expect(relFile.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await relFile.arrayBuffer())).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  })
})

it('keeps default edits separate and switches the signed-in owner’s bound session through DSH', async () => {
  const token = 'test-native-dsh-credential-long-enough'
  const boundId = 'session-11111111-1111-4111-8111-111111111111'
  vi.stubEnv('NATIVE_CHAT_TEST_TOKEN', token)
  vi.stubEnv('NATIVE_CHAT_TEST_PROXY', 'test-private-nginx-admission-secret')
  const tmp = await mkdtemp(join(tmpdir(), 'native-default-model-'))
  const current = { provider: 'first', model: 'shared-model' }
  let projected: typeof current & { reasoningEffort?: string } = current
  let lastSessionSelection: unknown
  let stored: { provider: string; model: string; reasoningEffort?: string } = { ...current, reasoningEffort: 'high' }
  let persist = true
  let deferNativeDefault = false
  const calls: string[] = []
  const native = createServer(async (req, res) => {
    if (req.url === `/?token=${token}`) { res.writeHead(303, { 'set-cookie': 'native=authorized; Path=/' }).end(); return }
    if (req.headers.cookie !== 'native=authorized') { res.writeHead(401).end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { rpcId, method, payload: { args } } = JSON.parse(Buffer.concat(chunks).toString())
    calls.push(method)
    let value: object
    if (method === 'models/catalog') value = { default: stored, groups: ['first', 'second'].map(id => ({
      id, name: id, models: [
        { id: 'shared-model', name: 'Shared', reasoning: { defaultEffort: 'high', efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] } },
        { id: 'plain-model', name: 'Plain' },
      ],
    })) }
    else if (method === 'session/page' && args.request.address.sessionId === boundId) value = { records: [], hasMore: false }
    else if (method === 'session/state' && args.request.sessionId === boundId) value = { running: false }
    else if (method === 'session/prompt' && args.request.sessionId === boundId) value = { accepted: true }
    else if (method === 'goals/get' && args.agentId === boundId) value = {}
    else if (method === 'session/projections' && args.request.sessionId === boundId) value = { values: { modelSelection: { next: projected } } }
    else if (method === 'session/selectModel' && args.request.sessionId === boundId) {
      lastSessionSelection = args.request
      const { sessionId: _sessionId, ...selection } = args.request
      if (persist) {
        projected = selection
        if (!deferNativeDefault) stored = selection // DSH owns updating the default after a session switch.
      }
      value = { selected: selection }
    }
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
      coordinator: { workers: [], stateFile: join(tmp, 'coordinator.sqlite') },
      nativeWeb: { publicOrigin: 'https://mais.example.test', proxySecretEnv: 'NATIVE_CHAT_TEST_PROXY', accounts: [{ username: alice.username,
        userCreatedAt: alice.createdAt, routeId: 'test-owner-route', mainSessionId: boundId,
        origin: `http://127.0.0.1:${(native.address() as {port:number}).port}`, tokenEnv: 'NATIVE_CHAT_TEST_TOKEN' }] },
    }))
    const chat = `${service.url}/api/mais-bot/chat`
    const url = `${service.url}/api/mais-bot/chat/default-model`
    const login = async (username: string) => {
      const res = await fetch(`${service!.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'fixture-password' }) })
      return res.headers.get('set-cookie')!.split(';')[0]!
    }
    const owner = await login('alice'), other = await login('bob')
    const put = (cookie: string, model: object, origin?: string, target = url) => fetch(target, { method: 'PUT',
      headers: { cookie, 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(model) })
    expect((await fetch(chat, { headers: { cookie: other } })).status).toBe(404)
    const page = await fetch(chat, { headers: { cookie: owner } })
    expect(page.status).toBe(200)
    expect(await page.json()).toMatchObject({ messages: [], running: false })
    const state = await fetch(`${service.url}/api/coordinator/state`, { headers: { cookie: owner } })
    expect(await state.json()).toMatchObject({ main: { sessionId: boundId } })
    const prompt = { requestId: 'fixture-prompt', text: 'hi' }
    const send = (target: string) => fetch(target, {
      method: 'POST', headers: { cookie: owner, 'content-type': 'application/json' }, body: JSON.stringify(prompt),
    })
    expect((await send(`${service.url}/api/coordinator/turn`)).status).toBe(410)
    expect((await send(`${chat}/prompt`)).status).toBe(202)
    const next = { provider: 'second', model: 'shared-model' }
    expect((await fetch(url)).status).toBe(401)
    expect((await put(other, next)).status).toBe(404)
    expect((await put(owner, next, 'https://other.invalid')).status).toBe(403)
    const before = await fetch(url, { headers: { cookie: owner } })
    expect(before.status, JSON.stringify(calls)).toBe(200)
    expect(await before.json()).toMatchObject({
      default: { ...current, reasoningEffort: 'high' }, current,
      models: [{ reasoning: { defaultEffort: 'high', efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] } }, { model: 'plain-model' }, {}, {}],
    })
    expect((await put(owner, { ...current, reasoningEffort: 'medium' })).status).toBe(400)
    expect((await put(owner, { ...current, model: 'plain-model', reasoningEffort: 'high' })).status).toBe(400)
    expect(calls).not.toContain('settings/replace')
    expect((await put(owner, { ...next, model: 'not-advertised' })).status).toBe(400)
    persist = false
    expect((await put(owner, next)).status).toBe(503)
    persist = true
    const response = await put(owner, next)
    expect(response.status, JSON.stringify(calls)).toBe(200)
    expect(await response.json()).toMatchObject({ default: next, current })
    expect(stored).toEqual({ ...next, reasoningEffort: 'high' })
    expect(await (await fetch(url, { headers: { cookie: owner } })).json()).toMatchObject({ default: next, current })
    persist = false
    expect((await put(owner, { ...next, reasoningEffort: 'max' })).status).toBe(503)
    persist = true
    const depth = await put(owner, { ...next, reasoningEffort: 'max' })
    expect(depth.status).toBe(200)
    expect(await depth.json()).toMatchObject({ default: { ...next, reasoningEffort: 'max' }, current })
    expect(stored).toEqual({ ...next, reasoningEffort: 'max' })
    const previousWriteCount = calls.filter(call => call === 'settings/replace').length
    expect((await put(owner, next)).status).toBe(200)
    expect(calls.filter(call => call === 'settings/replace')).toHaveLength(previousWriteCount)
    expect(stored.reasoningEffort).toBe('max')
    expect((await put(owner, { ...next, reasoningEffort: null })).status).toBe(200)
    expect(stored).toEqual(next)
    expect(calls).not.toContain('session/selectModel')
    const sessionUrl = `${service.url}/api/mais-bot/chat/session-model`
    expect((await put('', next, undefined, sessionUrl)).status).toBe(401)
    expect((await put(other, next, undefined, sessionUrl)).status).toBe(404)
    expect((await put(owner, next, 'https://other.invalid', sessionUrl)).status).toBe(403)
    expect((await put(owner, { ...next, sessionId: 'unbound-session' }, undefined, sessionUrl)).status).toBe(400)
    expect((await put(owner, { ...next, model: 'unknown' }, undefined, sessionUrl)).status).toBe(400)
    expect((await put(owner, { ...next, reasoningEffort: 'medium' }, undefined, sessionUrl)).status).toBe(400)
    expect(calls).not.toContain('session/selectModel')
    expect((await put(owner, { ...next, reasoningEffort: 'max' })).status).toBe(200)
    const beforeSwitch = calls.length
    const switched = await put(owner, next, undefined, sessionUrl)
    expect(switched.status, JSON.stringify(calls)).toBe(200)
    const chosen = { ...next, reasoningEffort: 'max' }
    expect(lastSessionSelection).toEqual({ ...chosen, sessionId: boundId })
    expect(await switched.json()).toMatchObject({ default: chosen, current: chosen })
    expect(calls.slice(beforeSwitch)).not.toContain('settings/replace')
    deferNativeDefault = true
    const cleared = await put(owner, { ...next, reasoningEffort: null }, undefined, sessionUrl)
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toMatchObject({ default: chosen, current: next })
    expect(lastSessionSelection).toEqual({ ...next, sessionId: boundId })
    persist = false
    expect((await put(owner, current, undefined, sessionUrl)).status).toBe(503)
    expect(calls).not.toContain('session/create')
    expect(calls).not.toContain('session/fork')
  } finally {
    await service?.close()
    await new Promise<void>(resolve => native.close(() => resolve()))
    await rm(tmp, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
})

describe('native chat image variants and session pinning', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })
  it('extracts DSH image URL variants, source base64 and image file blocks, pinning sessionId in media URLs', () => {
    const message = projectNativeMessage({
      event: {
        seq: 10,
        time: 5000,
        type: 'user/message',
        data: {
          source: { kind: 'user', rpcId: 'r-img' },
          content: [
            { type: 'text', text: '新增设置' },
            { type: 'image', url: 'dsh-resource://file/session/sess-embedded/pics/a.png' },
            { type: 'image', url: '/api/file?path=%2Ftmp%2Fb.webp' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
            { type: 'file', name: 'c.jpg', mediaType: 'image/jpeg', path: '/tmp/c.jpg' },
            { type: 'image', attachment: { attachmentId: 'sha256:x', mediaType: 'image/svg+xml', bytes: 10, width: 5, height: 5 } },
            { type: 'file', name: 'doc.pdf', mediaType: 'application/pdf' },
          ],
        },
      },
    }, 'sess-msg')

    expect(message?.role).toBe('user')
    const atts = message?.attachments ?? []
    expect(atts.map(a => a.kind)).toEqual(['image', 'image', 'image', 'image', 'image', 'file'])
    expect(atts[0]?.previewUrl).toBe('/api/mais-bot/chat/media?path=pics%2Fa.png&sessionId=sess-embedded')
    expect(atts[1]?.previewUrl).toBe('/api/mais-bot/chat/media?path=%2Ftmp%2Fb.webp&sessionId=sess-msg')
    expect(atts[2]?.previewUrl).toBe('data:image/png;base64,QUJD')
    expect(atts[3]?.previewUrl).toBe('/api/mais-bot/chat/media?path=%2Ftmp%2Fc.jpg&sessionId=sess-msg')
    expect(atts[4]?.previewUrl).toBeUndefined()

    const refMsg = projectNativeMessage({
      event: {
        seq: 11,
        time: 5001,
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: { attachmentId: 'sha256:y', mediaType: 'image/png', bytes: 8, width: 4, height: 4 } }],
        },
      },
    }, 'sess-msg')
    expect(refMsg?.attachments?.[0]?.previewUrl).toContain('&sessionId=sess-msg')
  })

  it('uses query sessionId for session/attachment and relative path stat in /api/mais-bot/chat/media', async () => {
    const seen: Array<{ method: string; args: Record<string, unknown> }> = []
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/' && url.searchParams.has('token')) {
        res.writeHead(200, { 'set-cookie': 'dsh_auth=tok; Path=/' })
        res.end('ok')
        return
      }
      if (url.pathname === '/api/file') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(png)
        return
      }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { rpcId: string; method: string; payload?: { args?: Record<string, unknown> } }
      seen.push({ method: body.method, args: body.payload?.args ?? {} })
      if (body.method === 'session/attachment') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { data: png.toString('base64') } } }))
        return
      }
      if (body.method === 'workspaceFiles/stat') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { absolutePath: '/tmp/pic.png', version: '1' } } }))
        return
      }
      res.writeHead(404).end('{}')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const addr = server.address() as { port: number }

    const app = Fastify()
    registerNativeChatRoutes(app, () => 'sisu', () => ({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: 'secret-token',
      sessionId: 'sess-main',
    }))
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const hubPort = (app.server.address() as { port: number }).port

    const r1 = await fetch(`http://127.0.0.1:${hubPort}/api/mais-bot/chat/media?attachmentId=sha256:1&mediaType=image/png&bytes=8&width=4&height=4&sessionId=sess-msg`)
    expect(r1.status).toBe(200)
    const r2 = await fetch(`http://127.0.0.1:${hubPort}/api/mais-bot/chat/media?path=rel/pic.png&sessionId=sess-other`)
    expect(r2.status).toBe(200)
    const r3 = await fetch(`http://127.0.0.1:${hubPort}/api/mais-bot/chat/media?attachmentId=sha256:1&mediaType=image/png&bytes=8&width=4&height=4`)
    expect(r3.status).toBe(200)

    const attCalls = seen.filter(c => c.method === 'session/attachment').map(c => (c.args.request as { sessionId: string }).sessionId)
    const statCalls = seen.filter(c => c.method === 'workspaceFiles/stat').map(c => c.args.workspaceFileScopeId)
    expect(attCalls).toEqual(['sess-msg', 'sess-main'])
    expect(statCalls).toEqual(['sess-other'])
  })
})
