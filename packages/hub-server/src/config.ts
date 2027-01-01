import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256Hex, type MaisBotModel, type TokenDigestEntry } from '@dsh-hub/protocol'

export interface BotSessionGrant {
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
  readonly label?: string
  readonly alias?: string
  readonly canRead?: boolean
  readonly canSend?: boolean
  readonly expiresAt?: string
  readonly subBot?: { readonly role: string; readonly instructions: string }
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
  readonly cwd?: string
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

export interface StaticForwardNodeConfig {
  readonly serverId: string
  readonly displayName?: string
  readonly url: string
  readonly token: string
  readonly tags?: readonly string[]
}

/** Tool-only accounts need no proxy settings. Web access requires complete proxy and account bindings. */
interface NativeWebConfig {
  readonly proxySecretEnv?: string
  readonly publicOrigin?: string
  readonly accounts: readonly {
    readonly username: string
    readonly userCreatedAt: string
    readonly toolsTokenEnv?: string
    readonly routeId?: string
    readonly mainSessionId?: string
    readonly currentSessionFile?: string
    readonly origin?: string
    readonly tokenEnv?: string
    readonly tokenFile?: string
    readonly sharedAdmins?: readonly { username: string; userCreatedAt: string }[]
  }[]
}

export interface MaisApnsConfig {
  readonly environment: 'sandbox' | 'production'
  readonly teamId: string
  readonly keyId: string
  readonly keyFile: string
  readonly stateFile: string
}

export interface GroupChatConfig {
  readonly file?: string
  readonly batchWaitMs?: number
  readonly collectWindowMs?: number
  readonly hostTurnTimeoutMs?: number
  readonly pollIntervalMs?: number
}

export interface MagpieConfig {
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly apiKeyEnv?: string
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
  readonly apns?: MaisApnsConfig
  readonly botSessionAccess: readonly BotSessionAccess[]
  readonly botDispatchLedgerFile?: string
  readonly groupChat?: GroupChatConfig
  /** Optional JSON file path for persisting dynamically added/removed forward and trusted nodes. */
  readonly nodesFile?: string
  /** Optional JSON file path for the durable per-node prompt outbox. */
  readonly nodePromptOutboxFile?: string
  /** Optional YAML file path for user accounts & passwords (`users.yaml`). */
  readonly usersFile?: string
  /** Optional JSON file path for persistent login sessions. Defaults beside usersFile. */
  readonly authSessionsFile?: string
  /** Optional YAML file path for persistent node registration API keys (`api-keys.yaml`). */
  readonly apiKeysFile?: string
  readonly apiKeyCopyKeyFile?: string
  /** Optional YAML file for external group-chat API keys (`msk_...`). Defaults beside usersFile. */
  readonly externalApiKeysFile?: string
  readonly webhookConnectors: readonly MaisWebhookConnectorConfig[]
  readonly magpie?: MagpieConfig
  readonly speechSettingsFile?: string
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
  apns?: MaisApnsConfig
  botSessionAccess?: BotSessionAccess[]
  botDispatchLedgerFile?: string
  groupChat?: GroupChatConfig
  nodesFile?: string
  nodePromptOutboxFile?: string
  usersFile?: string
  authSessionsFile?: string
  apiKeysFile?: string
  apiKeyCopyKeyFile?: string
  externalApiKeysFile?: string
  webhookConnectors?: MaisWebhookConnectorConfig[]
  magpie?: MagpieConfig
  speechSettingsFile?: string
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
  const usersFile = raw.usersFile?.trim() || undefined
  const authSessionsFile = raw.authSessionsFile?.trim()
    || (usersFile ? join(dirname(usersFile), 'auth-sessions.json') : undefined)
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
    apns: raw.apns,
    botSessionAccess: raw.botSessionAccess ?? [],
    botDispatchLedgerFile: raw.botDispatchLedgerFile,
    groupChat: raw.groupChat && (raw.groupChat.file || raw.groupChat.batchWaitMs !== undefined
      || raw.groupChat.collectWindowMs !== undefined || raw.groupChat.hostTurnTimeoutMs !== undefined
      || raw.groupChat.pollIntervalMs !== undefined)
      ? {
          ...(raw.groupChat.file?.trim() ? { file: raw.groupChat.file.trim() } : {}),
          ...(raw.groupChat.batchWaitMs !== undefined ? { batchWaitMs: raw.groupChat.batchWaitMs } : {}),
          ...(raw.groupChat.collectWindowMs !== undefined ? { collectWindowMs: raw.groupChat.collectWindowMs } : {}),
          ...(raw.groupChat.hostTurnTimeoutMs !== undefined ? { hostTurnTimeoutMs: raw.groupChat.hostTurnTimeoutMs } : {}),
          ...(raw.groupChat.pollIntervalMs !== undefined ? { pollIntervalMs: raw.groupChat.pollIntervalMs } : {}),
        }
      : undefined,
    nodesFile: raw.nodesFile,
    nodePromptOutboxFile: raw.nodePromptOutboxFile,
    usersFile,
    authSessionsFile,
    apiKeysFile: raw.apiKeysFile,
    apiKeyCopyKeyFile: raw.apiKeyCopyKeyFile?.trim() || undefined,
    externalApiKeysFile: raw.externalApiKeysFile?.trim() || undefined,
    webhookConnectors: raw.webhookConnectors ?? [],
    ...(raw.magpie
      ? {
          magpie: {
            ...(raw.magpie.baseUrl?.trim() ? { baseUrl: raw.magpie.baseUrl.trim().replace(/\/+$/, '') } : {}),
            ...(raw.magpie.apiKey?.trim() ? { apiKey: raw.magpie.apiKey.trim() } : {}),
            ...(raw.magpie.apiKeyEnv?.trim() ? { apiKeyEnv: raw.magpie.apiKeyEnv.trim() } : {}),
          },
        }
      : {}),
    speechSettingsFile: raw.speechSettingsFile?.trim()
      || (usersFile ? join(dirname(usersFile), 'speech-settings.json') : undefined),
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
    nodePromptOutboxFile: process.env['DSH_HUB_PROMPT_OUTBOX_FILE'] ?? fileRaw.nodePromptOutboxFile,
    usersFile: process.env['DSH_HUB_USERS_FILE'] ?? fileRaw.usersFile ?? './data/users.yaml',
    authSessionsFile: process.env['DSH_HUB_AUTH_SESSIONS_FILE'] ?? fileRaw.authSessionsFile,
    apiKeysFile: process.env['DSH_HUB_API_KEYS_FILE'] ?? fileRaw.apiKeysFile ?? './data/api-keys.yaml',
    externalApiKeysFile: process.env['DSH_HUB_EXTERNAL_API_KEYS_FILE'] ?? fileRaw.externalApiKeysFile,
    speechSettingsFile: process.env['DSH_HUB_SPEECH_SETTINGS_FILE'] ?? fileRaw.speechSettingsFile,
    magpie: {
      ...fileRaw.magpie,
      ...(process.env['MAIS_MAGPIE_BASE_URL'] ? { baseUrl: process.env['MAIS_MAGPIE_BASE_URL'] } : {}),
      ...(process.env['MAIS_MAGPIE_API_KEY'] ? { apiKey: process.env['MAIS_MAGPIE_API_KEY'] } : {}),
    },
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
