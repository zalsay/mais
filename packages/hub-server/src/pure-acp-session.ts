import type {
  ContentBlock,
  SessionConfigOption,
  SessionConfigSelect,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionNotification,
  ToolCallContent,
} from '@agentclientprotocol/sdk'

export interface PureAcpModelsSnapshot {
  readonly current: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }
  readonly routable: boolean
  readonly groups: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly models: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly description?: string
      readonly reasoning: {
        readonly efforts: ReadonlyArray<{ readonly id: string; readonly name: string }>
        readonly defaultEffort?: string
      }
    }>
  }>
}

type SelectConfigOption = Extract<SessionConfigOption, { type: 'select' }>

export function findAcpModelConfigOption(
  options?: ReadonlyArray<SessionConfigOption> | null,
): SelectConfigOption | undefined {
  if (!Array.isArray(options)) return undefined
  return options.find((opt): opt is SelectConfigOption => opt.type === 'select' && opt.category === 'model')
    ?? options.find((opt): opt is SelectConfigOption => opt.type === 'select' && opt.id === 'model')
}

export function findAcpThoughtConfigOption(
  options?: ReadonlyArray<SessionConfigOption> | null,
): SelectConfigOption | undefined {
  if (!Array.isArray(options)) return undefined
  return options.find((opt): opt is SelectConfigOption => opt.type === 'select' && opt.category === 'thought_level')
    ?? options.find(
      (opt): opt is SelectConfigOption =>
        opt.type === 'select' && (opt.id === 'thought_level' || opt.id === 'reasoning_effort' || opt.id === 'reasoningEffort'),
    )
}

function isConfigSelectGroup(
  item: SessionConfigSelectOption | SessionConfigSelectGroup,
): item is SessionConfigSelectGroup {
  return 'options' in item && Array.isArray(item.options)
}

export function flattenAcpSelectOptions(option?: SessionConfigSelect | null): SessionConfigSelectOption[] {
  if (!option || !Array.isArray(option.options)) return []
  const flat: SessionConfigSelectOption[] = []
  for (const item of option.options) {
    if (isConfigSelectGroup(item)) flat.push(...item.options)
    else flat.push(item)
  }
  return flat
}

export function buildPureAcpModelsSnapshot(
  options: ReadonlyArray<SessionConfigOption> | null | undefined,
  agentName?: string,
): PureAcpModelsSnapshot | undefined {
  const modelOpt = findAcpModelConfigOption(options)
  if (!modelOpt || !Array.isArray(modelOpt.options) || modelOpt.options.length === 0) return undefined

  const thoughtOpt = findAcpThoughtConfigOption(options)
  const efforts = flattenAcpSelectOptions(thoughtOpt).map(opt => ({
    id: opt.value,
    name: opt.name.trim() || opt.value,
  }))
  const reasoningMeta = {
    efforts,
    ...(thoughtOpt?.currentValue ? { defaultEffort: thoughtOpt.currentValue } : {}),
  }

  const mapModel = (opt: SessionConfigSelectOption) => ({
    id: opt.value,
    name: opt.name.trim() || opt.value,
    ...(opt.description ? { description: opt.description } : {}),
    reasoning: reasoningMeta,
  })

  const hasGroups = modelOpt.options.some(isConfigSelectGroup)
  const groups = hasGroups
    ? modelOpt.options
        .filter(isConfigSelectGroup)
        .filter(group => group.options.length > 0)
        .map(group => ({
          id: group.group,
          name: group.name.trim() || group.group,
          models: group.options.map(mapModel),
        }))
    : [{
        id: 'acp',
        name: agentName?.trim() || modelOpt.name?.trim() || 'ACP',
        models: (modelOpt.options as SessionConfigSelectOption[]).map(mapModel),
      }]

  if (groups.length === 0 || groups.every(g => g.models.length === 0)) return undefined

  const currentModel = modelOpt.currentValue || groups[0]!.models[0]!.id
  const currentProvider = groups.find(g => g.models.some(m => m.id === currentModel))?.id ?? groups[0]!.id

  return {
    routable: true,
    current: {
      provider: currentProvider,
      model: currentModel,
      ...(thoughtOpt?.currentValue ? { reasoningEffort: thoughtOpt.currentValue } : {}),
    },
    groups,
  }
}

