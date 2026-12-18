import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Implementation } from '@agentclientprotocol/sdk'
import type { StaticForwardNodeConfig } from './config.js'

export interface PersistedTrustedNodeRecord {
  readonly serverId: string
  readonly displayName: string
  readonly trustId: string
  readonly apiKeyId: string
  readonly tokenSha256: string
  readonly trustedAt: number
  lastSeenAt?: number
  remoteAddress?: string
  readonly tags?: readonly string[]
}

export interface NodeAppearanceRecord {
  readonly botShape?: string
  readonly botColor?: string
}

export interface PersistedNodeAgentRecord {
  readonly agentInfo?: Implementation
  readonly promptOutbox?: boolean
}

export interface PersistedNodesDocument {
  readonly version: 1
  readonly nodes: readonly StaticForwardNodeConfig[]
  readonly removedStaticIds?: readonly string[]
  readonly trustedNodes?: readonly PersistedTrustedNodeRecord[]
  readonly nodeAgents?: Readonly<Record<string, PersistedNodeAgentRecord>>
  readonly displayNameOverrides?: Readonly<Record<string, string>>
  readonly nodeAppearances?: Readonly<Record<string, NodeAppearanceRecord>>
  readonly subBotServerIds?: readonly string[]
}

/**
 * Atomic JSON file store for dynamically registered forward nodes and
 * trusted reverse-tunnel node bindings (`nodes.json`).
 * Protects node tokens and trust digests on disk with 0o600 permissions and atomic rename writes.
 */
export class NodeStore {
  readonly filePath: string | undefined

  constructor(filePath?: string) {
    this.filePath = filePath?.trim() || undefined
  }

  load(): PersistedNodesDocument {
    if (!this.filePath || !existsSync(this.filePath)) {
      return { version: 1, nodes: [], removedStaticIds: [] }
    }
    const raw = readFileSync(this.filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedNodesDocument>
    if (!parsed || !Array.isArray(parsed.nodes)) {
      throw new Error(`Invalid nodes persistence file at ${this.filePath}`)
    }
    return {
      version: 1,
      nodes: parsed.nodes,
      removedStaticIds: Array.isArray(parsed.removedStaticIds) ? parsed.removedStaticIds : [],
      ...(Array.isArray(parsed.trustedNodes) ? { trustedNodes: parsed.trustedNodes } : {}),
      ...(parsed.nodeAgents && typeof parsed.nodeAgents === 'object' ? { nodeAgents: parsed.nodeAgents } : {}),
      ...(Array.isArray(parsed.subBotServerIds) ? { subBotServerIds: parsed.subBotServerIds } : {}),
      ...(parsed.displayNameOverrides && typeof parsed.displayNameOverrides === 'object'
        ? { displayNameOverrides: parsed.displayNameOverrides }
        : {}),
      ...(parsed.nodeAppearances && typeof parsed.nodeAppearances === 'object'
        ? { nodeAppearances: parsed.nodeAppearances }
        : {}),
    }
  }

  save(doc: PersistedNodesDocument): void {
    if (!this.filePath) return
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })
    const tmpPath = `${this.filePath}.${process.pid}.tmp`
    writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })
    renameSync(tmpPath, this.filePath)
  }
}
