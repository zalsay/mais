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
  readonly createdAt: string
  readonly lastUsedAt?: string
  readonly createdBy?: string
}

export interface HubNodeInfo {
  readonly serverId: string
  readonly displayName: string
  readonly transport: NodeTransportMode
  readonly status: NodeStatus
  readonly url?: string
  readonly tags?: readonly string[]
  readonly rttMs?: number
  readonly lastSeenAt?: number
  readonly connectedAt?: number
  readonly trust?: HubTrustInfo
  readonly agentInfo?: Implementation | null
  readonly agentCapabilities?: AgentCapabilities
  readonly dshCapabilities?: DshCapabilitiesMeta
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
export type CoordinatorEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'worker'; readonly serverId: string; readonly sessionId: string; readonly status: 'running' | 'finished' }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'done' }
