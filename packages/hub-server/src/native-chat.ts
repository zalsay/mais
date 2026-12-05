import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import WebSocket from 'ws'
import { z } from 'zod'
import { DshNativeClient } from './dsh-native-client.js'

type Runtime = { baseUrl: string; token: string; sessionId: string }
type Dict = Record<string, unknown>
export type NativeChatMessage = { id: string; seq: number; role: 'user' | 'assistant'; text: string; time: number; requestId?: string }
type NativeChatPage = { messages: NativeChatMessage[]; running: boolean; hasMore: boolean; earliestSeq?: number }
type Frame = ({ type: 'snapshot' } & NativeChatPage) | { type: 'message'; message: NativeChatMessage }
  | { type: 'transient'; message: NativeChatMessage | null } | { type: 'state'; running: boolean; error?: string } | { type: 'heartbeat' }

const maxMessages = 50
const maxText = 48_000
const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
const object = (value: unknown): Dict | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Dict : undefined
const seqOf = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
const blocks = (value: unknown): string => Array.isArray(value) ? value.map(item => {
  const block = object(item)
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
}).join('').slice(0, maxText) : ''
const sessionAddress = (sessionId: string) => ({ kind: 'session', sessionId })

/** Do not publish raw DSH records (which include prompts, tools, and model context). */
export function projectNativeMessage(record: unknown): NativeChatMessage | undefined {
  const event = object(object(record)?.event)
  const seq = seqOf(event?.seq)
  const time = seqOf(event?.time)
  const data = object(event?.data)
  if (seq === undefined || time === undefined || !data) return
  if (event?.type === 'user/message') {
    const source = object(data.source)
    if (source?.kind !== 'user') return
    const text = blocks(data.content)
    if (!text) return
    const id = requestId.safeParse(source.rpcId)
    return { id: `native-${seq}`, seq, time, role: 'user', text, ...(id.success ? { requestId: id.data } : {}) }
  }
  if (event?.type === 'assistant/message') {
    const message = object(data.message)
    if (object(message?.source)?.kind !== 'model') return
    const text = blocks(message?.content)
    if (text) return { id: `native-${seq}`, seq, time, role: 'assistant', text }
  }
}

function shapePage(raw: Dict, running: boolean): NativeChatPage {
  if (!Array.isArray(raw.records)) throw new Error('DSH omitted chat records')
  const records = raw.records as unknown[]
  const messages = records.flatMap(record => { const message = projectNativeMessage(record); return message ? [message] : [] })
  const earliestSeq = records.map(record => seqOf(object(object(record)?.event)?.seq)).find(seq => seq !== undefined)
  return { messages, running, hasMore: raw.hasMore === true, ...(earliestSeq !== undefined ? { earliestSeq } : {}) }
}

function textDelta(value: unknown): string {
  const chunk = object(value)
  if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') return chunk.text
  // Opening baselines may compact adjacent deltas. Do not project reasoning chunks.
  if (chunk?.type === 'text-chunks' && Array.isArray(chunk.texts)) {
    return chunk.texts.filter((part): part is string => typeof part === 'string').join('')
  }
  return ''
}

function requestAllowed(request: FastifyRequest): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (!origin) return true
  try { return new URL(origin).host === request.headers.host } catch { return false }
}

