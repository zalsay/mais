import type { ApiKeyInfo, CoordinatorEvent, CoordinatorStatus, CoordinatorUsage, HubDownlinkEvent, HubNodeInfo, HubSessionSummary, MaisTask, MaisTaskStatus, MaisSchedule, MaisBotModelConfig, MaisBotModelUpdate } from '@dsh-hub/protocol'
import type { AuthStatusResponse, CoordinatorMessage, PublicUserView } from '../types.js'

export interface HubClientConfig {
  baseUrl: string
  token: string
}

export interface MaisBotSessionTarget {
  serverId: string
  sessionId: string
}

export interface MaisBotRecentBotRecord {
  readonly serverId: string
  readonly sessionId: string
  readonly openedAt: number
  readonly title?: string
  readonly serverName?: string
  readonly modelLabel?: string
  readonly cwd?: string
  readonly summaryText?: string
  readonly lastMessageText?: string
  readonly lastMessageAt?: number
  readonly updatedAt?: number
}

export interface MaisBotSessionAccess {
  botId: string
  shareId: string | null
  canSend: boolean
  source: 'config' | 'web' | null
  session?: MaisBotJoinedSession
}

export interface ExternalApiKeyInfo {
  readonly id: string
  readonly name: string
  readonly prefix: string
  readonly createdAt: string
  readonly lastUsedAt?: string
}

export interface MaisBotJoinedSession {
  shareId: string
  serverId: string
  sessionId: string
  label: string
  readonly alias?: string
  online: boolean
  canSend: boolean
  acceptsOfflinePrompts?: boolean
  role?: string
  source: 'config' | 'web'
}

export interface MaisBotJoinedSessionsResponse {
  botId: string
  sessions: MaisBotJoinedSession[]
}

export interface MaisBotSendResult {
  shareId: string
  requestId: string
  status: 'sending' | 'accepted' | 'unconfirmed'
  updatedAt: number
  accepted: boolean
}

export interface RpcEnvelope {
  readonly rpcId: string
  readonly result:
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details?: unknown } }
}

export class HubApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function resolveEffectiveBaseUrl(explicitBaseUrl: string): string {
  const trimmed = explicitBaseUrl.replace(/\/+$/, '')
  if (trimmed) return trimmed
  if (typeof location === 'undefined') return ''
  const pathname = location.pathname
  const baseDir = pathname.endsWith('/')
    ? pathname.slice(0, -1)
    : pathname.replace(/\/[^/]*$/, '')
  return baseDir === '' || baseDir === '/' ? '' : baseDir
}

export class HubClient {
  private baseUrl: string
  private token: string

