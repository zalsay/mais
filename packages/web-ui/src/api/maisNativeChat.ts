import type { AskQuestionItem, AskQuestionOption, BotGoalState, ChatAttachmentItem, QueuedMessageItem } from '../types.js'
import { maisNativeWebEndpoint } from './maisNativeWeb.js'

export interface NativeMessage {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly time: number
  readonly requestId?: string
  readonly isSteer?: boolean
  readonly steerPending?: boolean
  readonly attachments?: readonly ChatAttachmentItem[]
}

export interface NativePendingQuestion {
  readonly id: string
  readonly eventId: string
  readonly callId?: string
  readonly state?: 'open' | 'continued'
  readonly questions: readonly AskQuestionItem[]
}

export interface NativePendingApproval {
  readonly id: string
  readonly eventId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
}

export interface NativeQuestionAnswerEntry {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

export interface NativeChatPage {
  readonly sessionId?: string
  readonly messages: readonly NativeMessage[]
  readonly running: boolean
  readonly hasMore: boolean
  readonly earliestSeq?: number
  readonly pendingQuestion?: NativePendingQuestion
  readonly pendingApproval?: NativePendingApproval
  readonly queue?: readonly QueuedMessageItem[]
  readonly goal?: BotGoalState | null
}

export type NativeChatEvent =
  | ({ readonly type: 'snapshot' } & NativeChatPage)
  | { readonly type: 'message'; readonly message: NativeMessage }
  | { readonly type: 'state'; readonly running: boolean; readonly error?: string }
  | { readonly type: 'transient'; readonly message: NativeMessage | null }
  | { readonly type: 'question/requested'; readonly question: NativePendingQuestion }
  | { readonly type: 'question/resolved'; readonly eventId: string }
  | { readonly type: 'approval/requested'; readonly approval: NativePendingApproval }
  | { readonly type: 'approval/resolved'; readonly eventId: string }
  | { readonly type: 'queue'; readonly queue: readonly QueuedMessageItem[] }
  | { readonly type: 'goal'; readonly goal: BotGoalState | null }
  | { readonly type: 'heartbeat' }

export class NativeChatError extends Error {
  constructor(readonly status: number) {
    super(`主 Bot 请求返回 HTTP ${status}`)
  }
}

export function maisNativeChatEndpoint(baseUrl: string): string | undefined {
  const entry = maisNativeWebEndpoint(baseUrl)
  return entry && new URL('./chat', entry).href
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseNativeAttachments(value: unknown): ChatAttachmentItem[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const items: ChatAttachmentItem[] = []
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const kind = raw.kind === 'image' || raw.kind === 'file' ? raw.kind : undefined
    const name = typeof raw.name === 'string' && raw.name ? raw.name : undefined
    if (!kind || !name) continue
    items.push({
      kind,
      name,
      ...(typeof raw.mimeType === 'string' && raw.mimeType ? { mimeType: raw.mimeType } : {}),
      ...(typeof raw.size === 'number' && Number.isFinite(raw.size) ? { size: raw.size } : {}),
      ...(typeof raw.previewUrl === 'string' && raw.previewUrl ? { previewUrl: raw.previewUrl } : {}),
    })
  }
  return items.length > 0 ? items : undefined
}

export function parseNativeMessage(value: unknown): NativeMessage | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || !isSeq(value.seq)
    || (value.role !== 'user' && value.role !== 'assistant') || typeof value.text !== 'string'
    || typeof value.time !== 'number' || !Number.isFinite(value.time)
    || (value.requestId !== undefined && typeof value.requestId !== 'string')) return
  const { id, seq, role, text, time, requestId } = value
  const attachments = parseNativeAttachments(value.attachments)
  return {
    id,
    seq,
    role,
    text,
    time,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(attachments ? { attachments } : {}),
  }
}

export function parseNativePendingQuestion(value: unknown): NativePendingQuestion | undefined {
  if (!isRecord(value) || typeof value.eventId !== 'string' || !value.eventId || !Array.isArray(value.questions)) return
  const questions: AskQuestionItem[] = []
  for (const raw of value.questions) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.question !== 'string') continue
    const options: AskQuestionOption[] | undefined = Array.isArray(raw.options)
      ? raw.options.flatMap(opt => {
          if (!isRecord(opt) || typeof opt.label !== 'string') return []
          return [{
            label: opt.label,
            ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
          }]
        })
      : undefined
    const intent = isRecord(raw.intent) && raw.intent.kind === 'plan-review' && typeof raw.intent.approve === 'string'
      ? { kind: 'plan-review' as const, approve: raw.intent.approve }
      : undefined
    questions.push({
      id: raw.id,
      question: raw.question,
      ...(typeof raw.header === 'string' ? { header: raw.header } : {}),
      ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
      ...(options && options.length > 0 ? { options } : {}),
      ...(raw.multiSelect === true ? { multiSelect: true } : {}),
      ...(intent ? { intent } : {}),
    })
  }
  if (questions.length === 0) return
  const id = typeof value.id === 'string' && value.id ? value.id : value.eventId
  const callId = typeof value.callId === 'string' && value.callId ? value.callId : undefined
  const state = value.state === 'continued' ? 'continued' : value.state === 'open' ? 'open' : undefined
  return {
    id,
    eventId: value.eventId,
    ...(callId ? { callId } : {}),
    ...(state ? { state } : {}),
    questions,
  }
}