export interface PureAcpRecordedEvent {
  readonly event: {
    readonly seq: number
    readonly time: number
    readonly type: string
    readonly data: Record<string, unknown>
  }
}

interface PureAcpSessionState {
  cwd?: string
  title?: string
  running: boolean
  updatedAt: number
  seq: number
  events: PureAcpRecordedEvent[]
  captureReplay?: SessionNotification[]
  configOptions?: SessionConfigOption[]
}

export function extractAcpContentText(block: ContentBlock | undefined): string {
  if (!block) return ''
  if (block.type === 'text') return block.text
  if (block.type === 'resource_link') return `[${block.name || block.uri}](${block.uri})`
  if (block.type === 'resource' && 'text' in block.resource && typeof block.resource.text === 'string') {
    return block.resource.text
  }
  return ''
}

export function extractAcpToolContentText(
  content?: ReadonlyArray<ToolCallContent> | null,
  rawOutput?: unknown,
): string {
  if (Array.isArray(content) && content.length > 0) {
    const parts: string[] = []
    for (const item of content) {
      if (item.type === 'content') {
        const text = extractAcpContentText(item.content)
        if (text) parts.push(text)
      } else if (item.type === 'diff') {
        parts.push(`[diff ${item.path}]\n${item.newText}`)
      } else if (item.type === 'terminal') {
        parts.push(`[terminal ${item.terminalId}]`)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (typeof rawOutput === 'string') return rawOutput
  if (rawOutput !== undefined && rawOutput !== null) return JSON.stringify(rawOutput, null, 2)
  return ''
}

/**
 * Convert DSH-style prompt content parts (text, image, file) into standard ACP prompt blocks.
 */
export function buildAcpPromptBlocks(rawContent: unknown): ContentBlock[] {
  if (!Array.isArray(rawContent)) return []
  const blocks: ContentBlock[] = []
  for (const raw of rawContent) {
    if (!raw || typeof raw !== 'object') continue
    const part = raw as {
      type?: unknown
      text?: unknown
      mediaType?: unknown
      data?: unknown
      name?: unknown
      dataBase64?: unknown
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text })
    } else if (part.type === 'image' && typeof part.data === 'string' && typeof part.mediaType === 'string') {
      blocks.push({ type: 'image', mimeType: part.mediaType, data: part.data })
    } else if (part.type === 'file' && typeof part.name === 'string') {
      const textBody = typeof part.dataBase64 === 'string'
        ? Buffer.from(part.dataBase64, 'base64').toString('utf8')
        : ''
      blocks.push({ type: 'text', text: `[文件: ${part.name}]\n${textBody}` })
    }
  }
  return blocks
}

export function formatAcpErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message?: unknown }).message ?? 'Unknown ACP error')
  }
  return String(error)
}

/**
 * In-memory Hub-side tracker for Pure ACP nodes (`!isDshNode`).
 * Synthesizes session lifecycle & history events while respecting ACP `session/update`.
 */
export class PureAcpSessionStore {
  private readonly sessions = new Map<string, PureAcpSessionState>()

