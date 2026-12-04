import { readFileSync } from 'node:fs'
import { sha256Hex, type TokenDigestEntry } from '@dsh-hub/protocol'

export interface MuseNodeConfig {
  /** Node id for forward mode (in reverse mode the Hub assigns the id at registration). */
  nodeId?: string
  /** Display name shown in the Mais Web UI (default: 竹子 · Muse). */
  displayName?: string
  /** Forward mode bind host (default 127.0.0.1). */
  listenHost?: string
  /** Forward mode bind port (default 9481; 0 disables the forward listener). */
  listenPort?: number
  /** Forward mode WebSocket path (default /acp). */
  listenPath?: string
  /** Plaintext Hub tokens for forward mode (hashed in memory at boot; prefer tokenDigests). */
  tokens?: Array<{ id: string; token: string }>
  /** Pre-hashed SHA-256 bearer token entries for forward mode. */
  tokenDigests?: TokenDigestEntry[]
  /** Mais Hub base URL for reverse registration (e.g. https://hub.example.com). */
  hubUrl?: string
  /** API Key issued by Mais when adding the node (reverse mode). */
  apiKey?: string
  /** A2A service base URL (default http://127.0.0.1:9877/). */
  a2aUrl?: string
  /** A2A Bearer token; wins over a2aConfigPath. */
  a2aToken?: string
  /** Path to the A2A server config.json whose `token` field is used when a2aToken is unset. */
  a2aConfigPath?: string
  /** A2A task poll interval while a prompt is in flight (default 2000). */
  pollIntervalMs?: number
  /** Max wait per prompt (default 30 min). */
  promptTimeoutMs?: number
  /** Reverse tunnel reconnect backoff bounds (defaults 1000 / 30000). */
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** Max WebSocket JSON-RPC message size (default 32 MiB). */
  maxWsMessageBytes?: number
}

export interface ResolvedMuseNodeConfig {
  nodeId: string
  displayName: string
  readonly listenHost: string
  readonly listenPort: number
  readonly listenPath: string
  readonly tokenDigests: readonly TokenDigestEntry[]
  readonly hubUrl?: string
  readonly apiKey?: string
  readonly a2aUrl: string
  readonly a2aToken?: string
  readonly pollIntervalMs: number
  readonly promptTimeoutMs: number
  readonly reconnectMinMs: number
  readonly reconnectMaxMs: number
  readonly maxWsMessageBytes: number
}

/** Read the `token` field from an A2A server config.json; undefined when unreadable. */
export function loadA2aTokenFromConfigFile(path: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { token?: unknown }
    return typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : undefined
  } catch {
    return undefined
  }
}

export function resolveMuseNodeConfig(raw: MuseNodeConfig): ResolvedMuseNodeConfig {
  const digests: TokenDigestEntry[] = [
    ...(raw.tokenDigests ?? []),
    ...(raw.tokens ?? []).map(entry => ({ id: entry.id, sha256: sha256Hex(entry.token) })),
  ]
  const listenPath = (raw.listenPath ?? '/acp').startsWith('/')
    ? (raw.listenPath ?? '/acp')
    : `/${raw.listenPath}`
  const a2aToken = raw.a2aToken?.trim()
    || (raw.a2aConfigPath ? loadA2aTokenFromConfigFile(raw.a2aConfigPath) : undefined)

  return {
    nodeId: raw.nodeId?.trim() || 'muse-main',
    displayName: raw.displayName?.trim() || '竹子 · Muse',
    listenHost: raw.listenHost?.trim() || '127.0.0.1',
    listenPort: raw.listenPort ?? 9481,
    listenPath,
    tokenDigests: digests,
    hubUrl: raw.hubUrl?.trim() || undefined,
    apiKey: raw.apiKey?.trim() || undefined,
    a2aUrl: raw.a2aUrl?.trim() || 'http://127.0.0.1:9877/',
    a2aToken,
    pollIntervalMs: Math.max(100, raw.pollIntervalMs ?? 2000),
    promptTimeoutMs: Math.max(1000, raw.promptTimeoutMs ?? 30 * 60 * 1000),
    reconnectMinMs: Math.max(200, raw.reconnectMinMs ?? 1000),
    reconnectMaxMs: Math.max(1000, raw.reconnectMaxMs ?? 30000),
    maxWsMessageBytes: raw.maxWsMessageBytes ?? 32 * 1024 * 1024,
  }
}

function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const num = Number(value)
  return Number.isFinite(num) ? num : undefined
}

function parseJsonArray<T>(value: string | undefined, envName: string): T[] | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const parsed = JSON.parse(value) as unknown
  if (!Array.isArray(parsed)) {
    throw new Error(`${envName} must be a JSON array`)
  }
  return parsed as T[]
}

/** Build the raw config from environment variables (used by the CLI). */
export function museNodeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MuseNodeConfig {
  return {
    nodeId: env['MUSE_NODE_ID'],
    displayName: env['MUSE_NODE_NAME'],
    listenHost: env['MUSE_ACP_HOST'],
    listenPort: parseNumber(env['MUSE_ACP_PORT']),
    listenPath: env['MUSE_ACP_PATH'],
    tokens: parseJsonArray<{ id: string; token: string }>(env['MUSE_ACP_TOKENS'], 'MUSE_ACP_TOKENS'),
    tokenDigests: parseJsonArray<TokenDigestEntry>(env['MUSE_ACP_TOKEN_DIGESTS'], 'MUSE_ACP_TOKEN_DIGESTS'),
    hubUrl: env['MUSE_HUB_URL'],
    apiKey: env['MUSE_HUB_API_KEY'],
    a2aUrl: env['MUSE_A2A_URL'],
    a2aToken: env['MUSE_A2A_TOKEN'],
    a2aConfigPath: env['MUSE_A2A_CONFIG'],
    pollIntervalMs: parseNumber(env['MUSE_A2A_POLL_MS']),
    promptTimeoutMs: parseNumber(env['MUSE_PROMPT_TIMEOUT_MS']),
    reconnectMinMs: parseNumber(env['MUSE_RECONNECT_MIN_MS']),
    reconnectMaxMs: parseNumber(env['MUSE_RECONNECT_MAX_MS']),
    maxWsMessageBytes: parseNumber(env['MUSE_MAX_WS_BYTES']),
  }
}
