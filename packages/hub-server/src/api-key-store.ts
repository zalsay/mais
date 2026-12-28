import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  sha256Hex,
  timingSafeEqualHex,
  verifyTokenAgainstDigests,
  type ApiKeyInfo,
  type TokenDigestEntry,
} from '@dsh-hub/protocol'
import YAML from 'yaml'

export interface StoredApiKeyRecord {
  readonly id: string
  readonly name: string
  readonly nodeId: string
  readonly displayName: string
  readonly tags?: readonly string[]
  readonly prefix: string
  readonly sha256: string
  readonly encryptedKey?: string
  readonly createdAt: string
  lastUsedAt?: string
  readonly createdBy?: string
}

export interface VerifiedApiKeyPrincipal {
  readonly id: string
  readonly name: string
  readonly nodeId: string
  readonly displayName: string
  readonly tags?: readonly string[]
}

interface RawYamlApiKeyRow {
  id?: unknown
  name?: unknown
  nodeId?: unknown
  displayName?: unknown
  tags?: unknown
  prefix?: unknown
  sha256?: unknown
  key?: unknown
  encryptedKey?: unknown
  createdAt?: unknown
  lastUsedAt?: unknown
  createdBy?: unknown
}

interface RawYamlApiKeysDoc {
  apiKeys?: unknown
}

function toPublicApiKey(record: StoredApiKeyRecord, copyEnabled: boolean): ApiKeyInfo {
  return {
    id: record.id,
    name: record.name,
    nodeId: record.nodeId,
    displayName: record.displayName,
    ...(record.tags?.length ? { tags: [...record.tags] } : {}),
    prefix: record.prefix,
    ...(copyEnabled && record.encryptedKey ? { canCopy: true } : {}),
    createdAt: record.createdAt,
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
    ...(record.createdBy ? { createdBy: record.createdBy } : {}),
  }
}

export function generateApiKeySecret(): string {
  return `dshk_${randomBytes(24).toString('base64url')}`
}

export function formatApiKeyPrefix(rawKey: string): string {
  const head = rawKey.slice(0, Math.min(12, rawKey.length))
  return `${head}...`
}

/**
 * YAML-backed API Key store (`api-keys.yaml`) for authenticating dsh plugin
 * node registrations. Each issued key binds a server-assigned `nodeId` so
 * plugins cannot self-assert or spoof node identities.
 */
export class ApiKeyStore {
  readonly filePath: string | undefined
  private keys = new Map<string, StoredApiKeyRecord>()
  private loadedSignature: string | undefined
  private readonly copyKey?: Buffer

  constructor(filePath?: string, copyKeyFile?: string) {
    this.filePath = filePath?.trim() || undefined
    if (copyKeyFile) {
      const hex = readFileSync(copyKeyFile, 'utf8').trim()
      if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('Invalid API key copy encryption key file')
      this.copyKey = Buffer.from(hex, 'hex')
    }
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

    const rawText = readFileSync(this.filePath, 'utf8')
    const parsed = (YAML.parse(rawText) ?? {}) as RawYamlApiKeysDoc
    if (parsed.apiKeys !== undefined && !Array.isArray(parsed.apiKeys)) {
      throw new Error(`Invalid API keys YAML file at ${this.filePath}: "apiKeys" must be a list`)
    }

    let upgraded = false
    const now = new Date().toISOString()
    for (const row of (parsed.apiKeys ?? []) as RawYamlApiKeyRow[]) {
      if (!row || typeof row.id !== 'string' || !row.id.trim()) continue
      const id = row.id.trim()
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : id
      let nodeId = typeof row.nodeId === 'string' ? row.nodeId.trim() : ''
      if (!nodeId) {
        nodeId = `node_${id.replace(/^key_/, '')}`
        upgraded = true
      }
      const displayName = typeof row.displayName === 'string' && row.displayName.trim()
        ? row.displayName.trim()
        : name
      const tags = Array.isArray(row.tags)
        ? row.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map(t => t.trim())
        : undefined
      let sha256 = typeof row.sha256 === 'string' ? row.sha256.trim().toLowerCase() : ''
      let prefix = typeof row.prefix === 'string' ? row.prefix.trim() : ''
      if (!sha256 && typeof row.key === 'string' && row.key.trim()) {
        const rawKey = row.key.trim()
        sha256 = sha256Hex(rawKey)
        if (!prefix) prefix = formatApiKeyPrefix(rawKey)
        upgraded = true
      }
      if (!sha256) continue
      if (!prefix) prefix = `${id.slice(0, 8)}...`

      this.keys.set(id, {
        id,
        name,
        nodeId,
        displayName,
        ...(tags?.length ? { tags } : {}),
        prefix,
        sha256,
        encryptedKey: typeof row.encryptedKey === 'string' ? row.encryptedKey : undefined,
        createdAt: typeof row.createdAt === 'string' ? row.createdAt : now,
        lastUsedAt: typeof row.lastUsedAt === 'string' ? row.lastUsedAt : undefined,
        createdBy: typeof row.createdBy === 'string' ? row.createdBy : undefined,
      })
    }

    if (upgraded) {
      this.save()
    }
  }

