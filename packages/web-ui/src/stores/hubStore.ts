import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import type {
  ApiKeyInfo,
  CoordinatorStatus,
  HubDownlinkEvent,
  MaisSchedule,
  HubNodeInfo,
  HubSessionSummary,
  MaisTask,
  MaisBotModelConfig,
  MaisBotModelUpdate,
  ReasoningEffort,
} from '@dsh-hub/protocol'
import { normalizeReasoningEffort } from '../utils/reasoningEffort.js'
import {
  HubApiError,
  HubClient,
  resolveEffectiveBaseUrl,
  type ExternalApiKeyInfo,
  type MaisBotJoinedSession,
  type MaisBotSessionAccess,
  type MaisBotSessionTarget,
} from '../api/hubClient.js'
import { fetchMaisNativeWeb, maisNativeWebEndpoint, type MaisNativeWebState } from '../api/maisNativeWeb.js'
import { maisNativeChatEndpoint, parseNativeGoal } from '../api/maisNativeChat.js'
import { useMaisNativeChat, type NativePromptAttachment } from './maisNativeChat.js'
import { useGroupChat } from './groupChat.js'
import type {
  AgentPresetItem,
  AskQuestionItem,
  BackgroundJobItem,
  BotGoalState,
  ChatAttachmentItem,
  ChatTimelineNode,
  CoordinatorMessage,
  DirectoryListing,
  HubSessionView,
  PendingApproval,
  PendingQuestion,
  PublicUserView,
  QueuedMessageItem,
  SessionModelsSnapshot,
  SessionStatusCategory,
  TodoEntry,
} from '../types.js'
import { appendIdentifiedAcpText, applyAcpSessionUpdate } from '../utils/acpNotification.js'
import {
  extractLatestMessagePreview,
  MAX_RECENT_BOTS,
  parseStoredRecentBots,
  upsertRecentBotRecord,
  type RecentBotRecord,
} from '../utils/botWorkspace.js'
import { basenameOfPath, buildNodeMediaUrl, isImageFilePath, resolveMarkdownImageSrc } from '../utils/mediaUrl.js'
import { groupSessionsByTitle, isWorkspaceVisibleSession } from '../utils/sessionGroups.js'

export interface TimelineMediaContext {
  readonly baseUrl?: string
  readonly token?: string
  readonly serverId: string
  readonly sessionId: string
}

function sessionKey(serverId: string, sessionId: string): string {
  return `${serverId}::${sessionId}`
}

function deriveIcon(cwd?: string, origin?: string): string {
  if (origin === 'subagent') return 'account_tree'
  const lower = (cwd ?? '').toLowerCase()
  if (lower.includes('ops') || lower.includes('deploy') || lower.includes('caddy')) return 'verified_user'
  if (lower.includes('bench') || lower.includes('research')) return 'travel_explore'
  if (lower.includes('script')) return 'bolt'
  return 'code'
}

function deriveStatusCategory(session: {
  running: boolean
  pendingApproval?: PendingApproval
  pendingQuestion?: PendingQuestion
  lastError?: string
}): SessionStatusCategory {
  if (session.pendingApproval || session.pendingQuestion) return 'pending'
  if (session.lastError) return 'error'
  if (session.running) return 'running'
  return 'idle'
}

function extractTextFromBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block: { type?: string; text?: string }) => (block.type === 'text' && block.text ? block.text : ''))
    .join('')
}

function projectInboxQueue(inbox: unknown): QueuedMessageItem[] {
  if (!inbox || typeof inbox !== 'object') return []
  const record = inbox as Record<string, unknown>
  const items: QueuedMessageItem[] = []
  const appendRows = (rows: unknown, placement: 'queued' | 'steering') => {
    if (!Array.isArray(rows)) return
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue
      const row = raw as { id?: unknown; content?: unknown; source?: { kind?: unknown; rpcId?: unknown } }
      if (typeof row.id !== 'string' || !row.id) continue
      if (placement === 'steering' && row.source?.kind !== 'user') continue
      items.push({
        id: row.id,
        placement,
        text: extractTextFromBlocks(row.content),
        ...(typeof row.source?.rpcId === 'string' && row.source.rpcId ? { rpcId: row.source.rpcId } : {}),
      })
    }
  }
  appendRows(record['next-turn'], 'queued')
  appendRows(record['next-step'], 'steering')
  return items
}

function projectModelSelection(val: unknown): { provider: string; model: string; reasoningEffort?: string } | undefined {
  if (!val || typeof val !== 'object') return undefined
  const record = val as Record<string, unknown>
  const candidate = (record['next'] ?? record['lastUsed'] ?? record) as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (typeof candidate?.provider !== 'string' || !candidate.provider || typeof candidate?.model !== 'string' || !candidate.model) {
    return undefined
  }
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...(typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
  }
}

function projectPendingQuestion(
  val: unknown,
  sessionId: string,
): PendingQuestion | undefined {
  if (!val || typeof val !== 'object') return undefined
  const active = (val as { active?: unknown }).active
  if (!Array.isArray(active) || active.length === 0) return undefined
  for (let i = active.length - 1; i >= 0; i--) {
    const entry = active[i] as { callId?: unknown; state?: unknown; questions?: unknown } | undefined
    if (!entry || typeof entry !== 'object') continue
    const callId = typeof entry.callId === 'string' && entry.callId ? entry.callId : undefined
    const questions = Array.isArray(entry.questions) ? (entry.questions as AskQuestionItem[]) : []
    if (!callId || questions.length === 0) continue
    return {
      callId,
      sessionId,
      state: entry.state === 'continued' ? 'continued' : 'open',
      questions,
    }
  }
  return undefined
}

function mergeProjectedQuestion(
  existing: PendingQuestion | undefined,
  val: unknown,
  sessionId: string,
): PendingQuestion | undefined {
  const projected = projectPendingQuestion(val, sessionId)
  if (!projected) {
    // Only clear an existing question tracked by projection/callId when the active list becomes empty;
    // leave legacy live RPC questions without callId intact.
    return existing && !existing.callId ? existing : undefined
  }
  const sameCall = existing?.callId && existing.callId === projected.callId
  return {
    ...projected,
    ...(sameCall && existing.rpcId && projected.state === 'open' ? { rpcId: existing.rpcId } : {}),
  }
}

function formatQuestionReplyText(
  questions: ReadonlyArray<AskQuestionItem> | undefined,
  rawAnswers: unknown,
): {
  text: string
  items: NonNullable<ChatTimelineNode['questionReply']>['items']
} | undefined {
  if (!Array.isArray(rawAnswers)) return undefined
  const byId = new Map<string, { selected: string[]; custom?: string }>()
  for (const raw of rawAnswers) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as { id?: unknown; selected?: unknown; custom?: unknown }
    if (typeof item.id !== 'string' || !item.id) continue
    const selected = Array.isArray(item.selected)
      ? item.selected.filter((s): s is string => typeof s === 'string')
      : []
    const custom = typeof item.custom === 'string' && item.custom.trim() ? item.custom.trim() : undefined
    byId.set(item.id, { selected, ...(custom ? { custom } : {}) })
  }
  const items: Array<NonNullable<ChatTimelineNode['questionReply']>['items'][number]> = []
  const lines: string[] = []
  const orderedQuestions: ReadonlyArray<{ readonly id: string; readonly question: string; readonly header?: string }> = questions && questions.length > 0
    ? questions
    : [...byId.keys()].map(id => ({ id, question: id }))
  for (const q of orderedQuestions) {
    const entry = byId.get(q.id)
    const answers = [
      ...(entry?.selected ?? []),
      ...(entry?.custom ? [entry.custom] : []),
    ]
    const skipped = answers.length === 0
    items.push({
      id: q.id,
      ...(q.header ? { header: q.header } : {}),
      question: q.question,
      answers,
      ...(skipped ? { skipped: true } : {}),
    })
    lines.push(`${q.question}：${skipped ? '已跳过' : answers.join('、')}`)
  }
  if (items.length === 0) return undefined
  return { text: lines.join('\n'), items }
}

function mergeProjectedModels(
  existing: SessionModelsSnapshot | undefined,
  nextModel: { provider: string; model: string; reasoningEffort?: string } | undefined,
): SessionModelsSnapshot | undefined {
  if (!nextModel) return existing
  return {
    routable: existing?.routable ?? false,
    groups: existing?.groups ?? [],
    current: {
      provider: nextModel.provider,
      model: nextModel.model,
      ...(nextModel.reasoningEffort !== undefined ? { reasoningEffort: nextModel.reasoningEffort } : {}),
    },
  }
}

function mergeChatAttachments(
  existing: readonly ChatAttachmentItem[] | undefined,
  incoming: readonly ChatAttachmentItem[] | undefined,
): ChatAttachmentItem[] | undefined {
  if (!incoming || incoming.length === 0) return existing ? [...existing] : undefined
  if (!existing || existing.length === 0) return [...incoming]
  const seen = new Set(existing.map(a => a.previewUrl || a.attachmentRef?.attachmentId || a.filePath || `${a.kind}:${a.name}`))
  const next = [...existing]
  for (const att of incoming) {
    const key = att.previewUrl || att.attachmentRef?.attachmentId || att.filePath || `${att.kind}:${att.name}`
    if (seen.has(key)) continue
    seen.add(key)
    next.push(att)
  }
  return next
}

function extractAttachmentsFromBlocks(content: unknown, mediaCtx?: TimelineMediaContext): ChatAttachmentItem[] {
  if (!Array.isArray(content)) return []
  const items: ChatAttachmentItem[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as {
      type?: string
      mediaType?: string
      data?: string
      name?: string
      size?: number
      url?: string
      path?: string
      source?: {
        type?: string
        data?: string
        mediaType?: string
        media_type?: string
      }
      attachment?: {
        attachmentId?: string
        name?: string
        mediaType?: string
        bytes?: number
        width?: number
        height?: number
      }
    }
    const ref = block.attachment
    const rawMime = block.mediaType ?? ref?.mediaType
    const rawName = block.name ?? ref?.name
    const isFileImage = block.type === 'file'
      && ((typeof rawMime === 'string' && rawMime.toLowerCase().startsWith('image/'))
        || (typeof rawName === 'string' && isImageFilePath(rawName)))
    if (block.type === 'image' || isFileImage) {
      if (ref
        && typeof ref.attachmentId === 'string' && ref.attachmentId
        && typeof ref.mediaType === 'string' && /^image\/(?:png|jpeg|jpg|webp|gif)$/i.test(ref.mediaType)
        && typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes > 0
        && typeof ref.width === 'number' && Number.isSafeInteger(ref.width) && ref.width > 0
        && typeof ref.height === 'number' && Number.isSafeInteger(ref.height) && ref.height > 0) {
        const attachmentRef = {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          ...(typeof ref.name === 'string' && ref.name.trim() ? { name: ref.name.trim() } : {}),
        }
        const name = attachmentRef.name ?? block.name ?? '图片'
        const previewUrl = mediaCtx
          ? buildNodeMediaUrl({ ...mediaCtx, attachment: attachmentRef })
          : undefined
        items.push({
          kind: 'image',
          name,
          mimeType: ref.mediaType,
          size: ref.bytes,
          attachmentRef,
          ...(previewUrl ? { previewUrl } : {}),
        })
        continue
      }
      const mimeType = rawMime ?? block.source?.media_type ?? block.source?.mediaType
      const name = block.name ?? ref?.name ?? (typeof block.path === 'string' ? basenameOfPath(block.path) : undefined) ?? '图片'
      const inlineData = typeof block.data === 'string' && block.data ? block.data : block.source?.data
      if (typeof inlineData === 'string' && inlineData && mimeType && /^image\/(?:png|jpeg|jpg|webp|gif|bmp|avif)$/i.test(mimeType)) {
        items.push({
          kind: 'image',
          name,
          mimeType,
          size: ref?.bytes ?? block.size,
          previewUrl: `data:${mimeType};base64,${inlineData.replace(/\s+/g, '')}`,
        })
      } else if (typeof block.path === 'string' && isImageFilePath(block.path)) {
        const cleanPath = block.path.trim()
        items.push({
          kind: 'image',
          name: block.name?.trim() || basenameOfPath(cleanPath),
          filePath: cleanPath,
          ...(mediaCtx ? { previewUrl: buildNodeMediaUrl({ ...mediaCtx, path: cleanPath }) } : {}),
        })
      } else {
        const resolvedUrl = resolveMarkdownImageSrc(
          block.url,
          mediaCtx ? { kind: 'node', ...mediaCtx } : undefined,
        )
        if (resolvedUrl) {
          items.push({
            kind: 'image',
            name,
            mimeType,
            size: ref?.bytes ?? block.size,
            previewUrl: resolvedUrl,
          })
        } else {
          items.push({ kind: 'image', name, mimeType, size: ref?.bytes ?? block.size })
        }
      }
    } else if (block.type === 'file') {
      items.push({
        kind: 'file',
        name: block.name ?? block.attachment?.name ?? '文件',
        size: block.size ?? block.attachment?.bytes,
      })
    }
  }
  return items
}

function applyToolResult(
  messages: ChatTimelineNode[],
  data: Record<string, unknown>,
  mediaCtx?: TimelineMediaContext,
): ChatTimelineNode | undefined {
  const result = data['message'] as {
    source?: { kind?: string; callId?: string }
    content?: Array<{ type?: string; toolCallId?: string; callId?: string; content?: unknown; isError?: boolean }>
  } | undefined
  if (!Array.isArray(result?.content)) return
  const block = result.content.find(item => item?.type === 'tool-result' || Boolean(item?.toolCallId ?? item?.callId))
  const callId = (result.source?.kind === 'tool' ? result.source.callId : undefined) ?? block?.toolCallId ?? block?.callId
  if (!callId || !block) return
  const isError = Boolean(data['error'] || block.isError)
  const content = block.content
  const toolImages = extractAttachmentsFromBlocks(content, mediaCtx).filter(att => att.kind === 'image')
  let output: string
  if (typeof content === 'string') {
    output = content
  } else if (Array.isArray(content)) {
    const textParts = content
      .filter((item): item is { type?: string; text?: string } => Boolean(item && item.type === 'text' && typeof item.text === 'string'))
      .map(item => item.text!)
    if (textParts.length > 0 && textParts.length + toolImages.length === content.length) {
      output = textParts.join('\n')
    } else if (toolImages.length > 0 && textParts.length > 0) {
      output = textParts.join('\n')
    } else if (toolImages.length > 0) {
      output = toolImages.map(img => `[图片: ${img.name}]`).join('\n')
    } else {
      output = JSON.stringify(content ?? '', null, 2)
    }
  } else {
    output = JSON.stringify(content ?? '', null, 2)
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    const calls = message.toolCalls
    const index = calls?.findIndex(call => call.callId === callId) ?? -1
    if (!calls || index < 0) continue
    const toolCalls = [...calls]
    toolCalls[index] = {
      ...toolCalls[index]!,
      status: isError ? 'failed' : 'completed',
      output,
      isError,
      ...(toolImages.length > 0 ? { attachments: toolImages } : {}),
    }
    const nextAttachments = toolImages.length > 0
      ? mergeChatAttachments(message.attachments, toolImages)
      : message.attachments
    messages[i] = {
      ...message,
      toolCalls,
      ...(nextAttachments ? { attachments: nextAttachments } : {}),
    }
    return messages[i]
  }
}

function finishAssistantTurn(message: ChatTimelineNode, markTurnEnded = true): ChatTimelineNode {
  return {
    ...message,
    isStreaming: false,
    ...(markTurnEnded ? { turnEnded: true } : {}),
    ...(message.toolCalls?.some(call => call.status === 'running') ? {
      toolCalls: message.toolCalls.map(call => call.status === 'running' ? { ...call, status: 'unconfirmed' } : call),
    } : {}),
  }
}

function finalizeOpenAssistants(messages: ChatTimelineNode[]): boolean {
  let changed = false
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role !== 'assistant') continue
    const isTurnTail = i === messages.length - 1 || messages[i + 1]!.role !== 'assistant'
    const hasRunningTool = Boolean(msg.toolCalls?.some(call => call.status === 'running'))
    const markEnded = isTurnTail || Boolean(msg.turnEnded)
    if (msg.isStreaming || hasRunningTool || (markEnded && !msg.turnEnded)) {
      messages[i] = finishAssistantTurn(msg, markEnded)
      changed = true
    }
  }
  return changed
}

