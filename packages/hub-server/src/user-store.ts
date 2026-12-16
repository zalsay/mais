import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { sha256Hex } from '@dsh-hub/protocol'
import YAML from 'yaml'

export type UserRole = 'admin' | 'user'

export interface StoredUserRecord {
  readonly username: string
  readonly displayName?: string
  readonly role: UserRole
  readonly passwordHash: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PublicUserView {
  readonly username: string
  readonly displayName: string
  readonly role: UserRole
  readonly createdAt: string
  readonly updatedAt: string
}

interface RawYamlUserRow {
  username?: unknown
  displayName?: unknown
  role?: unknown
  passwordHash?: unknown
  password?: unknown
  createdAt?: unknown
  updatedAt?: unknown
}

interface RawYamlUsersDoc {
  users?: unknown
}

export function hashPassword(password: string): string {
  if (password.length < 4) {
    throw new Error('Password must be at least 4 characters')
  }
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(password, salt, 64).toString('hex')
  return `scrypt$${salt}$${derived}`
}

export function verifyPassword(password: string, encodedHash: string): boolean {
  const parts = encodedHash.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const salt = parts[1]!
  const expectedHex = parts[2]!
  if (!salt || expectedHex.length !== 128) return false
  const derived = scryptSync(password, salt, 64)
  const expected = Buffer.from(expectedHex, 'hex')
  if (derived.length !== expected.length) return false
  return timingSafeEqual(derived, expected)
}

function toPublicUser(record: StoredUserRecord): PublicUserView {
  return {
    username: record.username,
    displayName: record.displayName || record.username,
    role: record.role,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/**
 * YAML-backed user account store (`users.yaml`).
 * Passwords are stored as scrypt hashes; atomic writes use 0o600 permissions.
 */
export class UserStore {
  readonly filePath: string | undefined
  private users = new Map<string, StoredUserRecord>()
  private loadedSignature: string | undefined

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
    this.users.clear()
    if (sig === 'missing') return

    const rawText = readFileSync(this.filePath, 'utf8')
    const parsed = (YAML.parse(rawText) ?? {}) as RawYamlUsersDoc
    if (parsed.users !== undefined && !Array.isArray(parsed.users)) {
      throw new Error(`Invalid users YAML file at ${this.filePath}: "users" must be a list`)
    }

    let upgradedPlaintext = false
    const now = new Date().toISOString()
    for (const row of (parsed.users ?? []) as RawYamlUserRow[]) {
      if (!row || typeof row.username !== 'string' || !row.username.trim()) continue
      const username = row.username.trim()
      let passwordHash = typeof row.passwordHash === 'string' ? row.passwordHash : ''
      if (!passwordHash && typeof row.password === 'string' && row.password.length > 0) {
        passwordHash = hashPassword(row.password)
        upgradedPlaintext = true
      }
      if (!passwordHash) continue

      const role: UserRole = row.role === 'admin' ? 'admin' : 'user'
      this.users.set(username, {
        username,
        displayName: typeof row.displayName === 'string' && row.displayName.trim()
          ? row.displayName.trim()
          : undefined,
        role,
        passwordHash,
        createdAt: typeof row.createdAt === 'string' ? row.createdAt : now,
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : now,
      })
    }

    if (upgradedPlaintext) {
      this.save()
    }
  }

  private save(): void {
    if (!this.filePath) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const doc = {
      users: [...this.users.values()].map(u => ({
        username: u.username,
        ...(u.displayName ? { displayName: u.displayName } : {}),
        role: u.role,
        passwordHash: u.passwordHash,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
      })),
    }
    const content = `# Mais user accounts (passwords stored as scrypt hashes)\n${YAML.stringify(doc)}`
    const tmpPath = `${this.filePath}.${process.pid}.tmp`
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, this.filePath)
    this.loadedSignature = this.currentSignature()
  }

  hasUsers(): boolean {
    this.ensureLoaded()
    return this.users.size > 0
  }

  listUsers(): PublicUserView[] {
    this.ensureLoaded()
    return [...this.users.values()].map(toPublicUser)
  }

  getUser(username: string): PublicUserView | undefined {
    this.ensureLoaded()
    const rec = this.users.get(username.trim())
    return rec ? toPublicUser(rec) : undefined
  }

  authenticate(username: string, password: string): PublicUserView | undefined {
    this.ensureLoaded()
    const rec = this.users.get(username.trim())
    if (!rec) return undefined
    if (!verifyPassword(password, rec.passwordHash)) return undefined
    return toPublicUser(rec)
  }

  createUser(input: {
    readonly username: string
    readonly password: string
    readonly displayName?: string
    readonly role?: UserRole
  }): PublicUserView {
    this.ensureLoaded()
    const username = input.username.trim()
    if (!/^[a-zA-Z0-9._-]{2,48}$/.test(username)) {
      throw new Error('Username must be 2-48 characters (letters, digits, ., _, -)')
    }
    if (this.users.has(username)) {
      throw new Error(`User "${username}" already exists`)
    }
    const now = new Date().toISOString()
    const record: StoredUserRecord = {
      username,
      displayName: input.displayName?.trim() || undefined,
      role: input.role ?? 'user',
      passwordHash: hashPassword(input.password),
      createdAt: now,
      updatedAt: now,
    }
    this.users.set(username, record)
    this.save()
    return toPublicUser(record)
  }

  changePassword(username: string, currentPassword: string, newPassword: string): void {
    this.ensureLoaded()
    const rec = this.users.get(username.trim())
    if (!rec) throw new Error('User not found')
    if (!verifyPassword(currentPassword, rec.passwordHash)) {
      throw new Error('Current password is incorrect')
    }
    const updated: StoredUserRecord = {
      ...rec,
      passwordHash: hashPassword(newPassword),
      updatedAt: new Date().toISOString(),
    }
    this.users.set(rec.username, updated)
    this.save()
  }

  deleteUser(username: string): boolean {
    this.ensureLoaded()
    const rec = this.users.get(username.trim())
    if (!rec) return false
    if (rec.role === 'admin') {
      const adminCount = [...this.users.values()].filter(u => u.role === 'admin').length
      if (adminCount <= 1) {
        throw new Error('Cannot delete the last admin account')
      }
    }
    this.users.delete(rec.username)
    this.save()
    return true
  }
}

export interface AuthSession {
  readonly username: string
  readonly userCreatedAt: string
  readonly role: UserRole
  readonly expiresAt: number
}

interface PersistedAuthSession extends AuthSession {
  readonly tokenSha256: string
}

interface PersistedAuthSessionsDocument {
  readonly version: 1
  readonly sessions: readonly PersistedAuthSession[]
}

/** Login session registry persisted as SHA-256 token digests in JSON. */
export class AuthSessionManager {
  private readonly sessions = new Map<string, AuthSession>()
  private readonly ttlMs: number
  readonly filePath: string | undefined
  private loaded = false

