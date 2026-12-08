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
  /** Wake control endpoint bind host (default 127.0.0.1; localhost only). */
  wakeHost?: string
  /** Wake control endpoint bind port (default 9482; 0 disables it — prompts then have no executor). */
  wakePort?: number
  /** How long a fetched prompt stays invisible before it is offered again (default 10 min). */
  wakeVisibilityMs?: number
  /** Persist pending prompts + transcripts to this JSON file so they survive process restarts. */
  wakeStateFile?: string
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
  readonly wakeHost: string
  readonly wakePort: number
  readonly wakeVisibilityMs: number
  readonly wakeStateFile?: string
  readonly promptTimeoutMs: number
  readonly reconnectMinMs: number
  readonly reconnectMaxMs: number
  readonly maxWsMessageBytes: number
}

export function resolveMuseNodeConfig(raw: MuseNodeConfig): ResolvedMuseNodeConfig {
  const digests: TokenDigestEntry[] = [
    ...(raw.tokenDigests ?? []),
    ...(raw.tokens ?? []).map(entry => ({ id: entry.id, sha256: sha256Hex(entry.token) })),
  ]
  const listenPath = (raw.listenPath ?? '/acp').startsWith('/')
    ? (raw.listenPath ?? '/acp')
    : `/${raw.listenPath}`

  return {
    nodeId: raw.nodeId?.trim() || 'muse-main',
    displayName: raw.displayName?.trim() || '竹子 · Muse',
    listenHost: raw.listenHost?.trim() || '127.0.0.1',
    listenPort: raw.listenPort ?? 9481,
    listenPath,
    tokenDigests: digests,
    hubUrl: raw.hubUrl?.trim() || undefined,
    apiKey: raw.apiKey?.trim() || undefined,
    wakeHost: raw.wakeHost?.trim() || '127.0.0.1',
    wakePort: raw.wakePort ?? 9482,
    wakeVisibilityMs: Math.max(1000, raw.wakeVisibilityMs ?? 10 * 60 * 1000),
    wakeStateFile: raw.wakeStateFile?.trim() || undefined,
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
    wakeHost: env['MUSE_WAKE_HOST'],
    wakePort: parseNumber(env['MUSE_WAKE_PORT']),
    wakeVisibilityMs: parseNumber(env['MUSE_WAKE_VISIBILITY_MS']),
    wakeStateFile: env['MUSE_WAKE_STATE_FILE'],
    promptTimeoutMs: parseNumber(env['MUSE_PROMPT_TIMEOUT_MS']),
    reconnectMinMs: parseNumber(env['MUSE_RECONNECT_MIN_MS']),
    reconnectMaxMs: parseNumber(env['MUSE_RECONNECT_MAX_MS']),
    maxWsMessageBytes: parseNumber(env['MUSE_MAX_WS_BYTES']),
  }
}