export function foldRawEventsToTimeline(
  entries: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>,
  running = true,
  mediaCtx?: TimelineMediaContext,
): {
  messages: ChatTimelineNode[]
  todos: TodoEntry[]
  goal?: BotGoalState | null
  modelSelection?: { provider: string; model: string; reasoningEffort?: string }
} {
  const messages: ChatTimelineNode[] = []
  let todos: TodoEntry[] = []
  let goal: BotGoalState | null | undefined
  let modelSelection: { provider: string; model: string; reasoningEffort?: string } | undefined
  let activeAssistant: ChatTimelineNode | undefined
  const askedQuestionsByCallId = new Map<string, ReadonlyArray<AskQuestionItem>>()

  const ensureAssistant = (seq: number, time: number): ChatTimelineNode => {
    if (!activeAssistant) {
      activeAssistant = {
        id: `ast-${seq}`,
        seq,
        role: 'assistant',
        time,
        text: '',
        reasoning: '',
        toolCalls: [],
        isStreaming: true,
      }
      messages.push(activeAssistant)
    }
    return activeAssistant
  }

  for (const { event } of entries) {
    if (event.type === 'user/message') {
      finalizeOpenAssistants(messages)
      activeAssistant = undefined
      const text = extractTextFromBlocks(event.data['content'])
      const attachments = extractAttachmentsFromBlocks(event.data['content'], mediaCtx)
      const source = event.data['source'] as { kind?: string; callId?: string; outcome?: string } | undefined
      if (source?.kind === 'user' && (text || attachments.length > 0)) {
        messages.push({
          id: `usr-${event.seq}`,
          seq: event.seq,
          role: 'user',
          time: event.time,
          text,
          ...(attachments.length > 0 ? { attachments } : {}),
        })
      } else if (source?.kind === 'user-question-reply') {
        let parsedPayload: { kind?: unknown; answers?: unknown } | undefined
        try {
          parsedPayload = JSON.parse(text) as { kind?: unknown; answers?: unknown }
        } catch {
          parsedPayload = undefined
        }
        const cid = typeof source.callId === 'string' ? source.callId : undefined
        const formatted = parsedPayload?.kind === 'answer_to_pending_question'
          ? formatQuestionReplyText(cid ? askedQuestionsByCallId.get(cid) : undefined, parsedPayload.answers)
          : undefined
        if (formatted) {
          messages.push({
            id: `usr-${event.seq}`,
            seq: event.seq,
            role: 'user',
            time: event.time,
            text: formatted.text,
            questionReply: {
              ...(cid ? { callId: cid } : {}),
              items: formatted.items,
            },
          })
        } else if (text.trim()) {
          messages.push({
            id: `usr-${event.seq}`,
            seq: event.seq,
            role: 'user',
            time: event.time,
            text,
          })
        }
      }
    } else if (event.type === 'assistant/chunk') {
      const chunk = event.data['chunk'] as { type?: string; text?: string } | undefined
      if (chunk?.type === 'text-delta' && chunk.text) {
        const messageId = event.data['messageId']
        if (typeof messageId === 'string' && messageId) {
          activeAssistant = appendIdentifiedAcpText(messages, messageId, chunk.text, event.time, event.seq)
        } else {
          const target = ensureAssistant(event.seq, event.time)
          activeAssistant = { ...target, text: target.text + chunk.text }
          messages[messages.length - 1] = activeAssistant
        }
      } else if (chunk?.type === 'reasoning-delta' && chunk.text) {
        const target = ensureAssistant(event.seq, event.time)
        activeAssistant = { ...target, reasoning: (target.reasoning ?? '') + chunk.text }
        messages[messages.length - 1] = activeAssistant
      }
    } else if (event.type === 'assistant/message') {
      const msg = event.data['message'] as { content?: Array<{ type?: string; text?: string }> } | undefined
      let text = ''
      let reasoning = ''
      for (const block of msg?.content ?? []) {
        if (block.type === 'text' && block.text) text += block.text
        else if (block.type === 'reasoning' && block.text) reasoning += block.text
      }
      const attachments = extractAttachmentsFromBlocks(msg?.content, mediaCtx).filter(att => att.kind === 'image')
      const cleanText = text.trim() ? text : ''
      if (cleanText || reasoning || attachments.length > 0 || activeAssistant) {
        const target = ensureAssistant(event.seq, event.time)
        const nextAttachments = attachments.length > 0
          ? mergeChatAttachments(target.attachments, attachments)
          : target.attachments
        activeAssistant = {
          ...target,
          text: cleanText || target.text,
          reasoning: reasoning || target.reasoning,
          ...(nextAttachments ? { attachments: nextAttachments } : {}),
          isStreaming: false,
        }
        messages[messages.length - 1] = activeAssistant
      }
    } else if (event.type === 'tool/call') {
      if (event.data['name'] === 'ask_user_question' && typeof event.data['callId'] === 'string') {
        try {
          const parsedArgs = JSON.parse(String(event.data['arguments'] ?? '{}')) as { questions?: unknown }
          if (Array.isArray(parsedArgs.questions)) {
            askedQuestionsByCallId.set(event.data['callId'], parsedArgs.questions as AskQuestionItem[])
          }
        } catch { /* ignore malformed arguments */ }
      }
      const target = ensureAssistant(event.seq, event.time)
      const toolCalls = [
        ...(target.toolCalls ?? []),
        {
          callId: String(event.data['callId'] ?? event.seq),
          name: String(event.data['name'] ?? 'tool'),
          argumentsRaw: String(event.data['arguments'] ?? '{}'),
          status: 'running' as const,
        },
      ]
      activeAssistant = { ...target, toolCalls }
      messages[messages.length - 1] = activeAssistant
    } else if (event.type === 'tool/result') {
      const updated = applyToolResult(messages, event.data, mediaCtx)
      if (updated && activeAssistant && updated.id === activeAssistant.id) {
        activeAssistant = messages[messages.length - 1]
      }
    } else if (event.type === 'deliverables/presented') {
      const files = Array.isArray(event.data['files']) ? event.data['files'] : []
      const presentedImages: ChatAttachmentItem[] = []
      for (const rawFile of files) {
        if (!rawFile || typeof rawFile !== 'object') continue
        const file = rawFile as { path?: unknown; description?: unknown }
        if (typeof file.path !== 'string' || !isImageFilePath(file.path)) continue
        const cleanPath = file.path.trim()
        const desc = typeof file.description === 'string' && file.description.trim() ? file.description.trim() : undefined
        presentedImages.push({
          kind: 'image',
          name: desc || basenameOfPath(cleanPath),
          filePath: cleanPath,
          ...(mediaCtx ? { previewUrl: buildNodeMediaUrl({ ...mediaCtx, path: cleanPath }) } : {}),
        })
      }
      if (presentedImages.length > 0) {
        const target = ensureAssistant(event.seq, event.time)
        const nextAttachments = mergeChatAttachments(target.attachments, presentedImages)
        activeAssistant = {
          ...target,
          ...(nextAttachments ? { attachments: nextAttachments } : {}),
        }
        messages[messages.length - 1] = activeAssistant
      }
    } else if (event.type === 'todo/write') {
      const list = event.data['todos'] as TodoEntry[] | undefined
      if (Array.isArray(list)) todos = list
    } else if (event.type === 'goal/change') {
      if (event.data['operation'] === 'clear') {
        goal = null
      } else {
        const nextGoal = parseNativeGoal(event.data)
        if (nextGoal !== undefined) goal = nextGoal
      }
    } else if (event.type === 'model/selection') {
      const sel = projectModelSelection(event.data)
      if (sel) modelSelection = sel
    } else if (event.type === 'request/header') {
      const header = event.data['header'] as { config?: unknown } | undefined
      const sel = projectModelSelection(header?.config)
      if (sel) modelSelection = sel
    } else if (event.type === 'turn/start') {
      finalizeOpenAssistants(messages)
      activeAssistant = undefined
    } else if (event.type === 'turn/end') {
      finalizeOpenAssistants(messages)
      activeAssistant = undefined
      const reason = event.data['reason'] as { kind?: string; error?: { message?: string } } | undefined
      if (reason?.kind === 'error') {
        messages.push({
          id: `err-${event.seq}`,
          seq: event.seq,
          role: 'system-notice',
          noticeKind: 'error',
          time: event.time,
          text: reason.error?.message ?? 'Turn failed with an error.',
        })
      } else if (reason?.kind === 'max-tokens') {
        messages.push({
          id: `max-${event.seq}`,
          seq: event.seq,
          role: 'system-notice',
          noticeKind: 'max-tokens',
          time: event.time,
          text: '回答已在单次输出上限处停止，可发送“继续”接着输出。',
        })
      }
    }
  }

  if (!running) finalizeOpenAssistants(messages)
  return {
    messages,
    todos,
    ...(goal !== undefined ? { goal } : {}),
    ...(modelSelection !== undefined ? { modelSelection } : {}),
  }
}

