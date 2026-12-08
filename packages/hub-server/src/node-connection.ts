import { randomUUID } from 'node:crypto'
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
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
  type DshCapabilitiesMeta,
  type DshExportReadExtResult,
  type DshRespondExtParams,
  type DshRpcExtResult,
  type DshStreamFrameNotification,
  type DshTypertExtResult,
  type HubDownlinkEvent,
  type WebSocketLike,
} from '@dsh-hub/protocol'
import {
  buildAcpPromptBlocks,
  formatAcpErrorMessage,
  PureAcpSessionStore,
} from './pure-acp-session.js'

export interface NodeConnectionEvents {
  onDownlink(event: HubDownlinkEvent): void
  onClosed(error?: Error): void
}

interface PendingPermission {
  readonly sessionId: string
  readonly approvalId: string
  readonly options: RequestPermissionRequest['options']
  readonly resolve: (res: RequestPermissionResponse) => void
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
  private readonly pureAcp = new PureAcpSessionStore()
  private readonly events: NodeConnectionEvents

  agentInfo: Implementation | null | undefined
  agentCapabilities: AgentCapabilities | undefined
  dshCapabilities: DshCapabilitiesMeta | undefined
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
        this.rejectAllPendingPermissions()
        this.events.onClosed()
      })
      .catch((error: unknown) => {
        this.rejectAllPendingPermissions()
        this.events.onClosed(error instanceof Error ? error : new Error(String(error)))
      })
  }

  get isDshNode(): boolean {
    return this.dshCapabilities !== undefined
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
          const suppressed = this.pureAcp.recordNotification(notification)
          if (!suppressed) {
            this.events.onDownlink({
              serverId: this.serverId,
              channel: 'acp',
              notification,
            })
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
  }

  isPureAcpSessionRunning(sessionId: string): boolean {
    return this.beforePureAcpChunk.has(sessionId) || this.pureAcp.isRunning(sessionId) || this.hasCoordinatorPrompt(sessionId)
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
              projections: title ? { asOfSeq: 0, values: { title } } : undefined,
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
              projections: known.title ? { asOfSeq: 0, values: { title: known.title } } : undefined,
            })
          }
          return { ok: true, value: { items } }
        }
        case 'session.create': {
          const cwd = typeof p['cwd'] === 'string' && p['cwd'].trim() ? p['cwd'] : process.cwd()
          const res = await this.newSession({ cwd, mcpServers: [] })
          this.pureAcp.recordSessionMeta(res.sessionId, { cwd, updatedAt: Date.now() })
          this.events.onDownlink({
            serverId: this.serverId,
            channel: 'host',
            rpcId,
            frame: { type: 'host/session-added', sessionId: res.sessionId, blank: false, cwd },
          })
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
            this.pureAcp.beginCapture(sessionId)
            try {
              await this.loadSession({ sessionId, cwd: this.pureAcp.getCwd(sessionId) ?? '', mcpServers: [] })
            } catch {
              // Some ACP agents reject loadSession for unknown sessions; return available local history.
            } finally {
              this.pureAcp.endCapture(sessionId)
            }
          }
          const beforeSeq = typeof p['beforeSeq'] === 'number' ? p['beforeSeq'] : undefined
          const maxMessages = typeof p['maxMessages'] === 'number' ? p['maxMessages'] : 50
          return { ok: true, value: this.pureAcp.getHistory(sessionId, { beforeSeq, maxMessages }) }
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

    let turnStartedEmitted = false
    let rpcReturned = false
    const ensureTurnStarted = (): void => {
      if (turnStartedEmitted) return
      turnStartedEmitted = true
      const { turnStart, userMessage } = this.pureAcp.beginTurn(sessionId, rawContent)
      this.emitPureAcpSessionStatus(rpcId, sessionId, true)
      this.emitPureAcpMuxEvent(rpcId, sessionId, turnStart.event)
      this.emitPureAcpMuxEvent(rpcId, sessionId, userMessage.event)
    }

    this.beforePureAcpChunk.set(sessionId, ensureTurnStarted)
    const promptPromise = this.prompt({ sessionId, prompt: promptBlocks })

    const settledPromise = promptPromise.then(
      ({ stopReason }) => {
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
        return { ok: true as const }
      },
      (error: unknown) => {
        if (this.beforePureAcpChunk.get(sessionId) === ensureTurnStarted) {
          this.beforePureAcpChunk.delete(sessionId)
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
      const { stopReason } = await this.prompt({ sessionId, prompt: [{ type: 'text', text }] })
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
