import { readFileSync } from 'node:fs'
import { sha256Hex, type MaisBotModel, type TokenDigestEntry } from '@dsh-hub/protocol'

export interface BotSessionGrant {
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
  readonly label?: string
  readonly canRead?: boolean
  readonly canSend?: boolean
  readonly expiresAt?: string
}

export interface BotSessionAccess {
  readonly id: string
  readonly sha256: string
  readonly manageFromWeb?: boolean
  readonly sessions: readonly BotSessionGrant[]
}

interface MaisConnectorBase {
  readonly id: string
  readonly secretEnv: string
  readonly user: string
  readonly userCreatedAt: string
  readonly senderAllowlist: readonly string[]
}

export type MaisWebhookConnectorConfig = MaisConnectorBase & (
  | { readonly provider?: 'generic'; readonly replyUrl?: string; readonly replyAuthEnv?: string }
  | { readonly provider: 'telegram'; readonly botTokenEnv: string }
  | { readonly provider: 'feishu'; readonly appId: string; readonly appSecretEnv: string; readonly verificationTokenEnv: string }
)

export interface CoordinatorConfig {
  readonly transport?: 'acp' | 'dsh-native'
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly passEnv?: readonly string[]
  readonly workers: readonly { serverId: string; cwd: string; workerId?: string }[]
  readonly stateFile?: string
  readonly model?: string
  readonly dshNative?: { readonly baseUrl: string; readonly tokenEnv?: string; readonly settingsUrl?: string }
  readonly models?: readonly MaisBotModel[]
  readonly policy?: {
    readonly maxDelegationsPerTurn?: number
    readonly maxChildren?: number
    readonly taskBoard?: boolean
    readonly schedules?: boolean
    readonly memory?: boolean
  }
}

export interface NativeWebConfig {
  /** Shared secret between the reverse proxy and its Hub authorization subrequest. */
  readonly proxySecretEnv: string
  /** Canonical browser origin. DSH derives its authentication cookie name from this authority. */
  readonly publicOrigin: string
  readonly accounts: readonly {
    readonly username: string
    readonly userCreatedAt: string
    /** Stable, non-secret URL identifier. An open tab must never switch owners. */
    readonly routeId: string
    /** Existing DSH main session in this account's own instance. */
    readonly mainSessionId: string
    /** Dedicated private DSH HTTP origin, not the shared legacy DSH host. */
    readonly origin: string
    readonly tokenEnv?: string
    /** Mode-0600 launch token file maintained by the isolated DSH process. */
    readonly tokenFile?: string
  }[]
}

export interface StaticForwardNodeConfig {
  readonly serverId: string
  readonly displayName?: string
  readonly url: string
  readonly token: string
  readonly tags?: readonly string[]
}

export interface HubServerConfig {
  readonly host: string
  readonly port: number
  /** SHA-256 digests authenticating Web UI / API callers. Empty = unauthenticated dev mode. */
  readonly webTokenDigests: readonly TokenDigestEntry[]
  /** SHA-256 digests (API Keys / node tokens) authenticating node registrations. */
  readonly nodeTokenDigests: readonly TokenDigestEntry[]
  /** Explicit alias for API key digests configured via config/env. */
  readonly apiKeyDigests: readonly TokenDigestEntry[]
  /** Static forward-dial nodes managed by the Hub. */
  readonly staticNodes: readonly StaticForwardNodeConfig[]
  readonly maxWsMessageBytes: number
  readonly maxHttpBodyBytes: number
  readonly reconnectMinMs: number
  readonly reconnectMaxMs: number
  /** Optional path to built @dsh-hub/web-ui dist directory for serving the SPA. */
  readonly webDistDir?: string
  readonly coordinator?: CoordinatorConfig
  readonly nativeWeb?: NativeWebConfig
  readonly botSessionAccess: readonly BotSessionAccess[]
  readonly botDispatchLedgerFile?: string
  /** Optional JSON file path for persisting dynamically added/removed forward and trusted nodes. */
  readonly nodesFile?: string
  /** Optional YAML file path for user accounts & passwords (`users.yaml`). */
  readonly usersFile?: string
  /** Optional YAML file path for persistent node registration API keys (`api-keys.yaml`). */
  readonly apiKeysFile?: string
  readonly webhookConnectors: readonly MaisWebhookConnectorConfig[]
}

