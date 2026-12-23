import { hostname } from 'node:os'
import Schema from '@deepseek-ai/schemastery'
import { sha256Hex, type TokenDigestEntry } from '@dsh-hub/protocol'

const defaultMaisUrl = 'https://mais.meetlife.com.cn'

export interface AcpNodePluginConfig {
  /** Mais URL for reverse registration (defaults to https://mais.meetlife.com.cn). */
  hubUrl?: string
  /** API Key issued by Mais when adding the node (server assigns nodeId upon registration). */
  apiKey?: string
  /** Optional deprecated alias for apiKey (hidden from plugin UI). */
  hubToken?: string
  /** Internal Settings flag toggled by each manual reconnect request. */
  reconnectToggle?: boolean
  /** Optional nodeId for standalone forward mode (hidden in UI; Hub issues nodeId in reverse mode). */
  nodeId?: string
  /** Optional displayName for standalone forward mode (hidden in UI; Hub issues displayName in reverse mode). */
  displayName?: string
  /** Attach the forward ACP WebSocket upgrade route onto ctx.webServer if available. */
  mountOnWebServer?: boolean
  /** Path for forward ACP WebSocket upgrades (default '/acp'). */
  listenPath?: string
  /** Standalone HTTP/WS bind host when not relying solely on ctx.webServer or reverse tunnel. */
  listenHost?: string
  /** Standalone HTTP/WS bind port (0 for ephemeral). */
  listenPort?: number
  /** Pre-hashed SHA-256 bearer token entries for authenticating incoming Hub connections. */
  tokenDigests?: TokenDigestEntry[]
  /** Optional plaintext tokens (hashed immediately in memory at plugin boot; prefer tokenDigests). */
  tokens?: Array<{ id: string; token: string }>
  /** Initial reconnect delay in milliseconds for reverse tunnel (default 1000). */
  reconnectMinMs?: number
  /** Maximum reconnect delay in milliseconds for reverse tunnel (default 30000). */
  reconnectMaxMs?: number
  /** WebSocket opening-handshake timeout in milliseconds (default 15000). */
  handshakeTimeoutMs?: number
  /** Hub registration request timeout in milliseconds (default 15000). */
  registerTimeoutMs?: number
  /** Maximum WebSocket JSON-RPC message size in bytes (default 32 MiB). */
  maxWsMessageBytes?: number
}

type LiveValue<T> = T | { get(): T | undefined }
const readLive = <T extends string | boolean>(value: LiveValue<T> | undefined) => typeof value === 'object' ? value.get() : value
type ConnectionField = 'hubUrl' | 'apiKey' | 'hubToken'
export type AcpNodeRuntimeConfig = Omit<AcpNodePluginConfig, ConnectionField | 'reconnectToggle'> & Partial<Record<ConnectionField, LiveValue<string>>> & {
  reconnectToggle?: LiveValue<boolean>
}

export const Config: Schema<AcpNodePluginConfig, AcpNodeRuntimeConfig> = Schema.object({
  hubUrl: Schema.string().default(defaultMaisUrl).description('Mais 服务地址，清空后断开反向连接').volatile(),
  reconnectToggle: Schema.boolean().default(false).hidden().volatile(),
  apiKey: Schema.string().role('secret').description('在 Mais 添加节点时签发的 API Key（nodeId 由 Mais 服务端自动下发）').volatile(),
  mountOnWebServer: Schema.boolean().default(false).description('正向模式：是否挂载到 dsh 内置 WebServer（内网反向连接 Mais 时保持关闭）'),
  listenPath: Schema.string().default('/acp').description('正向模式：WebSocket 监听路径'),
  listenHost: Schema.string().description('正向模式（可选）：独立监听地址'),
  listenPort: Schema.number().description('正向模式（可选）：独立监听端口'),
  tokens: Schema.array(Schema.object({
    id: Schema.string().required(),
    token: Schema.string().role('secret').required(),
  })).description('正向模式（可选）：入站鉴权 Token'),
  tokenDigests: Schema.array(Schema.object({
    id: Schema.string().required(),
    sha256: Schema.string().required(),
  })).hidden(),
  nodeId: Schema.string().hidden(),
  displayName: Schema.string().hidden(),
  hubToken: Schema.string().role('secret').hidden().volatile(),
  reconnectMinMs: Schema.number().default(1000).description('反向隧道最小重连间隔（毫秒）'),
  reconnectMaxMs: Schema.number().default(30000).description('反向隧道最大重连间隔（毫秒）'),
  handshakeTimeoutMs: Schema.number().default(15000).description('反向隧道 WebSocket 握手超时（毫秒）'),
  registerTimeoutMs: Schema.number().default(15000).description('向 Mais 注册请求的超时（毫秒）'),
  maxWsMessageBytes: Schema.number().default(32 * 1024 * 1024).description('WebSocket 单消息最大字节数'),
})

export interface ResolvedNodeConfig {
  nodeId: string
  displayName: string
  readonly mountOnWebServer: boolean
  readonly listenPath: string
  readonly listenHost?: string
  readonly listenPort?: number
  readonly tokenDigests: readonly TokenDigestEntry[]
  readonly hubUrl?: string
  readonly apiKey?: string
  readonly hubToken?: string
  readonly reconnectToggle: boolean
  readonly reconnectMinMs: number
  readonly reconnectMaxMs: number
  readonly handshakeTimeoutMs: number
  readonly registerTimeoutMs: number
  readonly maxWsMessageBytes: number
}

/** Normalize raw plugin config and convert any plaintext tokens to SHA-256 digests. */
export function resolveNodeConfig(raw: AcpNodeRuntimeConfig): ResolvedNodeConfig {
  const host = hostname()
  const digests: TokenDigestEntry[] = [
    ...(raw.tokenDigests ?? []),
    ...(raw.tokens ?? []).map(entry => ({ id: entry.id, sha256: sha256Hex(entry.token) })),
  ]
  const path = (raw.listenPath ?? '/acp').startsWith('/')
    ? (raw.listenPath ?? '/acp')
    : `/${raw.listenPath}`
  const apiKey = readLive(raw.apiKey)?.trim() || readLive(raw.hubToken)?.trim() || undefined

  return {
    nodeId: raw.nodeId?.trim() || host,
    displayName: raw.displayName?.trim() || raw.nodeId?.trim() || host,
    mountOnWebServer: raw.mountOnWebServer ?? false,
    listenPath: path,
    listenHost: raw.listenHost,
    listenPort: raw.listenPort,
    tokenDigests: digests,
    hubUrl: (readLive(raw.hubUrl) ?? defaultMaisUrl).trim() || undefined,
    reconnectToggle: readLive(raw.reconnectToggle) ?? false,
    apiKey,
    hubToken: apiKey,
    reconnectMinMs: Math.max(200, raw.reconnectMinMs ?? 1000),
    reconnectMaxMs: Math.max(1000, raw.reconnectMaxMs ?? 30000),
    handshakeTimeoutMs: Math.max(100, raw.handshakeTimeoutMs ?? 15000),
    registerTimeoutMs: Math.max(100, raw.registerTimeoutMs ?? 15000),
    maxWsMessageBytes: raw.maxWsMessageBytes ?? 32 * 1024 * 1024,
  }
}
