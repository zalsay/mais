import { readFileSync } from 'node:fs'
import { sha256Hex, type TokenDigestEntry } from '@dsh-hub/protocol'

export interface CoordinatorConfig {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly passEnv?: readonly string[]
  readonly workers: readonly { serverId: string; cwd: string }[]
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
  /** Optional JSON file path for persisting dynamically added/removed forward and trusted nodes. */
  readonly nodesFile?: string
  /** Optional YAML file path for user accounts & passwords (`users.yaml`). */
  readonly usersFile?: string
  /** Optional YAML file path for persistent node registration API keys (`api-keys.yaml`). */
  readonly apiKeysFile?: string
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
  nodesFile?: string
  usersFile?: string
  apiKeysFile?: string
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
    nodesFile: raw.nodesFile,
    usersFile: raw.usersFile,
    apiKeysFile: raw.apiKeysFile,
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