export const useHubStore = defineStore('hub', () => {
  const savedBaseUrl = localStorage.getItem('dsh_hub_url') ?? ''
  const savedToken = localStorage.getItem('dsh_hub_token') ?? ''
  localStorage.removeItem('dsh_hub_demo')

  const hubBaseUrl = ref(savedBaseUrl)
  const webToken = ref(savedToken)
  const hubConnected = ref(false)
  const connectionError = ref<string | undefined>()

  const authChecked = ref(false)
  const authRequiresLogin = ref(false)
  const userAuthEnabled = ref(false)
  const hasUsers = ref(true)
  const currentUser = ref<PublicUserView | null>(null)
  const usersList = ref<PublicUserView[]>([])
  const apiKeys = ref<ApiKeyInfo[]>([])
  const configApiKeyCount = ref(0)
  const externalApiKeys = ref<ExternalApiKeyInfo[]>([])
  const externalApiKeysAvailable = ref(true)

  const client = new HubClient({ baseUrl: hubBaseUrl.value, token: webToken.value }, notifyNodeOffline, handleAuthExpired)
  let stopEvents: (() => void) | undefined
  let homeRedirectTimer: ReturnType<typeof setTimeout> | undefined
  let offlineNoticeTimer: ReturnType<typeof setTimeout> | undefined
  const offlineNotifiedNodeIds = new Set<string>()

  const nodes = ref<HubNodeInfo[]>([])
  const nodesLoading = ref(true)
  const serverSessionLoads = ref(new Map<string,
    { status: 'loading' | 'loaded' } | { status: 'error'; message: string }
  >())
  const sessionListRequests = new Map<string, { controller: AbortController; promise: Promise<void> }>()
  let allSessionsRequest: { controller: AbortController; promise: Promise<void> } | undefined
  let allSessionsRefreshTimer: ReturnType<typeof setTimeout> | undefined
  let lastAllSessionsLoadedAt = 0
  const sessionsMap = ref<Map<string, HubSessionView>>(new Map())
  const coordinatorMessages = ref<CoordinatorMessage[]>([])
  const coordinatorRemoteMessages = ref<CoordinatorMessage[]>([])
  const coordinatorBusy = ref(false)
  const coordinatorTasks = ref<MaisTask[]>([])
  const coordinatorSchedules = ref<MaisSchedule[]>([])
  const coordinatorSchedulesLoading = ref(false)
  const coordinatorSchedulesError = ref<string>()
  const coordinatorSchedulePending = ref<string>()
  const coordinatorTasksLoading = ref(false)
  const coordinatorTasksError = ref<string>()
  const coordinatorState = ref<CoordinatorStatus>()
  const coordinatorRunsLoading = ref(false)
  const coordinatorRunsError = ref<string>()
  const coordinatorCancelNotice = ref<string>()
  const coordinatorLocalId = ref<string>()
  const coordinatorActiveId = computed(() => coordinatorLocalId.value ?? coordinatorState.value?.activeRequestId ?? null)
  const maisBotSessions = ref<MaisBotJoinedSession[]>([])
  const maisBotSessionsLoading = ref(false)
  const maisBotAccessAvailable = ref<boolean | null>(null)
  const maisBotSessionsError = ref<string>()
  const maisBotSendBusy = ref(false)
  const recentBots = ref<RecentBotRecord[]>([])
  let loadedRecentBotsKey: string | undefined
  let recentBotsFetchRequest: AbortController | undefined
  let recentBotsMutationEpoch = 0
  const maisBotModelConfig = ref<MaisBotModelConfig | undefined>()
  const maisBotModelError = ref<string>()
  const maisBotModelSaving = ref(false)
  const maisBotModelLoading = ref(false)
  const maisNativeWeb = ref<MaisNativeWebState>({ kind: 'pending' })
  const nativeChat = reactive(useMaisNativeChat(computed(() => maisNativeWeb.value.kind === 'native'
    ? maisNativeChatEndpoint(hubBaseUrl.value) : undefined), nativeWebAuthMatchesStorage))
  const groupChat = reactive(useGroupChat(hubBaseUrl))
  watch(() => currentUser.value?.username, (username, previous) => {
    if (previous !== undefined && username !== previous) groupChat.closeGroup()
  })
  const legacyMainMessages = computed(() => [...coordinatorMessages.value, ...coordinatorRemoteMessages.value]
    .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id, undefined, { numeric: true })))
  const mainChatMessages = computed<readonly CoordinatorMessage[]>(() => maisNativeWeb.value.kind === 'native'
    ? [...nativeChat.messages.map(message => ({
          id: message.id,
          role: message.role,
          text: message.text,
          time: message.time,
          ...(message.attachments?.length ? { attachments: [...message.attachments] } : {}),
          ...(message.isSteer ? { isSteer: true } : {}),
          ...(message.steerError ? { steerError: message.steerError } : {}),
          ...(message.steerPending ? { steerPending: true } : {}),
        })),
        ...coordinatorRemoteMessages.value].sort((a, b) => a.time - b.time)
    : legacyMainMessages.value)
  let nativeWebRequest: AbortController | undefined
  let hubConnectEpoch = 0
  let maisBotModelRequest: AbortController | undefined
  let maisBotModelSaveRequest: AbortController | undefined
  let coordinatorRequest: AbortController | undefined
  let tasksRequest: AbortController | undefined
  let schedulesRequest: AbortController | undefined
  let scheduleUpdateRequest: AbortController | undefined
  let runsRequest: AbortController | undefined
  let cancelRequest: AbortController | undefined
  let maisBotSessionsRequest: AbortController | undefined
  let maisBotSendRequest: AbortController | undefined
  let coordinatorMessageSeq = 0
  let mentionSyncTimer: ReturnType<typeof setInterval> | undefined
  const mentionSyncInFlight = new Set<string>()
  const mentionObservedRunning = new Set<string>()
  let activeMentionSyncPromise: Promise<void> | undefined
  let mentionSyncResyncRequested = false
  let loadedMentionKey: string | undefined

  function legacyMentionStorageKey(): string {
    const base = hubBaseUrl.value.trim() || 'same-origin'
    const owner = currentUser.value?.username || 'anon'
    return `dsh_mais_remote_msgs:${base}:${owner}`
  }

  function mentionStorageKey(): string {
    // v2 ignores pre-native mention-history cache left over from the old
    // coordinator chat, which otherwise leaks into the native main transcript.
    return `dsh_mais_remote_msgs:v2:${legacyMentionStorageKey().slice('dsh_mais_remote_msgs:'.length)}`
  }

  function recentBotsStorageKey(): string {
    const base = hubBaseUrl.value.trim() || 'same-origin'
    const owner = currentUser.value?.username || 'anon'
    return `dsh_hub_recent_bots:v1:${base}:${owner}`
  }

  function writeRecentBotsCache(): void {
    try {
      localStorage?.setItem?.(recentBotsStorageKey(), JSON.stringify(recentBots.value))
    } catch {
      // Ignore storage quota / private mode failures
    }
  }

  function serializeRecentBotForServer(record: RecentBotRecord): RecentBotRecord {
    const pickStr = (value: string | undefined, maxLen: number): string | undefined => {
      const trimmed = value?.trim()
      return trimmed ? trimmed.slice(0, maxLen) : undefined
    }
    const pickTs = (value: number | undefined): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8.64e15
        ? Math.trunc(value)
        : undefined
    const title = pickStr(record.title, 256)
    const serverName = pickStr(record.serverName, 256)
    const modelLabel = pickStr(record.modelLabel, 256)
    const cwd = pickStr(record.cwd, 1024)
    const summaryText = pickStr(record.summaryText, 512)
    const lastMessageText = pickStr(record.lastMessageText, 512)
    const lastMessageAt = pickTs(record.lastMessageAt)
    const updatedAt = pickTs(record.updatedAt)
    return {
      serverId: record.serverId.trim().slice(0, 128),
      sessionId: record.sessionId.trim().slice(0, 128),
      openedAt: pickTs(record.openedAt) ?? Date.now(),
      ...(title ? { title } : {}),
      ...(serverName ? { serverName } : {}),
      ...(modelLabel ? { modelLabel } : {}),
      ...(cwd ? { cwd } : {}),
      ...(summaryText ? { summaryText } : {}),
      ...(lastMessageText ? { lastMessageText } : {}),
      ...(lastMessageAt ? { lastMessageAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  async function refreshRecentBotsFromServer(): Promise<void> {
    if (!currentUser.value) return
    recentBotsFetchRequest?.abort()
    const request = recentBotsFetchRequest = new AbortController()
    const key = recentBotsStorageKey()
    const startEpoch = recentBotsMutationEpoch
    try {
      const res = await client.fetchMaisBotRecentBots(request.signal).catch(() => undefined)
      if (
        !res
        || !Array.isArray(res.items)
        || request.signal.aborted
        || recentBotsFetchRequest !== request
        || recentBotsStorageKey() !== key
        || recentBotsMutationEpoch !== startEpoch
      ) {
        return
      }
      recentBots.value = parseStoredRecentBots(res.items, MAX_RECENT_BOTS)
      writeRecentBotsCache()
    } finally {
      if (recentBotsFetchRequest === request) recentBotsFetchRequest = undefined
    }
  }

  function loadRecentBots(force = false): void {
    const key = recentBotsStorageKey()
    if (!force && loadedRecentBotsKey === key) return
    loadedRecentBotsKey = key
    try {
      const raw = localStorage?.getItem?.(key)
      recentBots.value = raw ? parseStoredRecentBots(JSON.parse(raw) as unknown, MAX_RECENT_BOTS) : []
    } catch {
      recentBots.value = []
    }
    if (currentUser.value) {
      void refreshRecentBotsFromServer()
    }
  }

  function recordRecentBot(
    input: Omit<RecentBotRecord, 'openedAt'> & { readonly openedAt?: number },
  ): void {
    loadRecentBots()
    const k = sessionKey(input.serverId, input.sessionId)
    const live = sessionsMap.value.get(k)
    const joined = maisBotSessions.value.find(
      item => item.serverId === input.serverId && item.sessionId === input.sessionId,
    )
    const node = nodes.value.find(n => n.serverId === input.serverId)
    const enriched: Omit<RecentBotRecord, 'openedAt'> & { readonly openedAt?: number } = {
      ...input,
      title: input.title ?? live?.title ?? joined?.label,
      serverName: input.serverName ?? live?.serverName ?? node?.displayName,
      modelLabel: input.modelLabel ?? live?.modelLabel,
      cwd: input.cwd ?? live?.cwd,
      summaryText: input.summaryText ?? live?.summaryText,
      lastMessageText: input.lastMessageText ?? live?.lastMessageText,
      lastMessageAt: input.lastMessageAt ?? live?.lastMessageAt,
      updatedAt: input.updatedAt ?? live?.updatedAt,
    }
    recentBots.value = upsertRecentBotRecord(recentBots.value, enriched, MAX_RECENT_BOTS)
    writeRecentBotsCache()
    const epoch = ++recentBotsMutationEpoch
    const key = recentBotsStorageKey()
    const merged = recentBots.value.find(item => sessionKey(item.serverId, item.sessionId) === k)
    if (currentUser.value && merged) {
      void client.saveMaisBotRecentBot(serializeRecentBotForServer(merged))
        .then((res) => {
          if (res && Array.isArray(res.items) && recentBotsStorageKey() === key && recentBotsMutationEpoch === epoch) {
            recentBots.value = parseStoredRecentBots(res.items, MAX_RECENT_BOTS)
            writeRecentBotsCache()
          }
        })
        .catch(() => undefined)
    }
  }

  function syncRecentBotSnapshot(session: HubSessionView): void {
    const idx = recentBots.value.findIndex(
      item => item.serverId === session.serverId && item.sessionId === session.sessionId,
    )
    if (idx < 0) return
    const prev = recentBots.value[idx]!
    const next: RecentBotRecord = {
      ...prev,
      ...(session.title?.trim() ? { title: session.title.trim() } : {}),
      ...(session.serverName?.trim() ? { serverName: session.serverName.trim() } : {}),
      ...(session.modelLabel?.trim() ? { modelLabel: session.modelLabel.trim() } : {}),
      ...(session.cwd?.trim() ? { cwd: session.cwd.trim() } : {}),
      ...(session.summaryText?.trim() ? { summaryText: session.summaryText.trim() } : {}),
      ...(session.lastMessageText?.trim() ? { lastMessageText: session.lastMessageText.trim() } : {}),
      ...(session.lastMessageAt ? { lastMessageAt: session.lastMessageAt } : {}),
      ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
    }
    if (
      next.title === prev.title
      && next.serverName === prev.serverName
      && next.modelLabel === prev.modelLabel
      && next.cwd === prev.cwd
      && next.summaryText === prev.summaryText
      && next.lastMessageText === prev.lastMessageText
      && next.lastMessageAt === prev.lastMessageAt
      && next.updatedAt === prev.updatedAt
    ) {
      return
    }
    const copy = [...recentBots.value]
    copy[idx] = next
    recentBots.value = copy
    writeRecentBotsCache()
    if (currentUser.value) {
      void client.saveMaisBotRecentBot(serializeRecentBotForServer(next)).catch(() => undefined)
    }
  }

  function removeRecentBot(
    target: string | { readonly serverId: string; readonly sessionId: string },
  ): void {
    loadRecentBots()
    let serverId: string
    let sessionId: string
    let key: string
    if (typeof target === 'string') {
      key = target
      const sep = target.indexOf('::')
      serverId = sep >= 0 ? target.slice(0, sep) : ''
      sessionId = sep >= 0 ? target.slice(sep + 2) : ''
    } else {
      serverId = target.serverId
      sessionId = target.sessionId
      key = sessionKey(serverId, sessionId)
    }
    const next = recentBots.value.filter(item => sessionKey(item.serverId, item.sessionId) !== key)
    if (next.length === recentBots.value.length) return
    recentBots.value = next
    writeRecentBotsCache()
    ++recentBotsMutationEpoch
    if (currentUser.value && serverId.trim() && sessionId.trim()) {
      void client.removeMaisBotRecentBot({ serverId: serverId.trim(), sessionId: sessionId.trim() }).catch(() => undefined)
    }
  }

  function clearRecentBots(): void {
    loadRecentBots()
    if (recentBots.value.length === 0) return
    recentBots.value = []
    writeRecentBotsCache()
    ++recentBotsMutationEpoch
    if (currentUser.value) {
      void client.clearMaisBotRecentBots().catch(() => undefined)
    }
  }

  function serializeMentionForServer(item: CoordinatorMessage): CoordinatorMessage {
    return {
      id: item.id.slice(0, 120),
      role: item.role,
      text: item.text.slice(0, 32_000),
      ...(item.badge !== undefined ? { badge: item.badge.slice(0, 200) } : {}),
      ...(item.thinkingAgent !== undefined ? { thinkingAgent: item.thinkingAgent.slice(0, 200) } : {}),
      ...(item.mentionState !== undefined ? { mentionState: item.mentionState } : {}),
      ...(item.shareId !== undefined ? { shareId: item.shareId } : {}),
      ...(item.promptText !== undefined ? { promptText: item.promptText.slice(0, 8000) } : {}),
      ...(item.baselineSeq !== undefined ? { baselineSeq: Math.max(0, Math.trunc(item.baselineSeq)) } : {}),
      ...(item.mentions?.length ? { mentions: item.mentions.slice(0, 20).map(m => m.slice(0, 200)) } : {}),
      ...(item.sessionTarget ? { sessionTarget: item.sessionTarget } : {}),
      time: Math.max(0, Math.trunc(item.time)),
    }
  }

  function writeMentionLocalCache(): void {
    try {
      localStorage?.setItem?.(
        mentionStorageKey(),
        JSON.stringify(coordinatorRemoteMessages.value.slice(-100)),
      )
    } catch {
      // Ignore storage quota or stubbed test localStorage without setItem.
    }
  }

  function persistMentionHistory(changedItems?: readonly CoordinatorMessage[]): void {
    writeMentionLocalCache()
    if (changedItems?.length && currentUser.value) {
      void client.saveMaisBotMentionRecords(changedItems.map(serializeMentionForServer)).catch(() => undefined)
    }
  }

  function stopMentionSyncTimer(): void {
    if (mentionSyncTimer !== undefined) {
      clearInterval(mentionSyncTimer)
      mentionSyncTimer = undefined
    }
  }

  function parseStoredMentionItems(raw: unknown): CoordinatorMessage[] {
    if (!Array.isArray(raw)) return []
    return raw.filter((item): item is CoordinatorMessage => (
      Boolean(item)
      && typeof item === 'object'
      && typeof (item as CoordinatorMessage).id === 'string'
      && ((item as CoordinatorMessage).role === 'user' || (item as CoordinatorMessage).role === 'assistant')
      && typeof (item as CoordinatorMessage).text === 'string'
      && typeof (item as CoordinatorMessage).time === 'number'
    ))
  }

  async function refreshMentionHistoryFromServer(): Promise<void> {
    if (!currentUser.value) return
    const key = mentionStorageKey()
    const res = await client.fetchMaisBotMentionHistory().catch(() => undefined)
    if (!res || !Array.isArray(res.items) || mentionStorageKey() !== key) return
    const serverItems = parseStoredMentionItems(res.items)
    const mergedMap = new Map<string, CoordinatorMessage>()
    for (const item of serverItems) mergedMap.set(item.id, item)

    const missingOnServer: CoordinatorMessage[] = []
    for (const localItem of coordinatorRemoteMessages.value) {
      const existing = mergedMap.get(localItem.id)
      if (!existing) {
        mergedMap.set(localItem.id, localItem)
        missingOnServer.push(localItem)
      } else if (existing.mentionState === 'thinking' && localItem.mentionState && localItem.mentionState !== 'thinking') {
        mergedMap.set(localItem.id, localItem)
        missingOnServer.push(localItem)
      }
    }

    coordinatorRemoteMessages.value = [...mergedMap.values()]
      .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id, undefined, { numeric: true }))
      .slice(-100)
    writeMentionLocalCache()

    if (missingOnServer.length > 0) {
      for (let i = 0; i < missingOnServer.length; i += 50) {
        const batch = missingOnServer.slice(i, i + 50).map(serializeMentionForServer)
        void client.saveMaisBotMentionRecords(batch).catch(() => undefined)
      }
    }
    if (coordinatorRemoteMessages.value.some(m => m.mentionState === 'thinking' && m.sessionTarget)) {
      ensureMentionSyncTimer()
      void syncPendingMentionMessages()
    }
  }

  function loadMentionHistory(force = false): void {
    const key = mentionStorageKey()
    if (!force && loadedMentionKey === key) return
    loadedMentionKey = key
    try {
      localStorage?.removeItem?.(legacyMentionStorageKey())
      const raw = localStorage?.getItem?.(key)
      const hydrated = raw ? parseStoredMentionItems(JSON.parse(raw) as unknown) : []
      coordinatorRemoteMessages.value = hydrated.slice(-100)
      if (coordinatorRemoteMessages.value.some(m => m.mentionState === 'thinking' && m.sessionTarget)) {
        ensureMentionSyncTimer()
        void syncPendingMentionMessages()
      }
    } catch {
      coordinatorRemoteMessages.value = []
    }
    if (currentUser.value) {
      void refreshMentionHistoryFromServer()
    }
  }

  function extractReplyAfterPrompt(
    messages: ReadonlyArray<{ readonly seq?: number; readonly role: string; readonly text: string }>,
    promptText?: string,
    baselineSeq?: number,
  ): string {
    const targetPrompt = promptText?.trim()
    let startIdx = -1
    if (targetPrompt) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!
        if (baselineSeq !== undefined && typeof m.seq === 'number' && m.seq <= baselineSeq) continue
        if (m.role === 'user' && m.text.trim() === targetPrompt) {
          startIdx = i
          break
        }
      }
    } else {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!
        if (baselineSeq !== undefined && typeof m.seq === 'number' && m.seq <= baselineSeq) continue
        if (m.role === 'user') {
          startIdx = i
          break
        }
      }
    }
    if (startIdx < 0) return ''
    const replies: string[] = []
    for (let i = startIdx + 1; i < messages.length; i++) {
      const m = messages[i]!
      if (m.role === 'user') break
      if (m.role === 'assistant' && m.text.trim()) {
        replies.push(m.text.trim())
      }
    }
    return replies.join('\n\n')
  }

  function ensureMentionSyncTimer(): void {
    if (mentionSyncTimer !== undefined) return
    mentionSyncTimer = setInterval(() => {
      void syncPendingMentionMessages()
    }, 1800)
  }

  async function syncPendingMentionMessages(): Promise<void> {
    if (activeMentionSyncPromise) {
      mentionSyncResyncRequested = true
      return activeMentionSyncPromise
    }
    const run = async (): Promise<void> => {
      const pending = coordinatorRemoteMessages.value.filter(
        m => m.mentionState === 'thinking' && m.thinkingAgent && m.sessionTarget,
      )
      if (pending.length === 0) {
        stopMentionSyncTimer()
        return
      }
      ensureMentionSyncTimer()
      await Promise.all(pending.map(async (msg) => {
        if (mentionSyncInFlight.has(msg.id) || !msg.sessionTarget || !msg.thinkingAgent) return
        mentionSyncInFlight.add(msg.id)
        try {
          const target = msg.sessionTarget
          const node = nodes.value.find(item => item.serverId === target.serverId)
          if (node && node.status !== 'online') return
          const queuedOffline = msg.text.includes('已离线排队，节点上线后处理')
          const k = sessionKey(target.serverId, target.sessionId)
          const live = sessionsMap.value.get(k)
          if (live?.statusCategory === 'running') mentionObservedRunning.add(msg.id)

          const updateMsg = (patch: Partial<CoordinatorMessage>): void => {
            const idx = coordinatorRemoteMessages.value.findIndex(item => item.id === msg.id)
            if (idx < 0) return
            const curItem = coordinatorRemoteMessages.value[idx]!
            if (curItem.mentionState !== 'thinking') return
            const updated = { ...curItem, ...patch }
            const nextList = [...coordinatorRemoteMessages.value]
            nextList[idx] = updated
            coordinatorRemoteMessages.value = nextList
            persistMentionHistory([updated])
          }

          if (live?.statusCategory === 'error') {
            updateMsg({
              mentionState: 'error',
              badge: msg.thinkingAgent,
              text: live.lastError || `${msg.thinkingAgent} 执行异常，请查看原会话。`,
            })
            return
          }
          if (live?.statusCategory === 'pending') {
            updateMsg({
              mentionState: 'pending',
              badge: msg.thinkingAgent,
              text: `${msg.thinkingAgent} 等待确认中，请查看原会话。`,
            })
            return
          }

          const brief = msg.shareId
            ? await client.getMaisBotSessionMessages(msg.shareId, 15).catch(() => undefined)
            : undefined
          if (brief?.running) mentionObservedRunning.add(msg.id)

          let isRunning = brief?.running ?? live?.running ?? false
          let replyText = brief ? extractReplyAfterPrompt(brief.messages, msg.promptText, msg.baselineSeq) : ''

          if (!replyText && (!brief || !isRunning)) {
            const hist = await client.callRpc<{
              events: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>
            }>(target.serverId, 'session.history', { sessionId: target.sessionId, maxMessages: 16 }).catch(() => undefined)
            if (hist?.events) {
              const folded = foldRawEventsToTimeline(hist.events, isRunning)
              replyText = extractReplyAfterPrompt(folded.messages, msg.promptText, msg.baselineSeq)
            }
          }

          if (live && brief && live.running !== brief.running) {
            sessionsMap.value.set(k, {
              ...live,
              running: brief.running,
              stepLabel: brief.running ? '运行中…' : '空闲',
              statusCategory: deriveStatusCategory({
                running: brief.running,
                pendingApproval: live.pendingApproval,
                pendingQuestion: live.pendingQuestion,
                lastError: brief.running ? undefined : live.lastError,
              }),
            })
          }

          if (!isRunning && replyText) {
            updateMsg({
              mentionState: 'done',
              badge: msg.thinkingAgent,
              text: replyText,
            })
          } else if (!isRunning && (mentionObservedRunning.has(msg.id) || (!queuedOffline && Date.now() - msg.time >= 3000))) {
            updateMsg({
              mentionState: 'done',
              badge: msg.thinkingAgent,
              text: `${msg.thinkingAgent} 已完成处理。`,
            })
          }
        } finally {
          mentionSyncInFlight.delete(msg.id)
        }
      }))
      if (!coordinatorRemoteMessages.value.some(m => m.mentionState === 'thinking' && m.sessionTarget)) {
        stopMentionSyncTimer()
      }
    }

    let promise: Promise<void> | undefined
    promise = (async () => {
      try {
        do {
          mentionSyncResyncRequested = false
          await run()
        } while (
          mentionSyncResyncRequested
          && coordinatorRemoteMessages.value.some(m => m.mentionState === 'thinking' && m.sessionTarget)
        )
      } finally {
        if (activeMentionSyncPromise === promise) {
          activeMentionSyncPromise = undefined
        }
      }
    })()
    activeMentionSyncPromise = promise
    return promise
  }

  const activeSessionKey = ref<string | null>(null)
  const coordinatorDispatchedKeys = ref<Set<string>>(new Set())
  const showOfflineNotice = ref(false)
  const homeRedirectNotice = ref<string | undefined>()
  const statusFilter = ref<'all' | SessionStatusCategory>('all')
  const serverFilter = ref<string>('all')
  const searchQuery = ref('')
  const isDrawerOpen = ref(false)

  const sessions = computed(() => {
    return [...sessionsMap.value.values()]
      .filter(s => !s.blank)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  })

  // Keep internal sessions in the store for coordination, not in workspace lists.
  const workspaceSessions = computed(() => sessions.value.filter(isWorkspaceVisibleSession))

  const searchedSessions = computed(() => {
    const q = searchQuery.value.trim().toLowerCase()
    return workspaceSessions.value.filter((s) => {
      if (serverFilter.value !== 'all' && s.serverId !== serverFilter.value) return false
      if (!q) return true
      return (
        (s.title ?? '').toLowerCase().includes(q)
        || s.serverName.toLowerCase().includes(q)
        || (s.cwd ?? '').toLowerCase().includes(q)
        || s.summaryText.toLowerCase().includes(q)
      )
    })
  })

  const filteredSessions = computed(() => searchedSessions.value.filter((session) =>
    statusFilter.value === 'all' || session.statusCategory === statusFilter.value,
  ))

  // The home canvas groups visible sessions by title.
  const sessionTitleGroups = computed(() => groupSessionsByTitle(searchedSessions.value))

  // Filter individual sessions first so a match isn't hidden behind a newer
  // member that doesn't match (e.g. an older session with a pending approval).
  const filteredSessionGroups = computed(() => statusFilter.value === 'all'
    ? sessionTitleGroups.value
    : groupSessionsByTitle(filteredSessions.value),
  )

  const activeSession = computed(() =>
    activeSessionKey.value ? sessionsMap.value.get(activeSessionKey.value) ?? null : null,
  )

  watch(() => activeSession.value?.serverId, dismissOfflineNotice, { flush: 'sync' })
  watch([() => currentUser.value?.username, () => currentUser.value?.createdAt, hubBaseUrl, webToken, authRequiresLogin],
    resetMaisNativeWeb, { flush: 'sync' })
  if (typeof window !== 'undefined') window.addEventListener('storage', onNativeWebStorageChange)
  onScopeDispose(() => {
    if (typeof window !== 'undefined') window.removeEventListener('storage', onNativeWebStorageChange)
    stopEvents?.()
    resetServerSessionLoads()
    dismissOfflineNotice()
    cancelHomeRedirect()
    resetCoordinatorView()
  })

  const statusCounts = computed(() => {
    const base = serverFilter.value === 'all'
      ? workspaceSessions.value
      : workspaceSessions.value.filter(s => s.serverId === serverFilter.value)
    return {
      all: base.length,
      running: base.filter(s => s.statusCategory === 'running').length,
      pending: base.filter(s => s.statusCategory === 'pending').length,
      error: base.filter(s => s.statusCategory === 'error').length,
      idle: base.filter(s => s.statusCategory === 'idle').length,
    }
  })

  const titleGroupStatusCounts = computed(() => {
    const base = sessionTitleGroups.value
    const hasStatus = (status: SessionStatusCategory) =>
      (group: (typeof base)[number]) => group.sessions.some(session => session.statusCategory === status)
    return {
      all: base.length,
      running: base.filter(hasStatus('running')).length,
      pending: base.filter(hasStatus('pending')).length,
      error: base.filter(hasStatus('error')).length,
    }
  })

  const onlineNodesCount = computed(() => nodes.value.filter(n => n.status === 'online').length)

  const avatarMood = computed<SessionStatusCategory>(() => {
    if (statusCounts.value.error > 0) return 'error'
    if (statusCounts.value.pending > 0) return 'pending'
    if (statusCounts.value.running > 0) return 'running'
    return 'idle'
  })

  const moodSubtitle = computed(() => {
    switch (avatarMood.value) {
      case 'running':
        return `${statusCounts.value.running} 个任务执行中`
      case 'pending':
        return `${statusCounts.value.pending} 项操作待确认`
      case 'error':
        return `${statusCounts.value.error} 项异常需处理`
      default:
        return `${onlineNodesCount.value}/${nodes.value.length} 台服务器在线`
    }
  })

  const steeringQueueIds = new Map<string, Set<string>>()

  function syncVisibleQueue(k: string, incoming: QueuedMessageItem[]): QueuedMessageItem[] {
    const ids = steeringQueueIds.get(k)
    return incoming.filter(item => item.placement !== 'steering' && !(ids && ids.has(item.id)))
  }

  function projectSteerQueueState(
    k: string,
    incoming: QueuedMessageItem[],
    currentMessages: ChatTimelineNode[],
  ): { queue: QueuedMessageItem[]; messages: ChatTimelineNode[] } {
    const queue = syncVisibleQueue(k, incoming)
    const steerItems = incoming.filter(item => item.placement === 'steering')
    const steerIds = new Set(steerItems.map(item => item.id))
    const steeringIds = steeringQueueIds.get(k)
    const steerTexts = new Set(steerItems.map(item => item.text.trim()))
    const messages = currentMessages.filter((m) => {
      if (!m.steerPending || m.steerError || !m.id.startsWith('optimistic-user-steer-')) return true
      const suffix = m.id.slice('optimistic-user-steer-'.length)
      if (steerIds.has(suffix) || steeringIds?.has(suffix)) return true
      return steerTexts.has(m.text.trim())
    })
    const renames = new Map<string, string>()
    for (const item of steerItems) {
      const bubbleId = `optimistic-user-steer-${item.id}`
      if (messages.some(m => m.id === bubbleId)) continue
      const matchIdx = messages.findIndex(m => m.steerPending && !m.steerError && m.id.startsWith('optimistic-user-steer-') && m.text.trim() === item.text.trim())
      if (matchIdx >= 0) {
        const oldId = messages[matchIdx]!.id
        messages[matchIdx] = { ...messages[matchIdx]!, id: bubbleId }
        renames.set(oldId.slice('optimistic-user-steer-'.length), item.id)
      } else {
        messages.push({ id: bubbleId, seq: 0, role: 'user', time: Date.now(), text: item.text, isSteer: true, steerPending: true })
      }
    }
    if (renames.size > 0) {
      let ids = steeringQueueIds.get(k)
      if (!ids) {
        ids = new Set<string>()
        steeringQueueIds.set(k, ids)
      }
      for (const [from, to] of renames) {
        ids.delete(from)
        ids.add(to)
      }
    }
    return { queue, messages }
  }

  function upsertSessionFromSummary(s: HubSessionSummary): HubSessionView {
    const k = sessionKey(s.serverId, s.sessionId)
    const existing = sessionsMap.value.get(k)
    const node = nodes.value.find(n => n.serverId === s.serverId)
    const isPureAcp = node !== undefined && node.dshCapabilities === undefined
    const projValues = (s.projections as { values?: Record<string, unknown> } | undefined)?.values
    const projGoal = projValues && 'goal' in projValues ? parseNativeGoal(projValues['goal']) : undefined
    const projQueue = projValues && 'inbox' in projValues ? projectInboxQueue(projValues['inbox']) : undefined
    const projTodos = Array.isArray(projValues?.['todos']) ? (projValues['todos'] as TodoEntry[]) : undefined
    const projQuestion = projValues && 'userQuestions' in projValues
      ? mergeProjectedQuestion(existing?.pendingQuestion, projValues['userQuestions'], s.sessionId)
      : existing?.pendingQuestion
    const statusCategory = deriveStatusCategory({
      running: s.running,
      pendingApproval: existing?.pendingApproval,
      pendingQuestion: projQuestion,
      lastError: existing?.lastError,
    })
    const projModel = projectModelSelection(projValues?.['modelSelection'])
    const resolvedModels = mergeProjectedModels(existing?.models, projModel)
    const view: HubSessionView = {
      ...existing,
      ...s,
      key: k,
      icon: existing?.icon ?? deriveIcon(s.cwd, s.origin),
      category: s.agentPreset ? `Preset · ${s.agentPreset}` : (s.origin === 'subagent' ? '子代理' : isPureAcp ? 'ACP 会话' : 'DSH 会话'),
      modelLabel: resolvedModels?.current
        ? `${resolvedModels.current.model}`
        : (projModel?.model ?? existing?.modelLabel ?? (isPureAcp ? (node?.agentInfo?.name || 'acp-agent') : 'dsh-agent')),
      summaryText: existing?.summaryText || (s.cwd ? `工作目录：${s.cwd}` : `Session ${s.sessionId.slice(0, 8)}`),
      lastMessageText: existing?.lastMessageText,
      lastMessageAt: existing?.lastMessageAt,
      stepLabel: projQuestion ? '等待回答问题' : s.running ? '运行中…' : (existing?.stepLabel ?? '就绪'),
      statusCategory,
      pendingQuestion: projQuestion,
      models: resolvedModels,
      queue: syncVisibleQueue(k, projQueue ?? existing?.queue ?? []),
      goal: projGoal !== undefined ? projGoal : (existing?.goal ?? null),
      jobs: existing?.jobs ?? [],
      todos: projTodos ?? existing?.todos ?? [],
      messages: projQueue ? projectSteerQueueState(k, projQueue, existing?.messages ?? []).messages : (existing?.messages ?? []),
      hasMoreHistory: existing?.hasMoreHistory ?? false,
      historyLoaded: existing?.historyLoaded ?? false,
    }
    sessionsMap.value.set(k, view)
    return view
  }

  function dismissOfflineNotice(): void {
    showOfflineNotice.value = false
    if (offlineNoticeTimer) {
      clearTimeout(offlineNoticeTimer)
      offlineNoticeTimer = undefined
    }
  }

  function notifyNodeOffline(serverId: string): void {
    if (activeSession.value?.serverId !== serverId || offlineNotifiedNodeIds.has(serverId)) return
    offlineNotifiedNodeIds.add(serverId)
    showOfflineNotice.value = true
    if (offlineNoticeTimer) clearTimeout(offlineNoticeTimer)
    offlineNoticeTimer = setTimeout(dismissOfflineNotice, 4000)
  }

  function clearConnectionState(): void {
    ++hubConnectEpoch
    stopEvents?.()
    stopEvents = undefined
    closeActiveSession()
    nodes.value = []
    nodesLoading.value = false
    resetServerSessionLoads()
    sessionsMap.value.clear()
    resetPreviewFetches()
    resetCoordinatorView()
    offlineNotifiedNodeIds.clear()
    hubConnected.value = false
    dismissOfflineNotice()
  }

  function cancelHomeRedirect(): void {
    if (homeRedirectTimer !== undefined) clearTimeout(homeRedirectTimer)
    homeRedirectTimer = undefined
    homeRedirectNotice.value = undefined
  }

  function redirectToHome(message: string): void {
    if (homeRedirectNotice.value) {
      homeRedirectNotice.value = message
      return
    }
    clearConnectionState()
    homeRedirectNotice.value = message
    const base = resolveEffectiveBaseUrl('')
    const home = base ? `${base}/` : '/'
    homeRedirectTimer = setTimeout(() => {
      homeRedirectTimer = undefined
      if (typeof location !== 'undefined' && typeof location.replace === 'function') {
        location.replace(home)
      }
    }, 1000)
  }

  function handleAuthExpired(): void {
    const hadSession = Boolean(webToken.value || currentUser.value)
    if (hadSession) {
      webToken.value = ''
      localStorage.removeItem('dsh_hub_token')
      client.updateConfig({ baseUrl: hubBaseUrl.value, token: '' })
      currentUser.value = null
      redirectToHome('登录状态已失效，正在返回首页…')
      connectionError.value = '登录状态已失效，请重新登录或检查 Token'
    }
    authRequiresLogin.value = true
  }

  function handleUnexpectedDisconnect(): void {
    connectionError.value = 'Mais 连接已断开'
    redirectToHome('连接已断开，正在返回首页…')
  }

  function syncServerDisplayName(serverId: string, displayName: string): void {
    for (const [k, s] of sessionsMap.value.entries()) {
      if (s.serverId === serverId && s.serverName !== displayName) {
        sessionsMap.value.set(k, { ...s, serverName: displayName })
      }
    }
  }

  const NODE_APPEARANCE_STORAGE_KEY = 'dsh_hub_node_appearance'
  interface LocalNodeAppearance {
    botShape?: string
    botColor?: string
  }

  function loadLocalNodeAppearances(): Record<string, LocalNodeAppearance> {
    try {
      const raw = localStorage.getItem(NODE_APPEARANCE_STORAGE_KEY)
      if (!raw) return {}
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, LocalNodeAppearance>) : {}
    } catch {
      return {}
    }
  }

  const localNodeAppearances = ref<Record<string, LocalNodeAppearance>>(loadLocalNodeAppearances())

  function persistLocalNodeAppearances(): void {
    try {
      localStorage.setItem(NODE_APPEARANCE_STORAGE_KEY, JSON.stringify(localNodeAppearances.value))
    } catch {
      // Ignore storage quota / private mode failures
    }
  }

  function withNodeAppearance(node: HubNodeInfo): HubNodeInfo {
    const local = localNodeAppearances.value[node.serverId]
    if (!local) return node
    const botShape = node.botShape ?? local.botShape
    const botColor = node.botColor ?? local.botColor
    if (botShape === node.botShape && botColor === node.botColor) return node
    return {
      ...node,
      ...(botShape ? { botShape } : {}),
      ...(botColor ? { botColor } : {}),
    }
  }

  function applyNodeList(list: HubNodeInfo[]): void {
    nodes.value = list.map(withNodeAppearance)
  }

  function nodeAppearance(serverId: string): { readonly botShape?: string; readonly botColor?: string } {
    const node = nodes.value.find(n => n.serverId === serverId)
    const local = localNodeAppearances.value[serverId]
    return {
      botShape: node?.botShape ?? local?.botShape,
      botColor: node?.botColor ?? local?.botColor,
    }
  }

  function applyDownlinkEvent(event: HubDownlinkEvent): void {
    if (event.channel === 'hub') {
      if (event.frame.type === 'hub/node-status') {
        const incoming = withNodeAppearance(event.frame.node)
        const idx = nodes.value.findIndex(n => n.serverId === incoming.serverId)
        const previous = nodes.value[idx]
        if (incoming.status === 'online' && (previous?.status !== 'online' || previous.connectedAt !== incoming.connectedAt)) {
          offlineNotifiedNodeIds.delete(incoming.serverId)
        }
        if (incoming.status === 'offline' && previous && previous.status !== 'offline') {
          notifyNodeOffline(incoming.serverId)
        }
        if (idx >= 0) nodes.value[idx] = incoming
        else nodes.value.push(incoming)
        syncServerDisplayName(incoming.serverId, incoming.displayName)
      } else if (event.frame.type === 'hub/node-removed') {
        const removedServerId = event.frame.serverId
        offlineNotifiedNodeIds.delete(removedServerId)
        resetServerSessionLoads(removedServerId)
        nodes.value = nodes.value.filter(n => n.serverId !== removedServerId)
        for (const [k, v] of sessionsMap.value.entries()) {
          if (v.serverId === removedServerId) {
            sessionsMap.value.delete(k)
            clearCoordinatorDispatched(k)
          }
        }
        if (activeSession.value?.serverId === removedServerId) {
          activeSessionKey.value = null
        }
      }
      return
    }

    if (event.channel === 'host') {
      const f = event.frame
      if (f['type'] === 'host/session-added') {
        const node = nodes.value.find(n => n.serverId === event.serverId)
        upsertSessionFromSummary({
          serverId: event.serverId,
          serverName: node?.displayName ?? event.serverId,
          sessionId: String(f['sessionId']),
          updatedAt: Date.now(),
          running: false,
          blank: Boolean(f['blank']),
          cwd: typeof f['cwd'] === 'string' ? f['cwd'] : undefined,
          agentPreset: typeof f['agentPreset'] === 'string' ? f['agentPreset'] : undefined,
          parentSessionId: typeof f['parentSessionId'] === 'string' ? f['parentSessionId'] : undefined,
          origin: f['origin'] === 'subagent' ? 'subagent' : undefined,
        })
      } else if (f['type'] === 'host/session-status') {
        const k = sessionKey(event.serverId, String(f['sessionId']))
        const cur = sessionsMap.value.get(k)
        if (cur) {
          const running = Boolean(f['running'])
          const nextStatus = deriveStatusCategory({
            running,
            pendingApproval: cur.pendingApproval,
            pendingQuestion: cur.pendingQuestion,
            lastError: running ? undefined : cur.lastError,
          })
          if (nextStatus !== 'running') {
            clearCoordinatorDispatched(k)
          }
          let nextMessages = cur.messages
          if (!running || !cur.running) {
            const candidate = [...cur.messages]
            if (finalizeOpenAssistants(candidate)) nextMessages = candidate
          }
          sessionsMap.value.set(k, {
            ...cur,
            running,
            blank: running ? false : cur.blank,
            lastError: running ? undefined : cur.lastError,
            stepLabel: running ? '运行中…' : '空闲',
            statusCategory: nextStatus,
            messages: nextMessages,
          })
          if (nextStatus !== 'running' && coordinatorRemoteMessages.value.some(
            m => m.mentionState === 'thinking' && m.sessionTarget?.serverId === event.serverId && m.sessionTarget.sessionId === String(f['sessionId']),
          )) {
            void syncPendingMentionMessages()
          }
        }
      } else if (f['type'] === 'host/agent-error') {
        const k = sessionKey(event.serverId, String(f['sessionId']))
        clearCoordinatorDispatched(k)
        const cur = sessionsMap.value.get(k)
        if (cur) {
          const err = String(f['message'] ?? 'Agent error')
          const candidate = [...cur.messages]
          const nextMessages = finalizeOpenAssistants(candidate) ? candidate : cur.messages
          sessionsMap.value.set(k, {
            ...cur,
            running: false,
            lastError: err,
            summaryText: err,
            statusCategory: 'error',
            messages: nextMessages,
          })
        }
      } else if (f['type'] === 'host/session-removed') {
        sessionsMap.value.delete(sessionKey(event.serverId, String(f['sessionId'])))
      }
      return
    }

    if (event.channel === 'mux') {
      const f = event.frame
      const sid = typeof f['sessionId'] === 'string' ? f['sessionId'] : undefined
      if (!sid) return
      const k = sessionKey(event.serverId, sid)
      const cur = sessionsMap.value.get(k)
      if (!cur) return

      if (f['type'] === 'approval/requested') {
        const approval: PendingApproval = {
          rpcId: event.rpcId,
          approvalId: String(f['approvalId']),
          sessionId: sid,
          toolName: String(f['toolName'] ?? 'tool'),
          callId: typeof f['callId'] === 'string' ? f['callId'] : undefined,
          reason: typeof f['reason'] === 'string' ? f['reason'] : undefined,
        }
        sessionsMap.value.set(k, {
          ...cur,
          pendingApproval: approval,
          statusCategory: 'pending',
          stepLabel: '等待权限审批',
        })
      } else if (f['type'] === 'approval/resolved') {
        sessionsMap.value.set(k, {
          ...cur,
          pendingApproval: undefined,
          statusCategory: deriveStatusCategory({
            running: cur.running,
            pendingQuestion: cur.pendingQuestion,
            lastError: cur.lastError,
          }),
        })
      } else if (f['type'] === 'question/requested') {
        const callId = typeof f['callId'] === 'string' && f['callId'] ? f['callId'] : undefined
        const question: PendingQuestion = {
          rpcId: event.rpcId,
          ...(callId ? { callId } : {}),
          sessionId: sid,
          state: 'open',
          questions: (f['questions'] as PendingQuestion['questions']) ?? [],
        }
        sessionsMap.value.set(k, {
          ...cur,
          pendingQuestion: question,
          statusCategory: 'pending',
          stepLabel: '等待回答问题',
        })
      } else if (f['type'] === 'question/resolved') {
        const matchesCurrentOpen = Boolean(
          cur.pendingQuestion
          && cur.pendingQuestion.state !== 'continued'
          && (!event.rpcId || !cur.pendingQuestion.rpcId || cur.pendingQuestion.rpcId === event.rpcId),
        )
        if (matchesCurrentOpen) {
          sessionsMap.value.set(k, {
            ...cur,
            pendingQuestion: undefined,
            statusCategory: deriveStatusCategory({
              running: cur.running,
              pendingApproval: cur.pendingApproval,
              lastError: cur.lastError,
            }),
          })
        }
      } else if (f['type'] === 'session/queue') {
        const rawItems = (f['items'] as Array<{ id: string; placement: 'queued' | 'steering' | 'context'; message?: { content?: unknown } }>) ?? []
        const queue: QueuedMessageItem[] = rawItems
          .filter(i => i.placement !== 'context')
          .map(i => ({
            id: i.id,
            placement: i.placement,
            text: extractTextFromBlocks(i.message?.content),
          }))
        const qs = projectSteerQueueState(k, queue, cur.messages)
        sessionsMap.value.set(k, { ...cur, queue: qs.queue, messages: qs.messages })
      } else if (f['type'] === 'session/jobs') {
        const jobs = (f['jobs'] as BackgroundJobItem[]) ?? []
        sessionsMap.value.set(k, { ...cur, jobs })
      } else if (f['type'] === 'session/projection') {
        if (f['key'] === 'title' && typeof f['value'] === 'string') {
          sessionsMap.value.set(k, { ...cur, title: f['value'] })
        } else if (f['key'] === 'inbox') {
          const qs = projectSteerQueueState(k, projectInboxQueue(f['value']), cur.messages)
          sessionsMap.value.set(k, { ...cur, queue: qs.queue, messages: qs.messages })
        } else if (f['key'] === 'goal') {
          const nextGoal = parseNativeGoal(f['value'])
          if (nextGoal !== undefined) sessionsMap.value.set(k, { ...cur, goal: nextGoal })
        } else if (f['key'] === 'userQuestions') {
          const nextQ = mergeProjectedQuestion(cur.pendingQuestion, f['value'], sid)
          sessionsMap.value.set(k, {
            ...cur,
            pendingQuestion: nextQ,
            statusCategory: deriveStatusCategory({
              running: cur.running,
              pendingApproval: cur.pendingApproval,
              pendingQuestion: nextQ,
              lastError: cur.lastError,
            }),
            stepLabel: nextQ ? '等待回答问题' : cur.stepLabel,
          })
        } else if (f['key'] === 'modelSelection') {
          const nextModel = projectModelSelection(f['value'])
          if (nextModel) {
            sessionsMap.value.set(k, {
              ...cur,
              modelLabel: nextModel.model,
              models: mergeProjectedModels(cur.models, nextModel),
            })
          }
        }
      } else if (f['type'] === 'session/projections') {
        const changes = Array.isArray(f['changes']) ? f['changes'] as Array<{ key?: unknown; value?: unknown; val?: unknown }> : []
        let next = cur
        let changed = false
        let inboxQueue: QueuedMessageItem[] | undefined
        for (const change of changes) {
          const val = change?.value ?? change?.val
          if (change?.key === 'title' && typeof val === 'string') {
            next = { ...next, title: val }
            changed = true
          } else if (change?.key === 'inbox') {
            inboxQueue = projectInboxQueue(val)
            changed = true
          } else if (change?.key === 'goal') {
            const nextGoal = parseNativeGoal(val)
            if (nextGoal !== undefined) {
              next = { ...next, goal: nextGoal }
              changed = true
            }
          } else if (change?.key === 'userQuestions') {
            const nextQ = mergeProjectedQuestion(next.pendingQuestion, val, sid)
            next = {
              ...next,
              pendingQuestion: nextQ,
              statusCategory: deriveStatusCategory({
                running: next.running,
                pendingApproval: next.pendingApproval,
                pendingQuestion: nextQ,
                lastError: next.lastError,
              }),
              stepLabel: nextQ ? '等待回答问题' : next.stepLabel,
            }
            changed = true
          } else if (change?.key === 'modelSelection') {
            const nextModel = projectModelSelection(val)
            if (nextModel) {
              next = {
                ...next,
                modelLabel: nextModel.model,
                models: mergeProjectedModels(next.models, nextModel),
              }
              changed = true
            }
          }
        }
        if (inboxQueue) {
          const qs = projectSteerQueueState(k, inboxQueue, next.messages)
          next = { ...next, queue: qs.queue, messages: qs.messages }
        }
        if (changed) sessionsMap.value.set(k, next)
      } else if (f['type'] === 'session/event') {
        const ev = f['event'] as { seq: number; time: number; type: string; data: Record<string, unknown> }
        const isChunk = ev.type === 'assistant/chunk'
        const alreadyHaveSeq = !isChunk && Boolean(ev.seq) && cur.messages.some(m => m.seq === ev.seq)
        const nextMessages = [...cur.messages]
        let nextQueue = cur.queue
        let nextTodos = cur.todos
        let nextGoal = cur.goal
        let nextModels = cur.models
        let nextModelLabel = cur.modelLabel
        const mediaCtx: TimelineMediaContext = {
          baseUrl: hubBaseUrl.value,
          token: webToken.value,
          serverId: event.serverId,
          sessionId: sid,
        }
        if (ev.type === 'tool/result') {
          applyToolResult(nextMessages, ev.data, mediaCtx)
        } else if (ev.type === 'turn/end' || ev.type === 'turn/start') {
          finalizeOpenAssistants(nextMessages)
        }
        if (!alreadyHaveSeq && ev.type !== 'tool/result') {
          const folded = foldRawEventsToTimeline([{ event: ev }], true, mediaCtx)
          if (folded.todos.length > 0) nextTodos = folded.todos
          if (folded.goal !== undefined) nextGoal = folded.goal
          if (folded.modelSelection) {
            nextModels = mergeProjectedModels(cur.models, folded.modelSelection)
            nextModelLabel = folded.modelSelection.model
          }
          for (const item of folded.messages) {
            const last = nextMessages[nextMessages.length - 1]
            if (item.role === 'assistant' && last?.role === 'assistant' && !last.turnEnded && (last.isStreaming || cur.running)) {
              const mergedAtts = mergeChatAttachments(last.attachments, item.attachments)
              nextMessages[nextMessages.length - 1] = {
                ...last,
                seq: item.seq || last.seq,
                text: item.text
                  ? (ev.type === 'assistant/message' ? item.text : last.text + item.text)
                  : last.text,
                reasoning: item.reasoning
                  ? (ev.type === 'assistant/message' ? item.reasoning : (last.reasoning ?? '') + item.reasoning)
                  : last.reasoning,
                toolCalls: item.toolCalls?.length
                  ? mergeToolCalls(last.toolCalls ?? [], item.toolCalls)
                  : last.toolCalls,
                ...(mergedAtts ? { attachments: mergedAtts } : {}),
                isStreaming: item.isStreaming,
              }
            } else {
              if (item.role === 'user') {
                finalizeOpenAssistants(nextMessages)
              }
              const optIdx = item.role === 'user'
                ? nextMessages.findIndex(m => m.id.startsWith('optimistic-user-') && m.role === 'user' && m.text.trim() === item.text.trim())
                : -1
              if (optIdx >= 0) {
                const optimisticId = nextMessages[optIdx]!.id
                nextMessages[optIdx] = item
                if (optimisticId.startsWith('optimistic-user-steer-')) {
                  const steeredItemId = optimisticId.slice('optimistic-user-steer-'.length)
                  steeringQueueIds.get(k)?.delete(steeredItemId)
                  nextQueue = nextQueue.filter(q => q.id !== steeredItemId)
                }
              } else {
                nextMessages.push(item)
              }
            }
          }
        }
        const lastMsg = nextMessages[nextMessages.length - 1]
        const nextRunning = ev.type === 'turn/start'
          ? true
          : ev.type === 'turn/end'
            ? false
            : cur.running
        const nextStatus = deriveStatusCategory({
          running: nextRunning,
          pendingApproval: cur.pendingApproval,
          pendingQuestion: cur.pendingQuestion,
          lastError: nextRunning ? undefined : cur.lastError,
        })
        if (nextStatus !== 'running') {
          clearCoordinatorDispatched(k)
        }
        const latestPreview = extractLatestMessagePreview(nextMessages)
        sessionsMap.value.set(k, {
          ...cur,
          blank: false,
          running: nextRunning,
          statusCategory: nextStatus,
          stepLabel: nextRunning ? '运行中…' : (ev.type === 'turn/end' ? '空闲' : cur.stepLabel),
          updatedAt: ev.time || Date.now(),
          messages: nextMessages,
          todos: nextTodos,
          ...(nextGoal !== undefined ? { goal: nextGoal } : {}),
          ...(nextModels !== cur.models ? { models: nextModels } : {}),
          ...(nextModelLabel !== cur.modelLabel ? { modelLabel: nextModelLabel } : {}),
          summaryText: latestPreview?.text ?? cur.summaryText,
          lastMessageText: latestPreview?.text ?? cur.lastMessageText,
          lastMessageAt: latestPreview?.time ?? cur.lastMessageAt,
          queue: nextQueue,
        })
        if (ev.type === 'turn/end' && coordinatorRemoteMessages.value.some(
          m => m.mentionState === 'thinking' && m.sessionTarget?.serverId === event.serverId && m.sessionTarget.sessionId === sid,
        )) {
          void syncPendingMentionMessages()
        }
      }
      return
    }

    if (event.channel === 'acp') {
      const sid = event.notification.sessionId
      if (!sid) return
      const k = sessionKey(event.serverId, sid)
      const node = nodes.value.find(n => n.serverId === event.serverId)
      const cur = sessionsMap.value.get(k) ?? upsertSessionFromSummary({
        serverId: event.serverId,
        serverName: node?.displayName ?? event.serverId,
        sessionId: sid,
        updatedAt: Date.now(),
        running: false,
        blank: false,
      })
      sessionsMap.value.set(k, applyAcpSessionUpdate(cur, event.notification))
    }
  }

  function mergeToolCalls(
    existing: NonNullable<ChatTimelineNode['toolCalls']>,
    incoming: NonNullable<ChatTimelineNode['toolCalls']>,
  ): NonNullable<ChatTimelineNode['toolCalls']> {
    const next = [...existing]
    for (const item of incoming) {
      const idx = next.findIndex(x => x.callId === item.callId)
      if (idx >= 0) {
        next[idx] = { ...next[idx], ...item, name: item.name === 'tool' ? next[idx]!.name : item.name }
      } else {
        next.push(item)
      }
    }
    return next
  }

  function resetMaisNativeWeb(): void {
    nativeWebRequest?.abort()
    nativeWebRequest = undefined
    maisNativeWeb.value = { kind: 'pending' }
  }

  function nativeWebAuthMatchesStorage(): boolean {
    return (localStorage.getItem('dsh_hub_token') ?? '') === webToken.value
      && (localStorage.getItem('dsh_hub_url') ?? '') === hubBaseUrl.value
  }

  function onNativeWebStorageChange(event: StorageEvent): void {
    if ((event.key === null || event.key === 'dsh_hub_token' || event.key === 'dsh_hub_url')
      && !nativeWebAuthMatchesStorage()) {
      resetMaisNativeWeb()
      maisNativeWeb.value = { kind: 'unavailable', reason: 'account-changed' }
    }
  }

  async function refreshMaisNativeWeb(): Promise<void> {
    resetMaisNativeWeb()
    if (!nativeWebAuthMatchesStorage()) {
      maisNativeWeb.value = { kind: 'unavailable', reason: 'account-changed' }
      return
    }
    if (!currentUser.value || authRequiresLogin.value) {
      maisNativeWeb.value = { kind: 'unavailable', reason: 'signin' }
      return
    }
    const endpoint = maisNativeWebEndpoint(hubBaseUrl.value)
    if (!endpoint) {
      maisNativeWeb.value = { kind: 'unavailable', reason: 'cross-origin' }
      return
    }
    const request = nativeWebRequest = new AbortController()
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
      const result = await fetchMaisNativeWeb(endpoint, signal)
      if (nativeWebRequest === request && !request.signal.aborted) {
        maisNativeWeb.value = nativeWebAuthMatchesStorage() ? result : { kind: 'unavailable', reason: 'account-changed' }
      }
    } catch {
      if (nativeWebRequest === request && !request.signal.aborted) maisNativeWeb.value = { kind: 'error' }
    } finally {
      if (nativeWebRequest === request) nativeWebRequest = undefined
    }
  }

  async function connectHub(options?: { baseUrl?: string; token?: string }): Promise<void> {
    const epoch = ++hubConnectEpoch
    nodesLoading.value = true
    resetServerSessionLoads()
    closeActiveSession()
    nodes.value = []
    sessionsMap.value.clear()
    resetMaisNativeWeb()
    resetPreviewFetches()
    if (options?.baseUrl !== undefined && options.baseUrl !== hubBaseUrl.value) {
      offlineNotifiedNodeIds.clear()
      dismissOfflineNotice()
    }
    if (options?.baseUrl !== undefined) {
      hubBaseUrl.value = options.baseUrl
      localStorage.setItem('dsh_hub_url', options.baseUrl)
    }
    if (options?.token !== undefined) {
      webToken.value = options.token
      localStorage.setItem('dsh_hub_token', options.token)
    }

    cancelHomeRedirect()
    stopEvents?.()
    stopEvents = undefined
    connectionError.value = undefined

    if (options?.baseUrl !== undefined || options?.token !== undefined) resetCoordinatorView()
    client.updateConfig({ baseUrl: hubBaseUrl.value, token: webToken.value })
    let personalLoginMissing = false
    try {
      const authStatus = await client.fetchAuthStatus()
      if (epoch !== hubConnectEpoch || homeRedirectNotice.value) return
      authChecked.value = true
      userAuthEnabled.value = authStatus.userAuthEnabled
      hasUsers.value = authStatus.hasUsers
      personalLoginMissing = authStatus.userAuthEnabled && !authStatus.user
      if (personalLoginMissing && !webToken.value) {
        hubConnected.value = false
        handleAuthExpired()
        void refreshMaisNativeWeb()
        return
      }

      if (currentUser.value?.username !== authStatus.user?.username || currentUser.value?.createdAt !== authStatus.user?.createdAt) {
        resetCoordinatorView()
      }
      currentUser.value = authStatus.user
      loadMentionHistory()
      loadRecentBots()
      authRequiresLogin.value = false
      void refreshMaisNativeWeb()
      if (authStatus.user) void refreshMaisBotSessions()
      await refreshNodes()
      if (epoch !== hubConnectEpoch || homeRedirectNotice.value) return
      hubConnected.value = true
      if (currentUser.value) void refreshMaisBotModelConfig()
      stopEvents = client.connectEvents(applyDownlinkEvent, (connected) => {
        hubConnected.value = connected
      }, handleUnexpectedDisconnect)
    } catch (error) {
      if (epoch !== hubConnectEpoch) return
      if (maisNativeWeb.value.kind === 'pending' && !nativeWebRequest) maisNativeWeb.value = { kind: 'error' }
      authChecked.value = true
      hubConnected.value = false
      const status = (error as { status?: number })?.status
      if (status === 401 || homeRedirectNotice.value) return
      if (personalLoginMissing && status !== undefined && status >= 400 && status < 500) {
        // The saved token did not authenticate a personal account (for example
        // an expired session whose invalid request did not return 401). Clear
        // it and return to the login page instead of showing a half-connected UI.
        handleAuthExpired()
        void refreshMaisNativeWeb()
        return
      }
      connectionError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (epoch === hubConnectEpoch) nodesLoading.value = false
    }
  }

  async function setupInitialAdmin(payload: { username: string; password: string; displayName?: string }): Promise<void> {
    client.updateConfig({ baseUrl: hubBaseUrl.value, token: webToken.value })
    const res = await client.setupAdmin(payload)
    resetCoordinatorView()
    webToken.value = res.token
    localStorage.setItem('dsh_hub_token', res.token)
    currentUser.value = res.user
    hasUsers.value = true
    authRequiresLogin.value = false
    await connectHub()
  }

  async function loginWithPassword(username: string, password: string): Promise<void> {
    client.updateConfig({ baseUrl: hubBaseUrl.value, token: '' })
    const res = await client.login({ username, password })
    resetCoordinatorView()
    webToken.value = res.token
    localStorage.setItem('dsh_hub_token', res.token)
    currentUser.value = res.user
    authRequiresLogin.value = false
    await connectHub()
  }

  async function logoutUser(): Promise<void> {
    clearConnectionState()
    await client.logout().catch(() => undefined)
    webToken.value = ''
    localStorage.removeItem('dsh_hub_token')
    currentUser.value = null
    await connectHub()
  }

  async function fetchUsersList(): Promise<void> {
    usersList.value = await client.listUsers()
  }

  async function createHubUser(payload: { username: string; password: string; displayName?: string; role: 'admin' | 'user' }): Promise<void> {
    await client.createUser(payload)
    await fetchUsersList()
  }

  async function deleteHubUser(username: string): Promise<void> {
    await client.deleteUser(username)
    await fetchUsersList()
  }

  async function changeOwnPassword(currentPassword: string, newPassword: string): Promise<void> {
    await client.changePassword({ currentPassword, newPassword })
  }

  async function refreshMaisBotModelConfig(): Promise<void> {
    if (maisBotModelSaveRequest) return
    maisBotModelRequest?.abort()
    const request = maisBotModelRequest = new AbortController()
    maisBotModelLoading.value = true
    maisBotModelError.value = undefined
    try {
      const config = await client.fetchMaisBotModelConfig(request.signal)
      if (!request.signal.aborted) maisBotModelConfig.value = config
    } catch (error) {
      if (!request.signal.aborted) {
        maisBotModelConfig.value = undefined
        maisBotModelError.value = error instanceof Error ? error.message : String(error)
      }
    } finally {
      if (maisBotModelRequest === request) {
        maisBotModelRequest = undefined
        maisBotModelLoading.value = false
      }
    }
  }

  async function updateMaisBotModelConfig(update: MaisBotModelUpdate): Promise<void> {
    if (maisBotModelSaveRequest) throw new Error('Mais Bot 模型设置正在保存。')
    maisBotModelRequest?.abort()
    const request = maisBotModelSaveRequest = new AbortController()
    maisBotModelSaving.value = true
    maisBotModelError.value = undefined
    let recheck = false
    try {
      const config = await client.updateMaisBotModelConfig(update, request.signal)
      request.signal.throwIfAborted()
      maisBotModelConfig.value = config
    } catch (error) {
      recheck = update.action === 'select' && !request.signal.aborted
      throw error
    } finally {
      if (maisBotModelSaveRequest === request) {
        maisBotModelSaveRequest = undefined
        maisBotModelSaving.value = false
        if (recheck) await refreshMaisBotModelConfig()
      }
    }
  }

  async function refreshNodes(): Promise<void> {
    const epoch = hubConnectEpoch
    const list = await client.fetchNodes()
    if (epoch === hubConnectEpoch && !homeRedirectNotice.value) applyNodeList(list)
  }

  async function notifyAcpPluginUpdate() {
    return client.notifyAcpPluginUpdate()
  }

  function resetServerSessionLoads(serverId?: string): void {
    if (serverId !== undefined) {
      sessionListRequests.get(serverId)?.controller.abort()
      sessionListRequests.delete(serverId)
      serverSessionLoads.value.delete(serverId)
      return
    }
    allSessionsRequest?.controller.abort()
    allSessionsRequest = undefined
    if (allSessionsRefreshTimer !== undefined) clearTimeout(allSessionsRefreshTimer)
    allSessionsRefreshTimer = undefined
    lastAllSessionsLoadedAt = 0
    for (const { controller } of sessionListRequests.values()) controller.abort()
    sessionListRequests.clear()
    serverSessionLoads.value.clear()
  }

  function loadAllServerSessions(force = false): Promise<void> {
    if (!hubConnected.value || homeRedirectNotice.value) return Promise.resolve()
    if (allSessionsRequest) return allSessionsRequest.promise
    if (!force && lastAllSessionsLoadedAt > 0 && Date.now() - lastAllSessionsLoadedAt < 10_000) return Promise.resolve()

    const controller = new AbortController()
    const onlineIds = nodes.value.filter(node => node.status === 'online').map(node => node.serverId)
    for (const id of onlineIds) serverSessionLoads.value.set(id, { status: 'loading' })
    const promise = client.fetchSessions(undefined, controller.signal).then(({ items, errors }) => {
      if (controller.signal.aborted) return
      lastAllSessionsLoadedAt = Date.now()
      const knownServers = new Set(nodes.value.map(node => node.serverId))
      for (const session of items) {
        if (knownServers.has(session.serverId)) upsertSessionFromSummary(session)
      }
      const errorMessages = new Map(errors.map(error => [error.serverId, error.message]))
      for (const id of onlineIds) {
        const message = errorMessages.get(id)
        serverSessionLoads.value.set(id, message !== undefined ? { status: 'error', message } : { status: 'loaded' })
      }
    }).catch(error => {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      for (const id of onlineIds) {
        if (serverSessionLoads.value.get(id)?.status === 'loading') serverSessionLoads.value.set(id, { status: 'error', message })
      }
    }).finally(() => {
      if (allSessionsRequest?.controller === controller) allSessionsRequest = undefined
    })
    allSessionsRequest = { controller, promise }
    return promise
  }

  function scheduleAllSessionsRefresh(delayMs = 500): void {
    if (allSessionsRefreshTimer !== undefined) clearTimeout(allSessionsRefreshTimer)
    allSessionsRefreshTimer = setTimeout(() => {
      allSessionsRefreshTimer = undefined
      void loadAllServerSessions(true)
    }, delayMs)
  }

  async function loadServerSessions(serverId: string, refresh = false): Promise<void> {
    const pending = sessionListRequests.get(serverId)
    if (pending) return pending.promise
    if (allSessionsRequest && !refresh) {
      await allSessionsRequest.promise
      if (serverSessionLoads.value.get(serverId)?.status === 'loaded') return
    }
    if (!nodes.value.some(node => node.serverId === serverId && node.status === 'online')
      || (!refresh && serverSessionLoads.value.get(serverId)?.status === 'loaded')) return Promise.resolve()

    const controller = new AbortController()
    serverSessionLoads.value.set(serverId, { status: 'loading' })
    const promise = client.fetchSessions(serverId, controller.signal).then(({ items, errors }) => {
      if (controller.signal.aborted) return
      for (const session of items) upsertSessionFromSummary(session)
      const error = errors.find(error => error.serverId === serverId)
      serverSessionLoads.value.set(serverId, error ? { status: 'error', message: error.message } : { status: 'loaded' })
    }).catch(error => {
      if (!controller.signal.aborted) {
        serverSessionLoads.value.set(serverId, {
          status: 'error', message: error instanceof Error ? error.message : String(error),
        })
      }
    }).finally(() => {
      if (sessionListRequests.get(serverId)?.controller === controller) sessionListRequests.delete(serverId)
    })
    sessionListRequests.set(serverId, { controller, promise })
    return promise
  }

  let sessionOpenAttempt = 0

  async function openSession(serverId: string, sessionId: string): Promise<void> {
    const attempt = ++sessionOpenAttempt
    const k = sessionKey(serverId, sessionId)
    if (!sessionsMap.value.has(k)) {
      await loadServerSessions(serverId, true)
      if (attempt !== sessionOpenAttempt) return
    }
    let cur = sessionsMap.value.get(k)
    if (!cur && hubConnected.value) {
      const joined = maisBotSessions.value.find(item => item.serverId === serverId && item.sessionId === sessionId)
      if (joined) {
        const node = nodes.value.find(n => n.serverId === serverId)
        cur = upsertSessionFromSummary({
          serverId,
          sessionId,
          serverName: node?.displayName ?? serverId,
          title: joined.alias?.trim() || joined.label,
          updatedAt: Date.now(),
          running: false,
          blank: false,
        })
      } else {
        const node = nodes.value.find(n => n.serverId === serverId)
        const sessionLoadDone = serverSessionLoads.value.get(serverId)?.status === 'loaded'
        if (!node || node.status !== 'online' || !sessionLoadDone) {
          const recent = recentBots.value.find(item => item.serverId === serverId && item.sessionId === sessionId)
          if (recent) {
            cur = upsertSessionFromSummary({
              serverId,
              sessionId,
              serverName: node?.displayName ?? recent.serverName ?? serverId,
              ...(recent.title ? { title: recent.title } : {}),
              ...(recent.cwd ? { cwd: recent.cwd } : {}),
              updatedAt: recent.updatedAt ?? recent.openedAt,
              running: false,
              blank: false,
            })
          }
        }
      }
    }
    if (!cur || !isWorkspaceVisibleSession(cur)) return
    activeSessionKey.value = k

    const node = nodes.value.find(item => item.serverId === serverId)
    const nodeOffline = Boolean(node && node.status !== 'online')
    if (!nodeOffline && !cur.historyLoaded && !cur.historyLoading) {
      sessionsMap.value.set(k, {
        ...cur,
        historyLoading: true,
        historyError: undefined,
      })
      try {
        const hasTypert = Boolean(nodes.value.find(n => n.serverId === serverId)?.dshCapabilities?.hasTypertGateway)
        const [history, models, presetsRes, liveGoal, liveProjections] = await Promise.all([
          client.callRpc<{
            events: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>
            hasMore: boolean
          }>(serverId, 'session.history', { sessionId, maxMessages: 50 }),
          client.callRpc<SessionModelsSnapshot>(serverId, 'session.models', { sessionId }).catch(() => undefined),
          client.callRpc<{ presets: AgentPresetItem[] }>(serverId, 'agentPreset.list', {}).catch(() => undefined),
          hasTypert
            ? client.callTypert<Record<string, unknown> | undefined>(serverId, 'goals/get', { agentId: sessionId }).catch(() => undefined)
            : Promise.resolve(undefined),
          hasTypert
            ? client.callTypert<{ values?: Record<string, unknown> } | null | undefined>(serverId, 'session/projections', { request: { sessionId } }).catch(() => undefined)
            : Promise.resolve(undefined),
        ])
        const earliestSeq = history.events[0]?.event.seq
        const latest = sessionsMap.value.get(k) ?? cur
        const mediaCtx: TimelineMediaContext = {
          baseUrl: hubBaseUrl.value,
          token: webToken.value,
          serverId,
          sessionId,
        }
        const folded = foldRawEventsToTimeline(history.events, latest.running, mediaCtx)
        const baseGoal = folded.goal !== undefined ? folded.goal : latest.goal
        const parsedLiveGoal = liveGoal ? parseNativeGoal(liveGoal) : undefined
        const resolvedGoal = parsedLiveGoal && (!baseGoal || (parsedLiveGoal.id === baseGoal.id && parsedLiveGoal.revision >= baseGoal.revision))
          ? parsedLiveGoal
          : baseGoal
        const projModel = projectModelSelection(liveProjections?.values?.['modelSelection'])
        const authoritativeModel = projModel ?? folded.modelSelection
        const resolvedModels = models
          ? (authoritativeModel ? mergeProjectedModels(models, authoritativeModel) : models)
          : (authoritativeModel ? mergeProjectedModels(latest.models, authoritativeModel) : latest.models)
        const resolvedQuestion = liveProjections?.values && 'userQuestions' in liveProjections.values
          ? mergeProjectedQuestion(latest.pendingQuestion, liveProjections.values['userQuestions'], sessionId)
          : latest.pendingQuestion
        const resolvedStatusCategory = deriveStatusCategory({
          running: latest.running,
          pendingApproval: latest.pendingApproval,
          pendingQuestion: resolvedQuestion,
          lastError: latest.lastError,
        })
        const latestPreview = extractLatestMessagePreview(folded.messages)
        const updatedSession: HubSessionView = {
          ...latest,
          messages: folded.messages,
          todos: folded.todos.length > 0 ? folded.todos : latest.todos,
          ...(resolvedGoal !== undefined ? { goal: resolvedGoal } : {}),
          pendingQuestion: resolvedQuestion,
          statusCategory: resolvedStatusCategory,
          hasMoreHistory: history.hasMore,
          earliestSeq,
          historyLoaded: true,
          historyLoading: false,
          historyError: undefined,
          models: resolvedModels,
          modelLabel: resolvedModels?.current.model ?? latest.modelLabel,
          presets: presetsRes?.presets ?? latest.presets,
          summaryText: latestPreview?.text ?? latest.summaryText,
          lastMessageText: latestPreview?.text ?? latest.lastMessageText,
          lastMessageAt: latestPreview?.time ?? latest.lastMessageAt,
        }
        sessionsMap.value.set(k, updatedSession)
        syncRecentBotSnapshot(updatedSession)
      } catch (err) {
        const latest = sessionsMap.value.get(k) ?? cur
        sessionsMap.value.set(k, {
          ...latest,
          historyLoading: false,
          historyError: err instanceof Error ? err.message : String(err),
        })
      }
    } else if (!nodeOffline && (!cur.models || cur.models.groups.length === 0)) {
      void refreshSessionModels(serverId, sessionId)
    }
  }

  const previewRequestedKeys = new Set<string>()
  const previewQueue: Array<{ readonly serverId: string; readonly sessionId: string }> = []
  let previewActiveCount = 0
  const previewLoadingKeys = ref<Set<string>>(new Set())

  function resetPreviewFetches(): void {
    previewRequestedKeys.clear()
    previewQueue.length = 0
    previewLoadingKeys.value = new Set()
  }

  function setPreviewLoading(key: string, loading: boolean): void {
    const next = new Set(previewLoadingKeys.value)
    if (loading) next.add(key)
    else next.delete(key)
    previewLoadingKeys.value = next
  }

  function drainPreviewQueue(epoch: number): void {
    while (previewActiveCount < 3 && previewQueue.length > 0) {
      const nextTarget = previewQueue.shift()!
      const k = sessionKey(nextTarget.serverId, nextTarget.sessionId)
      previewActiveCount += 1
      void (async () => {
        try {
          const cur = sessionsMap.value.get(k)
          if (!cur || cur.historyLoaded) return
          const res = await client.callRpc<{
            events: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>
            hasMore: boolean
          }>(nextTarget.serverId, 'session.history', { sessionId: nextTarget.sessionId, maxMessages: 4 })
          if (epoch !== hubConnectEpoch) return
          const latest = sessionsMap.value.get(k)
          if (!latest || latest.historyLoaded) return
          const folded = foldRawEventsToTimeline(res.events, latest.running)
          const preview = extractLatestMessagePreview(folded.messages)
          const updatedSession: HubSessionView = {
            ...latest,
            lastMessageText: preview?.text ?? '',
            lastMessageAt: preview?.time ?? latest.lastMessageAt,
            summaryText: preview?.text || latest.summaryText,
          }
          sessionsMap.value.set(k, updatedSession)
          syncRecentBotSnapshot(updatedSession)
        } catch {
          // Preview lookup is best-effort for card summaries.
        } finally {
          previewActiveCount -= 1
          setPreviewLoading(k, false)
          if (epoch === hubConnectEpoch) drainPreviewQueue(epoch)
        }
      })()
    }
  }

  function ensureSessionPreviews(
    targets: ReadonlyArray<{ readonly serverId: string; readonly sessionId: string }>,
  ): void {
    if (!hubConnected.value) return
    const epoch = hubConnectEpoch
    let queuedAny = false
    for (const target of targets) {
      const k = sessionKey(target.serverId, target.sessionId)
      if (previewRequestedKeys.has(k)) continue
      const cur = sessionsMap.value.get(k)
      if (!cur || cur.historyLoaded || cur.lastMessageText !== undefined) continue
      const node = nodes.value.find(n => n.serverId === target.serverId)
      if (!node || node.status !== 'online') continue
      const isJoined = maisBotSessions.value.some(
        m => m.serverId === target.serverId && m.sessionId === target.sessionId,
      )
      if (node.dshCapabilities === undefined && !isJoined) continue
      previewRequestedKeys.add(k)
      setPreviewLoading(k, true)
      previewQueue.push({ serverId: target.serverId, sessionId: target.sessionId })
      queuedAny = true
    }
    if (queuedAny) drainPreviewQueue(epoch)
  }

  async function refreshSessionModels(serverId: string, sessionId: string): Promise<void> {
    const k = sessionKey(serverId, sessionId)
    const hasTypert = Boolean(nodes.value.find(n => n.serverId === serverId)?.dshCapabilities?.hasTypertGateway)
    const [models, liveProjections] = await Promise.all([
      client.callRpc<SessionModelsSnapshot>(serverId, 'session.models', { sessionId }).catch(() => undefined),
      hasTypert
        ? client.callTypert<{ values?: Record<string, unknown> } | null | undefined>(serverId, 'session/projections', { request: { sessionId } }).catch(() => undefined)
        : Promise.resolve(undefined),
    ])
    if (!models) return
    const latest = sessionsMap.value.get(k)
    if (!latest) return
    const projModel = projectModelSelection(liveProjections?.values?.['modelSelection'])
    const baseModels = projModel ? mergeProjectedModels(models, projModel)! : models
    const prevCurrent = latest.models?.current
    const preservedEffort = (
      baseModels.current.reasoningEffort === undefined
      && prevCurrent?.provider === baseModels.current.provider
      && prevCurrent?.model === baseModels.current.model
      && prevCurrent?.reasoningEffort !== undefined
    )
      ? { reasoningEffort: prevCurrent.reasoningEffort }
      : {}
    sessionsMap.value.set(k, {
      ...latest,
      models: {
        ...baseModels,
        current: {
          ...baseModels.current,
          ...preservedEffort,
        },
      },
      modelLabel: baseModels.current.model ?? latest.modelLabel,
    })
  }

  async function loadOlderHistory(): Promise<void> {
    const cur = activeSession.value
    if (!cur || !cur.hasMoreHistory || cur.earliestSeq === undefined || cur.historyLoading) return
    sessionsMap.value.set(cur.key, {
      ...cur,
      historyLoading: true,
    })
    try {
      const history = await client.callRpc<{
        events: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>
        hasMore: boolean
      }>(cur.serverId, 'session.history', {
        sessionId: cur.sessionId,
        beforeSeq: cur.earliestSeq,
        maxMessages: 50,
      })
      const folded = foldRawEventsToTimeline(history.events, false, {
        baseUrl: hubBaseUrl.value,
        token: webToken.value,
        serverId: cur.serverId,
        sessionId: cur.sessionId,
      })
      const latest = sessionsMap.value.get(cur.key) ?? cur
      sessionsMap.value.set(cur.key, {
        ...latest,
        messages: [...folded.messages, ...latest.messages],
        hasMoreHistory: history.hasMore,
        earliestSeq: history.events[0]?.event.seq ?? latest.earliestSeq,
        historyLoading: false,
      })
    } catch (err) {
      const latest = sessionsMap.value.get(cur.key) ?? cur
      sessionsMap.value.set(cur.key, {
        ...latest,
        historyLoading: false,
      })
      throw err
    }
  }

  function closeActiveSession(): void {
    ++sessionOpenAttempt
    isDrawerOpen.value = false
    activeSessionKey.value = null
  }

  async function sendPrompt(
    text: string,
    mode: 'queue' | 'steer' = 'queue',
    attachments: ReadonlyArray<{
      readonly kind: 'image' | 'file'
      readonly name: string
      readonly mimeType: string
      readonly size: number
      readonly dataBase64: string
    }> = [],
  ): Promise<void> {
    const cur = activeSession.value
    const trimmed = text.trim()
    if (!cur || (!trimmed && attachments.length === 0)) return

    const content: Array<Record<string, unknown>> = []
    for (const att of attachments) {
      if (att.kind === 'image') {
        content.push({ type: 'image', mediaType: att.mimeType, data: att.dataBase64 })
      } else {
        content.push({
          type: 'file',
          name: att.name,
          mimeType: att.mimeType,
          size: att.size,
          dataBase64: att.dataBase64,
        })
      }
    }
    if (trimmed) {
      content.push({ type: 'text', text: trimmed })
    }

    let optimisticId: string | undefined
    const isRunningSteer = cur.running && mode === 'steer'
    if (!cur.running || isRunningSteer) {
      optimisticId = isRunningSteer
        ? `optimistic-user-steer-pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        : `optimistic-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const latestBefore = sessionsMap.value.get(cur.key) ?? cur
      const baseMessages = [...latestBefore.messages]
      if (!isRunningSteer) finalizeOpenAssistants(baseMessages)
      const optimisticAttachments = attachments.length > 0
        ? attachments.map(att => ({
            kind: att.kind,
            name: att.name,
            mimeType: att.mimeType,
            size: att.size,
            previewUrl: att.kind === 'image' && att.mimeType && att.dataBase64
              ? `data:${att.mimeType};base64,${att.dataBase64}`
              : undefined,
          }))
        : undefined
      if (isRunningSteer) {
        let ids = steeringQueueIds.get(cur.key)
        if (!ids) {
          ids = new Set<string>()
          steeringQueueIds.set(cur.key, ids)
        }
        ids.add(optimisticId.slice('optimistic-user-steer-'.length))
      }
      sessionsMap.value.set(cur.key, {
        ...latestBefore,
        blank: false,
        lastMessageText: trimmed || latestBefore.lastMessageText,
        messages: [
          ...baseMessages,
          {
            id: optimisticId,
            seq: 0,
            role: 'user',
            time: Date.now(),
            text: trimmed,
            attachments: optimisticAttachments,
            isSteer: mode === 'steer' ? true : undefined,
            ...(isRunningSteer ? { steerPending: true } : {}),
          },
        ],
      })
    }

    try {
      await client.callRpc(cur.serverId, 'session.prompt', {
        sessionId: cur.sessionId,
        mode,
        content,
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })
    } catch (error) {
      if (isRunningSteer && optimisticId) {
        steeringQueueIds.get(cur.key)?.delete(optimisticId.slice('optimistic-user-steer-'.length))
      }
      const latest = sessionsMap.value.get(cur.key)
      const msg = error instanceof Error ? error.message : String(error)
      if (latest) {
        const cleanedMessages = optimisticId
          ? latest.messages.filter(m => m.id !== optimisticId)
          : latest.messages
        sessionsMap.value.set(cur.key, {
          ...latest,
          messages: [
            ...cleanedMessages,
            {
              id: `send-err-${Date.now()}`,
              seq: 0,
              role: 'system-notice',
              noticeKind: 'error',
              time: Date.now(),
              text: `发送失败：${msg}`,
            },
          ],
        })
      }
      throw error
    }
  }

  async function cancelActiveSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await client.callRpc(cur.serverId, 'session.cancel', { sessionId: cur.sessionId })
  }

  async function updateQueueItem(itemId: string, action: { kind: 'remove' | 'steer' } | { kind: 'edit'; text: string }): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    const wireAction = action.kind === 'edit'
      ? { kind: 'edit', content: [{ type: 'text', text: action.text }] }
      : { kind: action.kind }
    if (action.kind !== 'steer') {
      await client.callRpc(cur.serverId, 'session.updateQueue', {
        sessionId: cur.sessionId,
        itemId,
        action: wireAction,
      })
      return
    }
    const k = cur.key
    const target = cur.queue.find(item => item.id === itemId)
    if (!target) {
      await client.callRpc(cur.serverId, 'session.updateQueue', { sessionId: cur.sessionId, itemId, action: wireAction })
      return
    }
    let ids = steeringQueueIds.get(k)
    if (!ids) {
      ids = new Set<string>()
      steeringQueueIds.set(k, ids)
    }
    ids.add(itemId)
    const optimisticId = `optimistic-user-steer-${itemId}`
    const latest = sessionsMap.value.get(k) ?? cur
    sessionsMap.value.set(k, {
      ...latest,
      queue: latest.queue.filter(item => item.id !== itemId),
      messages: [
        ...latest.messages.filter(m => m.id !== optimisticId),
        { id: optimisticId, seq: 0, role: 'user', time: Date.now(), text: target.text, isSteer: true, steerPending: true },
      ],
    })
    try {
      await client.callRpc(cur.serverId, 'session.updateQueue', {
        sessionId: cur.sessionId,
        itemId,
        action: wireAction,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      steeringQueueIds.get(k)?.delete(itemId)
      const after = sessionsMap.value.get(k)
      if (!after) return
      const restoredQueue = [...after.queue]
      if (!restoredQueue.some(item => item.id === itemId)) {
        restoredQueue.splice(Math.min(cur.queue.findIndex(item => item.id === itemId), restoredQueue.length), 0, target)
      }
      sessionsMap.value.set(k, {
        ...after,
        queue: restoredQueue,
        messages: after.messages.map(m => m.id === optimisticId ? { ...m, steerError: msg, steerPending: false } : m),
      })
    }
  }

  async function updateSessionGoal(
    action: { kind: 'edit'; objective: string } | { kind: 'pause' } | { kind: 'resume' } | { kind: 'clear' },
    target?: { serverId: string; sessionId: string },
  ): Promise<void> {
    const cur = target
      ? sessionsMap.value.get(sessionKey(target.serverId, target.sessionId))
      : activeSession.value
    const currentGoal = cur?.goal
    if (!cur || !currentGoal) return
    const ref = { id: currentGoal.id, revision: currentGoal.revision }
    if (action.kind === 'edit') {
      await client.callRpc(cur.serverId, 'goal.edit', {
        sessionId: cur.sessionId,
        ref,
        objective: action.objective,
      })
    } else if (action.kind === 'pause') {
      await client.callRpc(cur.serverId, 'goal.pause', { sessionId: cur.sessionId, ref })
    } else if (action.kind === 'resume') {
      await client.callRpc(cur.serverId, 'goal.resume', { sessionId: cur.sessionId, ref })
    } else {
      await client.callRpc(cur.serverId, 'goal.clear', { sessionId: cur.sessionId, ref })
    }
  }

  async function respondApproval(outcome: 'allowed-once' | 'rejected'): Promise<void> {
    const cur = activeSession.value
    if (!cur?.pendingApproval) return
    const appr = cur.pendingApproval

    await client.respond(cur.serverId, appr.rpcId, 'approval', {
      sessionId: cur.sessionId,
      approvalId: appr.approvalId,
      outcome,
    })
  }

  async function respondQuestion(
    answers: ReadonlyArray<{ readonly id: string; readonly selected: readonly string[]; readonly custom?: string }>,
    options?: { readonly targetKey?: string },
  ): Promise<void> {
    const cur = options?.targetKey ? sessionsMap.value.get(options.targetKey) : activeSession.value
    if (!cur?.pendingQuestion) return
    const q = cur.pendingQuestion
    const byId = new Map(answers.map(item => [item.id, item]))
    const answerList = q.questions.map((item) => {
      const entry = byId.get(item.id)
      const custom = entry?.custom?.trim()
      return {
        id: item.id,
        selected: [...(entry?.selected ?? [])],
        ...(custom ? { custom } : {}),
      }
    })
    const hasTypert = Boolean(nodes.value.find(n => n.serverId === cur.serverId)?.dshCapabilities?.hasTypertGateway)
    let settled = false
    if (q.rpcId && q.state !== 'continued') {
      const receipt = await client.respond(cur.serverId, q.rpcId, 'question', {
        sessionId: cur.sessionId,
        ...(q.callId ? { callId: q.callId } : {}),
        answer: { answers: answerList },
      })
      settled = receipt?.accepted !== false
    }
    if (!settled && q.callId && hasTypert) {
      const accepted = await client.callTypert<boolean>(cur.serverId, 'userQuestions/answer', {
        agentId: cur.sessionId,
        callId: q.callId,
        answer: { answers: answerList },
      })
      settled = Boolean(accepted)
    }
    if (!settled) {
      throw new Error('当前问题暂不可提交，请刷新后再试。')
    }
    const latest = sessionsMap.value.get(cur.key) ?? cur
    sessionsMap.value.set(cur.key, {
      ...latest,
      pendingQuestion: undefined,
      statusCategory: deriveStatusCategory({
        running: latest.running,
        pendingApproval: latest.pendingApproval,
        lastError: latest.lastError,
      }),
    })
  }

  async function cancelQuestion(options?: { readonly targetKey?: string }): Promise<void> {
    const cur = options?.targetKey ? sessionsMap.value.get(options.targetKey) : activeSession.value
    if (!cur?.pendingQuestion) return
    const q = cur.pendingQuestion
    if (q.rpcId && q.state !== 'continued') {
      await client.respond(cur.serverId, q.rpcId, 'question', {
        sessionId: cur.sessionId,
        ...(q.callId ? { callId: q.callId } : {}),
        cancelled: true,
      }).catch(() => undefined)
    }
    const latest = sessionsMap.value.get(cur.key) ?? cur
    sessionsMap.value.set(cur.key, {
      ...latest,
      pendingQuestion: undefined,
      statusCategory: deriveStatusCategory({
        running: latest.running,
        pendingApproval: latest.pendingApproval,
        lastError: latest.lastError,
      }),
    })
  }

  async function retryErroredSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await sendPrompt('请重试上一步操作')
  }

  async function selectModel(provider: string, model: string, targetKey?: string, reasoningEffort?: ReasoningEffort | string): Promise<void> {
    const cur = targetKey ? sessionsMap.value.get(targetKey) : activeSession.value
    if (!cur) return
    const prevModels = cur.models
    const prevModelLabel = cur.modelLabel
    const existingEffort = cur.models?.current.reasoningEffort
    const targetEntry = cur.models?.groups
      .find(group => group.id === provider)
      ?.models.find(m => m.id === model)
    const supportedEfforts = targetEntry?.reasoning?.efforts?.map(e => e.id)
    const effortToSend = reasoningEffort !== undefined
      ? (supportedEfforts !== undefined
          ? (supportedEfforts.length === 0
              ? undefined
              : (supportedEfforts.includes(reasoningEffort) ? reasoningEffort : (targetEntry?.reasoning?.defaultEffort ?? supportedEfforts[0])))
          : normalizeReasoningEffort(reasoningEffort))
      : (existingEffort !== undefined
          ? (supportedEfforts !== undefined
              ? (supportedEfforts.length === 0
                  ? undefined
                  : (supportedEfforts.includes(existingEffort) ? existingEffort : targetEntry?.reasoning?.defaultEffort))
              : normalizeReasoningEffort(existingEffort))
          : undefined)

    sessionsMap.value.set(cur.key, {
      ...cur,
      modelLabel: model,
      models: {
        routable: cur.models?.routable ?? false,
        groups: cur.models?.groups ?? [],
        current: {
          provider,
          model,
          ...(effortToSend !== undefined ? { reasoningEffort: effortToSend } : {}),
        },
      },
    })

    const sendSelect = (withEffort: boolean) => client.callRpc<{
      selected?: { provider?: string; model?: string; reasoningEffort?: string }
      current?: { provider?: string; model?: string; reasoningEffort?: string }
      models?: SessionModelsSnapshot
    } | undefined>(cur.serverId, 'session.selectModel', {
      sessionId: cur.sessionId,
      provider,
      model,
      ...(withEffort && effortToSend !== undefined ? { reasoningEffort: effortToSend } : {}),
    })

    let res: {
      selected?: { provider?: string; model?: string; reasoningEffort?: string }
      current?: { provider?: string; model?: string; reasoningEffort?: string }
      models?: SessionModelsSnapshot
    } | undefined
    let usedEffort = effortToSend !== undefined
    try {
      try {
        res = await sendSelect(usedEffort)
      } catch (err) {
        if (usedEffort && reasoningEffort === undefined) {
          usedEffort = false
          res = await sendSelect(false)
        } else {
          throw err
        }
      }
    } catch (err) {
      const currentAfter = sessionsMap.value.get(cur.key) ?? cur
      sessionsMap.value.set(cur.key, {
        ...currentAfter,
        models: prevModels,
        modelLabel: prevModelLabel,
      })
      throw err
    }

    const latest = sessionsMap.value.get(cur.key) ?? cur
    const baseModels = res?.models ?? latest.models
    const confirmed = res?.current ?? res?.selected
    const nextProvider = confirmed?.provider ?? provider
    const nextModel = confirmed?.model ?? model
    const resolvedEffort = confirmed?.reasoningEffort ?? (usedEffort ? effortToSend : undefined)
    sessionsMap.value.set(cur.key, {
      ...latest,
      modelLabel: nextModel,
      ...(baseModels
        ? {
            models: {
              ...baseModels,
              current: {
                provider: nextProvider,
                model: nextModel,
                ...(resolvedEffort !== undefined
                  ? { reasoningEffort: resolvedEffort }
                  : {}),
              },
            },
          }
        : {}),
    })
  }

  async function selectPreset(agentPreset: string): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await client.callRpc(cur.serverId, 'agentPreset.select', {
      sessionId: cur.sessionId,
      agentPreset,
    })
    sessionsMap.value.set(cur.key, {
      ...cur,
      agentPreset,
      category: `Preset · ${agentPreset}`,
    })
  }

  async function forkActiveSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    const { sessionId } = await client.callRpc<{ sessionId: string }>(cur.serverId, 'session.fork', {
      sessionId: cur.sessionId,
    })
    await openSession(cur.serverId, sessionId)
  }

  async function renameActiveSession(title: string): Promise<void> {
    const cur = activeSession.value
    const trimmed = title.trim()
    if (!cur || !trimmed) return
    await client.callRpc(cur.serverId, 'session.rename', {
      sessionId: cur.sessionId,
      title: trimmed,
    })
    const renamed: HubSessionView = { ...cur, title: trimmed }
    sessionsMap.value.set(cur.key, renamed)
    syncRecentBotSnapshot(renamed)
  }

  async function createNewSession(params: { serverId: string; cwd: string; agentPreset?: string }): Promise<void> {
    const created = await client.callRpc<{ sessionId: string; agentPreset?: string }>(
      params.serverId,
      'session.create',
      { cwd: params.cwd, agentPreset: params.agentPreset },
    )
    const node = nodes.value.find(n => n.serverId === params.serverId)
    const view = upsertSessionFromSummary({
      serverId: params.serverId,
      serverName: node?.displayName ?? params.serverId,
      sessionId: created.sessionId,
      updatedAt: Date.now(),
      running: false,
      blank: false,
      cwd: params.cwd,
      agentPreset: created.agentPreset,
    })
    await openSession(params.serverId, view.sessionId)
  }

  async function listRemoteDirectory(serverId: string, path?: string): Promise<DirectoryListing> {
    return client.callRpc<DirectoryListing>(serverId, 'host.listDirectory', path ? { path } : {})
  }

  async function createRemoteDirectory(serverId: string, path: string, name: string): Promise<{ path: string }> {
    return client.callRpc<{ path: string }>(serverId, 'host.createDirectory', { path, name })
  }

  async function fetchServerPresets(serverId: string): Promise<AgentPresetItem[]> {
    const res = await client.callRpc<{ presets: AgentPresetItem[] }>(serverId, 'agentPreset.list', {})
    return res.presets ?? []
  }

  async function exportActiveSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await client.downloadSessionExport(cur.serverId, cur.sessionId)
  }

  async function addForwardServer(payload: {
    serverId: string
    displayName?: string
    url: string
    token: string
    tags?: string[]
  }): Promise<void> {
    const node = withNodeAppearance(await client.addForwardNode(payload))
    const idx = nodes.value.findIndex(n => n.serverId === node.serverId)
    if (idx >= 0) nodes.value[idx] = node
    else nodes.value.push(node)
  }

  async function updateServerAppearance(
    serverId: string,
    patch: { readonly botShape?: string | null; readonly botColor?: string | null },
  ): Promise<void> {
    const nextLocal = { ...localNodeAppearances.value }
    const currentLocal = { ...(nextLocal[serverId] ?? {}) }
    const currentNode = nodes.value.find(n => n.serverId === serverId)

    const resolvedShape = patch.botShape === undefined
      ? (currentNode?.botShape ?? currentLocal.botShape)
      : (patch.botShape?.trim() || undefined)
    const resolvedColor = patch.botColor === undefined
      ? (currentNode?.botColor ?? currentLocal.botColor)
      : (patch.botColor?.trim() || undefined)

    if (resolvedShape || resolvedColor) {
      nextLocal[serverId] = {
        ...(resolvedShape ? { botShape: resolvedShape } : {}),
        ...(resolvedColor ? { botColor: resolvedColor } : {}),
      }
    } else {
      delete nextLocal[serverId]
    }
    localNodeAppearances.value = nextLocal
    persistLocalNodeAppearances()

    // Apply immediately so the UI feels instant across all cards & headers
    const idx = nodes.value.findIndex(n => n.serverId === serverId)
    if (idx >= 0) {
      const base = { ...nodes.value[idx]! }
      if (resolvedShape) base.botShape = resolvedShape
      else delete (base as { botShape?: string }).botShape
      if (resolvedColor) base.botColor = resolvedColor
      else delete (base as { botColor?: string }).botColor
      nodes.value[idx] = base
    }

    try {
      const updated = await client.updateNode(serverId, patch)
      const latestIdx = nodes.value.findIndex(n => n.serverId === serverId)
      const merged = withNodeAppearance(updated)
      if (latestIdx >= 0) nodes.value[latestIdx] = merged
      else nodes.value.push(merged)
    } catch (error) {
      // Allow graceful local-only persistence if connecting to a Hub version without appearance fields
      if (error instanceof HubApiError && error.status === 400 && error.code === 'invalid_request') {
        return
      }
      throw error
    }
  }

  async function setServerSubBots(serverId: string, allowSubBots: boolean): Promise<void> {
    const updated = withNodeAppearance(await client.updateNode(serverId, { allowSubBots }))
    const idx = nodes.value.findIndex(node => node.serverId === serverId)
    if (idx >= 0) nodes.value[idx] = updated
  }

  async function renameServer(serverId: string, displayName: string): Promise<void> {
    const trimmed = displayName.trim()
    if (!trimmed) return
    const updated = withNodeAppearance(await client.renameNode(serverId, trimmed))
    const idx = nodes.value.findIndex(n => n.serverId === serverId)
    if (idx >= 0) nodes.value[idx] = updated
    else nodes.value.push(updated)
    syncServerDisplayName(serverId, updated.displayName)
    apiKeys.value = apiKeys.value.map(k =>
      k.nodeId === serverId ? { ...k, displayName: updated.displayName } : k,
    )
  }

  async function removeServer(serverId: string): Promise<void> {
    await client.removeNode(serverId)
    resetServerSessionLoads(serverId)
    offlineNotifiedNodeIds.delete(serverId)
    if (localNodeAppearances.value[serverId]) {
      const nextLocal = { ...localNodeAppearances.value }
      delete nextLocal[serverId]
      localNodeAppearances.value = nextLocal
      persistLocalNodeAppearances()
    }
    nodes.value = nodes.value.filter(n => n.serverId !== serverId)
    for (const [k, v] of sessionsMap.value.entries()) {
      if (v.serverId === serverId) {
        sessionsMap.value.delete(k)
        clearCoordinatorDispatched(k)
      }
    }
    if (activeSession.value?.serverId === serverId) {
      activeSessionKey.value = null
    }
    if (serverFilter.value === serverId) serverFilter.value = 'all'
  }

  async function fetchApiKeys(): Promise<void> {
    const res = await client.listApiKeys()
    apiKeys.value = res.keys
    configApiKeyCount.value = res.configKeyCount
  }

  async function createApiKey(payload: { name: string; displayName?: string; tags?: string[] }): Promise<{ apiKey: string; info: ApiKeyInfo }> {
    const created = await client.createApiKey(payload)
    await fetchApiKeys()
    return created
  }

  async function deleteApiKey(id: string): Promise<void> {
    await client.deleteApiKey(id)
    apiKeys.value = apiKeys.value.filter(k => k.id !== id)
  }

  async function fetchExternalApiKeys(): Promise<void> {
    const res = await client.listExternalApiKeys()
    externalApiKeysAvailable.value = res.available
    externalApiKeys.value = res.keys
  }

  async function createExternalApiKey(name: string): Promise<{ apiKey: string; key: ExternalApiKeyInfo }> {
    const created = await client.createExternalApiKey({ name })
    await fetchExternalApiKeys()
    return created
  }

  async function deleteExternalApiKey(id: string): Promise<void> {
    await client.deleteExternalApiKey(id)
    externalApiKeys.value = externalApiKeys.value.filter(k => k.id !== id)
  }

  async function rotateApiKey(id: string, expectedPrefix: string): Promise<{ apiKey: string; info: ApiKeyInfo }> {
    const rotated = await client.rotateApiKey(id, expectedPrefix)
    apiKeys.value = apiKeys.value.map(key => key.id === id ? rotated.info : key)
    return rotated
  }

  async function revokeNodeTrust(serverId: string): Promise<void> {
    await client.revokeNodeTrust(serverId)
    await refreshNodes()
  }

  function markCoordinatorDispatched(key: string): void {
    const next = new Set(coordinatorDispatchedKeys.value)
    next.add(key)
    coordinatorDispatchedKeys.value = next
  }

  function clearCoordinatorDispatched(key: string): void {
    if (!coordinatorDispatchedKeys.value.has(key)) return
    const next = new Set(coordinatorDispatchedKeys.value)
    next.delete(key)
    coordinatorDispatchedKeys.value = next
  }

  function resetCoordinatorView(): void {
    resetMaisNativeWeb()
    maisBotModelRequest?.abort()
    maisBotModelSaveRequest?.abort()
    maisBotModelRequest = maisBotModelSaveRequest = undefined
    maisBotModelSaving.value = maisBotModelLoading.value = false
    maisBotModelConfig.value = undefined
    maisBotModelError.value = undefined
    coordinatorRequest?.abort()
    tasksRequest?.abort()
    schedulesRequest?.abort()
    scheduleUpdateRequest?.abort()
    runsRequest?.abort()
    cancelRequest?.abort()
    maisBotSessionsRequest?.abort()
    maisBotSendRequest?.abort()
    coordinatorRequest = tasksRequest = schedulesRequest = scheduleUpdateRequest = runsRequest = cancelRequest = maisBotSessionsRequest = maisBotSendRequest = undefined
    coordinatorLocalId.value = undefined
    coordinatorBusy.value = false
    maisBotSessions.value = []
    maisBotSessionsLoading.value = false
    maisBotAccessAvailable.value = null
    maisBotSessionsError.value = undefined
    maisBotSendBusy.value = false
    coordinatorTasks.value = []
    coordinatorSchedules.value = []
    coordinatorSchedulesLoading.value = false
    coordinatorSchedulesError.value = undefined
    coordinatorSchedulePending.value = undefined
    coordinatorTasksLoading.value = false
    coordinatorTasksError.value = undefined
    coordinatorState.value = undefined
    coordinatorRunsLoading.value = false
    coordinatorRunsError.value = undefined
    coordinatorCancelNotice.value = undefined
    coordinatorMessages.value = []
    coordinatorRemoteMessages.value = []
    loadedMentionKey = undefined
    recentBotsFetchRequest?.abort()
    recentBotsFetchRequest = undefined
    ++recentBotsMutationEpoch
    recentBots.value = []
    loadedRecentBotsKey = undefined
    stopMentionSyncTimer()
    mentionSyncInFlight.clear()
    mentionObservedRunning.clear()
    coordinatorDispatchedKeys.value.clear()
  }

  async function refreshCoordinatorTasks(): Promise<void> {
    tasksRequest?.abort()
    const request = tasksRequest = new AbortController()
    coordinatorTasksLoading.value = true
    coordinatorTasksError.value = undefined
    try {
      const tasks = await client.fetchCoordinatorTasks(request.signal)
      if (!request.signal.aborted) coordinatorTasks.value = tasks
    } catch (error) {
      if (!request.signal.aborted) coordinatorTasksError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (tasksRequest === request) {
        tasksRequest = undefined
        coordinatorTasksLoading.value = false
      }
    }
  }

  async function refreshCoordinatorSchedules(): Promise<void> {
    schedulesRequest?.abort()
    const request = schedulesRequest = new AbortController()
    coordinatorSchedulesLoading.value = true
    coordinatorSchedulesError.value = undefined
    try {
      const schedules = await client.fetchCoordinatorSchedules(request.signal)
      if (!request.signal.aborted) coordinatorSchedules.value = schedules
    } catch (error) {
      if (!request.signal.aborted) coordinatorSchedulesError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (schedulesRequest === request) {
        schedulesRequest = undefined
        coordinatorSchedulesLoading.value = false
      }
    }
  }

  async function updateCoordinatorSchedule(scheduleId: string, action: 'activate' | 'cancel'): Promise<void> {
    if (scheduleUpdateRequest) return
    schedulesRequest?.abort()
    const request = scheduleUpdateRequest = new AbortController()
    coordinatorSchedulePending.value = scheduleId
    coordinatorSchedulesError.value = undefined
    try {
      const updated = await client.updateCoordinatorSchedule(scheduleId, action, request.signal)
      if (!request.signal.aborted) {
        coordinatorSchedules.value = coordinatorSchedules.value.map(item => item.scheduleId === updated.scheduleId ? updated : item)
      }
    } catch (error) {
      if (!request.signal.aborted) coordinatorSchedulesError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (scheduleUpdateRequest === request) {
        scheduleUpdateRequest = undefined
        coordinatorSchedulePending.value = undefined
      }
    }
  }

  async function refreshCoordinatorRuns(): Promise<void> {
    runsRequest?.abort()
    const request = runsRequest = new AbortController()
    coordinatorRunsLoading.value = true
    coordinatorRunsError.value = undefined
    try {
      const state = await client.fetchCoordinatorState(request.signal)
      if (request.signal.aborted) return
      if (!coordinatorLocalId.value && state.activeRequestId !== coordinatorState.value?.activeRequestId) {
        coordinatorCancelNotice.value = undefined
      }
      coordinatorState.value = state
    } catch (error) {
      if (!request.signal.aborted) coordinatorRunsError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (runsRequest === request) {
        runsRequest = undefined
        coordinatorRunsLoading.value = false
      }
    }
  }

  async function cancelCoordinatorTurn(): Promise<void> {
    const requestId = coordinatorActiveId.value
    if (!requestId || cancelRequest) return
    const request = cancelRequest = new AbortController()
    try {
      await client.cancelCoordinatorTurn(requestId, request.signal)
      if (!request.signal.aborted && coordinatorActiveId.value === requestId) {
        coordinatorCancelNotice.value = '已请求取消，不代表远程执行已停止。'
      }
    } catch (error) {
      if (!request.signal.aborted && coordinatorActiveId.value === requestId) {
        coordinatorCancelNotice.value = error instanceof Error ? error.message : String(error)
      }
    } finally {
      if (cancelRequest === request) cancelRequest = undefined
    }
  }

  function newCoordinatorRequestId(): string {
    return globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('')
  }

  async function sendCoordinatorDispatch(text: string): Promise<void> {
    const trimmed = text.trim()
    if (!trimmed || coordinatorBusy.value) return
    const controller = new AbortController()
    const requestId = newCoordinatorRequestId()
    coordinatorRequest = controller
    coordinatorLocalId.value = requestId
    coordinatorCancelNotice.value = undefined
    coordinatorBusy.value = true
    const id = ++coordinatorMessageSeq
    coordinatorMessages.value.push({ id: `coord-u-${id}`, role: 'user', text: trimmed, time: Date.now() })
    let replyIndex: number | undefined
    try {
      await client.runCoordinator(trimmed, frame => {
        if (controller.signal.aborted) return
        if (frame.type === 'text') {
          if (replyIndex === undefined) {
            replyIndex = coordinatorMessages.value.length
            coordinatorMessages.value.push({ id: `coord-a-${id}`, role: 'assistant', text: frame.text, time: Date.now() })
          } else {
            const previous = coordinatorMessages.value[replyIndex]
            if (previous) coordinatorMessages.value[replyIndex] = { ...previous, text: previous.text + frame.text }
          }
        } else if (frame.type === 'worker') {
          const key = sessionKey(frame.serverId, frame.sessionId)
          if (frame.status === 'running') {
            const current = sessionsMap.value.get(key)
            if (current) {
              sessionsMap.value.set(key, { ...current, blank: false, running: true, statusCategory: 'running', stepLabel: '运行中…' })
            } else {
              upsertSessionFromSummary({ serverId: frame.serverId, sessionId: frame.sessionId,
                serverName: nodes.value.find(n => n.serverId === frame.serverId)?.displayName ?? frame.serverId,
                updatedAt: Date.now(), running: true, blank: false })
            }
            markCoordinatorDispatched(key)
          } else {
            const latest = sessionsMap.value.get(key)
            if (latest && (!frame.outcome || ['completed', 'cancelled', 'failed'].includes(frame.outcome))) {
              sessionsMap.value.set(key, { ...latest, running: false, stepLabel: '空闲', statusCategory: deriveStatusCategory({ ...latest, running: false }) })
            }
            clearCoordinatorDispatched(key)
          }
        }
      }, controller.signal, requestId)
    } catch (error) {
      if (!controller.signal.aborted) {
        const msg = error instanceof Error ? error.message : String(error)
        coordinatorMessages.value.push({ id: `coord-e-${id}`, role: 'assistant', badge: '未完成', text: msg, time: Date.now() })
      }
    } finally {
      if (coordinatorRequest === controller) {
        coordinatorRequest = undefined
        coordinatorLocalId.value = undefined
        if (coordinatorState.value?.activeRequestId === requestId) {
          coordinatorState.value = { ...coordinatorState.value, activeRequestId: null }
        }
        coordinatorBusy.value = false
        coordinatorDispatchedKeys.value.clear()
        if (currentUser.value || maisBotModelConfig.value) void refreshMaisBotModelConfig()
      }
    }
  }

  async function refreshMaisBotSessions(): Promise<void> {
    maisBotSessionsRequest?.abort()
    const request = maisBotSessionsRequest = new AbortController()
    maisBotSessionsLoading.value = true
    maisBotSessionsError.value = undefined
    try {
      const res = await client.fetchMaisBotSessions(request.signal)
      if (request.signal.aborted) return
      maisBotSessions.value = res.sessions
      maisBotAccessAvailable.value = true
    } catch (error) {
      if (request.signal.aborted) return
      if (error instanceof HubApiError && [403, 404, 503].includes(error.status)) {
        maisBotSessions.value = []
        maisBotAccessAvailable.value = false
        maisBotSessionsError.value = error.message
      } else {
        maisBotSessionsError.value = error instanceof Error ? error.message : String(error)
      }
    } finally {
      if (maisBotSessionsRequest === request) {
        maisBotSessionsRequest = undefined
        maisBotSessionsLoading.value = false
      }
    }
  }

  async function setMaisBotSessionMembership(
    target: MaisBotSessionTarget,
    joined: boolean,
    signal: AbortSignal,
  ): Promise<MaisBotSessionAccess> {
    const token = webToken.value
    const res = await client.setMaisBotSessionMembership(target, joined, signal)
    if (signal.aborted || webToken.value !== token) return res
    if (res.session || !joined) {
      const remaining = maisBotSessions.value.filter(item => item.serverId !== target.serverId || item.sessionId !== target.sessionId)
      maisBotSessions.value = res.session ? [...remaining, res.session] : remaining
    }
    void refreshMaisBotSessions()
    return res
  }

  async function renameMaisBotSession(
    target: MaisBotSessionTarget,
    name: string,
    signal?: AbortSignal,
  ): Promise<MaisBotSessionAccess> {
    const token = webToken.value
    const res = await client.renameMaisBotSession(target, name, signal)
    if (signal?.aborted || webToken.value !== token) return res
    if (res.session) {
      const remaining = maisBotSessions.value.filter(item => item.serverId !== target.serverId || item.sessionId !== target.sessionId)
      maisBotSessions.value = [...remaining, res.session]
    }
    void refreshMaisBotSessions()
    return res
  }

  async function sendMaisBotSessionMessage(
    target: {
      readonly serverId: string
      readonly sessionId?: string
      readonly label: string
      readonly shareId?: string
      readonly online?: boolean
      readonly canSendOffline?: boolean
    },
    text: string,
    displayLabel?: string,
  ): Promise<void> {
    const trimmed = text.trim()
    if (!trimmed || maisBotSendBusy.value) return
    const controller = new AbortController()
    const requestId = newCoordinatorRequestId()
    maisBotSendRequest = controller
    maisBotSendBusy.value = true
    const mentionName = displayLabel || target.label
    const id = `${Date.now()}-${++coordinatorMessageSeq}`
    const userMsg: CoordinatorMessage = {
      id: `coord-u-${id}`,
      role: 'user',
      text: trimmed,
      mentions: [`@${mentionName}`],
      ...(target.sessionId ? { sessionTarget: { serverId: target.serverId, sessionId: target.sessionId } } : {}),
      time: Date.now(),
    }
    coordinatorRemoteMessages.value.push(userMsg)
    persistMentionHistory([userMsg])
    const targetNode = nodes.value.find(node => node.serverId === target.serverId)
    const queuedOffline = targetNode
      ? targetNode.status !== 'online' && targetNode.acceptsOfflinePrompts === true
      : target.online === false && target.canSendOffline === true
    try {
      let accepted = false
      let resolvedSessionId = target.sessionId
      let baselineSeq: number | undefined
      if (target.shareId) {
        const [baseline, result] = await Promise.all([
          client.getMaisBotSessionMessages(target.shareId, 1, controller.signal).catch(() => undefined),
          client.sendMaisBotSessionMessage(target.shareId, trimmed, controller.signal, requestId),
        ])
        const lastBaselineMsg = Array.isArray(baseline?.messages) ? baseline.messages.at(-1) : undefined
        if (lastBaselineMsg?.role === 'assistant' && typeof lastBaselineMsg.seq === 'number') {
          baselineSeq = lastBaselineMsg.seq
        }
        accepted = result.accepted
      } else {
        if (!resolvedSessionId) {
          const created = await client.callRpc<{ sessionId: string; agentPreset?: string }>(
            target.serverId,
            'session.create',
            { cwd: '/' },
          )
          resolvedSessionId = created.sessionId
          const node = nodes.value.find(n => n.serverId === target.serverId)
          upsertSessionFromSummary({
            serverId: target.serverId,
            serverName: node?.displayName ?? target.serverId,
            sessionId: resolvedSessionId,
            updatedAt: Date.now(),
            running: false,
            blank: false,
            cwd: '/',
            agentPreset: created.agentPreset,
          })
        }
        const rpcRes = await client.callRpc<{ accepted?: boolean } | undefined>(target.serverId, 'session.prompt', {
          sessionId: resolvedSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: trimmed }],
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        })
        accepted = rpcRes?.accepted !== false
      }
      if (controller.signal.aborted) return
      if (accepted) {
        const replyMsg: CoordinatorMessage = {
          id: `coord-a-${id}`,
          role: 'assistant',
          badge: mentionName,
          text: queuedOffline ? `${mentionName} 已离线排队，节点上线后处理…` : `${mentionName} 正在思考…`,
          thinkingAgent: mentionName,
          mentionState: 'thinking',
          ...(target.shareId ? { shareId: target.shareId } : {}),
          promptText: trimmed,
          ...(baselineSeq !== undefined ? { baselineSeq } : {}),
          ...(resolvedSessionId ? { sessionTarget: { serverId: target.serverId, sessionId: resolvedSessionId } } : {}),
          time: Date.now(),
        }
        coordinatorRemoteMessages.value.push(replyMsg)
        persistMentionHistory([replyMsg])
        ensureMentionSyncTimer()
        void syncPendingMentionMessages()
      } else {
        const unconfirmedMsg: CoordinatorMessage = {
          id: `coord-e-${id}`,
          role: 'assistant',
          badge: '未确认',
          text: `未确认 @${mentionName} 是否成功入队，请核对原会话后再决定是否重试。`,
          ...(resolvedSessionId ? { sessionTarget: { serverId: target.serverId, sessionId: resolvedSessionId } } : {}),
          time: Date.now(),
        }
        coordinatorRemoteMessages.value.push(unconfirmedMsg)
        persistMentionHistory([unconfirmedMsg])
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const msg = error instanceof Error ? error.message : String(error)
        const errorMsg: CoordinatorMessage = {
          id: `coord-e-${id}`,
          role: 'assistant',
          badge: '发送失败',
          text: msg,
          ...(target.sessionId ? { sessionTarget: { serverId: target.serverId, sessionId: target.sessionId } } : {}),
          time: Date.now(),
        }
        coordinatorRemoteMessages.value.push(errorMsg)
        persistMentionHistory([errorMsg])
      }
    } finally {
      if (maisBotSendRequest === controller) {
        maisBotSendRequest = undefined
        maisBotSendBusy.value = false
      }
    }
  }

  return {
    hubBaseUrl,
    webToken,
    hubConnected,
    connectionError,
    authChecked,
    authRequiresLogin,
    userAuthEnabled,
    hasUsers,
    currentUser,
    usersList,
    apiKeys,
    configApiKeyCount,
    nodes,
    nodesLoading,
    serverSessionLoads,
    sessions,
    workspaceSessions,
    filteredSessions,
    filteredSessionGroups,
    activeSession,
    activeSessionKey,
    coordinatorDispatchedKeys,
    statusFilter,
    serverFilter,
    searchQuery,
    statusCounts,
    titleGroupStatusCounts,
    onlineNodesCount,
    avatarMood,
    moodSubtitle,
    isDrawerOpen,
    showOfflineNotice,
    homeRedirectNotice,
    coordinatorMessages,
    coordinatorRemoteMessages,
    mainChatMessages,
    nativeChat,
    groupChat,
    sendNativeMainMessage: (text: string, mode: 'queue' | 'steer' = 'queue', attachments: readonly NativePromptAttachment[] = []) =>
      nativeChat.submit(text, newCoordinatorRequestId(), mode, attachments),
    coordinatorBusy,
    coordinatorTasks,
    coordinatorTasksLoading,
    coordinatorSchedules,
    coordinatorSchedulesLoading,
    coordinatorSchedulesError,
    coordinatorSchedulePending,
    coordinatorTasksError,
    coordinatorActiveId,
    coordinatorState,
    coordinatorRunsLoading,
    coordinatorRunsError,
    coordinatorCancelNotice,
    connectHub,
    setupInitialAdmin,
    loginWithPassword,
    logoutUser,
    fetchUsersList,
    createHubUser,
    deleteHubUser,
    changeOwnPassword,
    refreshNodes,
    notifyAcpPluginUpdate,
    loadServerSessions,
    loadAllServerSessions,
    scheduleAllSessionsRefresh,
    openSession,
    ensureSessionPreviews,
    previewLoadingKeys,
    refreshSessionModels,
    loadOlderHistory,
    closeActiveSession,
    dismissOfflineNotice,
    sendPrompt,
    cancelActiveSession,
    updateQueueItem,
    updateSessionGoal,
    respondApproval,
    respondQuestion,
    cancelQuestion,
    retryErroredSession,
    selectModel,
    selectPreset,
    forkActiveSession,
    renameActiveSession,
    createNewSession,
    listRemoteDirectory,
    createRemoteDirectory,
    fetchServerPresets,
    exportActiveSession,
    addForwardServer,
    nodeAppearance,
    updateServerAppearance,
    renameServer,
    setServerSubBots,
    removeServer,
    fetchApiKeys,
    createApiKey,
    getApiKeyForCopy: (id: string) => client.getApiKeyForCopy(id),
    rotateApiKey,
    deleteApiKey,
    externalApiKeys,
    externalApiKeysAvailable,
    fetchExternalApiKeys,
    createExternalApiKey,
    deleteExternalApiKey,
    revokeNodeTrust,
    setMaisBotSessionMembership,
    renameMaisBotSession,
    maisBotSessions,
    maisBotSessionsLoading,
    maisBotAccessAvailable,
    maisBotSessionsError,
    maisBotSendBusy,
    recentBots,
    recordRecentBot,
    removeRecentBot,
    clearRecentBots,
    refreshRecentBotsFromServer,
    refreshMaisBotSessions,
    sendMaisBotSessionMessage,
    syncPendingMentionMessages,
    loadMentionHistory,
    refreshMentionHistoryFromServer,
    sendCoordinatorDispatch,
    maisNativeWeb,
    refreshMaisNativeWeb,
    maisBotModelConfig,
    maisBotModelError,
    maisBotModelSaving,
    maisBotModelLoading,
    refreshMaisBotModelConfig,
    updateMaisBotModelConfig,
    refreshCoordinatorTasks,
    refreshCoordinatorSchedules,
    updateCoordinatorSchedule,
    refreshCoordinatorRuns,
    cancelCoordinatorTurn,
  }
})
