import { createHash, timingSafeEqual } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { HubServerConfig } from './config.js'
import { DshNativeClient } from './dsh-native-client.js'

const envName = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/)
const sessionIdSchema = z.string().regex(/^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
const schema = z.strictObject({
  proxySecretEnv: envName,
  publicOrigin: z.string(),
  accounts: z.array(z.strictObject({
    username: z.string().min(1),
    userCreatedAt: z.iso.datetime(),
    routeId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
    mainSessionId: sessionIdSchema,
    currentSessionFile: z.string().refine(path => isAbsolute(path)).optional(),
    origin: z.string(),
    tokenEnv: envName.optional(),
    tokenFile: z.string().refine(path => isAbsolute(path)).optional(),
    /** Bearer token the account's own DSH instance uses for the Mais tool endpoint. */
    toolsTokenEnv: envName.optional(),
    sharedAdmins: z.array(z.strictObject({ username: z.string().min(1), userCreatedAt: z.iso.datetime() })).optional(),
  }).refine(row => Boolean(row.tokenEnv) !== Boolean(row.tokenFile), 'Specify exactly one token source')),
})

export const nativeWebPath = '/mais-dsh/'

export function nativeWebOwner(username: string, createdAt: string): string {
  return JSON.stringify([username, createdAt])
}

function isPrivateIpv4(host: string): boolean {
  if (!isIPv4(host)) return false
  const [a, b] = host.split('.').map(Number)
  return a === 127 || a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168)
}

function privateOrigin(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'http:' || !isPrivateIpv4(url.hostname) || !url.port || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Mais native Web requires a private IPv4 HTTP origin with an explicit port')
  }
  return url.origin
}

const digest = (value: string) => createHash('sha256').update(value).digest()

/** Only the reverse proxy receives a DSH credential; the browser retains its Mais cookie. */
export function createNativeWebAccess(config: HubServerConfig, env = process.env) {
  // The previous restoration also supports tool-only account bindings.
  if (config.nativeWeb?.proxySecretEnv === undefined && config.nativeWeb?.publicOrigin === undefined) return undefined
  const options = schema.parse(config.nativeWeb)
  const publicOrigin = new URL(options.publicOrigin)
  if (publicOrigin.protocol !== 'https:' || publicOrigin.username || publicOrigin.password || publicOrigin.pathname !== '/' || publicOrigin.search || publicOrigin.hash) {
    throw new Error('Mais native Web publicOrigin must be an HTTPS origin')
  }
  const secret = env[options.proxySecretEnv]
  if (!secret || secret.length < 32) throw new Error('Mais native Web proxy secret must be at least 32 characters')
  const proxyDigest = digest(secret)
  const origins = new Set<string>()
  const ports = new Set<string>()
  const tokens = new Set<string>([secret])
  const accounts = new Map<string, {
    routeId: string; mainSessionId: string; currentSessionFile?: string; origin: string; token: string
    readToken: () => string; client: DshNativeClient
  }>()
  const routes = new Map<string, string>()
  const sessions = new Set<string>()
  const sessionFiles = new Set<string>()
  for (const account of options.accounts) {
    const owner = nativeWebOwner(account.username, account.userCreatedAt)
    const origin = privateOrigin(account.origin)
    const port = new URL(origin).port
    const readToken = () => {
      if (account.tokenEnv) return env[account.tokenEnv] ?? ''
      const file = account.tokenFile!
      const info = lstatSync(file)
      if (!info.isFile() || (info.mode & 0o077) || info.size > 4096) throw new Error('Invalid private DSH token file')
      return readFileSync(file, 'utf8').trim()
    }
    const token = readToken()
    if (!token || token.length < 32) throw new Error('Mais native Web account token must be at least 32 characters')
    if (accounts.has(owner) || routes.has(account.routeId) || sessions.has(account.mainSessionId)
      || (account.currentSessionFile !== undefined && sessionFiles.has(account.currentSessionFile))
      || origins.has(origin) || ports.has(port) || tokens.has(token)) {
      throw new Error('Mais native Web requires distinct owners, routes, sessions, ports and credentials')
    }
    accounts.set(owner, { routeId: account.routeId, mainSessionId: account.mainSessionId, currentSessionFile: account.currentSessionFile, origin, token, readToken,
      client: new DshNativeClient({ baseUrl: origin, token, loginAuthority: publicOrigin.host }),
    })
    sessions.add(account.mainSessionId)
    if (account.currentSessionFile) sessionFiles.add(account.currentSessionFile)
    routes.set(account.routeId, owner)
    origins.add(origin)
    ports.add(port)
    tokens.add(token)
  }
  const sharedOwners = new Map<string, string>()
  for (const account of options.accounts) {
    const hostOwner = nativeWebOwner(account.username, account.userCreatedAt)
    for (const member of account.sharedAdmins ?? []) {
      const memberOwner = nativeWebOwner(member.username, member.userCreatedAt)
      if (memberOwner === hostOwner || accounts.has(memberOwner) || sharedOwners.has(memberOwner)) {
        throw new Error('Mais native Web requires non-overlapping sharedAdmins bindings')
      }
      sharedOwners.set(memberOwner, hostOwner)
    }
  }
  function refresh(account: NonNullable<ReturnType<typeof accounts.get>>): string {
    const token = account.readToken()
    if (token === account.token) return token
    if (token.length < 32 || token.length > 4096 || tokens.has(token)
      || [...accounts.values()].some(other => account !== other && other.readToken() === token)) {
      throw new Error('Invalid or reused Mais native Web credential')
    }
    tokens.delete(account.token)
    tokens.add(token)
    account.token = token
    account.client = new DshNativeClient({ baseUrl: account.origin, token, loginAuthority: publicOrigin.host })
    return token
  }
  function currentSession(account: NonNullable<ReturnType<typeof accounts.get>>): string {
    if (account.currentSessionFile) {
      try { return sessionIdSchema.parse(readFileSync(account.currentSessionFile, 'utf8').trim()) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    return account.mainSessionId
  }
  function sessionIdForOwner(owner: string) {
    const account = accounts.get(owner)
    return account && currentSession(account)
  }
  return {
    owners: () => accounts.keys(),
    sharedOwner: (owner: string) => sharedOwners.get(owner),
    initialSessionIdForOwner: (owner: string) => accounts.get(owner)?.mainSessionId,
    sessionIdForOwner,
    runtime(owner: string) {
      const account = accounts.get(owner)
      return account ? { baseUrl: account.origin, token: refresh(account), sessionId: currentSession(account) } : undefined
    },
    sessionId(owner: string, routeId: string) {
      return routes.get(routeId) === owner ? sessionIdForOwner(owner) : undefined
    },
    path(owner: string) {
      const account = accounts.get(owner)
      return account ? `${nativeWebPath}${account.routeId}/` : undefined
    },
    verifyProxy: (value: string | undefined) => {
      if (value === undefined) return false
      const candidate = digest(value)
      return timingSafeEqual(proxyDigest, candidate)
    },
    async upstream(owner: string, routeId: string | undefined) {
      if (!routeId || routes.get(routeId) !== owner) return undefined
      const account = accounts.get(owner)
      if (!account) return undefined
      refresh(account)
      const cookie = await account.client.proxyCookie(AbortSignal.timeout(4_000))
      if (!cookie || !/^[\x21-\x3a\x3c-\x7e]+$/.test(cookie)) throw new Error('DSH did not provide a usable native Web credential')
      return { origin: account.origin, authority: publicOrigin.host, cookie }
    },
  }
}