  constructor(
    config: HubClientConfig,
    private readonly onNodeOffline?: (serverId: string) => void,
    private readonly onAuthExpired?: () => void,
  ) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.token = config.token
  }

  updateConfig(config: HubClientConfig): void {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.token = config.token
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = { ...extra }
    if (this.token) {
      out['authorization'] = `Bearer ${this.token}`
    }
    return out
  }

  private url(path: string): string {
    return `${resolveEffectiveBaseUrl(this.baseUrl)}${path}`
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    const url = this.url(path)
    const token = this.token
    const res = await fetch(url, {
      credentials: 'include',
      ...init,
      headers: this.headers(init?.headers as Record<string, string> | undefined),
    })
    if (
      res.status === 401
      && !init?.signal?.aborted && token === this.token && url === this.url(path)
      && !['/api/auth/login', '/api/auth/setup', '/api/auth/logout'].includes(path)
    ) {
      this.onAuthExpired?.()
    }
    return res
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.request(path, init)
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string; message?: string }
      throw new HubApiError(res.status, body.message || body.error || res.statusText, body.error)
    }
    return res.json() as Promise<T>
  }

  async setMaisBotSessionMembership(target: MaisBotSessionTarget, joined: boolean, signal: AbortSignal): Promise<MaisBotSessionAccess> {
    const path = '/api/mais-bot/session-access' + (joined ? '' : '/revoke')
    return this.requestJson(path, {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverId: target.serverId, sessionId: target.sessionId }),
    })
  }

  async renameMaisBotSession(target: MaisBotSessionTarget, name: string, signal?: AbortSignal): Promise<MaisBotSessionAccess> {
    return this.requestJson('/api/mais-bot/session-access', {
      method: 'PATCH',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverId: target.serverId, sessionId: target.sessionId, name }),
    })
  }

  async fetchMaisBotSessions(signal: AbortSignal): Promise<MaisBotJoinedSessionsResponse> {
    return this.requestJson('/api/mais-bot/sessions', { signal })
  }

  async fetchMaisBotMentionHistory(signal?: AbortSignal): Promise<{ readonly items: readonly CoordinatorMessage[] }> {
    return this.requestJson('/api/mais-bot/mention-history', { signal })
  }

  async saveMaisBotMentionRecords(items: readonly CoordinatorMessage[], signal?: AbortSignal): Promise<{ readonly ok: boolean }> {
    return this.requestJson('/api/mais-bot/mention-history', {
      method: 'PUT',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items }),
    })
  }

  async fetchMaisBotRecentBots(signal?: AbortSignal): Promise<{ readonly items: readonly MaisBotRecentBotRecord[] }> {
    return this.requestJson('/api/mais-bot/recent-bots', { signal })
  }

  async saveMaisBotRecentBot(record: MaisBotRecentBotRecord, signal?: AbortSignal): Promise<{ readonly items: readonly MaisBotRecentBotRecord[] }> {
    return this.requestJson('/api/mais-bot/recent-bots', {
      method: 'PUT',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
    })
  }

  async removeMaisBotRecentBot(target: MaisBotSessionTarget, signal?: AbortSignal): Promise<{ readonly items: readonly MaisBotRecentBotRecord[] }> {
    const query = new URLSearchParams({ serverId: target.serverId, sessionId: target.sessionId })
    return this.requestJson(`/api/mais-bot/recent-bots?${query.toString()}`, {
      method: 'DELETE',
      signal,
    })
  }

  async clearMaisBotRecentBots(signal?: AbortSignal): Promise<{ readonly items: readonly MaisBotRecentBotRecord[] }> {
    return this.requestJson('/api/mais-bot/recent-bots', {
      method: 'DELETE',
      signal,
    })
  }

  async getMaisBotSessionMessages(
    shareId: string,
    limit = 15,
    signal?: AbortSignal,
  ): Promise<{
    readonly shareId: string
    readonly label: string
    readonly running: boolean
    readonly messages: ReadonlyArray<{ readonly seq: number; readonly role: 'user' | 'assistant'; readonly text: string }>
    readonly hasMore: boolean
  }> {
    return this.requestJson(`/api/mais-bot/sessions/${encodeURIComponent(shareId)}?limit=${encodeURIComponent(String(limit))}`, {
      signal,
    })
  }

  async sendMaisBotSessionMessage(
    shareId: string,
    text: string,
    signal: AbortSignal,
    requestId?: string,
  ): Promise<MaisBotSendResult> {
    return this.requestJson(`/api/mais-bot/sessions/${encodeURIComponent(shareId)}/messages`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, ...(requestId ? { requestId } : {}) }),
    })
  }

  async checkHealth(): Promise<{ status: string }> {
    return this.requestJson('/healthz')
  }

  async fetchAuthStatus(): Promise<AuthStatusResponse> {
    return this.requestJson('/api/auth/status')
  }

  async setupAdmin(payload: { username: string; password: string; displayName?: string }): Promise<{ token: string; user: PublicUserView }> {
    return this.requestJson('/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  }

  async login(payload: { username: string; password: string }): Promise<{ token: string; user: PublicUserView }> {
    return this.requestJson('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  }

  async logout(): Promise<void> {
    await this.requestJson('/api/auth/logout', { method: 'POST' })
  }

  async changePassword(payload: { currentPassword: string; newPassword: string }): Promise<void> {
    await this.requestJson('/api/auth/change-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  }

  async listUsers(): Promise<PublicUserView[]> {
    const data = await this.requestJson<{ users: PublicUserView[] }>('/api/auth/users')
    return data.users
  }

  async createUser(payload: { username: string; password: string; displayName?: string; role: 'admin' | 'user' }): Promise<PublicUserView> {
    const data = await this.requestJson<{ user: PublicUserView }>('/api/auth/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return data.user
  }

  async deleteUser(username: string): Promise<void> {
    await this.requestJson(`/api/auth/users/${encodeURIComponent(username)}`, {
      method: 'DELETE',
    })
  }

  async fetchNodes(): Promise<HubNodeInfo[]> {
    const data = await this.requestJson<{ nodes: HubNodeInfo[] }>('/api/nodes')
    return data.nodes
  }

  async notifyAcpPluginUpdate(): Promise<{
    targetVersion: string
    notified: Array<{ serverId: string; sessionId: string; status: 'started' }>
    failed: Array<{ serverId: string; status: 'failed'; reason: string }>
    upToDate: number
  }> {
    return this.requestJson('/api/nodes/acp-plugin-update-notifications', { method: 'POST' })
  }

  async addForwardNode(payload: {
    serverId: string
    displayName?: string
    url: string
    token: string
    tags?: string[]
  }): Promise<HubNodeInfo> {
    const data = await this.requestJson<{ node: HubNodeInfo }>('/api/nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return data.node
  }

  async updateNode(
    serverId: string,
    patch: { displayName?: string; botShape?: string | null; botColor?: string | null; allowSubBots?: boolean },
  ): Promise<HubNodeInfo> {
    const data = await this.requestJson<{ node: HubNodeInfo }>(`/api/nodes/${encodeURIComponent(serverId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    return data.node
  }

  async renameNode(serverId: string, displayName: string): Promise<HubNodeInfo> {
    return this.updateNode(serverId, { displayName })
  }

  async removeNode(serverId: string): Promise<void> {
    await this.requestJson(`/api/nodes/${encodeURIComponent(serverId)}`, {
      method: 'DELETE',
    })
  }

  async revokeNodeTrust(serverId: string): Promise<void> {
    await this.requestJson(`/api/nodes/${encodeURIComponent(serverId)}/revoke-trust`, {
      method: 'POST',
    })
  }

  async listApiKeys(): Promise<{ keys: ApiKeyInfo[]; configKeyCount: number; fileEnabled: boolean }> {
    return this.requestJson('/api/api-keys')
  }

  async createApiKey(payload: { name: string; displayName?: string; tags?: string[] }): Promise<{ apiKey: string; info: ApiKeyInfo }> {
    return this.requestJson('/api/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  }

  async getApiKeyForCopy(id: string): Promise<string> {
    const { apiKey } = await this.requestJson<{ apiKey: string }>(`/api/api-keys/${encodeURIComponent(id)}/copy`, {
      method: 'POST',
      cache: 'no-store',
    })
    return apiKey
  }

  async rotateApiKey(id: string, expectedPrefix: string): Promise<{ apiKey: string; info: ApiKeyInfo }> {
    return this.requestJson(`/api/api-keys/${encodeURIComponent(id)}/rotate`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedPrefix }),
    })
  }

  async deleteApiKey(id: string): Promise<void> {
    await this.requestJson(`/api/api-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  }

  async listExternalApiKeys(): Promise<{ available: boolean; keys: ExternalApiKeyInfo[] }> {
    return this.requestJson('/api/external-api-keys')
  }

  async createExternalApiKey(payload: { name: string }): Promise<{ apiKey: string; key: ExternalApiKeyInfo }> {
    return this.requestJson('/api/external-api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  }

  async deleteExternalApiKey(id: string): Promise<void> {
    await this.requestJson(`/api/external-api-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  }

  async fetchSessions(serverId: string | undefined, signal: AbortSignal): Promise<{ items: HubSessionSummary[]; errors: Array<{ serverId: string; message: string }> }> {
    return this.requestJson(serverId === undefined ? '/api/sessions' : `/api/sessions?serverId=${encodeURIComponent(serverId)}`, { signal })
  }

  async runCoordinator(text: string, onEvent: (event: CoordinatorEvent) => void, signal: AbortSignal, requestId?: string): Promise<void> {
    const res = await this.request('/api/coordinator/turn', {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ text, ...(requestId ? { requestId } : {}) }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string; message?: string }
      throw new HubApiError(res.status, body.message || '主 Agent 暂不可用。', body.error)
    }
    if (!res.body || !res.headers.get('content-type')?.includes('application/x-ndjson')) throw new Error('主 Agent 返回了无效的流。')
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) throw new Error('主 Agent 连接中断，未收到本轮结果。')
        buffer += decoder.decode(next.value, { stream: true })
        if (buffer.length > 256_000) throw new Error('主 Agent 响应超过限制。')
        let end: number
        while ((end = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          const event = JSON.parse(line) as CoordinatorEvent
          if (event.type === 'error') throw new Error(event.message)
          if (event.type === 'done') return
          onEvent(event)
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }

  async fetchMaisBotModelConfig(signal?: AbortSignal): Promise<MaisBotModelConfig> {
    return this.requestJson<MaisBotModelConfig>('/api/mais-bot/model-config', { signal })
  }

  async updateMaisBotModelConfig(update: MaisBotModelUpdate, signal: AbortSignal): Promise<MaisBotModelConfig> {
    return this.requestJson('/api/mais-bot/model-config', { method: 'PUT', signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(update) })
  }

  async fetchCoordinatorTasks(signal: AbortSignal, status?: MaisTaskStatus): Promise<MaisTask[]> {
    const query = status ? `?status=${encodeURIComponent(status)}` : ''
    const data = await this.requestJson<{ tasks: MaisTask[] }>(`/api/coordinator/tasks${query}`, { signal })
    return data.tasks
  }

  async fetchCoordinatorSchedules(signal: AbortSignal): Promise<MaisSchedule[]> {
    const data = await this.requestJson<{ schedules: MaisSchedule[] }>('/api/coordinator/schedules', { signal })
    return data.schedules
  }

  async updateCoordinatorSchedule(scheduleId: string, action: 'activate' | 'cancel', signal: AbortSignal): Promise<MaisSchedule> {
    const data = await this.requestJson<{ schedule: MaisSchedule }>(`/api/coordinator/schedules/${encodeURIComponent(scheduleId)}/${action}`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: '{}' })
    return data.schedule
  }

  async fetchCoordinatorUsage(signal: AbortSignal): Promise<CoordinatorUsage> {
    return this.requestJson('/api/coordinator/usage', { signal })
  }

  async fetchCoordinatorState(signal: AbortSignal, requestId?: string): Promise<CoordinatorStatus> {
    const query = requestId ? `?requestId=${encodeURIComponent(requestId)}` : ''
    return this.requestJson(`/api/coordinator/state${query}`, { signal })
  }

  async cancelCoordinatorTurn(requestId: string, signal: AbortSignal): Promise<void> {
    await this.requestJson(`/api/coordinator/turn/${encodeURIComponent(requestId)}/cancel`, { method: 'POST', signal })
  }

  async callRpc<T = unknown>(serverId: string, method: string, payload: unknown = {}): Promise<T> {
    const res = await this.requestJson<RpcEnvelope>(`/api/nodes/${encodeURIComponent(serverId)}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, payload }),
    }).catch((error: unknown) => {
      if (error instanceof HubApiError && error.status === 503 && error.code === 'node_offline') {
        this.onNodeOffline?.(serverId)
      }
      throw error
    })
    if (!res.result.ok) {
      throw new HubApiError(400, res.result.error.message, res.result.error.code)
    }
    return res.result.value as T
  }

  async callTypert<T = unknown>(serverId: string, endpoint: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.requestJson<{ ok: boolean; value?: T; error?: { code: string; message: string } }>(
      `/api/nodes/${encodeURIComponent(serverId)}/typert`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint, args }),
      },
    )
    if (!res.ok) {
      throw new HubApiError(400, res.error?.message ?? 'Typert error', res.error?.code)
    }
    return res.value as T
  }

  async respond(
    serverId: string,
    rpcId: string,
    kind: 'approval' | 'question',
    payload: unknown,
  ): Promise<{ readonly accepted?: boolean } | undefined> {
    return this.requestJson<{ readonly accepted?: boolean } | undefined>(
      `/api/nodes/${encodeURIComponent(serverId)}/respond`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rpcId, kind, payload }),
      },
    )
  }

  async downloadSessionExport(serverId: string, sessionId: string): Promise<void> {
    const res = await this.request(`/api/nodes/${encodeURIComponent(serverId)}/session.export?sessionId=${encodeURIComponent(sessionId)}`)
    if (!res.ok) {
      throw new HubApiError(res.status, `Export failed: ${res.statusText}`)
    }
    const blob = await res.blob()
    const href = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = href
    link.download = `${serverId}-${sessionId}.zip`
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(href)
  }

  connectEvents(
    onEvent: (event: HubDownlinkEvent) => void,
    onStateChange: (connected: boolean) => void,
    onUnexpectedDisconnect?: () => void,
  ): () => void {
    let closed = false
    let ws: WebSocket | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined

    const buildWsUrl = (): string => {
      const effective = resolveEffectiveBaseUrl(this.baseUrl)
      const origin = /^https?:\/\//i.test(effective)
        ? effective.replace(/^http/i, 'ws')
        : `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${effective}`
      const qs = this.token ? `?token=${encodeURIComponent(this.token)}` : ''
      return `${origin}/api/events${qs}`
    }

    const open = (): void => {
      if (closed) return
      let opened = false
      ws = new WebSocket(buildWsUrl())
      ws.addEventListener('open', () => {
        if (closed) return
        opened = true
        onStateChange(true)
      })
      ws.addEventListener('message', (msg) => {
        if (closed) return
        try {
          const parsed = JSON.parse(String(msg.data)) as HubDownlinkEvent
          onEvent(parsed)
        } catch {
          // Ignore malformed frame
        }
      })
      ws.addEventListener('close', () => {
        if (closed) return
        onStateChange(false)
        if (opened) {
          onUnexpectedDisconnect?.()
        }
        if (!closed) {
          reconnectTimer = setTimeout(open, 2000)
        }
      })
      ws.addEventListener('error', () => {
        if (!closed) onStateChange(false)
      })
    }

    open()

    return () => {
      closed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      ws?.close()
    }
  }
}