  constructor(ttlMs = 7 * 24 * 60 * 60 * 1000, filePath?: string) {
    this.ttlMs = ttlMs
    this.filePath = filePath?.trim() || undefined
    this.ensureLoaded()
  }

  issue(user: PublicUserView): { readonly token: string; readonly expiresAt: number } {
    this.ensureLoaded()
    const token = randomBytes(32).toString('hex')
    const digest = sha256Hex(token)
    const expiresAt = Date.now() + this.ttlMs
    this.sessions.set(digest, { username: user.username, userCreatedAt: user.createdAt, role: user.role, expiresAt })
    this.save()
    return { token, expiresAt }
  }

  verify(token: string | undefined): AuthSession | undefined {
    return token ? this.verifyDigest(sha256Hex(token)) : undefined
  }

  verifyDigest(digest: string): AuthSession | undefined {
    this.ensureLoaded()
    const entry = this.sessions.get(digest)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      this.sessions.delete(digest)
      this.save()
      return undefined
    }
    return entry
  }

  revoke(token: string | undefined): void {
    this.ensureLoaded()
    if (!token) return
    if (this.sessions.delete(sha256Hex(token))) this.save()
  }

  revokeUser(username: string): void {
    this.ensureLoaded()
    let changed = false
    for (const [digest, session] of this.sessions.entries()) {
      if (session.username === username) {
        this.sessions.delete(digest)
        changed = true
      }
    }
    if (changed) this.save()
  }

  private ensureLoaded(): void {
    if (this.loaded || !this.filePath) {
      this.loaded = true
      return
    }
    this.loaded = true
    if (!existsSync(this.filePath)) return

    let parsed: Partial<PersistedAuthSessionsDocument>
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedAuthSessionsDocument>
    } catch (error) {
      throw new Error(`Invalid auth sessions JSON file at ${this.filePath}`, { cause: error })
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.sessions)) {
      throw new Error(`Invalid auth sessions JSON file at ${this.filePath}`)
    }

    let pruned = false
    const now = Date.now()
    for (const row of parsed.sessions) {
      if (
        !row
        || typeof row.tokenSha256 !== 'string'
        || !/^[a-f0-9]{64}$/.test(row.tokenSha256)
        || typeof row.username !== 'string'
        || !row.username
        || typeof row.userCreatedAt !== 'string'
        || (row.role !== 'admin' && row.role !== 'user')
        || !Number.isFinite(row.expiresAt)
      ) {
        pruned = true
        continue
      }
      if (now > row.expiresAt) {
        pruned = true
        continue
      }
      this.sessions.set(row.tokenSha256, {
        username: row.username,
        userCreatedAt: row.userCreatedAt,
        role: row.role,
        expiresAt: row.expiresAt,
      })
    }
    if (pruned) this.save()
  }

  private save(): void {
    if (!this.filePath) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const doc: PersistedAuthSessionsDocument = {
      version: 1,
      sessions: [...this.sessions.entries()].map(([tokenSha256, session]) => ({ tokenSha256, ...session })),
    }
    const tmpPath = `${this.filePath}.${process.pid}.tmp`
    writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, this.filePath)
  }
}
