import { randomBytes, randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import type { Implementation } from '@agentclientprotocol/sdk'
import {
  DSH_META_KEY,
  HUB_NODE_ENDPOINTS,
  sha256Hex,
  timingSafeEqualHex,
  type HubDownlinkEvent,
  type HubNodeInfo,
  type HubSessionSummary,
  type HubTrustInfo,
  type NodeRegisterResponse,
  type NodeStatus,
  type NodeTransportMode,
  type WebSocketLike,
} from '@dsh-hub/protocol'
import type { HubServerConfig, StaticForwardNodeConfig } from './config.js'
import { AcpNodeConnection } from './node-connection.js'
import { NodePromptOutbox } from './node-prompt-outbox.js'
import {
  NodeStore,
  type NodeAppearanceRecord,
  type PersistedNodeAgentRecord,
  type PersistedTrustedNodeRecord,
} from './node-store.js'

interface ManagedNodeEntry {
  readonly serverId: string
  displayName: string
  transport: NodeTransportMode
  status: NodeStatus
  url?: string
  token?: string
  tags?: readonly string[]
  trust?: HubTrustInfo
  generation: number
  connection?: AcpNodeConnection
  agentInfo?: Implementation
  promptOutboxCapable?: boolean
  lastError?: string
  lastSeenAt?: number
  stopForwardLoop?: () => void
}

export type DownlinkListener = (event: HubDownlinkEvent) => void

/**
 * Central federation registry maintaining forward-dialed and reverse-registered
 * ACP node connections, generation fencing, and unified session aggregation.
 */
export class NodeRegistry {
  private readonly nodes = new Map<string, ManagedNodeEntry>()
  private readonly listeners = new Set<DownlinkListener>()
  private readonly config: HubServerConfig
  private readonly store: NodeStore
  private readonly staticIds: Set<string>
  private readonly dynamicNodes = new Map<string, StaticForwardNodeConfig>()
  private readonly removedStaticIds = new Set<string>()
  private readonly trustedNodes = new Map<string, PersistedTrustedNodeRecord>()
  private readonly displayNameOverrides = new Map<string, string>()
  private readonly appearanceOverrides = new Map<string, NodeAppearanceRecord>()
  private readonly subBotServerIds = new Set<string>()
  private readonly nodeAgents = new Map<string, PersistedNodeAgentRecord>()
  private readonly promptOutbox: NodePromptOutbox
  private closed = false

  constructor(config: HubServerConfig, store: NodeStore = new NodeStore(config.nodesFile)) {
    this.config = config
    this.store = store
    this.promptOutbox = new NodePromptOutbox(config.nodePromptOutboxFile ?? (config.nodesFile ? `${config.nodesFile}.prompts.json` : undefined))
    this.staticIds = new Set(config.staticNodes.map(n => n.serverId))
  }

  start(): void {
    const persisted = this.store.load()
    for (const serverId of persisted.subBotServerIds ?? []) this.subBotServerIds.add(serverId)
    for (const id of persisted.removedStaticIds ?? []) {
      this.removedStaticIds.add(id)
    }
    for (const node of persisted.nodes) {
      this.dynamicNodes.set(node.serverId, node)
    }
    for (const trusted of persisted.trustedNodes ?? []) {
      this.trustedNodes.set(trusted.serverId, { ...trusted })
    }
    for (const [serverId, record] of Object.entries(persisted.nodeAgents ?? {})) {
      if (!record || typeof record !== 'object') continue
      const info = record.agentInfo
      const agentInfo = info && typeof info.name === 'string' && typeof info.version === 'string'
        ? info
        : undefined
      const promptOutbox = typeof record.promptOutbox === 'boolean' ? record.promptOutbox : undefined
      if (agentInfo || promptOutbox !== undefined) {
        this.nodeAgents.set(serverId, {
          ...(agentInfo ? { agentInfo } : {}),
          ...(promptOutbox !== undefined ? { promptOutbox } : {}),
        })
      }
    }
    for (const [serverId, name] of Object.entries(persisted.displayNameOverrides ?? {})) {
      if (typeof name === 'string' && name.trim()) {
        this.displayNameOverrides.set(serverId, name.trim())
      }
    }
    for (const [serverId, appearance] of Object.entries(persisted.nodeAppearances ?? {})) {
      if (!appearance || typeof appearance !== 'object') continue
      const botShape = typeof appearance.botShape === 'string' && appearance.botShape.trim()
        ? appearance.botShape.trim()
        : undefined
      const botColor = typeof appearance.botColor === 'string' && appearance.botColor.trim()
        ? appearance.botColor.trim()
        : undefined
      if (botShape || botColor) {
        this.appearanceOverrides.set(serverId, {
          ...(botShape ? { botShape } : {}),
          ...(botColor ? { botColor } : {}),
        })
      }
    }

    for (const node of this.config.staticNodes) {
      if (this.removedStaticIds.has(node.serverId)) continue
      if (this.dynamicNodes.has(node.serverId)) continue
      this.mountForwardNode(node)
    }
    for (const node of this.dynamicNodes.values()) {
      this.mountForwardNode(node)
    }
    for (const trusted of this.trustedNodes.values()) {
      if (this.nodes.has(trusted.serverId)) continue
      this.nodes.set(trusted.serverId, {
        serverId: trusted.serverId,
        displayName: trusted.displayName,
        transport: 'reverse',
        status: 'offline',
        tags: trusted.tags,
        lastSeenAt: trusted.lastSeenAt,
        generation: 1,
        ...this.persistedAgentState(trusted.serverId),
        trust: {
          trusted: true,
          trustId: trusted.trustId,
          apiKeyId: trusted.apiKeyId,
          trustedAt: trusted.trustedAt,
          remoteAddress: trusted.remoteAddress,
        },
      })
    }
  }

  private persistStore(): void {
    this.store.save({
      version: 1,
      nodes: [...this.dynamicNodes.values()],
      removedStaticIds: [...this.removedStaticIds],
      ...(this.subBotServerIds.size ? { subBotServerIds: [...this.subBotServerIds] } : {}),
      ...(this.trustedNodes.size > 0 ? { trustedNodes: [...this.trustedNodes.values()] } : {}),
      ...(this.nodeAgents.size > 0
        ? { nodeAgents: Object.fromEntries(this.nodeAgents.entries()) }
        : {}),
      ...(this.displayNameOverrides.size > 0
        ? { displayNameOverrides: Object.fromEntries(this.displayNameOverrides.entries()) }
        : {}),
      ...(this.appearanceOverrides.size > 0
        ? { nodeAppearances: Object.fromEntries(this.appearanceOverrides.entries()) }
        : {}),
    })
  }

  subscribe(listener: DownlinkListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: HubDownlinkEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Isolate listener failures
      }
    }
  }

  private resolveNodeDisplayName(entry: ManagedNodeEntry): string {
    return (
      this.displayNameOverrides.get(entry.serverId)
      ?? entry.connection?.dshCapabilities?.displayName
      ?? entry.displayName
    )
  }

  private persistedAgentState(serverId: string): Pick<ManagedNodeEntry, 'agentInfo' | 'promptOutboxCapable'> {
    const record = this.nodeAgents.get(serverId)
    if (!record) return {}
    return {
      ...(record.agentInfo ? { agentInfo: record.agentInfo } : {}),
      ...(record.promptOutbox !== undefined ? { promptOutboxCapable: record.promptOutbox } : {}),
    }
  }

  private acceptsOfflinePrompts(entry: ManagedNodeEntry): boolean {
    const promptOutbox = entry.connection
      ? entry.connection.promptOutboxCapable
      : entry.promptOutboxCapable
    const agentInfo = entry.connection?.agentInfo ?? entry.agentInfo
    return promptOutbox === true || agentInfo?.name === 'muse-agent-acp'
  }

  private toNodeInfo(entry: ManagedNodeEntry): HubNodeInfo {
    const conn = entry.connection
    const appearance = this.appearanceOverrides.get(entry.serverId)
    const agentInfo = conn?.agentInfo ?? entry.agentInfo
    return {
      serverId: entry.serverId,
      ...(this.subBotServerIds.has(entry.serverId) ? { allowSubBots: true } : {}),
      displayName: this.resolveNodeDisplayName(entry),
      transport: entry.transport,
      status: entry.status,
      url: entry.url,
      tags: entry.tags,
      ...(appearance?.botShape ? { botShape: appearance.botShape } : {}),
      ...(appearance?.botColor ? { botColor: appearance.botColor } : {}),
      rttMs: conn?.rttMs,
      lastSeenAt: conn?.lastSeenAt ?? entry.lastSeenAt,
      connectedAt: conn?.connectedAt,
      ...(entry.trust ? { trust: entry.trust } : {}),
      agentInfo,
      agentCapabilities: conn?.agentCapabilities,
      dshCapabilities: conn?.dshCapabilities,
      ...(this.acceptsOfflinePrompts(entry) ? { acceptsOfflinePrompts: true } : {}),
      lastError: entry.lastError,
    }
  }

  private emitNodeStatus(entry: ManagedNodeEntry): void {
    this.emit({
      serverId: entry.serverId,
      channel: 'hub',
      frame: {
        type: 'hub/node-status',
        node: this.toNodeInfo(entry),
      },
    })
  }

  listNodes(): HubNodeInfo[] {
    return [...this.nodes.values()].map(entry => this.toNodeInfo(entry))
  }

  getNodeInfo(serverId: string): HubNodeInfo | undefined {
    const entry = this.nodes.get(serverId)
    return entry ? this.toNodeInfo(entry) : undefined
  }

  getConnection(serverId: string): AcpNodeConnection | undefined {
    const entry = this.nodes.get(serverId)
    if (!entry || entry.status !== 'online') return undefined
    return entry.connection
  }

  supportsOfflinePrompts(serverId: string): boolean {
    const entry = this.nodes.get(serverId)
    return entry ? this.acceptsOfflinePrompts(entry) : false
  }

  enqueuePrompt(serverId: string, sessionId: string, text: string, promptId?: string): string {
    return this.promptOutbox.enqueue(serverId, sessionId, text, promptId).promptId
  }

  pendingPrompts(serverId: string) { return this.promptOutbox.pending(serverId) }

  ackPrompt(serverId: string, promptId: string): boolean { return this.promptOutbox.ack(serverId, promptId) }

  /** Register, persist, and begin dialing a forward-mode ACP node. */
  registerForwardNode(spec: StaticForwardNodeConfig): HubNodeInfo {
    this.subBotServerIds.delete(spec.serverId)
    this.removedStaticIds.delete(spec.serverId)
    this.dynamicNodes.set(spec.serverId, spec)
    this.persistStore()
    return this.mountForwardNode(spec)
  }

  private mountForwardNode(spec: StaticForwardNodeConfig): HubNodeInfo {
    const existing = this.nodes.get(spec.serverId)
    if (existing) {
      existing.stopForwardLoop?.()
      existing.connection?.close('Replaced by updated forward node config')
    }

    const entry: ManagedNodeEntry = {
      serverId: spec.serverId,
      displayName: spec.displayName ?? spec.serverId,
      transport: 'forward',
      status: 'connecting',
      url: spec.url,
      token: spec.token,
      tags: spec.tags,
      generation: (existing?.generation ?? 0) + 1,
      ...this.persistedAgentState(spec.serverId),
    }
    this.nodes.set(spec.serverId, entry)
    this.startForwardDialLoop(entry)
    this.emitNodeStatus(entry)
    return this.toNodeInfo(entry)
  }

  private startForwardDialLoop(entry: ManagedNodeEntry): void {
    let stopped = false
    let activeSocket: WebSocket | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0

    entry.stopForwardLoop = () => {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      if (activeSocket && (activeSocket.readyState === WebSocket.OPEN || activeSocket.readyState === WebSocket.CONNECTING)) {
        activeSocket.close(1000, 'Node removed or Hub shutting down')
      }
    }

    const schedule = (): void => {
      if (stopped || this.closed) return
      const base = Math.min(this.config.reconnectMaxMs, this.config.reconnectMinMs * Math.pow(2, attempt))
      const jitter = Math.floor(Math.random() * Math.min(1000, base * 0.25))
      attempt += 1
      timer = setTimeout(() => {
        timer = undefined
        dial()
      }, base + jitter)
    }

    const dial = (): void => {
      if (stopped || this.closed || !entry.url) return
      entry.status = 'connecting'
      this.emitNodeStatus(entry)

      const headers: Record<string, string> = {}
      if (entry.token) headers['authorization'] = `Bearer ${entry.token}`

      const ws = new WebSocket(entry.url, {
        headers,
        maxPayload: this.config.maxWsMessageBytes,
      })
      activeSocket = ws

      ws.once('open', () => {
        if (stopped || this.closed) {
          ws.close(1000, 'Stopped')
          return
        }
        attempt = 0
        void this.attachSocket(entry, ws as unknown as WebSocketLike).catch((error: unknown) => {
          entry.lastError = error instanceof Error ? error.message : String(error)
          entry.status = 'offline'
          this.emitNodeStatus(entry)
          ws.close(1011, 'Initialize failed')
        })
      })

      ws.once('close', () => {
        if (activeSocket === ws) activeSocket = undefined
        if (!stopped && !this.closed && entry.connection === undefined) {
          entry.status = 'offline'
          this.emitNodeStatus(entry)
          schedule()
        } else if (!stopped && !this.closed) {
          schedule()
        }
      })

      ws.once('error', (error) => {
        entry.lastError = error.message
      })
    }

    dial()
  }

  /**
   * Issue and persist a trusted reverse-connection credential for a node that
   * authenticated with a valid Hub API Key via POST /v1/nodes/register.
   */
  issueTrustedConnection(params: {
    serverId: string
    displayName?: string
    apiKeyId: string
    tags?: readonly string[]
    remoteAddress?: string
  }): NodeRegisterResponse {
    const serverId = params.serverId.trim()
    const displayName = this.displayNameOverrides.get(serverId) ?? (params.displayName?.trim() || serverId)
    const trustId = `trust_${randomUUID().slice(0, 12)}`
    const connectionToken = `dsht_${randomBytes(24).toString('base64url')}`
    const trustedAt = Date.now()
    const trust: HubTrustInfo = {
      trusted: true,
      trustId,
      apiKeyId: params.apiKeyId,
      trustedAt,
      remoteAddress: params.remoteAddress,
    }

    const record: PersistedTrustedNodeRecord = {
      serverId,
      displayName,
      trustId,
      apiKeyId: params.apiKeyId,
      tokenSha256: sha256Hex(connectionToken),
      trustedAt,
      lastSeenAt: trustedAt,
      remoteAddress: params.remoteAddress,
      ...(params.tags?.length ? { tags: [...params.tags] } : {}),
    }
    this.trustedNodes.set(serverId, record)
    this.persistStore()

    const existing = this.nodes.get(serverId)
    if (existing) {
      existing.displayName = displayName
      if (params.tags) existing.tags = params.tags
      existing.trust = trust
      this.emitNodeStatus(existing)
    } else {
      const entry: ManagedNodeEntry = {
        serverId,
        displayName,
        transport: 'reverse',
        status: 'connecting',
        tags: params.tags,
        trust,
        lastSeenAt: trustedAt,
        generation: 1,
        ...this.persistedAgentState(serverId),
      }
      this.nodes.set(serverId, entry)
      this.emitNodeStatus(entry)
    }

    return {
      serverId,
      displayName,
      trustId,
      apiKeyId: params.apiKeyId,
      connectionToken,
      wsPath: HUB_NODE_ENDPOINTS.connect,
      trustedAt,
    }
  }

  /**
   * Verify a node's generated trusted connection token and optional trustId/serverId.
   * Resolves the authoritative server-issued trust record.
   */
  authenticateTrustedSocket(params: {
    connectionToken: string | undefined
    trustId?: string
    serverId?: string
  }): PersistedTrustedNodeRecord | undefined {
    const token = params.connectionToken?.trim()
    if (!token) return undefined
    const digest = sha256Hex(token)

    let candidates: Iterable<PersistedTrustedNodeRecord>
    if (params.serverId?.trim()) {
      const one = this.trustedNodes.get(params.serverId.trim())
      candidates = one ? [one] : []
    } else if (params.trustId?.trim()) {
      const tid = params.trustId.trim()
      candidates = [...this.trustedNodes.values()].filter(r => r.trustId === tid)
    } else {
      candidates = this.trustedNodes.values()
    }

    let matched: PersistedTrustedNodeRecord | undefined
    for (const record of candidates) {
      if (params.trustId && params.trustId.trim() !== record.trustId) continue
      if (timingSafeEqualHex(digest, record.tokenSha256)) {
        matched = record
      }
    }
    return matched
  }

  /**
   * Accept a WebSocket connected to /v1/nodes/connect using an issued trusted connection.
   */
  async acceptTrustedReverseSocket(
    serverId: string,
    displayName: string,
    remoteAddress: string | undefined,
    socket: WebSocketLike,
  ): Promise<void> {
    const record = this.trustedNodes.get(serverId)
    if (!record) {
      socket.close?.(1008, 'Untrusted node connection')
      throw new Error(`No trusted connection record for serverId=${serverId}`)
    }
    record.lastSeenAt = Date.now()
    if (remoteAddress) {
      record.remoteAddress = remoteAddress
    }
    this.persistStore()

    const trust: HubTrustInfo = {
      trusted: true,
      trustId: record.trustId,
      apiKeyId: record.apiKeyId,
      trustedAt: record.trustedAt,
      remoteAddress: record.remoteAddress,
    }
    await this.mountReverseSocket(
      serverId,
      displayName || record.displayName,
      socket,
      trust,
      record.tags,
    )
  }

  /**
   * Accept an inbound WebSocket from a NAT / private-network dsh server
   * registering directly via WS /v1/nodes/register after API Key verification.
   */
  async acceptReverseSocket(
    serverId: string,
    displayName: string,
    socket: WebSocketLike,
    trustContext?: { readonly apiKeyId: string; readonly remoteAddress?: string },
  ): Promise<void> {
    let trust: HubTrustInfo | undefined
    if (trustContext) {
      const issued = this.issueTrustedConnection({
        serverId,
        displayName,
        apiKeyId: trustContext.apiKeyId,
        remoteAddress: trustContext.remoteAddress,
      })
      trust = {
        trusted: true,
        trustId: issued.trustId,
        apiKeyId: issued.apiKeyId,
        trustedAt: issued.trustedAt,
        remoteAddress: trustContext.remoteAddress,
      }
    }
    await this.mountReverseSocket(serverId, displayName, socket, trust)
  }

  private async mountReverseSocket(
    serverId: string,
    displayName: string,
    socket: WebSocketLike,
    trust?: HubTrustInfo,
    tags?: readonly string[],
  ): Promise<void> {
    const existing = this.nodes.get(serverId)
    if (existing) {
      existing.stopForwardLoop?.()
      existing.connection?.close('Superseded by newer reverse registration')
    }

    const entry: ManagedNodeEntry = {
      serverId,
      displayName: displayName || existing?.displayName || serverId,
      transport: 'reverse',
      status: 'connecting',
      tags: tags ?? existing?.tags,
      trust: trust ?? existing?.trust,
      generation: (existing?.generation ?? 0) + 1,
      ...this.persistedAgentState(serverId),
    }
    this.nodes.set(serverId, entry)
    this.emitNodeStatus(entry)

    try {
      await this.attachSocket(entry, socket)
    } catch (error) {
      entry.lastError = error instanceof Error ? error.message : String(error)
      entry.status = 'offline'
      this.emitNodeStatus(entry)
      socket.close?.(1011, 'ACP initialize failed')
      throw error
    }
  }

  revokeTrust(serverId: string): boolean {
    const hadTrust = this.trustedNodes.delete(serverId)
    const entry = this.nodes.get(serverId)
    if (!hadTrust && !entry?.trust) return false
    const hadSubBots = this.subBotServerIds.delete(serverId)
    const hadAgent = this.nodeAgents.delete(serverId)
    if (hadTrust || hadSubBots || hadAgent) {
      this.persistStore()
    }
    if (entry) {
      entry.generation += 1
      entry.connection?.close('Trust revoked by Hub administrator')
      entry.connection = undefined
      entry.trust = undefined
      entry.agentInfo = undefined
      entry.promptOutboxCapable = undefined
      entry.status = 'offline'
      entry.lastError = 'Trust revoked'
      this.emitNodeStatus(entry)
    }
    return true
  }

  private async attachSocket(entry: ManagedNodeEntry, socket: WebSocketLike): Promise<void> {
    const gen = ++entry.generation
    const conn = new AcpNodeConnection(
      entry.serverId,
      gen,
      socket,
      this.config.maxWsMessageBytes,
      {
        onDownlink: (event) => {
          if (entry.generation !== gen) return
          this.emit(event)
        },
        onClosed: (error) => {
          if (entry.generation !== gen) return
          entry.connection = undefined
          entry.lastSeenAt = Date.now()
          entry.status = 'offline'
          if (error) entry.lastError = error.message
          this.emitNodeStatus(entry)
        },
        onPendingPrompts: serverId => this.promptOutbox.pending(serverId),
        onAckPrompt: (serverId, promptId) => this.promptOutbox.ack(serverId, promptId),
        onEnqueuePrompt: (serverId, sessionId, text, promptId) => {
          this.enqueuePrompt(serverId, sessionId, text, promptId)
        },
      },
    )

    entry.connection = conn
    await conn.initialize()
    if (entry.generation !== gen) {
      conn.close('Stale generation')
      return
    }
    entry.agentInfo = conn.agentInfo ?? entry.agentInfo
    entry.promptOutboxCapable = conn.promptOutboxCapable
    const previous = this.nodeAgents.get(entry.serverId)
    const next: PersistedNodeAgentRecord = {
      ...(entry.agentInfo ? { agentInfo: entry.agentInfo } : {}),
      promptOutbox: conn.promptOutboxCapable,
    }
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      this.nodeAgents.set(entry.serverId, next)
      this.persistStore()
    }
    entry.status = 'online'
    entry.lastError = undefined
    entry.lastSeenAt = Date.now()
    this.emitNodeStatus(entry)
    if (conn.agentInfo?.name === 'muse-agent-acp' && !conn.promptOutboxCapable) {
      conn.resumeLegacyMusePrompts(this.promptOutbox.pending(entry.serverId))
    }
  }

  updateNode(
    serverId: string,
    patch: {
      readonly displayName?: string
      readonly botShape?: string | null
      readonly botColor?: string | null
      readonly allowSubBots?: boolean
    },
  ): HubNodeInfo | undefined {
    const entry = this.nodes.get(serverId)
    if (!entry) return undefined

    if (patch.displayName !== undefined) {
      const trimmed = patch.displayName.trim()
      if (!trimmed) {
        throw new Error('Display name cannot be empty')
      }
      entry.displayName = trimmed
      this.displayNameOverrides.set(serverId, trimmed)
      const trusted = this.trustedNodes.get(serverId)
      if (trusted) {
        this.trustedNodes.set(serverId, { ...trusted, displayName: trimmed })
      }
      const dynamic = this.dynamicNodes.get(serverId)
      if (dynamic) {
        this.dynamicNodes.set(serverId, { ...dynamic, displayName: trimmed })
      }
    }

    if (patch.botShape !== undefined || patch.botColor !== undefined) {
      const prev = this.appearanceOverrides.get(serverId) ?? {}
      const nextShape = patch.botShape === undefined
        ? prev.botShape
        : patch.botShape?.trim() || undefined
      const nextColor = patch.botColor === undefined
        ? prev.botColor
        : patch.botColor?.trim() || undefined
      if (nextShape || nextColor) {
        this.appearanceOverrides.set(serverId, {
          ...(nextShape ? { botShape: nextShape } : {}),
          ...(nextColor ? { botColor: nextColor } : {}),
        })
      } else {
        this.appearanceOverrides.delete(serverId)
      }
    }

    if (patch.allowSubBots !== undefined) {
      if (patch.allowSubBots) this.subBotServerIds.add(serverId)
      else this.subBotServerIds.delete(serverId)
    }
    this.persistStore()
    this.emitNodeStatus(entry)
    return this.toNodeInfo(entry)
  }

  renameNode(serverId: string, newDisplayName: string): HubNodeInfo | undefined {
    return this.updateNode(serverId, { displayName: newDisplayName })
  }

  removeNode(serverId: string): boolean {
    const entry = this.nodes.get(serverId)
    if (!entry) return false
    entry.generation += 1
    entry.stopForwardLoop?.()
    entry.connection?.close('Node removed')
    this.nodes.delete(serverId)
    const hadDynamic = this.dynamicNodes.delete(serverId)
    const hadTrusted = this.trustedNodes.delete(serverId)
    const hadOverride = this.displayNameOverrides.delete(serverId)
    const hadAppearance = this.appearanceOverrides.delete(serverId)
    const hadSubBots = this.subBotServerIds.delete(serverId)
    const hadAgent = this.nodeAgents.delete(serverId)
    if (hadDynamic || hadTrusted || hadOverride || hadAppearance || hadSubBots || hadAgent || this.staticIds.has(serverId)) {
      if (this.staticIds.has(serverId)) {
        this.removedStaticIds.add(serverId)
      }
      this.persistStore()
    }
    this.emit({
      serverId,
      channel: 'hub',
      frame: { type: 'hub/node-removed', serverId },
    })
    return true
  }

  /** Aggregate session lists across all currently online nodes. */
  async listAllSessions(serverId?: string): Promise<{
    readonly items: HubSessionSummary[]
    readonly errors: Array<{ serverId: string; message: string }>
  }> {
    const online = [...this.nodes.values()].filter(
      (entry): entry is ManagedNodeEntry & { connection: AcpNodeConnection } =>
        (serverId === undefined || entry.serverId === serverId) && entry.status === 'online' && entry.connection !== undefined,
    )

    const items: HubSessionSummary[] = []
    const errors: Array<{ serverId: string; message: string }> = []

    await Promise.all(online.map(async (entry) => {
      const serverName = this.resolveNodeDisplayName(entry)
      try {
        if (entry.connection.isDshNode) {
          const rpcRes = await entry.connection.callDshRpc('session.list', {}, randomUUID())
          if (!rpcRes.result.ok) {
            errors.push({ serverId: entry.serverId, message: rpcRes.result.error.message })
            return
          }
          const list = (rpcRes.result.value as { items: Array<Record<string, unknown>> }).items
          for (const row of list) {
            const projections = row['projections'] as { values?: Record<string, unknown> } | undefined
            const titleVal = projections?.values?.['title']
            items.push({
              serverId: entry.serverId,
              serverName,
              sessionId: String(row['sessionId']),
              updatedAt: Number(row['updatedAt'] ?? 0),
              running: Boolean(row['running']),
              blank: Boolean(row['blank']),
              title: typeof titleVal === 'string' ? titleVal : undefined,
              cwd: typeof row['cwd'] === 'string' ? row['cwd'] : undefined,
              agentPreset: typeof row['agentPreset'] === 'string' ? row['agentPreset'] : undefined,
              parentSessionId: typeof row['parentSessionId'] === 'string' ? row['parentSessionId'] : undefined,
              origin: row['origin'] === 'subagent' ? 'subagent' : undefined,
              projections,
            })
          }
        } else {
          const res = await entry.connection.listSessions({})
          for (const s of res.sessions) {
            const dshMeta = (s._meta?.[DSH_META_KEY] as Record<string, unknown> | undefined) ?? {}
            const running = Boolean(dshMeta['running']) || entry.connection.isPureAcpSessionRunning(s.sessionId)
            const title = s.title ?? entry.connection.getPureAcpSessionTitle(s.sessionId)
            items.push({
              serverId: entry.serverId,
              serverName,
              sessionId: s.sessionId,
              updatedAt: s.updatedAt ? Date.parse(s.updatedAt) : Date.now(),
              running,
              blank: Boolean(dshMeta['blank']),
              title,
              cwd: s.cwd,
              ...(typeof dshMeta['agentPreset'] === 'string' ? { agentPreset: dshMeta['agentPreset'] } : {}),
              ...(typeof dshMeta['parentSessionId'] === 'string' ? { parentSessionId: dshMeta['parentSessionId'] } : {}),
              ...(dshMeta['origin'] === 'subagent' ? { origin: 'subagent' as const } : {}),
              ...(dshMeta['projections'] !== undefined ? { projections: dshMeta['projections'] } : {}),
            })
          }
        }
      } catch (error) {
        errors.push({
          serverId: entry.serverId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }))

    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return { items, errors }
  }

  async closeAll(): Promise<void> {
    this.closed = true
    for (const entry of this.nodes.values()) {
      entry.generation += 1
      entry.stopForwardLoop?.()
      entry.connection?.close('Hub shutting down')
    }
    this.nodes.clear()
  }
}