  private ensure(sessionId: string): PureAcpSessionState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = {
        running: false,
        updatedAt: Date.now(),
        seq: 0,
        events: [],
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  private appendOrMergeChunk(
    state: PureAcpSessionState,
    chunkType: 'text-delta' | 'reasoning-delta',
    text: string,
    time: number,
    messageId?: string,
    fromResource = false,
  ): void {
    const tail = state.events[state.events.length - 1]
    const prevChunk = tail?.event.type === 'assistant/chunk'
      ? (tail.event.data['chunk'] as { type?: unknown; text?: unknown } | undefined)
      : undefined
    const data = { ...(messageId ? { messageId } : {}), ...(fromResource ? { fromResource: true } : {}) }
    if (prevChunk && prevChunk.type === chunkType && typeof prevChunk.text === 'string'
      && Boolean(tail?.event.data['fromResource']) === fromResource && tail?.event.data['messageId'] === messageId) {
      state.events[state.events.length - 1] = {
        event: {
          ...tail!.event,
          time,
          data: { ...data, chunk: { type: chunkType, text: prevChunk.text + text } },
        },
      }
      return
    }
    this.appendEvent(state, 'assistant/chunk', { ...data, chunk: { type: chunkType, text } }, time)
  }

  private appendEvent(
    state: PureAcpSessionState,
    type: string,
    data: Record<string, unknown>,
    time = Date.now(),
  ): PureAcpRecordedEvent {
    const entry: PureAcpRecordedEvent = {
      event: {
        seq: ++state.seq,
        time,
        type,
        data,
      },
    }
    state.events.push(entry)
    return entry
  }

  recordSessionMeta(
    sessionId: string,
    meta: { readonly cwd?: string; readonly title?: string | null; readonly updatedAt?: number },
  ): void {
    const state = this.ensure(sessionId)
    if (meta.cwd !== undefined) state.cwd = meta.cwd
    if (typeof meta.title === 'string' && meta.title.trim()) state.title = meta.title
    if (meta.updatedAt !== undefined && Number.isFinite(meta.updatedAt)) state.updatedAt = meta.updatedAt
  }

  isRunning(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.running ?? false
  }

  getCwd(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.cwd
  }

  getTitle(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.title
  }

  setTitle(sessionId: string, title: string): void {
    const state = this.ensure(sessionId)
    state.title = title
    state.updatedAt = Date.now()
  }

  recordConfigOptions(
    sessionId: string,
    configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
  ): void {
    if (!Array.isArray(configOptions)) return
    const state = this.ensure(sessionId)
    state.configOptions = [...configOptions]
  }

  hasConfigOptions(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.configOptions !== undefined
  }

  getConfigOptions(sessionId: string): ReadonlyArray<SessionConfigOption> | undefined {
    return this.sessions.get(sessionId)?.configOptions
  }

  getModelsSnapshot(sessionId: string, agentName?: string): PureAcpModelsSnapshot | undefined {
    return buildPureAcpModelsSnapshot(this.sessions.get(sessionId)?.configOptions, agentName)
  }

  hasEvents(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.events.length ?? 0) > 0
  }

  /**
   * Every session this store knows about, including ones that only exist
   * because the node pushed messages into them (e.g. proactive messages
   * sent outside any prompt turn). Lets the Hub surface such sessions in
   * the session list even when the node's own list omits them.
   */
  listKnownSessions(): Array<{
    readonly sessionId: string
    readonly cwd?: string
    readonly title?: string
    readonly updatedAt: number
  }> {
    return [...this.sessions.entries()].map(([sessionId, state]) => ({
      sessionId,
      cwd: state.cwd,
      title: state.title,
      updatedAt: state.updatedAt,
    }))
  }

  beginTurn(sessionId: string, content: ReadonlyArray<Record<string, unknown>>, rpcId: string): {
    readonly turnStart: PureAcpRecordedEvent
    readonly userMessage: PureAcpRecordedEvent
  } {
    const state = this.ensure(sessionId)
    const now = Date.now()
    state.running = true
    state.updatedAt = now
    const turnStart = this.appendEvent(state, 'turn/start', {}, now)
    const userMessage = this.appendEvent(state, 'user/message', {
      source: { kind: 'user', rpcId },
      content: [...content],
    }, now)
    return { turnStart, userMessage }
  }

  endTurn(
    sessionId: string,
    reason: { readonly kind: 'completed' | 'cancelled' | 'max-tokens' | 'error'; readonly error?: { readonly message: string } },
  ): PureAcpRecordedEvent {
    const state = this.ensure(sessionId)
    const now = Date.now()
    state.running = false
    state.updatedAt = now
    return this.appendEvent(state, 'turn/end', { reason }, now)
  }

  beginCapture(sessionId: string): void {
    const state = this.ensure(sessionId)
    state.captureReplay = []
  }

  endCapture(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (!state?.captureReplay) return
    const replayed = state.captureReplay
    state.captureReplay = undefined
    if (state.events.length === 0 && replayed.length > 0) {
      this.foldReplayedNotifications(state, replayed)
    }
  }

