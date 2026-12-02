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

export interface NodeConnectionEvents {
  onDownlink(event: HubDownlinkEvent): void
  onClosed(error?: Error): void
}

interface PendingPermission {
  readonly sessionId: string
  readonly approvalId: string
  readonly resolve: (res: RequestPermissionResponse) => void
}

/**
 * Wraps one active ACP WebSocket transport (forward-dialed or reverse-accepted)
 * with a typed ClientSideConnection and DSH extension helpers.
 */
export class AcpNodeConnection {
  readonly serverId: string
  readonly generation: number
  readonly connectedAt: number

  private readonly socket: WebSocketLike
  private readonly clientConn: ClientSideConnection
  private readonly promptTextListeners = new Map<string, (text: string) => void>()
  private readonly pendingPermissions = new Map<string, PendingPermission>()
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
        // For pure ACP nodes (no _dsh/mux.frame), forward standard ACP updates directly.
        if (!this.isDshNode) {
          this.events.onDownlink({
            serverId: this.serverId,
            channel: 'acp',
            notification,
          })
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
      pending.resolve({
        outcome: {
          outcome: 'selected',
          optionId: outcome === 'allowed-once' ? 'allow-once' : 'reject-once',
        },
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
      if (stopReason !== 'end_turn') throw new Error(`Execution stopped: ${stopReason}`)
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
