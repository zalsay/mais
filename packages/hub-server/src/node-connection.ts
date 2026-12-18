import { randomUUID } from 'node:crypto'
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  RequestError,
  type Agent,
  type AgentCapabilities,
  type Client,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type Implementation,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
} from '@agentclientprotocol/sdk'
import {
  createWebSocketMessageStream,
  DSH_EXT_METHODS,
  DSH_EXT_NOTIFICATIONS,
  DSH_META_KEY,
  PROMPT_OUTBOX_META_KEY,
  PROMPT_OUTBOX_METHODS,
  type DshCapabilitiesMeta,
  type DshExportReadExtResult,
  type DshRespondExtParams,
  type DshRpcExtResult,
  type DshStreamFrameNotification,
  type DshTypertExtResult,
  type HubDownlinkEvent,
  type NodePendingPrompt,
  type NodePromptStatus,
  type WebSocketLike,
} from '@dsh-hub/protocol'
import {
  buildAcpPromptBlocks,
  findAcpModelConfigOption,
  findAcpThoughtConfigOption,
  flattenAcpSelectOptions,
  formatAcpErrorMessage,
  extractAcpContentText,
  PureAcpSessionStore,
} from './pure-acp-session.js'

export interface NodeConnectionEvents {
  onDownlink(event: HubDownlinkEvent): void
  onClosed(error?: Error): void
  onPendingPrompts?(serverId: string): NodePendingPrompt[]
  onAckPrompt?(serverId: string, promptId: string): boolean
  onEnqueuePrompt?(serverId: string, sessionId: string, text: string, promptId: string): void
}

interface PendingPermission {
  readonly sessionId: string
  readonly approvalId: string
  readonly options: RequestPermissionRequest['options']
  readonly resolve: (res: RequestPermissionResponse) => void
}

interface PureAcpPromptOptions {
  readonly replayOutbox?: boolean
}

/**
 * Wraps one active ACP WebSocket transport (forward-dialed or reverse-accepted)
 * with a typed ClientSideConnection and DSH extension helpers.
 */
export class AcpPromptStoppedError extends Error {
  constructor(readonly reason: PromptResponse['stopReason']) { super(`Execution stopped: ${reason}`) }
}

export class AcpNodeConnection {
  readonly serverId: string
  readonly generation: number
  readonly connectedAt: number

  private readonly socket: WebSocketLike
  private readonly clientConn: ClientSideConnection
  private readonly promptTextListeners = new Map<string, (text: string) => void>()
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private readonly beforePureAcpChunk = new Map<string, () => void>()
  private readonly pureAcpLoadPromises = new Map<string, Promise<void>>()
  private readonly pureAcp = new PureAcpSessionStore()
  private readonly outboxPendingBySession = new Map<string, NodePendingPrompt[]>()
  private readonly outboxActiveBySession = new Map<string, NodePendingPrompt>()
  private readonly legacyMuseQueues = new Map<string, NodePendingPrompt[]>()
  private readonly directPromptBySession = new Map<string, string>()
  private readonly events: NodeConnectionEvents
  private closed = false

  agentInfo: Implementation | null | undefined
  agentCapabilities: AgentCapabilities | undefined
  dshCapabilities: DshCapabilitiesMeta | undefined
  promptOutboxCapable = false
  rttMs: number | undefined
  lastSeenAt: number

  constructor(
    serverId: string,
    generation: number,
    socket: WebSocketLike,
    maxWsMessageBytes: number,
    events: NodeConnectionEvents,
  ) {
    this.serverId = serverId
    this.generation = generation
    this.socket = socket
    this.events = events
    this.connectedAt = Date.now()
    this.lastSeenAt = this.connectedAt

    const stream = createWebSocketMessageStream(socket, maxWsMessageBytes)
    this.clientConn = new ClientSideConnection(
      (_agent: Agent) => this.createClientHandler(),
      stream,
    )

    void this.clientConn.closed
      .then(() => {
        this.closed = true
        this.rejectAllPendingPermissions()
        this.events.onClosed()
      })
      .catch((error: unknown) => {
        this.closed = true
        this.rejectAllPendingPermissions()
        this.events.onClosed(error instanceof Error ? error : new Error(String(error)))
      })
  }

  get isDshNode(): boolean {
    return this.dshCapabilities !== undefined
  }

  private get isTransportClosed(): boolean {
    return this.closed || (this.socket.readyState !== undefined && this.socket.readyState !== 1)
  }