export function parseNativePendingApproval(value: unknown): NativePendingApproval | undefined {
  if (!isRecord(value) || typeof value.eventId !== 'string' || !value.eventId
    || typeof value.toolName !== 'string' || !value.toolName) return
  const id = typeof value.id === 'string' && value.id ? value.id : value.eventId
  return {
    id,
    eventId: value.eventId,
    toolName: value.toolName,
    ...(typeof value.callId === 'string' ? { callId: value.callId } : {}),
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  }
}

export function parseNativeQueue(value: unknown): QueuedMessageItem[] {
  if (!Array.isArray(value)) return []
  const items: QueuedMessageItem[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.text !== 'string') continue
    const placement = raw.placement
    if (placement !== 'queued' && placement !== 'steering' && placement !== 'context') continue
    items.push({
      id: raw.id,
      placement,
      text: raw.text,
      ...(typeof raw.rpcId === 'string' && raw.rpcId ? { rpcId: raw.rpcId } : {}),
    })
  }
  return items
}

export function parseNativeGoal(value: unknown): BotGoalState | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const snapshot = isRecord(value.goal) ? value.goal : value
  if (typeof snapshot.id !== 'string' || !snapshot.id || !isSeq(snapshot.revision) || snapshot.revision < 1
    || typeof snapshot.objective !== 'string' || !snapshot.objective) return undefined
  const phase = snapshot.phase
  if (phase !== 'active' && phase !== 'paused' && phase !== 'blocked' && phase !== 'complete') return undefined
  const blocked = isRecord(snapshot.blockedReason) && typeof snapshot.blockedReason.code === 'string' && typeof snapshot.blockedReason.message === 'string'
    ? { code: snapshot.blockedReason.code, message: snapshot.blockedReason.message }
    : undefined
  const activation = snapshot.activation === 'armed' || snapshot.activation === 'disarmed' ? snapshot.activation : undefined
  const roundsStarted = isSeq(value.roundsStarted) ? value.roundsStarted : (isSeq(snapshot.roundsStarted) ? snapshot.roundsStarted : undefined)
  const maxGoalRounds = isSeq(snapshot.maxGoalRounds) ? snapshot.maxGoalRounds : undefined
  return {
    id: snapshot.id,
    revision: snapshot.revision,
    objective: snapshot.objective,
    phase,
    ...(activation ? { activation } : {}),
    ...(blocked ? { blockedReason: blocked } : {}),
    ...(roundsStarted !== undefined ? { roundsStarted } : {}),
    ...(maxGoalRounds !== undefined ? { maxGoalRounds } : {}),
  }
}

