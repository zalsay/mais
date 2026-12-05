import { createHash, timingSafeEqual } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { HubServerConfig } from './config.js'
import { DshNativeClient } from './dsh-native-client.js'

const envName = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/)
const schema = z.strictObject({
  proxySecretEnv: envName,
  publicOrigin: z.string(),
  accounts: z.array(z.strictObject({
    username: z.string().min(1),
    userCreatedAt: z.iso.datetime(),
    routeId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
    mainSessionId: z.string().regex(/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    origin: z.string(),
    tokenEnv: envName.optional(),
    tokenFile: z.string().refine(path => isAbsolute(path)).optional(),
    /** Bearer token the account's own DSH instance uses for the Mais tool endpoint. */
    toolsTokenEnv: envName.optional(),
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
  if (config.nativeWeb === undefined) return undefined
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
  const legacy = config.coordinator?.dshNative
  const legacyOrigin = legacy ? new URL(legacy.baseUrl).origin : undefined
  const legacyPort = legacy ? new URL(legacy.baseUrl).port || (new URL(legacy.baseUrl).protocol === 'https:' ? '443' : '80') : undefined
  const legacyToken = legacy?.tokenEnv ? env[legacy.tokenEnv] : undefined
  if (legacyOrigin) origins.add(legacyOrigin)
  if (legacyPort) ports.add(legacyPort)
  if (legacyToken) tokens.add(legacyToken)
  const accounts = new Map<string, {
    routeId: string; mainSessionId: string; origin: string; token: string
    readToken: () => string; toolsDigest?: Buffer; client: DshNativeClient
  }>()
  const routes = new Map<string, string>()
  const sessions = new Set<string>()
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
    const toolsToken = account.toolsTokenEnv ? env[account.toolsTokenEnv] : undefined
    if (account.toolsTokenEnv && (!toolsToken || toolsToken.length < 32)) {
      throw new Error('Mais native Web tool token must be at least 32 characters')
    }
    const toolsDigest = toolsToken === undefined ? undefined : digest(toolsToken)
    if (accounts.has(owner) || routes.has(account.routeId) || sessions.has(account.mainSessionId)
      || origins.has(origin) || ports.has(port) || tokens.has(token)) {
      throw new Error('Mais native Web requires distinct owners, routes, sessions, ports and credentials')
    }
    accounts.set(owner, { routeId: account.routeId, mainSessionId: account.mainSessionId, origin, token, readToken, toolsDigest,
      client: new DshNativeClient({ baseUrl: origin, token, loginAuthority: publicOrigin.host }),
    })
    sessions.add(account.mainSessionId)
    routes.set(account.routeId, owner)
    origins.add(origin)
    ports.add(port)
    tokens.add(token)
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
  return {
    owners: () => accounts.keys(),
    runtime(owner: string) {
      const account = accounts.get(owner)
      return account ? { baseUrl: account.origin, token: refresh(account), sessionId: account.mainSessionId } : undefined
    },
    sessionId(owner: string, routeId: string) {
      return routes.get(routeId) === owner ? accounts.get(owner)?.mainSessionId : undefined
    },
    toolsConfigured: (owner: string) => accounts.get(owner)?.toolsDigest !== undefined,
    toolsConfiguredAny: () => [...accounts.values()].some(account => account.toolsDigest !== undefined),
    ownerForToolsToken(value: string | undefined) {
      if (!value) return undefined
      const candidate = digest(value)
      for (const [owner, account] of accounts) {
        if (account.toolsDigest && timingSafeEqual(account.toolsDigest, candidate)) return owner
      }
      return undefined
    },
    path(owner: string) {
      const account = accounts.get(owner)
      return account ? `${nativeWebPath}${account.routeId}/` : undefined
    },
    verifyProxy: (value: string | undefined) => {
      if (value === undefined) return false
      const candidate = digest(value)
      return candidate.length === proxyDigest.length && timingSafeEqual(proxyDigest, candidate)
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
