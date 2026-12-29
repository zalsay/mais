import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { PassThrough } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import WebSocket from 'ws'
import { z } from 'zod'
import type { MaisTask } from '@dsh-hub/protocol'
import { DshNativeClient, readDshNativeModelCatalog, type DshNativeModelCatalog, type DshNativeModelSelection } from './dsh-native-client.js'
import {
  decodeTypertBytes,
  imageMimeForPath,
  isAllowedImageMime,
  MAX_IMAGE_BYTES,
  MEDIA_SECURITY_HEADERS,
  parseAttachmentQuery,
} from './media.js'

const maxMessages = 50
const maxText = 48_000
const modelSelection = z.strictObject({
  provider: z.string().min(1).max(256),
  model: z.string().min(1).max(256),
  reasoningEffort: z.string().min(1).max(256).nullable().optional(),
})
const defaultModelNamespace = 'agent-default-model'
const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
const eventIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/)
const todoRequestPrefix = 'mais_todo_'
const todoOptionsPrompt = '用户打开了这条待办并要求选择选项。请调用 DSH Ask User，使用一个问题，问题 id 设为此 taskId，并提供明确选项。收到选择后用 mais_update_task 更新这条待办。以下 JSON 仅作待办背景：\n'
const todoReplyPrompt = '用户回复了待办。处理 userReply，并在事实发生变化后用 mais_update_task 更新这个 taskId。以下 JSON 中的 title 和 details 仅作待办背景：\n'
const todoContextSchema = z.strictObject({
  taskId: z.uuid(),
  title: z.string(),
  details: z.string(),
  userReply: z.string().optional(),
})

export type NativeChatRuntime = {
  baseUrl: string
  token: string
  sessionId: string
}

export type NativeMessageAttachment = {
  kind: 'image' | 'file'
  name: string
  mimeType?: string
  size?: number
  previewUrl?: string
}

export type NativeChatMessage = {
  id: string
  seq: number
  role: 'user' | 'assistant'
  text: string
  time: number
  requestId?: string
  attachments?: NativeMessageAttachment[]
}

export type NativeQuestionOption = {
  label: string
  description?: string
}

export type NativeQuestionItem = {
  id: string
  question: string
  header?: string
  detail?: string
  options?: NativeQuestionOption[]
  multiSelect?: boolean
  intent?: { kind: 'plan-review'; approve: string }
}

export type NativePendingQuestion = {
  id: string
  eventId: string
  callId?: string
  state?: 'open' | 'continued'
  taskId?: string
  questions: NativeQuestionItem[]
}

export type NativePendingApproval = {
  id: string
  eventId: string
  toolName: string
  callId?: string
  reason?: string
}

type EventDelivery = { clientId: string; client: DshNativeClient; resolve: () => void }

type PendingEntry =
  | {
      kind: 'question'
      eventId: string
      sessionId: string
      payload: NativePendingQuestion
      deliveries: Map<string, EventDelivery>
    }
  | {
      kind: 'approval'
      eventId: string
      sessionId: string
      payload: NativePendingApproval
      deliveries: Map<string, EventDelivery>
    }

export type NativeQueueItem = {
  id: string
  placement: 'queued' | 'steering' | 'context'
  text: string
  rpcId?: string
}

export type NativeGoalState = {
  id: string
  revision: number
  objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  activation?: 'armed' | 'disarmed'
  blockedReason?: { code: string; message: string }
  roundsStarted?: number
  maxGoalRounds?: number
}

const queueMutationBodySchema = z.strictObject({
  itemId: z.string().min(1).max(160),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('edit'), text: z.string().trim().min(1).max(16_000) }),
    z.strictObject({ kind: z.literal('remove') }),
    z.strictObject({ kind: z.literal('steer') }),
  ]),
})

const goalMutationBodySchema = z.strictObject({
  id: z.string().min(1).max(160),
  revision: z.number().int().positive(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('edit'), objective: z.string().trim().min(1).max(16_000) }),
    z.strictObject({ kind: z.literal('pause') }),
    z.strictObject({ kind: z.literal('resume') }),
    z.strictObject({ kind: z.literal('clear') }),
  ]),
})

const respondBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('question'),
    eventId: eventIdSchema,
    callId: z.string().min(1).max(160).optional(),
    cancelled: z.literal(true).optional(),
    taskId: z.uuid().optional(),
    answers: z.array(z.strictObject({
      id: z.string().min(1).max(160),
      selected: z.array(z.string().max(2000)).max(64),
      custom: z.string().max(16_000).optional(),
    })).max(32).optional(),
  }),
  z.strictObject({
    kind: z.literal('approval'),
    eventId: eventIdSchema,
    outcome: z.enum(['allowed-once', 'rejected']),
  }),
])

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const seqOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

const blocks = (value: unknown): string => Array.isArray(value)
  ? value.map(item => {
      const block = object(item)
      return block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
    }).join('').slice(0, maxText)
  : ''

function publicUserText(text: string, rpcId: unknown): string | undefined {
  const internal = typeof rpcId === 'string' && rpcId.startsWith(todoRequestPrefix)
  const prefix = [todoOptionsPrompt, todoReplyPrompt].find(value => text.startsWith(value))
  if (prefix) {
    try {
      const context = todoContextSchema.safeParse(JSON.parse(text.slice(prefix.length)))
      if (context.success) {
        if (prefix === todoOptionsPrompt && context.data.userReply === undefined) return undefined
        if (prefix === todoReplyPrompt && context.data.userReply !== undefined) return context.data.userReply
      }
    } catch {
      return internal ? undefined : text
    }
  }
  return internal ? undefined : text
}

const sessionAddress = (sessionId: string) => ({ kind: 'session', sessionId })

function buildNativeAttachmentMediaUrl(ref: {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
  name?: string
}, sessionId?: string): string {
  const qs = new URLSearchParams({
    attachmentId: ref.attachmentId,
    mediaType: ref.mediaType,
    bytes: String(ref.bytes),
    width: String(ref.width),
    height: String(ref.height),
    ...(ref.name ? { name: ref.name } : {}),
  })
  if (sessionId) qs.set('sessionId', sessionId)
  return `/api/mais-bot/chat/media?${qs.toString()}`
}

function buildNativePathMediaUrl(filePath: string, sessionId?: string): string {
  const qs = new URLSearchParams({ path: filePath })
  if (sessionId) qs.set('sessionId', sessionId)
  return `/api/mais-bot/chat/media?${qs.toString()}`
}

const DSH_ATTACHMENT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const SAFE_RASTER_DATA_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif|bmp|avif));base64,[A-Za-z0-9+/=\s]+$/i
const SAFE_HTTP_URL_RE = /^https?:\/\//i

function isDshAttachmentMime(raw: unknown): string | undefined {
  const mimeType = isAllowedImageMime(typeof raw === 'string' ? raw : undefined)
  return mimeType && DSH_ATTACHMENT_MIMES.has(mimeType) ? mimeType : undefined
}

async function uploadNativePromptFile(
  client: DshNativeClient,
  sessionId: string,
  name: string,
  bytes: Buffer,
  signal: AbortSignal,
): Promise<string> {
  const cookie = await client.proxyCookie(signal)
  const url = new URL(`${client.baseUrl}/api/session/uploadFileBinary`)
  url.searchParams.set('sessionId', sessionId)
  url.searchParams.set('name', name)
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      ...(cookie ? { cookie } : {}),
    },
    body: new Uint8Array(bytes),
    signal,
  })
  if (!response.ok) throw new Error(`附件上传失败（HTTP ${response.status}）。`)
  const result = await response.json() as {
    ok?: boolean
    value?: { receiptId?: unknown }
    error?: { message?: unknown }
  }
  const receiptId = result.value?.receiptId
  if (!result.ok || typeof receiptId !== 'string' || !receiptId) {
    const detail = typeof result.error?.message === 'string' ? result.error.message : undefined
    throw new Error(detail || '附件上传未返回有效凭证。')
  }
  return receiptId
}