  private createClientHandler(): Client {
    return {
      sessionUpdate: async (notification: SessionNotification) => {
        this.lastSeenAt = Date.now()
        const update = notification.update
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          this.promptTextListeners.get(notification.sessionId)?.(update.content.text)
        }
        // For pure ACP nodes (no _dsh/mux.frame), track session events and forward standard ACP updates.
        if (!this.isDshNode) {
          this.beforePureAcpChunk.get(notification.sessionId)?.()
          this.maybeBeginOutboxTurn(notification.sessionId)
          const suppressed = this.pureAcp.recordNotification(notification)
          if (!suppressed) {
            this.events.onDownlink({
              serverId: this.serverId,
              channel: 'acp',
              notification,
            })
            if (update.sessionUpdate === 'config_option_update') {
              const snapshot = this.pureAcp.getModelsSnapshot(notification.sessionId, this.agentInfo?.name)
              if (snapshot) {
                this.events.onDownlink({
                  serverId: this.serverId,
                  channel: 'mux',
                  rpcId: randomUUID(),
                  frame: {
                    type: 'session/projection',
                    sessionId: notification.sessionId,
                    key: 'modelSelection',
                    value: { next: snapshot.current },
                  },
                })
              }
            }
          }
        }
      },

      requestPermission: (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
        this.lastSeenAt = Date.now()
        const rpcId = randomUUID()
        const approvalId = params.toolCall.toolCallId || rpcId

        return new Promise<RequestPermissionResponse>((resolve) => {
          this.pendingPermissions.set(rpcId, {
            sessionId: params.sessionId,
            approvalId,
            options: Array.isArray(params.options) ? params.options : [],
            resolve,
          })
          this.events.onDownlink({
            serverId: this.serverId,
            channel: 'mux',
            rpcId,
            frame: {
              type: 'approval/requested',
              sessionId: params.sessionId,
              approvalId,
              toolName: params.toolCall.title ?? params.toolCall.name ?? 'tool',
              callId: params.toolCall.toolCallId,
              reason: typeof params.toolCall.rawInput === 'object' && params.toolCall.rawInput !== null
                ? (params.toolCall.rawInput as { reason?: string }).reason
                : undefined,
            },
          })
        })
      },

      extNotification: async (method: string, params: Record<string, unknown>) => {
        this.lastSeenAt = Date.now()
        if (method === DSH_EXT_NOTIFICATIONS.muxFrame) {
          const msg = params as unknown as DshStreamFrameNotification
          this.events.onDownlink({
            serverId: this.serverId,
            channel: 'mux',
            rpcId: msg.rpcId,
            frame: msg.frame,
          })
        } else if (method === DSH_EXT_NOTIFICATIONS.hostFrame) {
          const msg = params as unknown as DshStreamFrameNotification
          this.events.onDownlink({
            serverId: this.serverId,
            channel: 'host',
            rpcId: msg.rpcId,
            frame: msg.frame,
          })
        }
      },

      extMethod: async (method: string, params: Record<string, unknown>) => {
        this.lastSeenAt = Date.now()
        if (method === PROMPT_OUTBOX_METHODS.pending) {
          const prompts = this.events.onPendingPrompts?.(this.serverId) ?? []
          if (!this.isDshNode) {
            for (const prompt of prompts) this.queueOutboxPrompt(prompt)
          }
          return { prompts }
        }
        if (method === PROMPT_OUTBOX_METHODS.ack) {
          const promptId = typeof params['promptId'] === 'string' ? params['promptId'] : ''
          if (!promptId) throw RequestError.invalidParams(undefined, 'promptId is required')
          const rawStatus = params['status']
          const status: NodePromptStatus = rawStatus === 'cancelled' || rawStatus === 'failed'
            ? rawStatus
            : 'completed'
          const ok = this.events.onAckPrompt?.(this.serverId, promptId) ?? false
          if (!this.isDshNode) this.finishOutboxPrompt(promptId, status)
          return { ok }
        }
        throw RequestError.methodNotFound(method)
      },
    }
  }

  private queueOutboxPrompt(prompt: NodePendingPrompt): void {
    const active = this.outboxActiveBySession.get(prompt.sessionId)
    if (active?.promptId === prompt.promptId) return
    const pending = this.outboxPendingBySession.get(prompt.sessionId) ?? []
    if (!pending.some(item => item.promptId === prompt.promptId)) pending.push(prompt)
    this.outboxPendingBySession.set(prompt.sessionId, pending)
  }

  private maybeBeginOutboxTurn(sessionId: string): void {
    if (this.outboxActiveBySession.has(sessionId)) return
    if (this.directPromptBySession.has(sessionId)) return
    const pending = this.outboxPendingBySession.get(sessionId)
    if (!pending || pending.length === 0) return
    const next = pending.shift()
    if (!next) return
    if (pending.length === 0) this.outboxPendingBySession.delete(sessionId)
    this.beginOutboxTurn(next)
  }

  private beginOutboxTurn(prompt: NodePendingPrompt): void {
    this.outboxActiveBySession.set(prompt.sessionId, prompt)
    const { turnStart, userMessage } = this.pureAcp.beginTurn(
      prompt.sessionId,
      [{ type: 'text', text: prompt.text }],
      prompt.promptId,
    )
    this.emitPureAcpSessionStatus(prompt.promptId, prompt.sessionId, true)
    this.emitPureAcpMuxEvent(prompt.promptId, prompt.sessionId, turnStart.event)
    this.emitPureAcpMuxEvent(prompt.promptId, prompt.sessionId, userMessage.event)
  }

  private finishOutboxPrompt(promptId: string, status: NodePromptStatus): void {
    for (const [sessionId, active] of this.outboxActiveBySession) {
      if (active.promptId !== promptId) continue
      this.outboxActiveBySession.delete(sessionId)
      const reason = status === 'failed'
        ? { kind: 'error' as const, error: { message: '节点报告处理失败' } }
        : status === 'cancelled'
          ? { kind: 'cancelled' as const }
          : { kind: 'completed' as const }
      const turnEnd = this.pureAcp.endTurn(sessionId, reason)
      this.emitPureAcpMuxEvent(promptId, sessionId, turnEnd.event)
      this.emitPureAcpSessionStatus(promptId, sessionId, false)
      return
    }
    for (const [sessionId, pending] of this.outboxPendingBySession) {
      const index = pending.findIndex(item => item.promptId === promptId)
      if (index < 0) continue
      pending.splice(index, 1)
      if (pending.length === 0) this.outboxPendingBySession.delete(sessionId)
      return
    }
  }

  private rejectAllPendingPermissions(): void {
    for (const pending of this.pendingPermissions.values()) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    this.pendingPermissions.clear()
  }

  /** Perform ACP initialize handshake and subscribe to _dsh streams if supported. */
  async initialize(): Promise<void> {
    const start = Date.now()
    const res = await this.clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'dsh-hub', version: '0.1.0' },
      clientCapabilities: {
        _meta: {
          [DSH_META_KEY]: { version: 1 },
          [PROMPT_OUTBOX_META_KEY]: { version: 1 },
        },
      },
    })
    this.rttMs = Date.now() - start
    this.lastSeenAt = Date.now()
    this.agentInfo = res.agentInfo
    this.agentCapabilities = res.agentCapabilities
    const dshMeta = res.agentCapabilities?._meta?.[DSH_META_KEY] as DshCapabilitiesMeta | undefined
    if (dshMeta && typeof dshMeta.version === 'number') {
      this.dshCapabilities = dshMeta
      await this.clientConn.extMethod(DSH_EXT_METHODS.eventsSubscribe, { subscribe: true })
    }
    const outboxMeta = res.agentCapabilities?._meta?.[PROMPT_OUTBOX_META_KEY] as { version?: unknown } | undefined
    this.promptOutboxCapable = Boolean(outboxMeta && typeof outboxMeta === 'object' && outboxMeta.version === 1)
  }

  /**
   * Older Muse nodes do not implement node/pendingPrompts. Hub pushes their
   * durable outbox prompts after reconnect and uses the ACP prompt response
   * as the completion acknowledgement.
   */
  resumeLegacyMusePrompts(prompts: readonly NodePendingPrompt[]): void {
    if (this.promptOutboxCapable || this.agentInfo?.name !== 'muse-agent-acp') return
    for (const prompt of prompts) {
      const queue = this.legacyMuseQueues.get(prompt.sessionId) ?? []
      if (!queue.some(item => item.promptId === prompt.promptId)) queue.push(prompt)
      this.legacyMuseQueues.set(prompt.sessionId, queue)
    }
    for (const sessionId of this.legacyMuseQueues.keys()) {
      this.startNextLegacyMusePrompt(sessionId)
    }
  }

  private startNextLegacyMusePrompt(sessionId: string): void {
    if (this.isTransportClosed || this.isPureAcpSessionRunning(sessionId)) return
    const queue = this.legacyMuseQueues.get(sessionId)
    const next = queue?.shift()
    if (!queue || !next) {
      this.legacyMuseQueues.delete(sessionId)
      return
    }
    if (queue.length === 0) this.legacyMuseQueues.delete(sessionId)
    void this.runPureAcpPrompt(
      { sessionId, content: [{ type: 'text', text: next.text }] },
      next.promptId,
      { replayOutbox: true },
    )
  }

  isPureAcpSessionRunning(sessionId: string): boolean {
    return this.pureAcp.isRunning(sessionId) || this.hasCoordinatorPrompt(sessionId)
  }

  getPureAcpSessionTitle(sessionId: string): string | undefined {
    return this.pureAcp.getTitle(sessionId)
  }

  /**
   * Dispatch a Hub RPC request, natively on DSH nodes or translated to standard
   * ACP + synthesized Hub session lifecycle events on pure ACP nodes.
   */
  async callRpc(method: string, payload: unknown, rpcId: string = randomUUID()): Promise<DshRpcExtResult> {
    if (this.isDshNode) {
      return this.callDshRpc(method, payload, rpcId)
    }
    const result = await this.translateRpcToStandardAcp(method, payload, rpcId)
    return { rpcId, result }
  }

  private emitPureAcpMuxEvent(rpcId: string, sessionId: string, event: { readonly seq: number; readonly time: number; readonly type: string; readonly data: Record<string, unknown> }): void {
    this.events.onDownlink({
      serverId: this.serverId,
      channel: 'mux',
      rpcId,
      frame: { type: 'session/event', sessionId, event },
    })
  }

  private emitPureAcpSessionStatus(rpcId: string, sessionId: string, running: boolean): void {
    this.events.onDownlink({
      serverId: this.serverId,
      channel: 'host',
      rpcId,
      frame: { type: 'host/session-status', sessionId, running },
    })
  }

  private buildPureAcpListProjections(
    sessionId: string,
    title: string | undefined,
  ): { asOfSeq: number; values: Record<string, unknown> } | undefined {
    const modelSnapshot = this.pureAcp.getModelsSnapshot(sessionId, this.agentInfo?.name)
    if (!title && !modelSnapshot) return undefined
    return {
      asOfSeq: 0,
      values: {
        ...(title ? { title } : {}),
        ...(modelSnapshot ? { modelSelection: { next: modelSnapshot.current } } : {}),
      },
    }
  }

  private ensurePureAcpSessionLoaded(
    sessionId: string,
    options: { readonly preferResume: boolean },
  ): Promise<void> {
    const existing = this.pureAcpLoadPromises.get(sessionId)
    if (existing) return existing

    const task = (async () => {
      const cwd = this.pureAcp.getCwd(sessionId) ?? ''
      try {
        if (options.preferResume && this.agentCapabilities?.sessionCapabilities?.resume != null) {
          const res = await this.resumeSession({ sessionId, cwd, mcpServers: [] })
          this.pureAcp.recordConfigOptions(sessionId, res?.configOptions)
          return
        }
        if (this.agentCapabilities?.loadSession) {
          this.pureAcp.beginCapture(sessionId)
          try {
            const res = await this.loadSession({ sessionId, cwd, mcpServers: [] })
            this.pureAcp.recordConfigOptions(sessionId, res?.configOptions)
          } finally {
            this.pureAcp.endCapture(sessionId)
          }
          return
        }
        if (this.agentCapabilities?.sessionCapabilities?.resume != null) {
          const res = await this.resumeSession({ sessionId, cwd, mcpServers: [] })
          this.pureAcp.recordConfigOptions(sessionId, res?.configOptions)
        }
      } catch {
        // Some ACP agents reject load/resume for unknown sessions; return available local state.
      } finally {
        this.pureAcpLoadPromises.delete(sessionId)
      }
    })()

    this.pureAcpLoadPromises.set(sessionId, task)
    return task
  }

  private async translateRpcToStandardAcp(
    method: string,
    payload: unknown,
    rpcId: string,
  ): Promise<DshRpcExtResult['result']> {
    const p = (payload ?? {}) as Record<string, unknown>
    try {
      switch (method) {
        case 'host.listDirectory': {
          const requested = typeof p['path'] === 'string' && p['path'].trim() ? p['path'].trim() : '/'
          return {
            ok: true,
            value: { path: requested, ancestors: [], home: requested, entries: [] },
          }
        }
        case 'agentPreset.list':
          return { ok: true, value: { presets: [] } }
        case 'session.list': {
          const res = await this.listSessions({})
          const items = res.sessions.map(s => {
            const updatedAt = s.updatedAt ? Date.parse(s.updatedAt) : Date.now()
            this.pureAcp.recordSessionMeta(s.sessionId, { cwd: s.cwd, title: s.title, updatedAt })
            const title = s.title ?? this.pureAcp.getTitle(s.sessionId)
            return {
              sessionId: s.sessionId,
              updatedAt,
              running: this.isPureAcpSessionRunning(s.sessionId),
              blank: false,
              cwd: s.cwd,
              projections: this.buildPureAcpListProjections(s.sessionId, title),
            }
          })
          // Sessions the Hub knows only from node-pushed updates (e.g. a
          // node's proactive-message session) are surfaced too, so pushed
          // messages are discoverable even if the node's list omits them.
          const listed = new Set(items.map(item => item.sessionId))
          for (const known of this.pureAcp.listKnownSessions()) {
            if (listed.has(known.sessionId)) continue
            items.push({
              sessionId: known.sessionId,
              updatedAt: known.updatedAt,
              running: this.isPureAcpSessionRunning(known.sessionId),
              blank: false,
              cwd: known.cwd ?? '',
              projections: this.buildPureAcpListProjections(known.sessionId, known.title),
            })
          }
          return { ok: true, value: { items } }
        }
        case 'session.create': {
          const cwd = typeof p['cwd'] === 'string' && p['cwd'].trim() ? p['cwd'] : process.cwd()
          const res = await this.newSession({ cwd, mcpServers: [] })
          this.pureAcp.recordSessionMeta(res.sessionId, { cwd, updatedAt: Date.now() })
          this.pureAcp.recordConfigOptions(res.sessionId, res.configOptions)
          this.events.onDownlink({
            serverId: this.serverId,
            channel: 'host',
            rpcId,
            frame: { type: 'host/session-added', sessionId: res.sessionId, blank: false, cwd },
          })
          const modelSnapshot = this.pureAcp.getModelsSnapshot(res.sessionId, this.agentInfo?.name)
          if (modelSnapshot) {
            this.events.onDownlink({
              serverId: this.serverId,
              channel: 'mux',
              rpcId,
              frame: {
                type: 'session/projection',
                sessionId: res.sessionId,
                key: 'modelSelection',
                value: { next: modelSnapshot.current },
              },
            })
          }
          return { ok: true, value: { sessionId: res.sessionId } }
        }
        case 'session.rename': {
          const sessionId = typeof p['sessionId'] === 'string' ? p['sessionId'] : ''
          const title = typeof p['title'] === 'string' ? p['title'].trim() : ''
          if (!sessionId || !title) {
            return { ok: false, error: { code: 'bad-request', message: 'sessionId and title are required' } }
          }
          this.pureAcp.setTitle(sessionId, title)
          this.events.onDownlink({
            serverId: this.serverId,
            channel: 'mux',
            rpcId,
            frame: { type: 'session/projection', sessionId, key: 'title', value: title },
          })
          return { ok: true, value: { title } }
        }
        case 'session.history': {
          const sessionId = typeof p['sessionId'] === 'string' ? p['sessionId'] : ''
          if (!sessionId) {
            return { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } }
          }
          if (!this.pureAcp.hasEvents(sessionId) && !this.isPureAcpSessionRunning(sessionId) && this.agentCapabilities?.loadSession) {
            await this.ensurePureAcpSessionLoaded(sessionId, { preferResume: false })
          }
          const beforeSeq = typeof p['beforeSeq'] === 'number' ? p['beforeSeq'] : undefined
          const maxMessages = typeof p['maxMessages'] === 'number' ? p['maxMessages'] : 50
          return { ok: true, value: this.pureAcp.getHistory(sessionId, { beforeSeq, maxMessages }) }
        }
        case 'session.models': {
          const sessionId = typeof p['sessionId'] === 'string' ? p['sessionId'] : ''
          if (!sessionId) {
            return { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } }
          }
          if (!this.pureAcp.hasConfigOptions(sessionId) && !this.isPureAcpSessionRunning(sessionId)) {
            await this.ensurePureAcpSessionLoaded(sessionId, { preferResume: this.pureAcp.hasEvents(sessionId) })
          }
          const snapshot = this.pureAcp.getModelsSnapshot(sessionId, this.agentInfo?.name)
          if (!snapshot) {
            return { ok: false, error: { code: 'not-supported', message: 'Pure ACP node does not expose model configOptions' } }
          }
          return { ok: true, value: snapshot }
        }
        case 'session.selectModel': {
          const sessionId = typeof p['sessionId'] === 'string' ? p['sessionId'] : ''
          const model = typeof p['model'] === 'string' ? p['model'].trim() : ''
          const reasoningEffort = typeof p['reasoningEffort'] === 'string' && p['reasoningEffort'].trim()
            ? p['reasoningEffort'].trim()
            : undefined
          if (!sessionId || !model) {
            return { ok: false, error: { code: 'bad-request', message: 'sessionId and model are required' } }
          }
          if (!this.pureAcp.hasConfigOptions(sessionId) && !this.isPureAcpSessionRunning(sessionId)) {
            await this.ensurePureAcpSessionLoaded(sessionId, { preferResume: this.pureAcp.hasEvents(sessionId) })
          }
          const modelOpt = findAcpModelConfigOption(this.pureAcp.getConfigOptions(sessionId))
          if (!modelOpt) {
            return { ok: false, error: { code: 'bad-request', message: '该 ACP Agent 未声明可切换的模型配置项。' } }
          }
          const allowedModels = flattenAcpSelectOptions(modelOpt)
          if (!allowedModels.some(item => item.value === model)) {
            return { ok: false, error: { code: 'bad-request', message: `ACP Agent 未声明模型：${model}` } }
          }

          let modelChanged = false
          if (modelOpt.currentValue !== model) {
            const updated = await this.setSessionConfigOption({
              sessionId,
              configId: modelOpt.id,
              value: model,
            })
            this.pureAcp.recordConfigOptions(sessionId, updated?.configOptions)
            modelChanged = true
          }

          const thoughtOpt = findAcpThoughtConfigOption(this.pureAcp.getConfigOptions(sessionId))
          if (reasoningEffort !== undefined) {
            if (thoughtOpt) {
              const allowedThoughts = flattenAcpSelectOptions(thoughtOpt)
              if (!allowedThoughts.some(item => item.value === reasoningEffort)) {
                return {
                  ok: false,
                  error: {
                    code: 'bad-request',
                    message: `provider "acp" model "${model}" does not support reasoning effort "${reasoningEffort}"`,
                  },
                }
              }
              if (thoughtOpt.currentValue !== reasoningEffort) {
                const updated = await this.setSessionConfigOption({
                  sessionId,
                  configId: thoughtOpt.id,
                  value: reasoningEffort,
                })
                this.pureAcp.recordConfigOptions(sessionId, updated?.configOptions)
              }
            } else if (!modelChanged) {
              return { ok: false, error: { code: 'bad-request', message: '该 ACP Agent 未声明思考深度配置项。' } }
            }
          }

          const snapshot = this.pureAcp.getModelsSnapshot(sessionId, this.agentInfo?.name)
          const selectedCurrent = snapshot?.current ?? { provider: 'acp', model }
          if (snapshot) {
            this.events.onDownlink({
              serverId: this.serverId,
              channel: 'mux',
              rpcId,
              frame: {
                type: 'session/projection',
                sessionId,
                key: 'modelSelection',
                value: { next: snapshot.current },
              },
            })
          }
          return {
            ok: true,
            value: {
              selected: selectedCurrent,
              current: selectedCurrent,
              ...(snapshot ? { models: snapshot } : {}),
            },
          }
        }
        case 'session.prompt':
          return await this.runPureAcpPrompt(p, rpcId)
        case 'session.cancel': {
          const sessionId = typeof p['sessionId'] === 'string' ? p['sessionId'] : ''
          if (!sessionId) {
            return { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } }
          }
          await this.cancel(sessionId)
          return { ok: true, value: { accepted: true } }
        }
        default:
          return {
            ok: false,
            error: { code: 'bad-request', message: `Pure ACP node does not support dsh method: ${method}` },
          }
      }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'internal', message: formatAcpErrorMessage(error) },
      }
    }
  }

  private async runPureAcpPrompt(
    payload: Record<string, unknown>,
    rpcId: string,
    options: PureAcpPromptOptions = {},
  ): Promise<DshRpcExtResult['result']> {
    const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
    if (!sessionId) {
      return { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } }
    }
    const rawContent = Array.isArray(payload['content'])
      ? (payload['content'] as Array<Record<string, unknown>>)
      : []
    const promptBlocks = buildAcpPromptBlocks(rawContent)
    if (promptBlocks.length === 0) {
      return { ok: false, error: { code: 'bad-request', message: 'Prompt content is empty' } }
    }
    if (this.isPureAcpSessionRunning(sessionId)) {
      return { ok: false, error: { code: 'conflict', message: '该会话上一条消息仍在等待响应，请等待完成后再发送或先停止。' } }
    }
    const enqueuePrompt = !options.replayOutbox && this.promptOutboxCapable
      ? this.events.onEnqueuePrompt
      : undefined
    const outboxPromptId = options.replayOutbox ? rpcId : enqueuePrompt ? rpcId : undefined
    if (outboxPromptId && enqueuePrompt) {
      const text = promptBlocks.map(block => extractAcpContentText(block)).filter(Boolean).join('\n')
      if (!text.trim()) {
        return { ok: false, error: { code: 'bad-request', message: 'Prompt content is empty' } }
      }
      enqueuePrompt(this.serverId, sessionId, text, outboxPromptId)
    }

    let turnStartedEmitted = false
    let rpcReturned = false
    const clearDirectPrompt = (): void => {
      if (this.directPromptBySession.get(sessionId) === rpcId) {
        this.directPromptBySession.delete(sessionId)
      }
    }
    const ensureTurnStarted = (): void => {
      if (turnStartedEmitted) return
      turnStartedEmitted = true
      const { turnStart, userMessage } = this.pureAcp.beginTurn(sessionId, rawContent, rpcId)
      this.emitPureAcpSessionStatus(rpcId, sessionId, true)
      this.emitPureAcpMuxEvent(rpcId, sessionId, turnStart.event)
      this.emitPureAcpMuxEvent(rpcId, sessionId, userMessage.event)
    }

    this.beforePureAcpChunk.set(sessionId, ensureTurnStarted)
    const promptPromise = this.prompt({
      sessionId,
      prompt: promptBlocks,
      ...(outboxPromptId && this.promptOutboxCapable
        ? { _meta: { [PROMPT_OUTBOX_META_KEY]: { promptId: outboxPromptId } } }
        : {}),
    })
    this.directPromptBySession.set(sessionId, rpcId)

    const settledPromise = promptPromise.then(
      ({ stopReason }) => {
        const disconnected = this.isTransportClosed
        clearDirectPrompt()
        if (this.beforePureAcpChunk.get(sessionId) === ensureTurnStarted) {
          this.beforePureAcpChunk.delete(sessionId)
        }
        ensureTurnStarted()
        const kind = stopReason === 'cancelled'
          ? 'cancelled'
          : stopReason === 'max_tokens'
            ? 'max-tokens'
            : 'completed'
        const turnEnd = this.pureAcp.endTurn(sessionId, { kind })
        this.emitPureAcpMuxEvent(rpcId, sessionId, turnEnd.event)
        this.emitPureAcpSessionStatus(rpcId, sessionId, false)
        if (options.replayOutbox && !disconnected) {
          this.events.onAckPrompt?.(this.serverId, rpcId)
        }
        if (!disconnected && this.legacyMuseQueues.has(sessionId)) {
          this.startNextLegacyMusePrompt(sessionId)
        }
        return { ok: true as const }
      },
      (error: unknown) => {
        const disconnected = this.isTransportClosed
        clearDirectPrompt()
        if (this.beforePureAcpChunk.get(sessionId) === ensureTurnStarted) {
          this.beforePureAcpChunk.delete(sessionId)
        }
        if (outboxPromptId && !disconnected) {
          // The node explicitly rejected the prompt (unknown session, busy,
          // etc.); clear it so a later pull does not run a rejected message.
          this.events.onAckPrompt?.(this.serverId, outboxPromptId)
        }
        const message = formatAcpErrorMessage(error)
        if (turnStartedEmitted || rpcReturned) {
          ensureTurnStarted()
          const turnEnd = this.pureAcp.endTurn(sessionId, { kind: 'error', error: { message } })
          this.emitPureAcpMuxEvent(rpcId, sessionId, turnEnd.event)
          if (rpcReturned) {
            this.events.onDownlink({
              serverId: this.serverId,
              channel: 'host',
              rpcId,
              frame: { type: 'host/agent-error', sessionId, message },
            })
          }
          this.emitPureAcpSessionStatus(rpcId, sessionId, false)
        }
        if (!disconnected && this.legacyMuseQueues.has(sessionId)) {
          this.startNextLegacyMusePrompt(sessionId)
        }
        return { ok: false as const, message }
      },
    )

    const raceResult = await Promise.race([
      settledPromise.then(outcome => ({ finished: true as const, outcome })),
      new Promise<{ finished: false }>(resolve => setTimeout(() => resolve({ finished: false }), 80)),
    ])

    rpcReturned = true
    if (raceResult.finished && !raceResult.outcome.ok) {
      return {
        ok: false,
        error: { code: 'bad-request', message: raceResult.outcome.message },
      }
    }
    ensureTurnStarted()
    return { ok: true, value: { accepted: true } }
  }

  // ---- DSH Extension Calls ----

  async callDshRpc(method: string, payload: unknown, rpcId?: string): Promise<DshRpcExtResult> {
    const res = await this.clientConn.extMethod(DSH_EXT_METHODS.rpc, {
      method,
      payload,
      rpcId,
    })
    return res as unknown as DshRpcExtResult
  }

  async callDshTypert(endpoint: string, args?: Record<string, unknown>): Promise<DshTypertExtResult> {
    const res = await this.clientConn.extMethod(DSH_EXT_METHODS.typert, {
      endpoint,
      args,
    })
    return res as unknown as DshTypertExtResult
  }

  async respond(params: DshRespondExtParams): Promise<Record<string, unknown>> {
    // Check if this rpcId belongs to a standard ACP requestPermission wait
    const pending = this.pendingPermissions.get(params.rpcId)
    if (pending && params.kind === 'approval') {
      this.pendingPermissions.delete(params.rpcId)
      const outcome = (params.payload as { outcome?: string })?.outcome
      const kind = outcome === 'allowed-once' ? 'allow_once' : outcome === 'rejected' ? 'reject_once' : undefined
      const choices = pending.options.filter(option => kind !== undefined && option?.kind === kind)
      const optionId = choices.length === 1 ? choices[0]?.optionId : undefined
      const unique = typeof optionId === 'string' && optionId !== ''
        && pending.options.filter(option => option?.optionId === optionId).length === 1
      // The UI only expresses a binary, one-time decision. It cannot select among
      // named choices or grant persistent approval, so cancel if it cannot be mapped.
      pending.resolve({
        outcome: unique ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
      })
      return { accepted: true }
    }
    return this.clientConn.extMethod(
      DSH_EXT_METHODS.respond,
      params as unknown as Record<string, unknown>,
    )
  }

  async exportSessionLog(sessionId: string, includeDescendants = true): Promise<DshExportReadExtResult> {
    const res = await this.clientConn.extMethod(DSH_EXT_METHODS.exportRead, {
      sessionId,
      includeDescendants,
    })
    return res as unknown as DshExportReadExtResult
  }

  // ---- Standard ACP Methods ----

  listSessions(params: ListSessionsRequest = {}): Promise<ListSessionsResponse> {
    return this.clientConn.listSessions(params)
  }

  newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    return this.clientConn.newSession(params)
  }

  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    return this.clientConn.loadSession(params)
  }

  resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    return this.clientConn.resumeSession(params)
  }

  closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    return this.clientConn.closeSession(params)
  }

  forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    return this.clientConn.unstable_forkSession(params)
  }

  prompt(params: PromptRequest): Promise<PromptResponse> {
    return this.clientConn.prompt(params)
  }

  hasCoordinatorPrompt(sessionId: string): boolean {
    return this.promptTextListeners.has(sessionId)
  }

  async promptWithText(sessionId: string, text: string, signal: AbortSignal): Promise<string> {
    if (this.promptTextListeners.has(sessionId)) throw new Error('Session already has an active coordinator prompt')
    let output = ''
    const cleanup = () => this.promptTextListeners.delete(sessionId)
    signal.throwIfAborted()
    this.promptTextListeners.set(sessionId, chunk => {
      if (!signal.aborted) output += chunk.slice(0, Math.max(0, 16_000 - output.length))
    })
    try {
      const promptId = randomUUID()
      const { stopReason } = await this.prompt({
        sessionId,
        prompt: [{ type: 'text', text }],
        _meta: { [PROMPT_OUTBOX_META_KEY]: { promptId } },
      })
      if (stopReason !== 'end_turn') throw new AcpPromptStoppedError(stopReason)
      return output
    } finally {
      cleanup()
    }
  }

  cancel(sessionId: string): Promise<void> {
    return this.clientConn.cancel({ sessionId })
  }

  setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    return this.clientConn.setSessionMode(params)
  }

  setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    return this.clientConn.setSessionConfigOption(params)
  }

  close(reason = 'Hub closing connection'): void {
    this.rejectAllPendingPermissions()
    this.socket.close?.(1000, reason)
  }
}