export function registerNativeChatRoutes(app: FastifyInstance, ownerOf: (request: FastifyRequest) => string | undefined,
  runtimeFor: (owner: string) => Runtime | undefined): void {
  const active = new Map<string, number>()
  const streams = new Set<() => void>()
  app.addHook('preClose', async () => { for (const close of streams) close() })

  function bound(request: FastifyRequest, reply: FastifyReply) {
    void reply.header('cache-control', 'no-store')
    const owner = ownerOf(request)
    if (!owner) { void reply.code(401).send({ error: 'unauthorized' }); return }
    if (!requestAllowed(request)) { void reply.code(403).send({ error: 'invalid_origin' }); return }
    try {
      const runtime = runtimeFor(owner)
      if (!runtime) { void reply.code(404).send({ error: 'native_chat_unassigned' }); return }
      return { owner, runtime, client: new DshNativeClient({ baseUrl: runtime.baseUrl, token: runtime.token, maxBodyBytes: 12_000_000 }) }
    } catch { void unavailable(reply); return }
  }
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: 'native_chat_unavailable', message: '暂时无法连接主 Bot。' })

  app.get('/api/mais-bot/chat', async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const query = z.strictObject({ beforeSeq: z.coerce.number().int().nonnegative().optional() }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_history_request' })
    const { sessionId } = target.runtime
    try {
      const signal = AbortSignal.timeout(12_000)
      const [page, state] = await Promise.all([
        target.client.call<Dict>('session/page', { address: sessionAddress(sessionId), maxMessages,
          ...(query.data.beforeSeq !== undefined ? { beforeSeq: query.data.beforeSeq } : {}) }, signal),
        target.client.call<Dict>('session/state', { sessionId }, signal),
      ])
      return shapePage(page, state.running === true)
    } catch { return unavailable(reply) }
    finally { target.client.close() }
  })

  app.post('/api/mais-bot/chat/prompt', { bodyLimit: 100_000 }, async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const parsed = z.strictObject({ requestId, text: z.string().trim().min(1).max(16000) }).safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_prompt', message: '请输入 1–16000 字符的消息。' })
    try {
      const ack = await target.client.call<Dict>('session/prompt', {
        sessionId: target.runtime.sessionId, requestId: parsed.data.requestId, mode: 'queue', content: [{ type: 'text', text: parsed.data.text }],
      }, AbortSignal.timeout(12_000))
      if (ack.accepted !== true) return unavailable(reply)
      return reply.code(202).send({ accepted: true })
    } catch { return reply.code(503).send({ error: 'native_prompt_unconfirmed', message: '未能确认是否发送成功。请先查看会话，不要重复发送。' }) }
    finally { target.client.close() }
  })

  app.post('/api/mais-bot/chat/cancel', { bodyLimit: 1024 }, async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    if (!z.strictObject({}).safeParse(request.body ?? {}).success) return reply.code(400).send({ error: 'invalid_cancel' })
    try {
      const ack = await target.client.call<Dict>('session/cancel', { sessionId: target.runtime.sessionId }, AbortSignal.timeout(12_000))
      if (ack.accepted !== true) return unavailable(reply)
      return reply.code(202).send({ accepted: true })
    } catch { return unavailable(reply) }
    finally { target.client.close() }
  })

  app.get('/api/mais-bot/chat/events', async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const { owner, runtime, client } = target
    const existing = active.get(owner) ?? 0
    if (existing >= 6) return reply.code(429).send({ error: 'native_chat_stream_limit' })
    active.set(owner, existing + 1)
    const { sessionId } = runtime
    const stream = new PassThrough()
    let socket: WebSocket | undefined
    let ended = false
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let initialTimeout: ReturnType<typeof setTimeout> | undefined
    let lastSeq = 0
    let running = false
    let sawSnapshot = false
    let partial: { attemptId: string; seq: number; time: number; text: string } | undefined
    const finish = () => {
      if (ended) return
      ended = true
      clearInterval(heartbeat)
      clearTimeout(initialTimeout)
      streams.delete(finish)
      const remaining = (active.get(owner) ?? 1) - 1
      if (remaining > 0) active.set(owner, remaining); else active.delete(owner)
      socket?.terminate()
      client.close()
      reply.raw.off('close', finish)
      stream.end()
    }
    const emit = (frame: Frame) => {
      if (ended) return
      if (stream.writableLength > 1_000_000 || ownerOf(request) !== owner) return finish()
      stream.write(`${JSON.stringify(frame)}\n`)
    }
    const emitPartial = () => {
      if (!partial?.text) return emit({ type: 'transient', message: null })
      emit({ type: 'transient', message: { id: `native-live-${partial.attemptId}`, seq: partial.seq, time: partial.time, role: 'assistant', text: partial.text } })
    }
    streams.add(finish)
    reply.raw.once('close', finish)
    stream.once('error', finish)
    const wsId = randomUUID()
    try {
      const signal = AbortSignal.timeout(8_000)
      const state = await client.call<Dict>('session/state', { sessionId }, signal)
      const cookie = await client.proxyCookie(signal)
      if (ended) return reply
      running = state.running === true
      socket = new WebSocket(`${runtime.baseUrl.replace(/^http/, 'ws')}/api/remote.mux`, {
        headers: cookie ? { cookie } : {}, maxPayload: 16_000_000, handshakeTimeout: 8_000,
      })
      initialTimeout = setTimeout(finish, 12_000).unref()
      socket.once('open', () => {
        if (ended || socket?.readyState !== WebSocket.OPEN) return
        socket.send(JSON.stringify({ type: 'open', streamId: wsId, endpoint: 'session/follow', payload: { args: {
          request: { address: sessionAddress(sessionId), maxMessages, assistantStream: true },
        } } }), error => { if (error) finish() })
      })
      socket.on('message', (data) => {
        try {
          const carrier = object(JSON.parse(data.toString()))
          if (carrier?.streamId !== wsId) return
          if (carrier.type === 'end' || carrier.type === 'error') return finish()
          if (carrier.type !== 'item') return
          const value = object(carrier.value)
          if (value?.type === 'snapshot') {
            sawSnapshot = true
            clearTimeout(initialTimeout)
            lastSeq = seqOf(value.cursor) ?? 0
            let boundary: boolean | undefined
            for (const row of Array.isArray(value.records) ? value.records : []) {
              const type = object(object(row)?.event)?.type
              if (type === 'turn/start' || type === 'turn/end') boundary = type === 'turn/start'
            }
            const attempt = object(object(value.assistantStream)?.activeAttempt)
            running = Boolean(attempt) || (boundary ?? running)
            emit({ type: 'snapshot', ...shapePage(value, running) })
            if (typeof attempt?.attemptId === 'string' && Array.isArray(attempt.stream)) {
              partial = { attemptId: attempt.attemptId, seq: (seqOf(attempt.startedAfterSeq) ?? lastSeq) + 1, time: Date.now(),
                text: attempt.stream.map(item => textDelta(object(item)?.chunk ?? item)).join('').slice(0, maxText) }
              if (partial.text) emitPartial()
            }
          } else if (!sawSnapshot) return
          else if (value?.type === 'assistant-stream') {
            const frame = object(value.frame)
            if (frame?.type === 'start' && typeof frame.attemptId === 'string') {
              partial = { attemptId: frame.attemptId, seq: (seqOf(frame.startedAfterSeq) ?? lastSeq) + 1, time: Date.now(), text: '' }
            } else if (partial && frame?.attemptId === partial.attemptId) {
              if (frame.type === 'chunk') {
                const text = textDelta(frame.chunk)
                if (text) { partial.text = (partial.text + text).slice(0, maxText); emitPartial() }
              } else if (frame.type === 'end') { partial = undefined; emitPartial() }
            }
          } else {
            const event = object(value?.event)
            const seq = seqOf(event?.seq)
            if (seq === undefined || seq <= lastSeq) return
            lastSeq = seq
            if (event?.type === 'turn/start' || event?.type === 'turn/end') {
              running = event.type === 'turn/start'
              const failed = !running && object(object(event.data)?.reason)?.kind === 'error'
              emit({ type: 'state', running, ...(failed ? { error: '主 Bot 本轮执行失败，请重试或检查模型配置。' } : {}) })
              if (!running && partial) { partial = undefined; emitPartial() }
            }
            const message = projectNativeMessage(value)
            if (message) emit({ type: 'message', message })
          }
        } catch { finish() }
      })
      socket.on('error', finish)
      socket.on('close', finish)
      heartbeat = setInterval(() => emit({ type: 'heartbeat' }), 15_000).unref()
      return reply.header('x-accel-buffering', 'no').type('application/x-ndjson; charset=utf-8').send(stream)
    } catch {
      finish()
      return unavailable(reply)
    }
  })
}
