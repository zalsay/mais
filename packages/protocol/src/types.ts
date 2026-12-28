import type {
  AgentCapabilities,
  Implementation,
  SessionNotification,
} from '@agentclientprotocol/sdk'

/** DSH capability metadata advertised in ACP initializeResponse.agentCapabilities._meta.dsh. */
export interface DshCapabilitiesMeta {
  readonly version: number
  readonly nodeId: string
  readonly displayName: string
  readonly features: readonly string[]
  readonly hasTypertGateway: boolean
}

/** Request payload for `_dsh/rpc` extMethod (proxies dsh ApiProxy RpcMethodMap). */
export interface DshRpcExtParams {
  readonly method: string
  readonly payload: unknown
  readonly rpcId?: string
}

/** Response payload for `_dsh/rpc` extMethod. */
export interface DshRpcExtResult {
  readonly rpcId: string
  readonly result:
    | { ok: true; value: unknown }
    | { ok: false; error: { code: string; message: string; details?: unknown } }
}

/** Request payload for `_dsh/typert` extMethod (proxies ctx.typertGateway.invoke). */
export interface DshTypertExtParams {
  readonly endpoint: string
  readonly args?: Record<string, unknown>
}

/** Response payload for `_dsh/typert` extMethod. */
export interface DshTypertExtResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { code: string; message: string; details?: unknown }
}

/** Request payload for `_dsh/respond` extMethod (answers approval/question server requests). */
export interface DshRespondExtParams {
  readonly rpcId: string
  readonly kind: 'approval' | 'question'
  readonly payload: unknown
}

/** Request payload for `_dsh/export.read` extMethod (downloads session log ZIP as base64). */
export interface DshExportReadExtParams {
  readonly sessionId: string
  readonly includeDescendants?: boolean
}

export interface DshExportReadExtResult {
  readonly filename: string
  readonly contentType: string
  readonly dataBase64: string
  readonly byteLength: number
}

/** Request payload for `_dsh/events.subscribe` extMethod. */
export interface DshEventsSubscribeExtParams {
  readonly subscribe: boolean
}

/** Notification payload for `_dsh/mux.frame` and `_dsh/host.frame`. */
export interface DshStreamFrameNotification {
  readonly rpcId: string
  readonly frame: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Hub <-> Unified Web UI API Contract Types
// ---------------------------------------------------------------------------

export type NodeTransportMode = 'forward' | 'reverse'
export type NodeStatus = 'online' | 'connecting' | 'offline'

export interface HubTrustInfo {
  readonly trusted: true
  readonly trustId: string
  readonly apiKeyId: string
  readonly trustedAt: number
  readonly remoteAddress?: string
}

export interface NodeRegisterRequest {
  readonly pluginVersion?: string
}

export interface NodeRegisterResponse {
  readonly serverId: string
  readonly displayName: string
  readonly trustId: string
  readonly apiKeyId: string
  readonly connectionToken: string
  readonly wsPath: string
  readonly trustedAt: number
}

export interface ApiKeyInfo {
  readonly id: string
  readonly name: string
  readonly nodeId: string
  readonly displayName: string
  readonly tags?: readonly string[]
  readonly prefix: string
  readonly canCopy?: boolean
  readonly createdAt: string
  readonly lastUsedAt?: string
  readonly createdBy?: string
}

export interface HubNodeInfo {
  readonly serverId: string
  readonly allowSubBots?: boolean
  readonly displayName: string
  readonly transport: NodeTransportMode
  readonly status: NodeStatus
  readonly url?: string
  readonly tags?: readonly string[]
  readonly botShape?: string
  readonly botColor?: string
  readonly rttMs?: number
  readonly lastSeenAt?: number
  readonly connectedAt?: number
  readonly trust?: HubTrustInfo
  readonly agentInfo?: Implementation | null
  readonly agentCapabilities?: AgentCapabilities
  readonly dshCapabilities?: DshCapabilitiesMeta
  /** Whether session prompts sent while offline are queued for later delivery. */
  readonly acceptsOfflinePrompts?: boolean
  readonly lastError?: string
}

export interface HubSessionSummary {
  readonly serverId: string
  readonly serverName: string
  readonly sessionId: string
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly title?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly parentSessionId?: string
  readonly origin?: 'subagent'
  readonly projections?: unknown
}

export type HubDownlinkEvent =
  | {
      readonly serverId: string
      readonly channel: 'hub'
      readonly frame:
        | { readonly type: 'hub/node-status'; readonly node: HubNodeInfo }
        | { readonly type: 'hub/node-removed'; readonly serverId: string }
    }
  | {
      readonly serverId: string
      readonly channel: 'host'
      readonly rpcId: string
      readonly frame: Record<string, unknown>
    }
  | {
      readonly serverId: string
      readonly channel: 'mux'
      readonly rpcId: string
      readonly frame: Record<string, unknown>
    }
  | {
      readonly serverId: string
      readonly channel: 'acp'
      readonly notification: SessionNotification
    }

/** Private coordinator turn stream: sent only on the initiating HTTP request. */
export type CoordinatorExecutionStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'unconfirmed' | 'context_unavailable'
export type CoordinatorEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'worker'; readonly serverId: string; readonly sessionId: string; readonly status: 'running' | 'finished'; readonly outcome?: CoordinatorExecutionStatus }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'done' }