  private save(): void {
    if (!this.filePath) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const doc = {
      apiKeys: [...this.keys.values()].map(k => ({
        id: k.id,
        name: k.name,
        nodeId: k.nodeId,
        displayName: k.displayName,
        ...(k.tags?.length ? { tags: [...k.tags] } : {}),
        prefix: k.prefix,
        sha256: k.sha256,
        ...(k.encryptedKey ? { encryptedKey: k.encryptedKey } : {}),
        createdAt: k.createdAt,
        ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}),
        ...(k.createdBy ? { createdBy: k.createdBy } : {}),
      })),
    }
    const content = `# Mais node registration API keys (SHA-256 digests and optional encrypted copies)\n${YAML.stringify(doc)}`
    const tmpPath = `${this.filePath}.${process.pid}.tmp`
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, this.filePath)
    this.loadedSignature = this.currentSignature()
  }

  hasKeys(): boolean {
    this.ensureLoaded()
    return this.keys.size > 0
  }

  listKeys(): ApiKeyInfo[] {
    this.ensureLoaded()
    return [...this.keys.values()].map(key => toPublicApiKey(key, this.copyKey !== undefined))
  }

  getKeyForCopy(id: string): string | undefined {
    this.ensureLoaded()
    const record = this.keys.get(id)
    if (!this.copyKey || !record?.encryptedKey) return undefined

    const [nonce, tag, ciphertext] = record.encryptedKey.split('.')
    if (!nonce || !tag || !ciphertext) throw new Error('Invalid encrypted API key')
    const decipher = createDecipheriv('aes-256-gcm', this.copyKey, Buffer.from(nonce, 'base64url'), { authTagLength: 16 })
    decipher.setAAD(Buffer.from(JSON.stringify([record.id, record.sha256])))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8')
  }

  private keyMaterial(id: string, rawKey: string): Pick<StoredApiKeyRecord, 'prefix' | 'sha256' | 'encryptedKey'> {
    const prefix = formatApiKeyPrefix(rawKey)
    const sha256 = sha256Hex(rawKey)
    if (!this.copyKey) return { prefix, sha256 }
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.copyKey, nonce, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(JSON.stringify([id, sha256])))
    const ciphertext = Buffer.concat([cipher.update(rawKey, 'utf8'), cipher.final()])
    const encryptedKey = [nonce, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join('.')
    return { prefix, sha256, encryptedKey }
  }

  createKey(params: {
    name: string
    displayName?: string
    nodeId?: string
    tags?: readonly string[]
    createdBy?: string
    id?: string
    rawKey?: string
  }): { readonly apiKey: string; readonly info: ApiKeyInfo } {
    this.ensureLoaded()
    const name = params.name.trim()
    if (!name) {
      throw new Error('API key name is required')
    }
    const id = params.id?.trim() || `key_${randomUUID().slice(0, 8)}`
    if (this.keys.has(id)) {
      throw new Error(`API key id "${id}" already exists`)
    }
    const nodeId = params.nodeId?.trim() || `node_${randomUUID().slice(0, 8)}`
    for (const existing of this.keys.values()) {
      if (existing.nodeId === nodeId) {
        throw new Error(`Node ID "${nodeId}" is already bound to API key "${existing.id}"`)
      }
    }
    const displayName = params.displayName?.trim() || name
    const tags = params.tags?.map(t => t.trim()).filter(Boolean)
    const rawKey = params.rawKey?.trim() || generateApiKeySecret()
    if (rawKey.length < 8) {
      throw new Error('API key must be at least 8 characters')
    }
    const record: StoredApiKeyRecord = {
      id,
      name,
      nodeId,
      displayName,
      ...(tags?.length ? { tags } : {}),
      ...this.keyMaterial(id, rawKey),
      createdAt: new Date().toISOString(),
      createdBy: params.createdBy?.trim() || undefined,
    }
    this.keys.set(id, record)
    try {
      this.save()
    } catch (error) {
      this.keys.delete(id)
      throw error
    }
    return {
      apiKey: rawKey,
      info: toPublicApiKey(record, this.copyKey !== undefined),
    }
  }

  rotateKey(id: string, expectedPrefix: string):
    | { status: 'not_found' | 'conflict' }
    | { status: 'rotated'; apiKey: string; info: ApiKeyInfo } {
    this.ensureLoaded()
    const current = this.keys.get(id)
    if (!current) return { status: 'not_found' }
    if (current.prefix !== expectedPrefix) return { status: 'conflict' }
    let apiKey = generateApiKeySecret()
    while (formatApiKeyPrefix(apiKey) === current.prefix) apiKey = generateApiKeySecret()
    const record = { ...current, ...this.keyMaterial(id, apiKey), lastUsedAt: undefined }
    this.keys.set(id, record)
    try {
      this.save()
    } catch (error) {
      this.keys.set(id, current)
      throw error
    }
    return { status: 'rotated', apiKey, info: toPublicApiKey(record, this.copyKey !== undefined) }
  }

  deleteKey(id: string): boolean {
    this.ensureLoaded()
    const deleted = this.keys.delete(id)
    if (deleted) {
      this.save()
    }
    return deleted
  }

  renameByNodeId(nodeId: string, displayName: string): boolean {
    const trimmed = displayName.trim()
    if (!trimmed) return false
    this.ensureLoaded()
    let updated = false
    for (const [id, record] of this.keys.entries()) {
      if (record.nodeId === nodeId && record.displayName !== trimmed) {
        this.keys.set(id, { ...record, displayName: trimmed })
        updated = true
      }
    }
    if (updated) {
      this.save()
    }
    return updated
  }

  /**
   * Verify a raw API key against persisted keys and any config-defined digests.
   * Returns the server-bound node identity (`nodeId`, `displayName`, `tags`).
   */
  verifyKey(
    rawKey: string | undefined,
    configDigests: readonly TokenDigestEntry[] = [],
  ): VerifiedApiKeyPrincipal | undefined {
    const trimmed = rawKey?.trim()
    if (!trimmed) return undefined

    this.ensureLoaded()
    const digest = sha256Hex(trimmed)
    let matchedRecord: StoredApiKeyRecord | undefined
    for (const record of this.keys.values()) {
      if (timingSafeEqualHex(digest, record.sha256)) {
        matchedRecord = record
      }
    }
    if (matchedRecord) {
      matchedRecord.lastUsedAt = new Date().toISOString()
      this.save()
      return {
        id: matchedRecord.id,
        name: matchedRecord.name,
        nodeId: matchedRecord.nodeId,
        displayName: matchedRecord.displayName,
        tags: matchedRecord.tags,
      }
    }

    const staticMatch = verifyTokenAgainstDigests(trimmed, configDigests)
    if (staticMatch) {
      return {
        id: staticMatch.id,
        name: staticMatch.id,
        nodeId: staticMatch.nodeId || `node_${staticMatch.id}`,
        displayName: staticMatch.displayName || staticMatch.nodeId || staticMatch.id,
        tags: staticMatch.tags,
      }
    }
    return undefined
  }
}