export interface RawHubConfigFile {
  host?: string
  port?: number
  webTokenDigests?: TokenDigestEntry[]
  webTokens?: Array<{ id: string; token: string }>
  nodeTokenDigests?: TokenDigestEntry[]
  nodeTokens?: Array<{ id: string; token: string; nodeId?: string; displayName?: string; tags?: readonly string[] }>
  apiKeyDigests?: TokenDigestEntry[]
  apiKeys?: Array<{ id: string; key: string; nodeId?: string; displayName?: string; tags?: readonly string[] }>
  staticNodes?: StaticForwardNodeConfig[]
  maxWsMessageBytes?: number
  maxHttpBodyBytes?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  webDistDir?: string
  coordinator?: CoordinatorConfig
  nativeWeb?: NativeWebConfig
  botSessionAccess?: BotSessionAccess[]
  botDispatchLedgerFile?: string
  nodesFile?: string
  usersFile?: string
  apiKeysFile?: string
  webhookConnectors?: MaisWebhookConnectorConfig[]
}

export function resolveHubConfig(raw: RawHubConfigFile = {}): HubServerConfig {
  const webDigests: TokenDigestEntry[] = [
    ...(raw.webTokenDigests ?? []),
    ...(raw.webTokens ?? []).map(t => ({ id: t.id, sha256: sha256Hex(t.token) })),
  ]
  const apiDigests: TokenDigestEntry[] = [
    ...(raw.nodeTokenDigests ?? []),
    ...(raw.nodeTokens ?? []).map(t => ({
      id: t.id,
      sha256: sha256Hex(t.token),
      nodeId: t.nodeId,
      displayName: t.displayName,
      tags: t.tags,
    })),
    ...(raw.apiKeyDigests ?? []),
    ...(raw.apiKeys ?? []).map(k => ({
      id: k.id,
      sha256: sha256Hex(k.key),
      nodeId: k.nodeId,
      displayName: k.displayName,
      tags: k.tags,
    })),
  ]
  return {
    host: raw.host ?? '127.0.0.1',
    port: raw.port ?? 4080,
    webTokenDigests: webDigests,
    nodeTokenDigests: apiDigests,
    apiKeyDigests: apiDigests,
    staticNodes: raw.staticNodes ?? [],
    maxWsMessageBytes: raw.maxWsMessageBytes ?? 32 * 1024 * 1024,
    maxHttpBodyBytes: raw.maxHttpBodyBytes ?? 32 * 1024 * 1024,
    reconnectMinMs: Math.max(200, raw.reconnectMinMs ?? 1000),
    reconnectMaxMs: Math.max(1000, raw.reconnectMaxMs ?? 30000),
    webDistDir: raw.webDistDir,
    coordinator: raw.coordinator,
    nativeWeb: raw.nativeWeb,
    botSessionAccess: raw.botSessionAccess ?? [],
    botDispatchLedgerFile: raw.botDispatchLedgerFile,
    nodesFile: raw.nodesFile,
    usersFile: raw.usersFile,
    apiKeysFile: raw.apiKeysFile,
    webhookConnectors: raw.webhookConnectors ?? [],
  }
}

export function loadHubConfigFromEnv(configPath?: string): HubServerConfig {
  const fileRaw: RawHubConfigFile = configPath
    ? JSON.parse(readFileSync(configPath, 'utf8')) as RawHubConfigFile
    : {}

  const envWebToken = process.env['DSH_HUB_WEB_TOKEN']
  const envNodeToken = process.env['DSH_HUB_NODE_TOKEN']
  const envApiKey = process.env['DSH_HUB_API_KEY']

  return resolveHubConfig({
    ...fileRaw,
    coordinator: fileRaw.coordinator ? { ...fileRaw.coordinator, stateFile: fileRaw.coordinator.stateFile ?? './data/mais-coordinator.sqlite' } : undefined,
    host: process.env['DSH_HUB_HOST'] ?? fileRaw.host,
    port: process.env['DSH_HUB_PORT'] ? Number(process.env['DSH_HUB_PORT']) : fileRaw.port,
    nodesFile: process.env['DSH_HUB_NODES_FILE'] ?? fileRaw.nodesFile ?? './data/nodes.json',
    usersFile: process.env['DSH_HUB_USERS_FILE'] ?? fileRaw.usersFile ?? './data/users.yaml',
    apiKeysFile: process.env['DSH_HUB_API_KEYS_FILE'] ?? fileRaw.apiKeysFile ?? './data/api-keys.yaml',
    webDistDir: process.env['DSH_HUB_WEB_DIST'] ?? fileRaw.webDistDir,
    webTokens: [
      ...(fileRaw.webTokens ?? []),
      ...(envWebToken ? [{ id: 'env-web', token: envWebToken }] : []),
    ],
    nodeTokens: [
      ...(fileRaw.nodeTokens ?? []),
      ...(envNodeToken ? [{ id: 'env-node', token: envNodeToken }] : []),
    ],
    apiKeys: [
      ...(fileRaw.apiKeys ?? []),
      ...(envApiKey ? [{ id: 'env-api-key', key: envApiKey }] : []),
    ],
  })
}