export const MAIS_TASK_STATUSES = ['todo', 'in_progress', 'blocked', 'done', 'cancelled'] as const
export type MaisTaskStatus = typeof MAIS_TASK_STATUSES[number]
export const MAIS_TASK_CONFIRMATIONS = ['text', 'ask_user'] as const
export type MaisTaskConfirmation = typeof MAIS_TASK_CONFIRMATIONS[number]
export type CoordinatorRunKind = 'delegate' | 'handoff'
export interface MaisTaskRun {
  readonly runId: string
  readonly kind: CoordinatorRunKind
  readonly serverId: string
  readonly sessionId: string | null
  readonly status: CoordinatorExecutionStatus
}
export interface MaisTask {
  readonly taskId: string
  readonly title: string
  readonly details: string
  readonly status: MaisTaskStatus
  readonly updatedAt: number
  readonly confirmation?: MaisTaskConfirmation | null
  readonly runs: readonly MaisTaskRun[]
}

export interface CoordinatorTurnState {
  readonly requestId: string
  readonly status: CoordinatorExecutionStatus
  readonly updatedAt: number
  readonly children: readonly (MaisTaskRun & { readonly thread: string; readonly updatedAt: number })[]
}

export const REASONING_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
export type ReasoningEffort = (typeof REASONING_EFFORT_LEVELS)[number]
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'high'

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORT_LEVELS as readonly string[]).includes(value)
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  return isReasoningEffort(value) ? value : DEFAULT_REASONING_EFFORT
}

export interface MaisBotModel {
  /** Exact ACP option value, not a provider endpoint. */
  readonly id: string
  readonly name: string
  readonly provider?: string
}

export interface MaisBotModelPreference {
  readonly id: string
  readonly name?: string
  readonly selectable: boolean
}

export interface MaisBotModelConfig {
  readonly nativeSettingsUrl: string | null
  readonly models: readonly (MaisBotModel & { readonly displayName?: string; readonly available: boolean; readonly selectable: boolean })[]
  readonly defaultModel: string | null
  readonly selectedModel: string | null
  readonly serverDefaultModel: string | null
  readonly currentModel: string | null
  readonly reasoningEffort?: ReasoningEffort
  readonly sessionExists: boolean
  /** The persisted main session is currently attached to this Hub process. */
  readonly sessionConnected: boolean
  readonly canSelect: boolean
  readonly canSave: boolean
  readonly busy: boolean
}

export type MaisBotModelUpdate =
  | { readonly action: 'preferences'; readonly models: readonly MaisBotModelPreference[]; readonly defaultModel: string | null }
  | { readonly action: 'select'; readonly model: string | null; readonly reasoningEffort?: ReasoningEffort }

export interface CoordinatorStatus {
  readonly main?: { readonly sessionId: string; readonly connected: boolean }
  readonly turns: readonly CoordinatorTurnState[]
  readonly activeRequestId: string | null
}

export interface MaisMemoryEntry {
  readonly key: string
  readonly value: string
  readonly updatedAt: number
}

export type MaisScheduleStatus = 'active' | 'paused' | 'cancelled' | 'finished'
export type MaisScheduleOutcome = CoordinatorExecutionStatus | 'skipped_busy' | 'owner_unavailable'
export interface MaisSchedule {
  readonly scheduleId: string
  readonly prompt: string
  readonly intervalMs: number | null
  readonly nextRunAt: number
  readonly status: MaisScheduleStatus
  readonly lastRequestId: string | null
  readonly lastStatus: MaisScheduleOutcome | null
  readonly lastResult: string | null
  readonly updatedAt: number
}

export interface CoordinatorUsage {
  readonly turns: Partial<Record<CoordinatorExecutionStatus, number>>
  readonly remoteRuns: Partial<Record<CoordinatorExecutionStatus, number>>
}

export interface NodePendingPrompt {
  readonly promptId: string
  readonly sessionId: string
  readonly text: string
}

export type NodePromptStatus = 'completed' | 'cancelled' | 'failed'

export interface NodePromptAck {
  readonly promptId: string
  readonly status: NodePromptStatus
}