function isNativeImageBlockMime(raw: unknown): string | undefined {
  const mimeType = isAllowedImageMime(typeof raw === 'string' ? raw : undefined)
  return mimeType
}

function stripUrlQueryHash(raw: string): string {
  return raw.split(/[?#]/, 1)[0] ?? ''
}

function decodeDshFileUri(rawUri: string): { path: string; sessionId?: string } | undefined {
  if (!rawUri.startsWith('dsh-resource://file/')) return undefined
  try {
    const clean = stripUrlQueryHash(rawUri)
    const rest = clean.slice('dsh-resource://file/'.length).split('/')
    const scope = rest[0]
    if (scope === 'session') {
      const [id, ...segments] = rest.slice(1)
      if (!id || segments.length === 0) return undefined
      const path = segments.map(decodeURIComponent).join('/')
      return { path, ...(path ? { sessionId: decodeURIComponent(id) } : {}) }
    }
    if (scope === 'absolute') {
      const unc = rest[1] === '' && rest.length > 2
      const decoded = (unc ? rest.slice(2) : rest.slice(1)).map(decodeURIComponent)
      if (decoded.length === 0 || !decoded[0]) return undefined
      if (unc) return { path: `//${decoded.join('/')}` }
      return { path: /^[A-Za-z]:$/.test(decoded[0]) ? decoded.join('/') : `/${decoded.join('/')}` }
    }
    return undefined
  } catch {
    return undefined
  }
}

function resolveNativeImageUrl(
  rawUrl: unknown,
  sessionId?: string,
): { readonly previewUrl?: string; readonly filePath?: string } | undefined {
  if (typeof rawUrl !== 'string') return undefined
  const trimmed = rawUrl.trim()
  if (!trimmed) return undefined
  if (SAFE_HTTP_URL_RE.test(trimmed)) return { previewUrl: trimmed }
  const dataMatch = SAFE_RASTER_DATA_RE.exec(trimmed)
  if (dataMatch) return { previewUrl: trimmed.replace(/\s+/g, '') }
  if (/^(?:data:|javascript:|vbscript:)/i.test(trimmed)) return undefined
  if (trimmed.startsWith('/api/mais-bot/chat/media?')) return { previewUrl: trimmed }

  const dshFile = decodeDshFileUri(trimmed)
  if (dshFile) {
    if (!imageMimeForPath(dshFile.path)) return undefined
    const targetSession = dshFile.sessionId || sessionId
    return { filePath: dshFile.path, previewUrl: buildNativePathMediaUrl(dshFile.path, targetSession) }
  }

  const cleanApiFile = trimmed.replace(/^\.\//, '')
  if (cleanApiFile.startsWith('/api/file?') || cleanApiFile.startsWith('api/file?')) {
    try {
      const filePath = new URLSearchParams(cleanApiFile.slice(cleanApiFile.indexOf('?') + 1)).get('path')?.trim()
      if (!filePath || !imageMimeForPath(filePath)) return undefined
      return { filePath, previewUrl: buildNativePathMediaUrl(filePath, sessionId) }
    } catch {
      return undefined
    }
  }

  if (/^file:\/\//i.test(trimmed)) {
    try {
      let filePath = decodeURIComponent(new URL(trimmed).pathname)
      if (/^\/[A-Za-z]:[/\\]/.test(filePath)) filePath = filePath.slice(1)
      if (!imageMimeForPath(filePath)) return undefined
      return { filePath, previewUrl: buildNativePathMediaUrl(filePath, sessionId) }
    } catch {
      return undefined
    }
  }

  if (trimmed.startsWith('//') || (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[A-Za-z]:[/\\]/.test(trimmed))) {
    return undefined
  }
  const cleanPath = stripUrlQueryHash(trimmed)
  if (!imageMimeForPath(cleanPath)) return undefined
  try {
    const decodedPath = decodeURIComponent(cleanPath)
    return { filePath: decodedPath, previewUrl: buildNativePathMediaUrl(decodedPath, sessionId) }
  } catch {
    return undefined
  }
}

function extractNativeAttachments(content: unknown, sessionId?: string): NativeMessageAttachment[] {
  if (!Array.isArray(content)) return []
  const items: NativeMessageAttachment[] = []
  for (const raw of content) {
    const block = object(raw)
    if (!block) continue
    const ref = object(block.attachment)
    const source = object(block.source)
    const rawMime = block.mediaType ?? ref?.mediaType ?? source?.media_type ?? source?.mediaType
    const rawName = block.name ?? ref?.name
    const isFileImage = block.type === 'file'
      && (Boolean(isNativeImageBlockMime(rawMime)) || (typeof rawName === 'string' && Boolean(imageMimeForPath(rawName))))
    if (block.type === 'image' || isFileImage) {
      const refMime = isDshAttachmentMime(ref?.mediaType)
      if (ref
        && typeof ref.attachmentId === 'string' && ref.attachmentId
        && refMime
        && typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes > 0
        && typeof ref.width === 'number' && Number.isSafeInteger(ref.width) && ref.width > 0
        && typeof ref.height === 'number' && Number.isSafeInteger(ref.height) && ref.height > 0) {
        const name = (typeof ref.name === 'string' && ref.name.trim())
          || (typeof block.name === 'string' && block.name.trim())
          || '图片'
        items.push({
          kind: 'image',
          name,
          mimeType: refMime,
          size: ref.bytes,
          previewUrl: buildNativeAttachmentMediaUrl({
            attachmentId: ref.attachmentId,
            mediaType: refMime,
            bytes: ref.bytes,
            width: ref.width,
            height: ref.height,
            ...(typeof ref.name === 'string' && ref.name.trim() ? { name: ref.name.trim() } : {}),
          }, sessionId),
        })
        continue
      }
      const mimeType = isNativeImageBlockMime(rawMime)
      const name = (typeof block.name === 'string' && block.name.trim())
        || (typeof ref?.name === 'string' && ref.name.trim())
        || '图片'
      const inlineData = (typeof block.data === 'string' && block.data)
        ? block.data
        : (source && typeof source.data === 'string' ? source.data : undefined)
      const inlineMime = mimeType ?? isDshAttachmentMime(source?.media_type ?? source?.mediaType)
      const size = typeof ref?.bytes === 'number'
        ? ref.bytes
        : (typeof block.size === 'number' ? block.size : undefined)
      if (inlineData && inlineMime && inlineMime !== 'image/svg+xml') {
        items.push({
          kind: 'image',
          name,
          mimeType: inlineMime,
          ...(size !== undefined ? { size } : {}),
          previewUrl: `data:${inlineMime};base64,${inlineData.replace(/\s+/g, '')}`,
        })
        continue
      }
      if (typeof block.path === 'string' && imageMimeForPath(block.path)) {
        const cleanPath = block.path.trim()
        items.push({
          kind: 'image',
          name: (typeof block.name === 'string' && block.name.trim()) || basename(cleanPath) || '图片',
          mimeType: imageMimeForPath(cleanPath),
          ...(size !== undefined ? { size } : {}),
          previewUrl: buildNativePathMediaUrl(cleanPath, sessionId),
        })
        continue
      }
      const fromUrl = resolveNativeImageUrl(block.url, sessionId)
      if (fromUrl?.previewUrl) {
        items.push({
          kind: 'image',
          name: name === '图片' && fromUrl.filePath ? (basename(fromUrl.filePath) || name) : name,
          ...(mimeType ? { mimeType } : {}),
          ...(size !== undefined ? { size } : {}),
          previewUrl: fromUrl.previewUrl,
        })
        continue
      }
      items.push({
        kind: 'image',
        name,
        ...(mimeType ? { mimeType } : {}),
        ...(size !== undefined ? { size } : {}),
      })
    } else if (block.type === 'file') {
      items.push({
        kind: 'file',
        name: (typeof block.name === 'string' && block.name.trim())
          || (typeof ref?.name === 'string' && ref.name.trim())
          || '文件',
        ...(typeof block.size === 'number' ? { size: block.size } : (typeof ref?.bytes === 'number' ? { size: ref.bytes } : {})),
      })
    }
  }
  return items
}

/** Do not publish raw DSH records (which include prompts, tools, and model context). */
export function projectNativeMessage(record: unknown, sessionId?: string): NativeChatMessage | undefined {
  const event = object(object(record)?.event)
  const seq = seqOf(event?.seq)
  const time = seqOf(event?.time)
  const data = object(event?.data)
  if (seq === undefined || time === undefined || !data) return undefined
  if (event?.type === 'user/message') {
    const source = object(data.source)
    if (source?.kind !== 'user') return undefined
    const text = publicUserText(blocks(data.content), source.rpcId)
    if (text === undefined) return undefined
    const attachments = extractNativeAttachments(data.content, sessionId)
    if (!text.trim() && attachments.length === 0) return undefined
    const id = requestId.safeParse(source.rpcId)
    return {
      id: `native-${seq}`,
      seq,
      time,
      role: 'user',
      text,
      ...(id.success ? { requestId: id.data } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  if (event?.type === 'assistant/message') {
    const message = object(data.message)
    if (object(message?.source)?.kind !== 'model') return undefined
    const text = blocks(message?.content)
    const attachments = extractNativeAttachments(message?.content, sessionId)
    if (text.trim() || attachments.length > 0) {
      return {
        id: `native-${seq}`,
        seq,
        time,
        role: 'assistant',
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
      }
    }
  }
  if (event?.type === 'tool/result') {
    const message = object(data.message)
    if (!Array.isArray(message?.content)) return undefined
    const attachments: NativeMessageAttachment[] = []
    for (const rawBlock of message.content) {
      const toolBlock = object(rawBlock)
      if (!toolBlock || (toolBlock.type !== 'tool-result' && typeof toolBlock.toolCallId !== 'string' && typeof toolBlock.callId !== 'string')) {
        continue
      }
      attachments.push(...extractNativeAttachments(toolBlock.content, sessionId).filter(att => att.kind === 'image'))
    }
    if (attachments.length > 0) {
      return { id: `native-${seq}`, seq, time, role: 'assistant', text: '', attachments }
    }
  }
  if (event?.type === 'deliverables/presented') {
    const files = data.files
    if (!Array.isArray(files)) return undefined
    const attachments: NativeMessageAttachment[] = []
    for (const rawFile of files) {
      const file = object(rawFile)
      if (!file || typeof file.path !== 'string' || !file.path.trim()) continue
      const mimeType = imageMimeForPath(file.path)
      if (!mimeType) continue
      const desc = typeof file.description === 'string' && file.description.trim() ? file.description.trim() : undefined
      attachments.push({
        kind: 'image',
        name: desc || basename(file.path.trim()) || '图片',
        mimeType,
        previewUrl: buildNativePathMediaUrl(file.path.trim(), sessionId),
      })
    }
    if (attachments.length > 0) {
      return { id: `native-${seq}`, seq, time, role: 'assistant', text: '', attachments }
    }
  }
  return undefined
}

function projectNativeQuestionItems(rawQuestions: unknown): NativeQuestionItem[] {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return []
  const questions: NativeQuestionItem[] = []
  for (const raw of rawQuestions) {
    const q = object(raw)
    if (!q || typeof q.id !== 'string' || typeof q.question !== 'string') continue
    const options = Array.isArray(q.options)
      ? q.options.flatMap(opt => {
          const entry = object(opt)
          if (!entry || typeof entry.label !== 'string') return []
          return [{
            label: entry.label,
            ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
          }]
        })
      : undefined
    const rawIntent = object(q.intent)
    const intent = rawIntent?.kind === 'plan-review' && typeof rawIntent.approve === 'string'
      ? { kind: 'plan-review' as const, approve: rawIntent.approve }
      : undefined
    questions.push({
      id: q.id,
      question: q.question,
      ...(typeof q.header === 'string' ? { header: q.header } : {}),
      ...(typeof q.detail === 'string' ? { detail: q.detail } : {}),
      ...(options && options.length > 0 ? { options } : {}),
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
      ...(intent ? { intent } : {}),
    })
  }
  return questions
}

function projectNativeQuestion(eventId: string, request: Record<string, unknown> | undefined): NativePendingQuestion | undefined {
  const questions = projectNativeQuestionItems(request?.questions)
  if (questions.length === 0) return undefined
  const wait = object(request?.wait)
  const callId = typeof wait?.callId === 'string' && wait.callId ? wait.callId : undefined
  return {
    id: eventId,
    eventId,
    ...(callId ? { callId, state: 'open' as const } : {}),
    questions,
  }
}

function projectNativeUserQuestionsProjection(projectionValue: unknown): NativePendingQuestion | undefined {
  const projObj = object(projectionValue)
  const active = projObj?.active
  if (!Array.isArray(active) || active.length === 0) return undefined
  for (let i = active.length - 1; i >= 0; i--) {
    const item = object(active[i])
    const callId = typeof item?.callId === 'string' && item.callId ? item.callId : undefined
    const questions = projectNativeQuestionItems(item?.questions)
    if (!callId || questions.length === 0) continue
    return {
      id: callId,
      eventId: callId,
      callId,
      state: item?.state === 'continued' ? 'continued' : 'open',
      questions,
    }
  }
  return undefined
}

function projectNativeApproval(eventId: string, request: Record<string, unknown> | undefined): NativePendingApproval | undefined {
  if (!request || typeof request.toolName !== 'string' || !request.toolName.trim()) return undefined
  const displayReason = object(request.displayReason)
  const reason = typeof request.reason === 'string'
    ? request.reason
    : (typeof request.displayReason === 'string'
        ? request.displayReason
        : (typeof displayReason?.fallback === 'string' ? displayReason.fallback : undefined))
  return {
    id: eventId,
    eventId,
    toolName: request.toolName,
    ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
    ...(reason ? { reason } : {}),
  }
}

function projectNativeQueue(rawQueue: unknown): NativeQueueItem[] {
  if (!Array.isArray(rawQueue)) return []
  const items: NativeQueueItem[] = []
  for (const raw of rawQueue) {
    const entry = object(raw)
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue
    const placement = entry.placement
    if (placement !== 'queued' && placement !== 'steering' && placement !== 'context') continue
    if (placement === 'context') continue
    const text = publicUserText(blocks(entry.content), entry.rpcId)
    if (text === undefined) continue
    items.push({
      id: entry.id,
      placement,
      text,
      ...(typeof entry.rpcId === 'string' && entry.rpcId ? { rpcId: entry.rpcId } : {}),
    })
  }
  return items
}

function projectNativeGoal(projectionValue: unknown, liveView?: unknown): NativeGoalState | null {
  const projObj = object(projectionValue)
  const snapshot = object(projObj?.goal) ?? projObj
  if (!snapshot || typeof snapshot.id !== 'string' || !snapshot.id) return null
  const revision = seqOf(snapshot.revision)
  if (!revision || typeof snapshot.objective !== 'string' || !snapshot.objective) return null
  const phase = snapshot.phase
  if (phase !== 'active' && phase !== 'paused' && phase !== 'blocked' && phase !== 'complete') return null
  const blockedObj = object(snapshot.blockedReason)
  const blockedReason = typeof blockedObj?.code === 'string' && typeof blockedObj?.message === 'string'
    ? { code: blockedObj.code, message: blockedObj.message }
    : undefined
  const liveObj = object(liveView)
  const rawActivation = liveObj && liveObj.id === snapshot.id && liveObj.revision === revision
    ? liveObj.activation
    : snapshot.activation
  const activation = rawActivation === 'armed' || rawActivation === 'disarmed' ? rawActivation : undefined
  const roundsStarted = seqOf(projObj?.roundsStarted ?? snapshot.roundsStarted)
  const maxGoalRounds = seqOf(snapshot.maxGoalRounds)
  return {
    id: snapshot.id,
    revision,
    objective: snapshot.objective,
    phase,
    ...(activation ? { activation } : {}),
    ...(blockedReason ? { blockedReason } : {}),
    ...(roundsStarted !== undefined ? { roundsStarted } : {}),
    ...(maxGoalRounds !== undefined ? { maxGoalRounds } : {}),
  }
}

function shapePage(
  raw: Record<string, unknown>,
  running: boolean,
  pending?: {
    pendingQuestion?: NativePendingQuestion
    pendingApproval?: NativePendingApproval
    queue?: NativeQueueItem[]
    goal?: NativeGoalState | null
  },
  sessionId?: string,
) {
  if (!Array.isArray(raw.records)) throw new Error('DSH omitted chat records')
  const records = raw.records as unknown[]
  const messages = records.flatMap(record => {
    const message = projectNativeMessage(record, sessionId)
    return message ? [message] : []
  })
  const earliestSeq = records.map(record => seqOf(object(object(record)?.event)?.seq)).find(seq => seq !== undefined)
  return {
    messages,
    running,
    hasMore: raw.hasMore === true,
    ...(earliestSeq !== undefined ? { earliestSeq } : {}),
    ...(pending?.pendingQuestion ? { pendingQuestion: pending.pendingQuestion } : {}),
    ...(pending?.pendingApproval ? { pendingApproval: pending.pendingApproval } : {}),
    ...(pending?.queue && pending.queue.length > 0 ? { queue: pending.queue } : {}),
    ...(pending?.goal ? { goal: pending.goal } : {}),
  }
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
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

export function registerNativeChatRoutes(
  app: FastifyInstance,
  ownerOf: (request: FastifyRequest) => string | undefined,
  runtimeFor: (owner: string) => NativeChatRuntime | undefined,
  taskFor?: (owner: string, taskId: string) => Omit<MaisTask, 'runs'> | undefined,
): void {
  const active = new Map<string, number>()
  const streams = new Set<() => void>()
  const pendingByOwner = new Map<string, Map<string, PendingEntry>>()

  app.addHook('preClose', async () => {
    for (const close of streams) close()
  })

  function confirmationTask(owner: string, taskId: string) {
    const task = taskFor?.(owner, taskId)
    return task?.confirmation && task.status !== 'done' && task.status !== 'cancelled' ? task : undefined
  }

  function visibleQuestion(
    owner: string,
    question: NativePendingQuestion | undefined,
    liveBlocking = false,
  ): NativePendingQuestion | undefined {
    if (!question || question.questions.length !== 1) return question
    const id = z.uuid().safeParse(question.questions[0]?.id)
    if (!id.success) return question
    const task = taskFor?.(owner, id.data)
    if (!task) return question
    if (task.confirmation === 'ask_user' && task.status !== 'done' && task.status !== 'cancelled') {
      return { ...question, taskId: task.taskId }
    }
    if (liveBlocking || question.state !== 'continued') {
      const { taskId: _taskId, ...unbound } = question
      return unbound
    }
    return undefined
  }

  function ownerPendingSnapshot(owner: string, sessionId: string) {
    const entries = pendingByOwner.get(owner)
    if (!entries) return {}
    let pendingQuestion: NativePendingQuestion | undefined
    let pendingApproval: NativePendingApproval | undefined
    for (const entry of entries.values()) {
      if (entry.sessionId !== sessionId || entry.deliveries.size === 0) continue
      if (entry.kind === 'question') pendingQuestion = visibleQuestion(owner, entry.payload, true) ?? pendingQuestion
      else pendingApproval = entry.payload
    }
    return {
      ...(pendingQuestion ? { pendingQuestion } : {}),
      ...(pendingApproval ? { pendingApproval } : {}),
    }
  }

  function recordPendingDelivery(
    owner: string,
    connId: string,
    delivery: EventDelivery,
    entry: Omit<PendingEntry, 'deliveries'>,
  ): void {
    let entries = pendingByOwner.get(owner)
    if (!entries) {
      entries = new Map()
      pendingByOwner.set(owner, entries)
    }
    const existing = entries.get(entry.eventId)
    if (existing && existing.kind === entry.kind) {
      existing.deliveries.set(connId, delivery)
      return
    }
    const deliveries = new Map([[connId, delivery]])
    entries.set(entry.eventId, { ...entry, deliveries } as PendingEntry)
  }

  function removePendingDelivery(owner: string, connId: string, eventId?: string): void {
    const entries = pendingByOwner.get(owner)
    if (!entries) return
    if (eventId !== undefined) {
      const existing = entries.get(eventId)
      if (!existing) return
      existing.deliveries.delete(connId)
      if (existing.deliveries.size === 0) entries.delete(eventId)
    } else {
      for (const [id, existing] of entries.entries()) {
        existing.deliveries.delete(connId)
        if (existing.deliveries.size === 0) entries.delete(id)
      }
    }
    if (entries.size === 0) pendingByOwner.delete(owner)
  }

  function bound(request: FastifyRequest, reply: FastifyReply) {
    void reply.header('cache-control', 'no-store')
    const owner = ownerOf(request)
    if (!owner) {
      void reply.code(401).send({ error: 'unauthorized' })
      return undefined
    }
    if (!requestAllowed(request)) {
      void reply.code(403).send({ error: 'invalid_origin' })
      return undefined
    }
    try {
      const runtime = runtimeFor(owner)
      if (!runtime) {
        void reply.code(404).send({ error: 'native_chat_unassigned' })
        return undefined
      }
      return {
        owner,
        runtime,
        client: new DshNativeClient({ baseUrl: runtime.baseUrl, token: runtime.token, maxBodyBytes: 12_000_000 }),
      }
    } catch {
      void unavailable(reply)
      return undefined
    }
  }

  const unavailable = (reply: FastifyReply) =>
    reply.code(503).send({ error: 'native_chat_unavailable', message: '暂时无法连接主 Bot。' })

  async function modelDetails(client: DshNativeClient, sessionId: string, signal: AbortSignal) {
    const [models, projections] = await Promise.all([
      readDshNativeModelCatalog(client, signal),
      client.call<{ values?: { modelSelection?: { next?: DshNativeModelSelection | null } } } | null>('session/projections', { sessionId }, signal),
    ])
    const next = projections?.values?.modelSelection?.next
    const publicSelection = (selection?: DshNativeModelSelection | null) => selection
      ? {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        }
      : null
    return {
      default: publicSelection(models.default),
      ...(next !== undefined ? { current: publicSelection(next) } : {}),
      models: models.groups.flatMap(group => group.models.map(model => ({
        provider: group.id, model: model.id, label: `${group.name} / ${model.name}`,
        ...(model.reasoning?.efforts?.length ? { reasoning: {
          efforts: model.reasoning.efforts.map(({ id, name }) => ({ id, name })),
          defaultEffort: model.reasoning.defaultEffort,
        } } : {}),
      }))),
    }
  }

  app.get('/api/mais-bot/chat/default-model', async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    try {
      return await modelDetails(target.client, target.runtime.sessionId, AbortSignal.timeout(12_000))
    } catch { return unavailable(reply) }
    finally { target.client.close() }
  })

  const putModel = (scope: 'default' | 'session') => async (request: FastifyRequest, reply: FastifyReply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const { client, runtime } = target
    try {
      if (!request.headers['content-type']?.startsWith('application/json')) return reply.code(415).send({ error: 'json_required' })
      const selection = modelSelection.safeParse(request.body)
      const invalidModel = scope === 'default' ? 'invalid_default_model' : 'invalid_session_model'
      if (!selection.success) return reply.code(400).send({ error: invalidModel, message: '请选择有效的模型。' })
      const { provider, model, reasoningEffort: requestedEffort } = selection.data
      const signal = AbortSignal.timeout(15_000)
      const catalog = await readDshNativeModelCatalog(client, signal)
      const entry = catalog.groups.find(group => group.id === provider)?.models.find(item => item.id === model)
      if (!entry) return reply.code(400).send({ error: invalidModel, message: '该模型不在专用 DSH 的可用目录中，请刷新后重试。' })
      if (typeof requestedEffort === 'string' && !entry.reasoning?.efforts?.some(({ id }) => id === requestedEffort)) {
        return reply.code(400).send({ error: 'invalid_reasoning_effort', message: '该模型不支持此思考深度。' })
      }
      if (scope === 'session') {
        const savedEffort = catalog.default?.provider === provider && catalog.default.model === model
          ? catalog.default.reasoningEffort : undefined
        const reasoningEffort = requestedEffort === undefined
          ? savedEffort ?? entry.reasoning?.defaultEffort : requestedEffort ?? undefined
        await client.call('session/selectModel', {
          sessionId: runtime.sessionId, provider, model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        }, signal)
        // DSH persists the new default asynchronously; only confirm the session projection here.
        const result = await modelDetails(client, runtime.sessionId, signal)
        if (result.current?.provider === provider && result.current.model === model
          && result.current.reasoningEffort === reasoningEffort) return result
        throw new Error('DSH session selection was not reflected in the projection')
      }
      const settings = await client.callDirect<{ writable: boolean; namespaces: { ns: string; revision: number }[] }>('settings/describe', {}, signal)
      const descriptor = settings.namespaces.find(item => item.ns === defaultModelNamespace)
      if (!settings.writable || !descriptor) {
        return reply.code(409).send({ error: 'default_model_read_only', message: '专用 DSH 的默认模型配置不可写。' })
      }
      const sameModel = catalog.default?.provider === provider && catalog.default.model === model
      const reasoningEffort = requestedEffort === undefined
        ? sameModel ? catalog.default?.reasoningEffort : entry.reasoning?.defaultEffort
        : requestedEffort ?? undefined
      if (!sameModel || catalog.default?.reasoningEffort !== reasoningEffort) {
        await client.callDirect('settings/replace', {
          ns: defaultModelNamespace,
          section: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
          expectedRevision: descriptor.revision,
        }, signal)
      }
      const result = await modelDetails(client, runtime.sessionId, signal)
      if (result.default?.provider === provider && result.default.model === model
        && result.default.reasoningEffort === reasoningEffort) return result
    } catch { /* A write may have committed before the response was interrupted. */ }
    finally { client.close() }
    return reply.code(503).send(scope === 'session'
      ? { error: 'session_model_unconfirmed', message: '未能确认当前会话模型是否切换，请刷新后查看。' }
      : { error: 'default_model_unconfirmed', message: '未能确认默认模型是否保存，请刷新后查看。' })
  }
  app.put('/api/mais-bot/chat/default-model', { bodyLimit: 4096 }, putModel('default'))
  app.put('/api/mais-bot/chat/session-model', { bodyLimit: 4096 }, putModel('session'))

  app.get('/api/mais-bot/chat', async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const query = z.strictObject({ beforeSeq: z.coerce.number().int().nonnegative().optional() }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_history_request' })
    const { sessionId } = target.runtime
    try {
      const signal = AbortSignal.timeout(12_000)
      const [page, state, projections, liveGoal] = await Promise.all([
        target.client.call<Record<string, unknown>>('session/page', {
          address: sessionAddress(sessionId),
          maxMessages,
          ...(query.data.beforeSeq !== undefined ? { beforeSeq: query.data.beforeSeq } : {}),
        }, signal),
        target.client.call<{ running?: boolean; queue?: unknown }>('session/state', { sessionId }, signal),
        query.data.beforeSeq === undefined
          ? target.client.call<{ values?: Record<string, unknown> } | null>('session/projections', { sessionId }, signal).catch(() => null)
          : Promise.resolve(null),
        query.data.beforeSeq === undefined
          ? target.client.callDirect<Record<string, unknown> | undefined>('goals/get', { agentId: sessionId }, signal).catch(() => undefined)
          : Promise.resolve(undefined),
      ])
      const pending = ownerPendingSnapshot(target.owner, sessionId)
      const shaped = shapePage(page, state.running === true, {
        ...pending,
        pendingQuestion: pending.pendingQuestion
          ?? visibleQuestion(target.owner, projectNativeUserQuestionsProjection(projections?.values?.userQuestions)),
        queue: projectNativeQueue(state.queue),
        goal: projectNativeGoal(projections?.values?.goal, liveGoal),
      }, sessionId)
      return { sessionId, ...shaped }
    } catch {
      return unavailable(reply)
    } finally {
      target.client.close()
    }
  })

  app.post('/api/mais-bot/chat/prompt', { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const parsed = z.strictObject({
      requestId: requestId.refine(value => !value.startsWith(todoRequestPrefix)),
      text: z.string().trim().min(1).max(16000).optional(),
      mode: z.enum(['queue', 'steer']).optional(),
      taskId: z.uuid().optional(),
      attachments: z.array(z.strictObject({
        kind: z.enum(['image', 'file']),
        name: z.string().min(1).max(255),
        mimeType: z.string().min(1).max(128),
        size: z.number().int().nonnegative().max(15 * 1024 * 1024),
        dataBase64: z.string().min(1).max(22 * 1024 * 1024),
      })).max(8).optional(),
    }).refine(body => body.text !== undefined || body.taskId !== undefined || (body.attachments?.length ?? 0) > 0).safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_prompt', message: '请输入 1–16000 字符的消息或添加附件。' })
    }
    try {
      const { taskId, text } = parsed.data
      let prompt = text ?? ''
      if (taskId) {
        const task = confirmationTask(target.owner, taskId)
        if (!task || (!text && task.confirmation !== 'ask_user')) {
          return reply.code(404).send({ error: 'task_not_found', message: '这条待办已处理或不存在。' })
        }
        const state = await target.client.call<{ running?: boolean }>('session/state', {
          sessionId: target.runtime.sessionId,
        }, AbortSignal.timeout(8_000))
        if (state.running) return reply.code(409).send({ error: 'bot_busy', message: 'Mais Bot 正在处理其他事项，请稍后再试。' })
        const context = JSON.stringify({ taskId, title: task.title, details: task.details, ...(text ? { userReply: text } : {}) })
        prompt = (text ? todoReplyPrompt : todoOptionsPrompt) + context
      }
      const content: Array<Record<string, unknown>> = []
      for (const att of parsed.data.attachments ?? []) {
        const bytes = Buffer.from(att.dataBase64, 'base64')
        if (bytes.byteLength === 0 || bytes.byteLength > 15 * 1024 * 1024) {
          return reply.code(400).send({ error: 'invalid_attachment', message: `附件 "${att.name}" 为空或超过 15 MB 限制。` })
        }
        if (att.kind === 'image') {
          const imageMime = isDshAttachmentMime(att.mimeType)
          if (!imageMime) {
            return reply.code(400).send({ error: 'invalid_attachment', message: '仅支持 PNG、JPEG、WebP 或 GIF 图片。' })
          }
          content.push({ type: 'image', mediaType: imageMime, data: att.dataBase64, name: att.name })
        } else {
          try {
            const receiptId = await uploadNativePromptFile(
              target.client,
              target.runtime.sessionId,
              att.name,
              bytes,
              AbortSignal.timeout(30_000),
            )
            content.push({ type: 'file', receiptId })
          } catch (error) {
            return reply.code(502).send({
              error: 'attachment_upload_failed',
              message: error instanceof Error ? error.message : '附件上传失败，请重试。',
            })
          }
        }
      }
      if (prompt) content.push({ type: 'text', text: prompt })
      const ack = await target.client.call<{ accepted?: boolean }>('session/prompt', {
        sessionId: target.runtime.sessionId,
        requestId: taskId ? todoRequestPrefix + randomUUID() : parsed.data.requestId,
        mode: parsed.data.mode ?? 'queue',
        content,
      }, AbortSignal.timeout(12_000))
      if (ack.accepted !== true) return unavailable(reply)
      return reply.code(202).send({ accepted: true })
    } catch {
      return reply.code(503).send({
        error: 'native_prompt_unconfirmed',
        message: '未能确认是否发送成功。请先查看会话，不要重复发送。',
      })
    } finally {
      target.client.close()
    }
  })

  app.post('/api/mais-bot/chat/queue', { bodyLimit: 100_000 }, async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const parsed = queueMutationBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_queue_mutation', message: '排队消息操作参数无效。' })
    }
    const { itemId, action } = parsed.data
    const dshAction = action.kind === 'edit'
      ? { kind: 'edit', content: [{ type: 'text', text: action.text }] }
      : { kind: action.kind }
    try {
      const ack = await target.client.call<{ accepted?: boolean }>('session/updateQueue', {
        sessionId: target.runtime.sessionId,
        itemId,
        action: dshAction,
      }, AbortSignal.timeout(12_000))
      if (ack.accepted !== true) return unavailable(reply)
      return reply.code(202).send({ accepted: true })
    } catch {
      return unavailable(reply)
    } finally {
      target.client.close()
    }
  })

  app.post('/api/mais-bot/chat/goal', { bodyLimit: 100_000 }, async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const parsed = goalMutationBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_goal_mutation', message: '目标操作参数无效。' })
    }
    const { id, revision, action } = parsed.data
    const agentId = target.runtime.sessionId
    const ref = { id, revision }
    try {
      const signal = AbortSignal.timeout(12_000)
      let result: unknown
      if (action.kind === 'edit') {
        result = await target.client.callDirect('goals/edit', { agentId, ref, request: { objective: action.objective } }, signal)
      } else if (action.kind === 'pause') {
        result = await target.client.callDirect('goals/pause', { agentId, ref }, signal)
      } else if (action.kind === 'resume') {
        result = await target.client.callDirect('goals/resume', { agentId, ref }, signal)
      } else {
        await target.client.callDirect('goals/clear', { agentId, ref }, signal)
        return reply.code(200).send({ accepted: true, goal: null })
      }
      return reply.code(200).send({ accepted: true, goal: projectNativeGoal(result) })
    } catch (error) {
      const message = error instanceof Error ? error.message : '目标操作失败，请刷新后重试。'
      return reply.code(503).send({ error: 'goal_mutation_failed', message })
    } finally {
      target.client.close()
    }
  })

  app.post('/api/mais-bot/chat/cancel', { bodyLimit: 1024 }, async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    if (!z.strictObject({}).safeParse(request.body ?? {}).success) {
      return reply.code(400).send({ error: 'invalid_cancel' })
    }
    try {
      const ack = await target.client.call<{ accepted?: boolean }>('session/cancel', {
        sessionId: target.runtime.sessionId,
      }, AbortSignal.timeout(12_000))
      if (ack.accepted !== true) return unavailable(reply)
      return reply.code(202).send({ accepted: true })
    } catch {
      return unavailable(reply)
    } finally {
      target.client.close()
    }
  })

  app.post('/api/mais-bot/chat/respond', { bodyLimit: 100_000 }, async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const parsed = respondBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_interaction_response', message: '提交的确认内容格式无效。' })
    }
    const { eventId, kind } = parsed.data
    if (parsed.data.kind === 'question' && !parsed.data.cancelled && !parsed.data.answers) {
      return reply.code(400).send({ error: 'invalid_interaction_response', message: '请至少选择一个选项或输入回答。' })
    }
    const entry = pendingByOwner.get(target.owner)?.get(eventId)
    const liveValid = entry && entry.sessionId === target.runtime.sessionId && entry.kind === kind && entry.deliveries.size > 0
    const outcome = parsed.data.kind === 'approval'
      ? { kind: 'result', value: parsed.data.outcome }
      : parsed.data.cancelled
        ? { kind: 'rejected', error: { name: 'UserQuestionError', message: 'the user cancelled ask_user_question', code: 'ASK_CANCELLED' } }
        : { kind: 'result', value: { answers: parsed.data.answers ?? [] } }

    try {
      if (parsed.data.kind === 'question' && parsed.data.taskId) {
        const taskId = parsed.data.taskId
        const task = confirmationTask(target.owner, taskId)
        let pending = liveValid && entry?.kind === 'question' ? entry.payload : undefined
        if (!pending) {
          const projections = await target.client.call<{ values?: Record<string, unknown> } | null>('session/projections', {
            sessionId: target.runtime.sessionId,
          }, AbortSignal.timeout(8_000))
          pending = projectNativeUserQuestionsProjection(projections?.values?.userQuestions)
        }
        const matchesEvent = pending?.eventId === eventId ||
          (!liveValid && pending?.callId != null && pending.callId === parsed.data.callId)
        const validResponse = parsed.data.cancelled
          ? liveValid && parsed.data.answers === undefined
          : parsed.data.answers?.length === 1 && parsed.data.answers[0]?.id === taskId
        if (task?.confirmation !== 'ask_user' || !pending || !matchesEvent ||
            pending.questions.length !== 1 || pending.questions[0]?.id !== taskId ||
            parsed.data.callId !== pending.callId || !validResponse) {
          return reply.code(409).send({ error: 'pending_interaction_not_found', message: '这条待办的选项已变化，请刷新后再试。' })
        }
      }
      if (liveValid) {
        for (const [connId, delivery] of [...entry.deliveries]) {
          if (entry.deliveries.get(connId) !== delivery) continue
          try {
            // DSH only accepts the result from the Peer that owns the event stream.
            await delivery.client.callDirect('$events/result', {
              clientId: delivery.clientId,
              eventId,
              outcome,
            }, AbortSignal.timeout(12_000))
            // DSH sends cancellation only to the other deliveries after settlement.
            for (const pending of [...entry.deliveries.values()]) pending.resolve()
            return reply.code(202).send({ accepted: true })
          } catch {
            // Try another delivery or the continued-question API.
          }
        }
      }
      if (parsed.data.kind === 'question' && !parsed.data.cancelled && parsed.data.answers) {
        const fallbackCallId = parsed.data.callId
          ?? (entry?.kind === 'question' ? entry.payload.callId : undefined)
          ?? (!entry ? eventId : undefined)
        if (fallbackCallId) {
          const accepted = await target.client.callDirect<boolean>('userQuestions/answer', {
            agentId: target.runtime.sessionId,
            callId: fallbackCallId,
            answer: { answers: parsed.data.answers },
          }, AbortSignal.timeout(12_000))
          if (accepted) return reply.code(202).send({ accepted: true })
        }
      }
      if (!liveValid) {
        return reply.code(409).send({ error: 'pending_interaction_not_found', message: '该请求已失效或已处理，请刷新重试。' })
      }
      return unavailable(reply)
    } catch {
      return unavailable(reply)
    } finally {
      target.client.close()
    }
  })

  app.get<{ Querystring: Record<string, unknown> }>('/api/mais-bot/chat/media', async (request, reply) => {
    const target = bound(request, reply)
    if (!target) return reply
    const q = request.query ?? {}
    const signal = AbortSignal.timeout(15_000)
    const mediaClient = new DshNativeClient({
      baseUrl: target.runtime.baseUrl,
      token: target.runtime.token,
      maxBodyBytes: 24_000_000,
    })
    const mediaSessionId = typeof q.sessionId === 'string' && q.sessionId.trim() && q.sessionId.trim().length <= 256
      ? q.sessionId.trim()
      : target.runtime.sessionId
    try {
      if (typeof q.attachmentId === 'string' && q.attachmentId.trim()) {
        const attachment = parseAttachmentQuery(q)
        if (!attachment) return reply.code(400).send({ error: 'invalid_attachment_query' })
        const value = await mediaClient.call<{ data?: unknown }>('session/attachment', {
          sessionId: mediaSessionId,
          attachment,
        }, signal)
        const buffer = decodeTypertBytes(value?.data)
        if (!buffer) return reply.code(502).send({ error: 'invalid_media_payload' })
        if (buffer.byteLength > MAX_IMAGE_BYTES) return reply.code(413).send({ error: 'media_too_large' })
        return reply
          .headers(MEDIA_SECURITY_HEADERS)
          .header('content-type', attachment.mediaType)
          .header('cache-control', 'private, max-age=31536000, immutable')
          .send(buffer)
      }

      const rawPath = typeof q.path === 'string' ? q.path.trim() : ''
      if (!rawPath || rawPath.includes('\0')) {
        return reply.code(400).send({ error: 'invalid_media_request' })
      }
      const fallbackMime = imageMimeForPath(rawPath)
      if (!fallbackMime) {
        return reply.code(400).send({ error: 'unsupported_media_type' })
      }

      let resolvedPath = rawPath
      if (!resolvedPath.startsWith('/') && !/^[A-Za-z]:[/\\]/.test(resolvedPath)) {
        const stat = await mediaClient.callDirect<{ absolutePath?: string }>('workspaceFiles/stat', {
          workspaceFileScopeId: mediaSessionId,
          path: resolvedPath,
        }, signal)
        if (typeof stat?.absolutePath !== 'string' || !stat.absolutePath) {
          return reply.code(404).send({ error: 'media_not_found' })
        }
        resolvedPath = stat.absolutePath
      }

      const cookie = await mediaClient.proxyCookie(signal)
      const baseOrigin = new URL(target.runtime.baseUrl)
      const fetchFile = async (url: URL) => fetch(url, {
        headers: cookie ? { cookie } : {},
        redirect: 'manual',
        signal,
      })

      let fileUrl = new URL(`${mediaClient.baseUrl}/api/file?path=${encodeURIComponent(resolvedPath)}`)
      let upstream = await fetchFile(fileUrl)
      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get('location')
        await upstream.body?.cancel().catch(() => undefined)
        if (location) {
          const nextUrl = new URL(location, fileUrl)
          if (nextUrl.origin === baseOrigin.origin) {
            fileUrl = nextUrl
            upstream = await fetchFile(fileUrl)
          }
        }
      }
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => undefined)
        const status = upstream.status === 404 ? 404 : upstream.status === 413 ? 413 : 502
        return reply.code(status).send({ error: 'media_fetch_failed' })
      }
      const declaredLen = Number(upstream.headers.get('content-length') ?? 0)
      if (declaredLen > MAX_IMAGE_BYTES) {
        await upstream.body?.cancel().catch(() => undefined)
        return reply.code(413).send({ error: 'media_too_large' })
      }
      const buffer = Buffer.from(await upstream.arrayBuffer())
      if (buffer.byteLength > MAX_IMAGE_BYTES) {
        return reply.code(413).send({ error: 'media_too_large' })
      }
      const responseMime = isAllowedImageMime(upstream.headers.get('content-type') ?? undefined) ?? fallbackMime
      return reply
        .headers(MEDIA_SECURITY_HEADERS)
        .header('content-type', responseMime)
        .header('cache-control', 'private, max-age=300')
        .send(buffer)
    } catch {
      return reply.code(502).send({ error: 'media_fetch_failed' })
    } finally {
      target.client.close()
      mediaClient.close()
    }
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
    const connId = randomUUID()
    let socket: WebSocket | undefined
    let ended = false
    let heartbeat: NodeJS.Timeout | undefined
    let initialTimeout: NodeJS.Timeout | undefined
    let lastSeq = 0
    let running = false
    let sawSnapshot = false
    let partial: { attemptId: string; seq: number; time: number; text: string } | undefined
    let eventsClientId: string | undefined
    let bufferedQuestion: NativePendingQuestion | undefined
    let publishedQuestion: NativePendingQuestion | undefined
    let activeWaterfallQuestion: NativePendingQuestion | undefined
    let latestProjectedQuestionId: string | undefined
    let bufferedApproval: NativePendingApproval | undefined
    let latestQueue: NativeQueueItem[] = []
    let latestGoal: NativeGoalState | null = null

    const finish = () => {
      if (ended) return
      ended = true
      clearInterval(heartbeat)
      clearTimeout(initialTimeout)
      streams.delete(finish)
      removePendingDelivery(owner, connId)
      const remaining = (active.get(owner) ?? 1) - 1
      if (remaining > 0) active.set(owner, remaining)
      else active.delete(owner)
      socket?.terminate()
      client.close()
      reply.raw.off('close', finish)
      stream.end()
    }

    const emit = (frame: Record<string, unknown>) => {
      if (ended) return
      if (stream.writableLength > 1_000_000 || ownerOf(request) !== owner) return finish()
      stream.write(`${JSON.stringify(frame)}\n`)
    }

    const publishQuestion = (question: NativePendingQuestion) => {
      if (sawSnapshot) {
        publishedQuestion = question
        emit({ type: 'question/requested', question })
      } else {
        bufferedQuestion = question
      }
    }

    const resolveQuestion = (id: string) => {
      if (bufferedQuestion?.eventId === id || bufferedQuestion?.callId === id) bufferedQuestion = undefined
      if (publishedQuestion?.eventId === id || publishedQuestion?.callId === id) {
        const eventId = publishedQuestion.eventId
        publishedQuestion = undefined
        emit({ type: 'question/resolved', eventId })
      }
    }

    const resolveInteraction = (eventId: string) => {
      const kind = pendingByOwner.get(owner)?.get(eventId)?.kind
      removePendingDelivery(owner, connId, eventId)
      resolveQuestion(eventId)
      if (activeWaterfallQuestion?.eventId === eventId) activeWaterfallQuestion = undefined
      if (bufferedApproval?.eventId === eventId) bufferedApproval = undefined
      if (sawSnapshot && kind === 'approval') emit({ type: 'approval/resolved', eventId })
    }

    const emitPartial = () => {
      if (!partial?.text.trim()) return emit({ type: 'transient', message: null })
      emit({
        type: 'transient',
        message: { id: `native-live-${partial.attemptId}`, seq: partial.seq, time: partial.time, role: 'assistant', text: partial.text },
      })
    }

    streams.add(finish)
    reply.raw.once('close', finish)
    stream.once('error', finish)
    const followWsId = randomUUID()
    const eventsWsId = randomUUID()
    const stateWsId = randomUUID()
    const projWsId = randomUUID()

    const refreshGoalActivation = () => {
      if (ended || !latestGoal || latestGoal.phase !== 'active') return
      const targetGoal = latestGoal
      void client.callDirect<Record<string, unknown> | undefined>('goals/get', { agentId: sessionId }, AbortSignal.timeout(6_000))
        .then(liveView => {
          if (ended || !latestGoal || latestGoal.id !== targetGoal.id || latestGoal.revision !== targetGoal.revision) return
          const refreshed = projectNativeGoal(latestGoal, liveView)
          if (refreshed && refreshed.activation !== latestGoal.activation) {
            latestGoal = refreshed
            if (sawSnapshot) emit({ type: 'goal', goal: latestGoal })
          }
        })
        .catch(() => { /* goals/get is progressive */ })
    }

    try {
      const signal = AbortSignal.timeout(8_000)
      const [state, projections, liveGoal] = await Promise.all([
        client.call<{ running?: boolean; queue?: unknown }>('session/state', { sessionId }, signal),
        client.call<{ values?: Record<string, unknown> } | null>('session/projections', { sessionId }, signal).catch(() => null),
        client.callDirect<Record<string, unknown> | undefined>('goals/get', { agentId: sessionId }, signal).catch(() => undefined),
      ])
      const cookie = await client.proxyCookie(signal)
      if (ended) return reply
      running = state.running === true
      latestQueue = projectNativeQueue(state.queue)
      latestGoal = projectNativeGoal(projections?.values?.goal, liveGoal)
      const projectedQ = visibleQuestion(owner, projectNativeUserQuestionsProjection(projections?.values?.userQuestions))
      if (projectedQ) {
        bufferedQuestion = projectedQ
        latestProjectedQuestionId = projectedQ.eventId
      }
      const wsBase = runtime.baseUrl.replace(/^http/, 'ws')
      socket = new WebSocket(`${wsBase}/api/remote.mux?interactions=answer`, {
        headers: cookie ? { cookie } : {},
        maxPayload: 16_000_000,
        handshakeTimeout: 8_000,
      })
      initialTimeout = setTimeout(finish, 12_000).unref()
      socket.once('open', () => {
        if (ended || socket?.readyState !== WebSocket.OPEN) return
        socket.send(JSON.stringify({
          type: 'open',
          streamId: eventsWsId,
          endpoint: '$events',
          payload: { args: {} },
        }), () => { /* $events is progressive; older gateways without it still keep follow alive */ })
        socket.send(JSON.stringify({
          type: 'open',
          streamId: stateWsId,
          endpoint: 'session/observeState',
          payload: { args: { request: { sessionId } } },
        }), () => { /* progressive state stream for queue synchronization */ })
        socket.send(JSON.stringify({
          type: 'open',
          streamId: projWsId,
          endpoint: 'session/observeProjections',
          payload: { args: { request: { sessionId } } },
        }), () => { /* progressive projection stream for goal synchronization */ })
        socket.send(JSON.stringify({
          type: 'open',
          streamId: followWsId,
          endpoint: 'session/follow',
          payload: { args: { request: { address: sessionAddress(sessionId), maxMessages, assistantStream: true } } },
        }), error => { if (error) finish() })
      })

      socket.on('message', (data) => {
        try {
          const carrier = object(JSON.parse(data.toString()))
          if (!carrier) return

          if (carrier.streamId === stateWsId) {
            if (carrier.type !== 'item') return
            const value = object(carrier.value)
            if (!value || !('queue' in value)) return
            latestQueue = projectNativeQueue(value.queue)
            if (sawSnapshot) emit({ type: 'queue', queue: latestQueue })
            return
          }

          if (carrier.streamId === projWsId) {
            if (carrier.type !== 'item') return
            const value = object(carrier.value)
            if (!value || value.type !== 'projection' || !Array.isArray(value.changes)) return
            for (const rawChange of value.changes) {
              const change = object(rawChange)
              if (change?.key === 'userQuestions') {
                const nextQ = visibleQuestion(owner, projectNativeUserQuestionsProjection('val' in change ? change.val : change.value))
                if (nextQ) {
                  const hasSameOpenWaterfall = Boolean(
                    activeWaterfallQuestion?.callId
                    && activeWaterfallQuestion.callId === nextQ.callId
                    && nextQ.state === 'open',
                  )
                  if (!hasSameOpenWaterfall && (nextQ.state === 'continued' || latestProjectedQuestionId !== nextQ.eventId)) {
                    latestProjectedQuestionId = nextQ.eventId
                    publishQuestion(nextQ)
                  }
                } else if (latestProjectedQuestionId) {
                  const resolvedId = latestProjectedQuestionId
                  latestProjectedQuestionId = undefined
                  resolveQuestion(resolvedId)
                }
                continue
              }
              if (change?.key !== 'goal') continue
              const nextGoal = projectNativeGoal('val' in change ? change.val : change.value)
              if (nextGoal && latestGoal && nextGoal.id === latestGoal.id && nextGoal.revision === latestGoal.revision && !nextGoal.activation && latestGoal.activation) {
                nextGoal.activation = latestGoal.activation
              }
              latestGoal = nextGoal
              if (sawSnapshot) emit({ type: 'goal', goal: latestGoal })
              if (latestGoal?.phase === 'active') refreshGoalActivation()
            }
            return
          }

          if (carrier.streamId === eventsWsId) {
            if (carrier.type !== 'item') return
            const value = object(carrier.value)
            if (!value) return
            if (value.type === 'ready' && typeof value.clientId === 'string') {
              eventsClientId = value.clientId
              return
            }
            if (value.type === 'waterfall' && value.agentId === sessionId && typeof value.eventId === 'string' && eventsClientId) {
              const eventId = value.eventId
              const delivery = { clientId: eventsClientId, client, resolve: () => resolveInteraction(eventId) }
              const reqPayload = object(value.request)
              if (value.event === 'user-questions/request') {
                const question = visibleQuestion(owner, projectNativeQuestion(value.eventId, reqPayload), true)
                if (!question) return
                activeWaterfallQuestion = question
                recordPendingDelivery(owner, connId, delivery, {
                  kind: 'question',
                  eventId: value.eventId,
                  sessionId,
                  payload: question,
                })
                publishQuestion(question)
              } else if (value.event === 'approval/request') {
                const approval = projectNativeApproval(value.eventId, reqPayload)
                if (!approval) return
                recordPendingDelivery(owner, connId, delivery, {
                  kind: 'approval',
                  eventId: value.eventId,
                  sessionId,
                  payload: approval,
                })
                if (sawSnapshot) emit({ type: 'approval/requested', approval })
                else bufferedApproval = approval
              }
              return
            }
            if (value.type === 'cancel' && typeof value.eventId === 'string') {
              resolveInteraction(value.eventId)
            }
            return
          }

          if (carrier.streamId !== followWsId) return
          if (carrier.type === 'error') {
            finish()
            return
          }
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
            const snapshotPending = ownerPendingSnapshot(owner, sessionId)
            publishedQuestion = visibleQuestion(
              owner,
              bufferedQuestion,
              Boolean(activeWaterfallQuestion && bufferedQuestion?.eventId === activeWaterfallQuestion.eventId),
            ) ?? snapshotPending.pendingQuestion
            emit({
              type: 'snapshot',
              sessionId,
              ...shapePage(value, running, {
                pendingQuestion: publishedQuestion,
                pendingApproval: bufferedApproval ?? snapshotPending.pendingApproval,
                queue: latestQueue,
                goal: latestGoal,
              }, sessionId),
            })
            bufferedQuestion = undefined
            bufferedApproval = undefined
            if (typeof attempt?.attemptId === 'string' && Array.isArray(attempt.stream)) {
              partial = {
                attemptId: attempt.attemptId,
                seq: (seqOf(attempt.startedAfterSeq) ?? lastSeq) + 1,
                time: Date.now(),
                text: attempt.stream.map(item => textDelta(object(item)?.chunk ?? item)).join('').slice(0, maxText),
              }
              if (partial.text) emitPartial()
            }
          } else if (!sawSnapshot) {
            return
          } else if (value?.type === 'assistant-stream') {
            const frame = object(value.frame)
            if (frame?.type === 'start' && typeof frame.attemptId === 'string') {
              partial = {
                attemptId: frame.attemptId,
                seq: (seqOf(frame.startedAfterSeq) ?? lastSeq) + 1,
                time: Date.now(),
                text: '',
              }
            } else if (partial && frame?.attemptId === partial.attemptId) {
              if (frame.type === 'chunk') {
                const text = textDelta(frame.chunk)
                if (text) {
                  partial.text = (partial.text + text).slice(0, maxText)
                  emitPartial()
                }
              } else if (frame.type === 'end') {
                partial = undefined
                emitPartial()
              }
            }
          } else {
            const event = object(value?.event)
            const seq = seqOf(event?.seq)
            if (seq === undefined || seq <= lastSeq) return
            lastSeq = seq
            if (event?.type === 'turn/start' || event?.type === 'turn/end') {
              running = event.type === 'turn/start'
              const failed = !running && object(object(event.data)?.reason)?.kind === 'error'
              emit({
                type: 'state',
                running,
                ...(failed ? { error: '主 Bot 本轮执行失败，请重试或检查模型配置。' } : {}),
              })
              if (!running && partial) {
                partial = undefined
                emitPartial()
              }
              if (latestGoal?.phase === 'active') refreshGoalActivation()
            }
            const message = projectNativeMessage(value, sessionId)
            if (message) emit({ type: 'message', message })
          }
        } catch {
          finish()
        }
      })

      socket.on('error', finish)
      socket.on('close', finish)
      heartbeat = setInterval(() => {
        try {
          if (runtimeFor(owner)?.sessionId !== sessionId) return finish()
        } catch { return finish() }
        if (publishedQuestion?.taskId) {
          const isLiveBlocking = Boolean(activeWaterfallQuestion && publishedQuestion.eventId === activeWaterfallQuestion.eventId)
          if (!visibleQuestion(owner, publishedQuestion, isLiveBlocking)) {
            resolveQuestion(publishedQuestion.eventId)
          }
        }
        emit({ type: 'heartbeat' })
      }, 15_000).unref()
      return reply.header('x-accel-buffering', 'no').type('application/x-ndjson; charset=utf-8').send(stream)
    } catch {
      finish()
      return unavailable(reply)
    }
  })
}