export function parseNativeChatPage(value: unknown): NativeChatPage {
  if (!isRecord(value) || !Array.isArray(value.messages) || typeof value.running !== 'boolean'
    || typeof value.hasMore !== 'boolean' || (value.earliestSeq !== undefined && !isSeq(value.earliestSeq))) {
    throw new Error('无效的主 Bot 历史响应。')
  }
  const pendingQuestion = parseNativePendingQuestion(value.pendingQuestion)
  const pendingApproval = parseNativePendingApproval(value.pendingApproval)
  const queue = parseNativeQueue(value.queue)
  const goal = parseNativeGoal(value.goal)
  return {
    ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
    messages: value.messages.flatMap(x => { const message = parseNativeMessage(x); return message ? [message] : [] }),
    running: value.running,
    hasMore: value.hasMore,
    earliestSeq: value.earliestSeq,
    ...(pendingQuestion ? { pendingQuestion } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    ...(queue.length > 0 ? { queue } : {}),
    ...(goal !== undefined ? { goal } : {}),
  }
}

export function parseNativeChatEvent(value: unknown): NativeChatEvent | undefined {
  if (!isRecord(value)) return
  switch (value.type) {
    case 'snapshot': return { type: 'snapshot', ...parseNativeChatPage(value) }
    case 'message': {
      const message = parseNativeMessage(value.message)
      return message && { type: 'message', message }
    }
    case 'transient': {
      if (value.message === null) return { type: 'transient', message: null }
      const message = parseNativeMessage(value.message)
      return message?.role === 'assistant' ? { type: 'transient', message } : undefined
    }
    case 'state': return typeof value.running === 'boolean' ? { type: 'state', running: value.running,
      ...(typeof value.error === 'string' ? { error: value.error } : {}) } : undefined
    case 'question/requested': {
      const question = parseNativePendingQuestion(value.question)
      return question ? { type: 'question/requested', question } : undefined
    }
    case 'question/resolved': return typeof value.eventId === 'string' && value.eventId
      ? { type: 'question/resolved', eventId: value.eventId }
      : undefined
    case 'approval/requested': {
      const approval = parseNativePendingApproval(value.approval)
      return approval ? { type: 'approval/requested', approval } : undefined
    }
    case 'approval/resolved': return typeof value.eventId === 'string' && value.eventId
      ? { type: 'approval/resolved', eventId: value.eventId }
      : undefined
    case 'queue': return { type: 'queue', queue: parseNativeQueue(value.queue) }
    case 'goal': {
      const goal = parseNativeGoal(value.goal)
      return goal !== undefined ? { type: 'goal', goal } : undefined
    }
    case 'heartbeat': return { type: 'heartbeat' }
  }
}

export function mergeNativeMessages(current: readonly NativeMessage[], incoming: readonly NativeMessage[]): NativeMessage[] {
  const indexed = new Map(current.map(message => [message.seq, message]))
  for (const message of incoming) indexed.set(message.seq, message)
  return [...indexed.values()].sort((a, b) => a.seq - b.seq)
}

const BROWSER_REQUEST = {
  credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
} as const

export async function fetchNativeChat(endpoint: string, signal: AbortSignal, beforeSeq?: number): Promise<NativeChatPage> {
  const url = new URL(endpoint)
  if (beforeSeq !== undefined) url.searchParams.set('beforeSeq', String(beforeSeq))
  const response = await fetch(url, { ...BROWSER_REQUEST, signal, headers: { accept: 'application/json' } })
  if (!response.ok) throw new NativeChatError(response.status)
  return parseNativeChatPage(await response.json())
}

export async function readNativeChatEvents(endpoint: string, signal: AbortSignal, onEvent: (event: NativeChatEvent) => void): Promise<void> {
  const response = await fetch(`${endpoint}/events`, {
    ...BROWSER_REQUEST, signal, headers: { accept: 'application/x-ndjson' },
  })
  if (!response.ok) throw new NativeChatError(response.status)
  if (!response.body || !response.headers.get('content-type')?.includes('application/x-ndjson')) {
    throw new Error('无效的主 Bot 事件流。')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const parseLine = (line: string) => {
    if (!line.trim()) return
    if (line.length > 8_000_000) throw new Error('主 Bot 事件过大。')
    const event = parseNativeChatEvent(JSON.parse(line))
    if (event) onEvent(event)
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        if (!signal.aborted) parseLine(buffer + decoder.decode())
        return
      }
      buffer += decoder.decode(value, { stream: true })
      let offset = 0
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n', offset)) {
        if (signal.aborted) return
        parseLine(buffer.slice(offset, end))
        offset = end + 1
      }
      buffer = buffer.slice(offset)
      if (buffer.length > 8_000_000) throw new Error('主 Bot 事件过大。')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function postNativeChat(
  endpoint: string,
  action: 'prompt' | 'cancel' | 'respond' | 'queue' | 'goal',
  body: object,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(`${endpoint}/${action}`, {
    ...BROWSER_REQUEST,
    signal,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.status !== 200 && response.status !== 202) throw new NativeChatError(response.status)
  const result: unknown = await response.json()
  if (!isRecord(result) || result.accepted !== true) throw new Error('主 Bot 未返回明确的受理结果。')
  return result
}

export interface NativeModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface NativeDefaultModelOption extends NativeModelSelection {
  readonly label: string
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string }[]
    readonly defaultEffort?: string
  }
}

export type NativeDefaultModelUpdate = Omit<NativeModelSelection, 'reasoningEffort'> & { readonly reasoningEffort?: string | null }

export interface NativeDefaultModelDetails {
  readonly default: NativeModelSelection | null
  readonly current?: NativeModelSelection | null
  readonly models: readonly NativeDefaultModelOption[]
}

export type NativeModelTarget = 'default-model' | 'session-model'

export async function requestNativeModel(
  endpoint: string, signal: AbortSignal, update?: { target: NativeModelTarget; selection: NativeDefaultModelUpdate },
): Promise<NativeDefaultModelDetails> {
  const response = await fetch(`${endpoint}/${update?.target ?? 'default-model'}`, {
    ...BROWSER_REQUEST, signal,
    headers: { accept: 'application/json', ...(update ? { 'content-type': 'application/json' } : {}) },
    ...(update ? { method: 'PUT', body: JSON.stringify(update.selection) } : {}),
  })
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    const message = isRecord(body) && typeof body.message === 'string' ? body.message : undefined
    throw new Error(message || (response.status === 401 ? '登录已失效，请重新登录。' : '暂时无法读取或更新主 Bot 的模型。'))
  }
  return response.json() as Promise<NativeDefaultModelDetails>
}