  private foldReplayedNotifications(state: PureAcpSessionState, notifications: ReadonlyArray<SessionNotification>): void {
    let pendingUserText = ''
    const flushUserText = (time: number): void => {
      if (!pendingUserText) return
      this.appendEvent(state, 'user/message', {
        source: { kind: 'user' },
        content: [{ type: 'text', text: pendingUserText }],
      }, time)
      pendingUserText = ''
    }

    for (const notification of notifications) {
      const now = Date.now()
      const update = notification.update
      if (update.sessionUpdate === 'user_message_chunk') {
        const text = extractAcpContentText(update.content)
        if (update.content.type === 'text') pendingUserText += text
        else if (text) {
          flushUserText(now)
          this.recordLiveUpdate(state, update, now)
        }
        continue
      }
      flushUserText(now)
      this.recordLiveUpdate(state, update, now)
    }
    flushUserText(Date.now())
  }

  /**
   * Record one incoming `session/update` notification.
   * Returns `true` when captured inside a `loadSession` replay so callers skip live WS broadcast.
   */
  recordNotification(notification: SessionNotification): boolean {
    const state = this.ensure(notification.sessionId)
    if (state.captureReplay) {
      state.captureReplay.push(notification)
      return true
    }
    const now = Date.now()
    state.updatedAt = now
    this.recordLiveUpdate(state, notification.update, now)
    return false
  }

  private recordLiveUpdate(state: PureAcpSessionState, update: SessionNotification['update'], time: number): void {
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const text = extractAcpContentText(update.content)
        if (text) {
          this.appendEvent(state, 'user/message', {
            source: { kind: 'user' },
            ...(update.content.type !== 'text' ? { fromResource: true } : {}),
            content: [{ type: 'text', text }],
          }, time)
        }
        break
      }
      case 'agent_message_chunk': {
        const text = extractAcpContentText(update.content)
        if (text) this.appendOrMergeChunk(state, 'text-delta', text, time, update.messageId || undefined, update.content.type !== 'text')
        break
      }
      case 'agent_thought_chunk': {
        const text = extractAcpContentText(update.content)
        if (text) this.appendOrMergeChunk(state, 'reasoning-delta', text, time)
        break
      }
      case 'tool_call': {
        this.appendEvent(state, 'tool/call', {
          callId: update.toolCallId,
          name: update.name || update.title || 'tool',
          arguments: typeof update.rawInput === 'string'
            ? update.rawInput
            : JSON.stringify(update.rawInput ?? {}),
        }, time)
        break
      }
      case 'tool_call_update': {
        if (update.status === 'completed' || update.status === 'failed') {
          const isError = update.status === 'failed'
          const output = extractAcpToolContentText(update.content, update.rawOutput)
          this.appendEvent(state, 'tool/result', {
            error: isError,
            message: {
              source: { kind: 'tool', callId: update.toolCallId },
              content: [{
                type: 'tool-result',
                toolCallId: update.toolCallId,
                isError,
                content: output,
              }],
            },
          }, time)
        }
        break
      }
      case 'plan': {
        this.appendEvent(state, 'todo/write', {
          todos: update.entries.map(entry => ({ content: entry.content, status: entry.status })),
        }, time)
        break
      }
      case 'session_info_update': {
        if (typeof update.title === 'string' && update.title.trim()) {
          state.title = update.title
        }
        break
      }
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) {
          state.configOptions = [...update.configOptions]
        }
        break
      }
      default:
        break
    }
  }

  getHistory(
    sessionId: string,
    options?: { readonly beforeSeq?: number; readonly maxMessages?: number },
  ): { readonly events: PureAcpRecordedEvent[]; readonly hasMore: boolean } {
    const state = this.sessions.get(sessionId)
    if (!state || state.events.length === 0) {
      return { events: [], hasMore: false }
    }
    const beforeSeq = options?.beforeSeq
    const filtered = beforeSeq !== undefined
      ? state.events.filter(item => item.event.seq < beforeSeq)
      : state.events
    const limit = Math.max(1, Math.min(200, options?.maxMessages ?? 50))
    if (filtered.length <= limit) {
      return { events: [...filtered], hasMore: false }
    }
    return {
      events: filtered.slice(filtered.length - limit),
      hasMore: true,
    }
  }
}
