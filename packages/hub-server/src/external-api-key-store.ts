import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { sha256Hex, timingSafeEqualHex } from '@dsh-hub/protocol'
import YAML from 'yaml'

export const EXTERNAL_API_KEY_PREFIX = 'msk_'

export interface ExternalApiKeyRecord {
  readonly id: string
  readonly name: string
  readonly username: string
  readonly creatorOwner: string
  readonly prefix: string
  readonly sha256: string
  readonly createdAt: string
  lastUsedAt?: string
}

export interface ExternalApiKeyPublicInfo {
  readonly id: string
  readonly name: string
  readonly prefix: string
  readonly createdAt: string
  readonly lastUsedAt?: string
}

interface RawExternalApiKeyRow {
  id?: unknown
  name?: unknown
  username?: unknown
  creatorOwner?: unknown
  prefix?: unknown
  sha256?: unknown
  createdAt?: unknown
  lastUsedAt?: unknown
}

function toPublicInfo(record: ExternalApiKeyRecord): ExternalApiKeyPublicInfo {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    createdAt: record.createdAt,
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
  }
}

export function extractExternalApiKey(headers: Record<string, unknown>): string | undefined {
  const direct = headers['x-api-key']
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const auth = headers['authorization']
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(auth)
    if (match?.[1]?.startsWith(EXTERNAL_API_KEY_PREFIX)) return match[1]
  }
  return undefined
}

export function hasExternalApiKeyCredential(headers: Record<string, unknown>): boolean {
  if ('x-api-key' in headers && headers['x-api-key'] !== undefined) return true
  const auth = headers['authorization']
  return typeof auth === 'string' && /^Bearer\s+msk_/i.test(auth)
}

/**
 * YAML-backed external API keys (`msk_...`) for calling the Mais Bot group chat
 * open API. Only SHA-256 digests are stored; the plaintext key is returned once
 * at creation. Keys bind to a Hub account (`username`) and `creatorOwner`, and
 * are accepted ONLY by group chat routes (never node/admin/session-auth routes).
 */
export class ExternalApiKeyStore {
  readonly filePath: string | undefined
  private keys = new Map<string, ExternalApiKeyRecord>()
  private loadedSignature: string | undefined
  private readonly lastUsedPersistMs = new Map<string, number>()

  constructor(filePath?: string) {
    this.filePath = filePath?.trim() || undefined
  }

  get enabled(): boolean {
    return this.filePath !== undefined
  }

  private currentSignature(): string {
    if (!this.filePath || !existsSync(this.filePath)) return 'missing'
    const st = statSync(this.filePath)
    return `${st.ino}:${st.mtimeMs}:${st.size}`
  }

  private ensureLoaded(): void {
    if (!this.filePath) return
    const sig = this.currentSignature()
    if (this.loadedSignature === sig) return
    this.loadedSignature = sig
    this.keys.clear()
    if (sig === 'missing') return

    const parsed = (YAML.parse(readFileSync(this.filePath, 'utf8')) ?? {}) as { externalApiKeys?: unknown }
    if (parsed.externalApiKeys !== undefined && !Array.isArray(parsed.externalApiKeys)) {
      throw new Error(`Invalid external API keys YAML file at ${this.filePath}: "externalApiKeys" must be a list`)
    }
    for (const row of (parsed.externalApiKeys ?? []) as RawExternalApiKeyRow[]) {
      if (!row || typeof row.id !== 'string' || !row.id.trim()) continue
      if (typeof row.sha256 !== 'string' || typeof row.username !== 'string' || typeof row.creatorOwner !== 'string') continue
      const id = row.id.trim()
      this.keys.set(id, {
        id,
        name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : id,
        username: row.username,
        creatorOwner: row.creatorOwner,
        prefix: typeof row.prefix === 'string' ? row.prefix : `${id}...`,
        sha256: row.sha256.trim().toLowerCase(),
        createdAt: typeof row.createdAt === 'string' ? row.createdAt : new Date().toISOString(),
        ...(typeof row.lastUsedAt === 'string' ? { lastUsedAt: row.lastUsedAt } : {}),
      })
    }
  }

  private save(): void {
    if (!this.filePath) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const doc = {
      externalApiKeys: [...this.keys.values()].map(k => ({
        id: k.id,
        name: k.name,
        username: k.username,
        creatorOwner: k.creatorOwner,
        prefix: k.prefix,
        sha256: k.sha256,
        createdAt: k.createdAt,
        ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}),
      })),
    }
    const content = `# Mais external group-chat API keys (SHA-256 digests only; plaintext returned once at creation)\n${YAML.stringify(doc)}`
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, this.filePath)
    this.loadedSignature = this.currentSignature()
  }

  create(params: { name: string; username: string; creatorOwner: string }): { apiKey: string; info: ExternalApiKeyPublicInfo } {
    this.ensureLoaded()
    const name = params.name.trim()
    if (!name) throw new Error('API key name is required')
    const id = `eak_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const apiKey = `${EXTERNAL_API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`
    const record: ExternalApiKeyRecord = {
      id,
      name,
      username: params.username,
      creatorOwner: params.creatorOwner,
      prefix: `${apiKey.slice(0, 12)}...`,
      sha256: sha256Hex(apiKey),
      createdAt: new Date().toISOString(),
    }
    this.keys.set(id, record)
    try {
      this.save()
    } catch (error) {
      this.keys.delete(id)
      throw error
    }
    return { apiKey, info: toPublicInfo(record) }
  }

  listForCreator(creatorOwner: string): ExternalApiKeyPublicInfo[] {
    this.ensureLoaded()
    return [...this.keys.values()]
      .filter(k => k.creatorOwner === creatorOwner)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toPublicInfo)
  }

  deleteForCreator(id: string, creatorOwner: string): boolean {
    this.ensureLoaded()
    const existing = this.keys.get(id)
    if (!existing || existing.creatorOwner !== creatorOwner) return false
    this.keys.delete(id)
    try {
      this.save()
    } catch (error) {
      this.keys.set(id, existing)
      throw error
    }
    return true
  }

  verify(rawKey: string | undefined): ExternalApiKeyRecord | undefined {
    const trimmed = rawKey?.trim()
    if (!trimmed || !this.enabled) return undefined
    this.ensureLoaded()
    const digest = sha256Hex(trimmed)
    let matched: ExternalApiKeyRecord | undefined
    for (const record of this.keys.values()) {
      if (timingSafeEqualHex(digest, record.sha256)) matched = record
    }
    if (!matched) return undefined
    const now = Date.now()
    const lastPersist = this.lastUsedPersistMs.get(matched.id) ?? 0
    if (now - lastPersist >= 60_000) {
      const previous = matched.lastUsedAt
      matched.lastUsedAt = new Date(now).toISOString()
      try {
        this.save()
        this.lastUsedPersistMs.set(matched.id, now)
      } catch {
        if (previous) matched.lastUsedAt = previous
        else delete matched.lastUsedAt
      }
    }
    return { ...matched }
  }
}
