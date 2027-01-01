import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { extname, join, normalize, resolve } from 'node:path'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  extractApiKey,
  extractBearerToken,
  HUB_NODE_ENDPOINTS,
  MAIS_TASK_CONFIRMATIONS,
  MAIS_TASK_STATUSES,
  NODE_HEADERS,
  REASONING_EFFORT_LEVELS,
  sha256Hex,
  verifyTokenAgainstDigests,
  type CoordinatorEvent,
  type DshRespondExtParams,
  type HubDownlinkEvent,
  type TokenDigestEntry,
  type WebSocketLike,
} from '@dsh-hub/protocol'
import { ApiKeyStore, type VerifiedApiKeyPrincipal } from './api-key-store.js'
import { ExternalApiKeyStore, extractExternalApiKey, hasExternalApiKeyCredential } from './external-api-key-store.js'
import { registerBotSessionRoutes } from './bot-session-access.js'
import type { HubServerConfig } from './config.js'
import { registerGroupChatRoutes, type GroupIdentity } from './group-chat.js'
import { CoordinatorContextError, CoordinatorError } from './coordinator.js'
import { MAIS_MEMORY_KEY } from './coordinator-journal.js'
import { createCoordinator } from './coordinator-runtime.js'
import { MaisScheduler } from './mais-scheduler.js'
import { createMaisIosPush } from './mais-ios-push.js'
import { configureMaisWebhooks } from './mais-webhook.js'
import {
  decodeTypertBytes,
  imageMimeForPath,
  MAX_IMAGE_BYTES,
  MEDIA_SECURITY_HEADERS,
  parseAttachmentQuery,
} from './media.js'
import { registerNativeChatRoutes } from './native-chat.js'
import { registerSpeechRoutes } from './speech.js'
import { createNativeWebAccess, nativeWebOwner } from './native-web-access.js'
import type { AcpNodeConnection } from './node-connection.js'
import { NodeRegistry } from './node-registry.js'
import type { PersistedTrustedNodeRecord } from './node-store.js'
import { buildAcpPromptBlocks, extractAcpContentText } from './pure-acp-session.js'
import { untilAbort } from './until-abort.js'
import { AuthSessionManager, UserStore, type AuthSession, type PublicUserView } from './user-store.js'

const SESSION_COOKIE_NAME = 'dsh_hub_session'

const setupBodySchema = z.object({
  username: z.string().min(2),
  password: z.string().min(4),
  displayName: z.string().optional(),
})

const loginBodySchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
})

const createUserBodySchema = z.object({
  username: z.string().min(2),
  password: z.string().min(4),
  displayName: z.string().optional(),
  role: z.enum(['admin', 'user']).default('user'),
})

const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(4),
})

const createApiKeyBodySchema = z.object({
  name: z.string().min(1),
  displayName: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
})

const nodeRegisterBodySchema = z.object({
  pluginVersion: z.string().optional(),
})

const addNodeBodySchema = z.object({
  serverId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  url: z.string().url(),
  token: z.string().min(1).default(''),
  tags: z.array(z.string()).optional(),
})

const updateNodeBodySchema = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
  botShape: z.string().trim().max(32).nullable().optional(),
  botColor: z.string().trim().max(32).nullable().optional(),
  allowSubBots: z.boolean().optional(),
}).refine(
  data => data.displayName !== undefined || data.botShape !== undefined || data.botColor !== undefined || data.allowSubBots !== undefined,
  { message: 'At least one node property must be provided' },
)

const sessionListQuerySchema = z.object({ serverId: z.string().trim().min(1).optional() })

const rpcBodySchema = z.object({
  method: z.string().min(1),
  payload: z.unknown().default({}),
  rpcId: z.string().optional(),
})

const typertBodySchema = z.object({
  endpoint: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
})

const respondBodySchema = z.object({
  rpcId: z.string().min(1),
  kind: z.enum(['approval', 'question']),
  payload: z.unknown(),
})

function headerString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function parseSessionCookie(cookieHeader: string | string[] | undefined): string | undefined {
  const raw = headerString(cookieHeader)
  if (!raw) return undefined
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    if (key === SESSION_COOKIE_NAME) {
      return decodeURIComponent(part.slice(idx + 1).trim())
    }
  }
  return undefined
}

function extractCallerToken(request: FastifyRequest, allowQueryToken = false): string | undefined {
  const queryToken = allowQueryToken
    ? (request.query as { token?: string } | undefined)?.token
    : undefined
  return extractBearerToken(request.headers.authorization)
    ?? queryToken
    ?? parseSessionCookie(request.headers.cookie)
}

function authenticateNodeApiKey(
  request: FastifyRequest,
  reply: FastifyReply,
  apiKeyStore: ApiKeyStore,
  configDigests: readonly TokenDigestEntry[],
): VerifiedApiKeyPrincipal | undefined {
  const rawKey = extractApiKey(request.headers)
  const matched = apiKeyStore.verifyKey(rawKey, configDigests)
  if (!matched) {
    void reply.code(401).send({
      error: 'invalid_api_key',
      message: '无效或缺失 API Key，无法完成节点注册',
    })
    return undefined
  }
  return matched
}

function authenticateWebCaller(
  request: FastifyRequest,
  reply: FastifyReply,
  config: HubServerConfig,
  userStore: UserStore,
  sessionManager: AuthSessionManager,
  allowQueryToken = false,
): { readonly ok: true; readonly session?: AuthSession } | { readonly ok: false } {
  const token = extractCallerToken(request, allowQueryToken)

  if (token && config.webTokenDigests.length > 0 && verifyTokenAgainstDigests(token, config.webTokenDigests)) {
    return { ok: true }
  }

  if (userStore.enabled) {
    const session = sessionManager.verify(token)
    if (session && userStore.getUser(session.username)) {
      return { ok: true, session }
    }
    void reply.code(401).send({ error: 'unauthorized' })
    return { ok: false }
  }

  if (config.webTokenDigests.length === 0) {
    return { ok: true }
  }

  void reply.code(401).send({ error: 'unauthorized' })
  return { ok: false }
}

function setSessionCookie(reply: FastifyReply, token: string): void {
  void reply.header(
    'set-cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`,
  )
}

function clearSessionCookie(reply: FastifyReply): void {
  void reply.header(
    'set-cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  )
}

function requireOnlineConnection(
  registry: NodeRegistry,
  serverId: string,
  reply: FastifyReply,
): AcpNodeConnection | undefined {
  const info = registry.getNodeInfo(serverId)
  if (!info) {
    void reply.code(404).send({ error: 'node_not_found', serverId })
    return undefined
  }
  const conn = registry.getConnection(serverId)
  if (!conn) {
    void reply.code(503).send({ error: 'node_offline', serverId, status: info.status })
    return undefined
  }
  return conn
}

interface UiSubscriptionFilter {
  serverIds?: Set<string>
  sessionIds?: Set<string>
}

function matchesUiFilter(event: HubDownlinkEvent, filter: UiSubscriptionFilter): boolean {
  if (event.channel === 'hub') return true
  if (filter.serverIds && !filter.serverIds.has(event.serverId)) return false
  if (filter.sessionIds && (event.channel === 'mux' || event.channel === 'acp')) {
    const sid = event.channel === 'acp'
      ? event.notification.sessionId
      : (event.frame['sessionId'] as string | undefined)
    if (sid && !filter.sessionIds.has(sid)) return false
  }
  return true
}

export async function buildHubApp(
  config: HubServerConfig,
  registry: NodeRegistry = new NodeRegistry(config),
): Promise<{
  readonly app: FastifyInstance
  readonly registry: NodeRegistry
  readonly userStore: UserStore
  readonly apiKeyStore: ApiKeyStore
}> {
  const nativeWeb = createNativeWebAccess(config)
  const nativeToolDigests: TokenDigestEntry[] = []
  const nativeAccounts = z.array(z.object({
    username: z.string().min(1),
    userCreatedAt: z.iso.datetime(),
    toolsTokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/).optional(),
  })).parse(config.nativeWeb?.accounts ?? [])
  const reservedToolDigests = new Set([
    ...config.webTokenDigests.map(entry => entry.sha256.toLowerCase()),
    ...config.apiKeyDigests.map(entry => entry.sha256.toLowerCase()),
    ...config.nodeTokenDigests.map(entry => entry.sha256.toLowerCase()),
    ...config.botSessionAccess.map(entry => entry.sha256.toLowerCase()),
  ])
  for (const account of nativeAccounts) {
    if (!account.toolsTokenEnv) continue
    const token = process.env[account.toolsTokenEnv]?.trim()
    if (!token || token.length < 32) throw new Error('Mais native tool token must be at least 32 characters')
    const id = JSON.stringify([account.username, account.userCreatedAt])
    const sha256 = sha256Hex(token)
    if (reservedToolDigests.has(sha256) || nativeToolDigests.some(entry => entry.id === id)) {
      throw new Error('Mais native tools require distinct account bindings and credentials')
    }
    reservedToolDigests.add(sha256)
    nativeToolDigests.push({ id, sha256 })
  }
  const coordination = config.coordinator ? await createCoordinator(config.coordinator, registry, nativeWeb) : undefined
  const coordinator = coordination?.coordinator
  const userStore = new UserStore(config.usersFile)
  const apiKeyStore = new ApiKeyStore(config.apiKeysFile, config.apiKeyCopyKeyFile)
  const externalApiKeyStore = new ExternalApiKeyStore(
    config.externalApiKeysFile?.trim() || (config.usersFile ? `${config.usersFile}.external-api-keys.yaml` : undefined),
  )
  const sessionManager = new AuthSessionManager(undefined, config.authSessionsFile)
  const staticRoot = resolveStaticRoot(config.webDistDir)
  const acpPluginUpdateInFlight = new Set<string>()
  const verifiedWsKeyMap = new WeakMap<FastifyRequest, VerifiedApiKeyPrincipal>()
  const verifiedTrustedSocketMap = new WeakMap<FastifyRequest, PersistedTrustedNodeRecord>()
  const app = Fastify({
    logger: false,
    bodyLimit: config.maxHttpBodyBytes,
  })

  await app.register(websocket, {
    options: { maxPayload: config.maxWsMessageBytes },
  })

  app.addHook('onClose', async () => {
    coordination?.journal?.close()
    await registry.closeAll()
  })

  const isCurrentOwner = (ownerKey: string) => {
    const [username, createdAt] = JSON.parse(ownerKey) as [string, string]
    return userStore.getUser(username)?.createdAt === createdAt
  }
  function nativeOwnerForSession(session: AuthSession | undefined): string | undefined {
    const current = session && userStore.getUser(session.username)
    if (!current || current.createdAt !== session?.userCreatedAt) return undefined
    const owner = nativeWebOwner(current.username, current.createdAt)
    const shared = current.role === 'admin' && session.role === 'admin' ? nativeWeb?.sharedOwner(owner) : undefined
    return shared && isCurrentOwner(shared) ? shared : owner
  }
  const iosPush = config.apns && nativeWeb ? await createMaisIosPush(
    config.apns,
    owner => nativeWeb.runtime(owner),
    (owner, digest) => nativeOwnerForSession(sessionManager.verifyDigest(digest)) === owner,
    error => {
      const status = error instanceof Error && /^APNs rejected a Mais notification/.test(error.message) ? error.message : 'Mais iOS notification check failed'
      process.stderr.write(`${status}\n`)
    },
  ) : undefined
  const scheduler = coordinator?.allows('schedules') && coordination?.journal
    ? new MaisScheduler(coordination.journal, coordinator, isCurrentOwner, error => app.log.error(error, 'Mais scheduler tick failed'))
    : undefined
  const webhooks = await configureMaisWebhooks(app, config, userStore, coordinator, coordination?.journal)
  app.addHook('onListen', async () => {
    scheduler?.start()
    iosPush?.start()
  })
  app.addHook('preClose', async () => {
    webhooks?.stop()
    scheduler?.stop()
    await iosPush?.close()
    await coordinator?.close()
    await scheduler?.wait()
    await webhooks?.wait()
  })

  const coordinatorRequestId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
  function personalOwner(request: FastifyRequest, reply: FastifyReply, needsCoordinator = false): string | undefined {
    void reply.header('cache-control', 'no-store')
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (needsCoordinator && !coordinator) {
      void reply.code(503).send({ error: 'coordinator_unconfigured', message: '主 Agent 未配置。' })
      return
    }
    const owner = nativeOwnerForSession(auth.session)
    if (!owner) {
      void reply.code(403).send({ error: 'user_session_required', message: needsCoordinator ? '请使用个人账户登录主 Agent。' : '请使用个人账户登录 Mais Bot。' })
      return
    }
    return owner
  }

  function coordinatorOwner(request: FastifyRequest, reply: FastifyReply): string | undefined {
    return personalOwner(request, reply, true)
  }

  function legacyCoordinatorOwner(request: FastifyRequest, reply: FastifyReply): string | undefined {
    const owner = personalOwner(request, reply, !nativeWeb)
    if (owner && nativeWeb) {
      void reply.code(410).send({ error: 'native_session_required', message: '请使用 Mais 主 Bot 的原生会话接口。' })
      return
    }
    return owner
  }

  function nativeWebIdentity(request: FastifyRequest): string | undefined {
    // Navigation and native WebSocket requests must use the same Mais login cookie.
    // Technical API keys and bearer tokens do not select an account runtime.
    let session: AuthSession | undefined
    try { session = sessionManager.verify(parseSessionCookie(request.headers.cookie)) } catch { return undefined }
    return nativeOwnerForSession(session)
  }

  app.post('/api/mais-bot/ios-push', { bodyLimit: 2048 }, async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    if (request.headers['sec-fetch-site'] === 'cross-site') return reply.code(403).send({ error: 'cross_site_request' })
    const owner = nativeWebIdentity(request)
    const token = parseSessionCookie(request.headers.cookie)
    if (!owner || !token) return reply.code(401).send({ error: 'unauthorized' })
    if (!iosPush || !nativeWeb?.sessionIdForOwner(owner)) return reply.code(503).send({ error: 'ios_push_unavailable' })
    const device = z.strictObject({
      installationId: z.uuid(),
      deviceToken: z.string().regex(/^(?:[a-f0-9]{2}){16,256}$/).nullable(),
    }).safeParse(request.body)
    if (!device.success) return reply.code(400).send({ error: 'invalid_ios_device' })
    iosPush.setDevice(owner, sha256Hex(token), device.data.installationId, device.data.deviceToken)
    return { ok: true }
  })

  app.get('/api/mais-bot/native-web', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    const owner = nativeWebIdentity(request)
    if (!owner) return reply.code(401).send({ error: 'unauthorized' })
    return { url: nativeWeb?.path(owner) ?? null }
  })

  app.get('/api/mais-bot/native-web/session', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    const owner = nativeWebIdentity(request)
    if (!owner) return reply.code(401).send({ error: 'unauthorized' })
    const query = z.strictObject({ routeId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/) }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_native_route' })
    const sessionId = nativeWeb?.sessionId(owner, query.data.routeId)
    if (!sessionId) return reply.code(403).send({ error: 'native_web_unassigned' })
    return { sessionId }
  })

  registerNativeChatRoutes(app, nativeWebIdentity, owner => nativeWeb?.runtime(owner), (owner, taskId) =>
    coordinator?.allows('taskBoard') ? coordination?.journal?.task(owner, taskId) : undefined)

  registerSpeechRoutes(app, {
    config,
    authorize: (request, reply) => authenticateWebCaller(request, reply, config, userStore, sessionManager).ok,
  })

  app.get('/_mais_internal/native-web', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    if (!nativeWeb?.verifyProxy(headerString(request.headers['x-mais-native-proxy']))) {
      return reply.code(404).send()
    }
    const owner = nativeWebIdentity(request)
    if (!owner) return reply.code(401).send()
    let upstream: Awaited<ReturnType<typeof nativeWeb.upstream>>
    try { upstream = await nativeWeb.upstream(owner, headerString(request.headers['x-mais-native-route'])) } catch { return reply.code(503).send() }
    if (!upstream) return reply.code(403).send()
    return reply.header('x-mais-native-origin', upstream.origin)
      .header('x-mais-native-authority', upstream.authority)
      .header('x-mais-native-cookie', upstream.cookie).code(204).send()
  })

  app.get('/api/mais-bot/native-settings', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    const owner = nativeWebIdentity(request)
    if (!owner) return reply.code(401).send({ error: 'unauthorized' })
    const path = nativeWeb?.path(owner)
    if (!path) return reply.code(403).send({ error: 'native_web_unassigned' })
    return reply.redirect(path, 302)
  })

  const botModelId = z.string().trim().min(1).max(128)
  const botModelUpdate = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('preferences'), defaultModel: botModelId.nullable(),
      models: z.array(z.strictObject({ id: botModelId, name: z.string().trim().min(1).max(120).optional(), selectable: z.boolean() })).max(64) }),
    z.strictObject({ action: z.literal('select'), model: botModelId.nullable(), reasoningEffort: z.enum(REASONING_EFFORT_LEVELS).optional() }),
  ])
  app.get('/api/mais-bot/models', async (request, reply) => {
    const owner = legacyCoordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    try {
      const { models, canSelect, sessionExists } = await coordinator.modelConfig(owner)
      return { models, canSelect, sessionExists }
    } catch (error) {
      if (error instanceof CoordinatorError) return reply.code(error.status).send({ error: 'model_config_unavailable', message: error.message })
      throw error
    }
  })
  app.get('/api/mais-bot/model-config', async (request, reply) => {
    const owner = legacyCoordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    try { return await coordinator.modelConfig(owner) }
    catch (error) {
      if (error instanceof CoordinatorError) return reply.code(error.status).send({ error: 'model_config_unavailable', message: error.message })
      throw error
    }
  })
  app.put('/api/mais-bot/model-config', { bodyLimit: 32_000 }, async (request, reply) => {
    const owner = legacyCoordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    if (!request.headers['content-type']?.startsWith('application/json')) return reply.code(415).send({ error: 'json_required' })
    const update = botModelUpdate.safeParse(request.body)
    if (!update.success) return reply.code(400).send({ error: 'invalid_model_config', message: 'Mais Bot 模型配置格式无效。' })
    try { return await coordinator.updateModelConfig(owner, update.data) }
    catch (error) {
      if (error instanceof CoordinatorError) return reply.code(error.status).send({ error: 'model_config_unavailable', message: error.message })
      if (error instanceof CoordinatorContextError) return reply.code(409).send({ error: 'model_switch_unconfirmed', message: error.message })
      throw error
    }
  })

  app.get('/api/coordinator/tasks', async (request, reply) => {
    const owner = coordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    const query = z.object({ status: z.enum(MAIS_TASK_STATUSES).optional() }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_task_status' })
    return { tasks: coordinator.listTasks(owner, query.data.status) }
  })

  app.get('/api/coordinator/schedules', async (request, reply) => {
    const owner = coordinatorOwner(request, reply)
    if (!owner) return
    return { schedules: coordination?.journal?.listSchedules(owner) ?? [] }
  })

  app.post<{ Params: { scheduleId: string; action: string } }>('/api/coordinator/schedules/:scheduleId/:action', async (request, reply) => {
    const owner = coordinatorOwner(request, reply)
    if (!owner) return
    const id = z.uuid().safeParse(request.params.scheduleId)
    const action = z.enum(['activate', 'cancel']).safeParse(request.params.action)
    if (!id.success || !action.success) return reply.code(400).send({ error: 'invalid_schedule_action' })
    if (action.data === 'activate' && !coordinator?.allows('schedules')) return reply.code(403).send({ error: 'schedule_disabled', message: '当前 Mais Bot 策略未启用定时计划。' })
    if (!request.headers['content-type']?.startsWith('application/json')) return reply.code(415).send({ error: 'json_required' })
    const journal = coordination?.journal
    const schedule = action.data === 'activate' ? journal?.activateSchedule(owner, id.data) : journal?.cancelSchedule(owner, id.data)
    if (!schedule) return reply.code(409).send({ error: 'schedule_unavailable', message: '计划不存在、已结束或执行时间已过。' })
    return { schedule }
  })

  app.get('/api/coordinator/memory', async (request, reply) => {
    const owner = coordinatorOwner(request, reply)
    if (!owner) return
    const query = z.object({ key: z.string().regex(MAIS_MEMORY_KEY).optional() }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_memory_key' })
    return { entries: coordination?.journal?.recallMemory(owner, query.data.key) ?? [] }
  })

  app.delete<{ Params: { key: string } }>('/api/coordinator/memory/:key', async (request, reply) => {
    const owner = coordinatorOwner(request, reply)
    if (!owner) return
    const key = z.string().regex(MAIS_MEMORY_KEY).safeParse(request.params.key)
    if (!key.success) return reply.code(400).send({ error: 'invalid_memory_key' })
    return { deleted: coordination?.journal?.forgetMemory(owner, key.data) ?? false }
  })

  app.get('/api/coordinator/usage', async (request, reply) => {
    const owner = coordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    return coordinator.usage(owner)
  })

  app.get('/api/coordinator/state', async (request, reply) => {
    const owner = coordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    const query = z.object({ requestId: coordinatorRequestId.optional() }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_request_id' })
    return coordinator.status(owner, query.data.requestId)
  })

  app.post<{ Params: { requestId: string } }>('/api/coordinator/turn/:requestId/cancel', async (request, reply) => {
    const owner = legacyCoordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    const id = coordinatorRequestId.safeParse(request.params.requestId)
    if (!id.success) return reply.code(400).send({ error: 'invalid_request_id' })
    if (!coordinator.cancel(owner, id.data)) return reply.code(409).send({ error: 'turn_not_active' })
    return reply.code(202).send({ requestId: id.data, cancellationRequested: true })
  })

  app.post('/api/coordinator/turn', { bodyLimit: 100_000 }, async (request, reply) => {
    const owner = legacyCoordinatorOwner(request, reply)
    if (!owner || !coordinator) return
    const input = z.object({ text: z.string().trim().min(1).max(16000), requestId: coordinatorRequestId.optional() }).safeParse(request.body)
    if (!input.success) return reply.code(400).send({ error: 'invalid_request', message: '请输入 1–16000 字符的消息和有效的请求 ID。' })
    const requestId = input.data.requestId ?? randomUUID()

    const output = new PassThrough()
    const abort = new AbortController()
    const wantsSse = String(request.headers.accept ?? '').includes('text/event-stream')
    let bytes = 0
    const emit = (event: CoordinatorEvent) => {
      if (output.destroyed) return
      const line = wantsSse
        ? `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
        : JSON.stringify(event) + '\n'
      bytes += Buffer.byteLength(line)
      if (bytes > 256_000 || output.writableLength > 64_000) {
        abort.abort()
        output.destroy()
        return
      }
      output.write(line)
    }
    let running: Promise<void>
    try {
      running = coordinator.start(owner, input.data.text, emit, abort.signal, requestId)
    } catch (error) {
      if (error instanceof CoordinatorError) return reply.code(error.status).send({ error: 'coordinator_unavailable', message: error.message })
      throw error
    }
    // A browser reload may discard its stream, but must not discard the DSH context.
    const cancel = () => output.destroy()
    reply.raw.once('close', cancel)
    void running.then(
      () => emit({ type: 'done' }),
      error => emit({ type: 'error', message: error instanceof Error && error.message.startsWith('主 Agent') ? error.message : '主 Agent 未能完成本轮，已保留未丢失的会话。' }),
    ).finally(() => output.end())
    return reply.header('x-coordinator-request-id', requestId).header('x-accel-buffering', 'no')
      .type(wantsSse ? 'text/event-stream; charset=utf-8' : 'application/x-ndjson; charset=utf-8').send(output)
  })

  app.get('/healthz', async () => ({ status: 'ok' }))
  app.get('/readyz', async () => {
    const nodes = registry.listNodes()
    return {
      status: 'ready',
      nodeCount: nodes.length,
      onlineCount: nodes.filter(n => n.status === 'online').length,
    }
  })

  // ---- Authentication & YAML User Management ----

  app.get('/api/auth/status', async (request) => {
    const token = extractCallerToken(request, false)
    const session = userStore.enabled ? sessionManager.verify(token) : undefined
    const user: PublicUserView | undefined = session ? userStore.getUser(session.username) : undefined
    const hasUsers = userStore.enabled ? userStore.hasUsers() : false
    const authEnabled = userStore.enabled || config.webTokenDigests.length > 0
    return {
      authEnabled,
      userAuthEnabled: userStore.enabled,
      hasUsers,
      requiresLogin: userStore.enabled || config.webTokenDigests.length > 0,
      user: user ?? null,
    }
  })

  app.post('/api/auth/setup', async (request, reply) => {
    if (!userStore.enabled) {
      return reply.code(400).send({ error: 'user_auth_disabled' })
    }
    if (userStore.hasUsers()) {
      return reply.code(403).send({ error: 'already_initialized' })
    }
    const parsed = setupBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    try {
      const user = userStore.createUser({
        username: parsed.data.username,
        password: parsed.data.password,
        displayName: parsed.data.displayName,
        role: 'admin',
      })
      const { token } = sessionManager.issue(user)
      setSessionCookie(reply, token)
      return { token, user }
    } catch (error) {
      return reply.code(400).send({
        error: 'setup_failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })

  app.post('/api/auth/login', async (request, reply) => {
    if (!userStore.enabled) {
      return reply.code(400).send({ error: 'user_auth_disabled' })
    }
    const parsed = loginBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    const user = userStore.authenticate(parsed.data.username, parsed.data.password)
    if (!user) {
      return reply.code(401).send({ error: 'invalid_credentials', message: '用户名或密码错误' })
    }
    const { token } = sessionManager.issue(user)
    setSessionCookie(reply, token)
    return { token, user }
  })

  app.post('/api/auth/logout', async (request, reply) => {
    const token = extractCallerToken(request, false)
    sessionManager.revoke(token)
    if (token) iosPush?.revoke(sha256Hex(token))
    clearSessionCookie(reply)
    return { ok: true }
  })

  app.post('/api/auth/change-password', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (!auth.session) {
      return reply.code(403).send({ error: 'user_session_required' })
    }
    const parsed = changePasswordBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    try {
      userStore.changePassword(auth.session.username, parsed.data.currentPassword, parsed.data.newPassword)
      return { ok: true }
    } catch (error) {
      return reply.code(400).send({
        error: 'password_change_failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })

  app.get('/api/auth/users', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (!userStore.enabled) return { users: [] }
    if (auth.session && auth.session.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden' })
    }
    return { users: userStore.listUsers() }
  })

  app.post('/api/auth/users', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (!userStore.enabled) {
      return reply.code(400).send({ error: 'user_auth_disabled' })
    }
    if (auth.session && auth.session.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden' })
    }
    const parsed = createUserBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    try {
      const user = userStore.createUser(parsed.data)
      return { user }
    } catch (error) {
      return reply.code(400).send({
        error: 'create_user_failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })

  app.delete<{ Params: { username: string } }>('/api/auth/users/:username', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (!userStore.enabled) {
      return reply.code(400).send({ error: 'user_auth_disabled' })
    }
    if (auth.session && auth.session.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden' })
    }
    try {
      const deleted = userStore.deleteUser(request.params.username)
      if (!deleted) return reply.code(404).send({ error: 'user_not_found' })
      sessionManager.revokeUser(request.params.username)
      return { deleted: true }
    } catch (error) {
      return reply.code(400).send({
        error: 'delete_user_failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })

  // ---- API Key management endpoints (used by Web UI admins for node registration) ----

  app.get('/api/api-keys', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (auth.session && auth.session.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden' })
    }
    return {
      keys: apiKeyStore.listKeys(),
      configKeyCount: config.apiKeyDigests.length,
      fileEnabled: apiKeyStore.enabled,
    }
  })

  app.post('/api/api-keys', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (!apiKeyStore.enabled) {
      return reply.code(400).send({ error: 'api_keys_file_disabled', message: '未配置 apiKeysFile，无法持久化生成 API Key' })
    }
    if (auth.session && auth.session.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden' })
    }
    const parsed = createApiKeyBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    try {
      return apiKeyStore.createKey({
        name: parsed.data.name,
        displayName: parsed.data.displayName,
        tags: parsed.data.tags,
        createdBy: auth.session?.username,
      })
    } catch (error) {
      return reply.code(400).send({
        error: 'create_api_key_failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })

  function authorizeApiKeyManagement(request: FastifyRequest, reply: FastifyReply): boolean {
    void reply.header('cache-control', 'no-store')
    if (request.headers['sec-fetch-site'] === 'cross-site') {
      void reply.code(403).send({ error: 'cross_site_request' })
      return false
    }
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return false
    const admin = auth.session && userStore.getUser(auth.session.username)
    if (auth.session?.role !== 'admin' || admin?.role !== 'admin' || admin.createdAt !== auth.session.userCreatedAt) {
      void reply.code(403).send({ error: 'admin_required', message: '请使用管理员账号管理 Key。' })
      return false
    }
    return true
  }

  app.post<{ Params: { id: string } }>('/api/api-keys/:id/copy', async (request, reply) => {
    if (!authorizeApiKeyManagement(request, reply)) return
    const apiKey = apiKeyStore.getKeyForCopy(request.params.id)
    if (!apiKey) return reply.code(404).send({ error: 'api_key_copy_unavailable', message: '此凭证没有可复制的原始 Key。' })
    return { apiKey }
  })

  app.post<{ Params: { id: string } }>('/api/api-keys/:id/rotate', async (request, reply) => {
    if (!authorizeApiKeyManagement(request, reply)) return
    const parsed = z.strictObject({ expectedPrefix: z.string().min(1).max(128) }).safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' })
    const result = apiKeyStore.rotateKey(request.params.id, parsed.data.expectedPrefix)
    if (result.status === 'rotated') return { apiKey: result.apiKey, info: result.info }
    if (result.status === 'conflict') {
      return reply.code(409).send({ error: 'api_key_changed', message: '此凭证已被重新生成，列表更新后可复制新 Key。' })
    }
    return reply.code(404).send({ error: 'api_key_not_found', message: '此凭证已不存在。' })
  })

  app.delete<{ Params: { id: string } }>('/api/api-keys/:id', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    if (!apiKeyStore.enabled) {
      return reply.code(400).send({ error: 'api_keys_file_disabled' })
    }
    if (auth.session && auth.session.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden' })
    }
    const deleted = apiKeyStore.deleteKey(request.params.id)
    if (!deleted) return reply.code(404).send({ error: 'api_key_not_found' })
    return { deleted: true }
  })

  // ---- Node registration (API Key -> Server-issued nodeId & Trusted Connection) ----

  app.post(HUB_NODE_ENDPOINTS.register, async (request, reply) => {
    const keyPrincipal = authenticateNodeApiKey(request, reply, apiKeyStore, config.apiKeyDigests)
    if (!keyPrincipal) return

    const parsed = nodeRegisterBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    return registry.issueTrustedConnection({
      serverId: keyPrincipal.nodeId,
      displayName: keyPrincipal.displayName,
      apiKeyId: keyPrincipal.id,
      tags: keyPrincipal.tags,
      remoteAddress: request.ip,
    })
  })

  app.get(HUB_NODE_ENDPOINTS.connect, {
    websocket: true,
    preValidation: async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization)
      const trustId = headerString(request.headers[NODE_HEADERS.trustId])?.trim()
      const serverId = headerString(request.headers[NODE_HEADERS.nodeId])?.trim()
      const record = registry.authenticateTrustedSocket({
        connectionToken: token,
        trustId,
        serverId,
      })
      if (!record) {
        return reply.code(401).send({ error: 'untrusted_connection', message: '无效或已撤销的授信连接，请使用 API Key 重新注册' })
      }
      verifiedTrustedSocketMap.set(request, record)
    },
  }, (socket, request) => {
    const record = verifiedTrustedSocketMap.get(request)
    if (!record) {
      socket.close(1008, 'Untrusted connection')
      return
    }
    void registry.acceptTrustedReverseSocket(
      record.serverId,
      record.displayName,
      request.ip,
      socket as unknown as WebSocketLike,
    ).catch(() => {
      // Registry records error and closes socket on initialize failure
    })
  })

  app.get(HUB_NODE_ENDPOINTS.register, {
    websocket: true,
    preValidation: async (request, reply) => {
      const keyPrincipal = authenticateNodeApiKey(request, reply, apiKeyStore, config.apiKeyDigests)
      if (!keyPrincipal) return reply
      verifiedWsKeyMap.set(request, keyPrincipal)
    },
  }, (socket, request) => {
    const keyPrincipal = verifiedWsKeyMap.get(request)
    if (!keyPrincipal) {
      socket.close(1008, 'Unauthorized')
      return
    }
    void registry.acceptReverseSocket(
      keyPrincipal.nodeId,
      keyPrincipal.displayName,
      socket as unknown as WebSocketLike,
      { apiKeyId: keyPrincipal.id, remoteAddress: request.ip },
    ).catch(() => {
      // Registry records error and closes socket on initialize failure
    })
  })

  // ---- Unified Web UI endpoints ----

  const authorizeNativeTools = (request: FastifyRequest, reply: FastifyReply) => {
    const owner = verifyTokenAgainstDigests(extractBearerToken(request.headers.authorization), nativeToolDigests)?.id
    if (owner && isCurrentOwner(owner)) return owner
    void reply.code(401).send({ error: 'unauthorized', message: 'Mais Bot 工具令牌无效。' })
  }
  const botSessionAccess = await registerBotSessionRoutes(app, config, registry, personalOwner, authorizeNativeTools)

  function groupIdentityOf(request: FastifyRequest, reply: FastifyReply): GroupIdentity | undefined {
    void reply.header('cache-control', 'no-store')
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return undefined
    const session = auth.session
    if (!session) {
      void reply.code(401).send({ error: 'user_session_required', message: '请使用个人账户登录后使用群聊。' })
      return undefined
    }
    const current = userStore.getUser(session.username)
    if (!current || current.createdAt !== session.userCreatedAt || !isCurrentOwner(nativeWebOwner(current.username, current.createdAt))) {
      void reply.code(401).send({ error: 'unauthorized' })
      return undefined
    }
    const runtimeOwner = nativeOwnerForSession(session)
    if (!runtimeOwner) {
      void reply.code(403).send({ error: 'native_web_unassigned', message: '当前账号未绑定主 Bot 运行时。' })
      return undefined
    }
    return {
      creatorOwner: nativeWebOwner(current.username, current.createdAt),
      runtimeOwner,
      label: current.displayName || current.username,
    }
  }

  function groupIdentityForUsername(username: string): GroupIdentity | undefined {
    const current = userStore.getUser(username)
    if (!current || !isCurrentOwner(nativeWebOwner(current.username, current.createdAt))) return undefined
    const owner = nativeWebOwner(current.username, current.createdAt)
    const shared = current.role === 'admin' ? nativeWeb?.sharedOwner(owner) : undefined
    const runtimeOwner = (shared && isCurrentOwner(shared)) ? shared : owner
    return {
      creatorOwner: owner,
      runtimeOwner,
      label: current.displayName || current.username,
    }
  }

  function groupOrExternalIdentityOf(request: FastifyRequest, reply: FastifyReply): GroupIdentity | undefined {
    if (!hasExternalApiKeyCredential(request.headers)) return groupIdentityOf(request, reply)
    void reply.header('cache-control', 'no-store')
    const record = externalApiKeyStore.verify(extractExternalApiKey(request.headers) ?? '')
    if (!record) {
      void reply.code(401).send({ error: 'invalid_api_key', message: '外部 API Key 无效或已撤销。' })
      return undefined
    }
    const base = groupIdentityForUsername(record.username)
    if (!base) {
      void reply.code(401).send({ error: 'invalid_api_key', message: 'API Key 绑定的账号不可用。' })
      return undefined
    }
    return { ...base, label: `${base.label}（API·${record.name.slice(0, 16)}）` }
  }

  await registerGroupChatRoutes(app, {
    config,
    registry,
    botAccess: botSessionAccess,
    runtimeFor: owner => nativeWeb?.runtime(owner),
    identityOf: groupOrExternalIdentityOf,
    authorizeToolsOwner: authorizeNativeTools,
  })

  // Key management requires an interactive login session (an external API key cannot mint or revoke keys).
  const externalKeyManagerSession = (request: FastifyRequest, reply: FastifyReply): { username: string; creatorOwner: string } | undefined => {
    const identity = groupIdentityOf(request, reply)
    if (!identity) return undefined
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok || !auth.session) return undefined
    return { username: auth.session.username, creatorOwner: identity.creatorOwner }
  }

  app.get('/api/external-api-keys', async (request, reply) => {
    const session = externalKeyManagerSession(request, reply)
    if (!session) return
    return { available: externalApiKeyStore.enabled, keys: externalApiKeyStore.listForCreator(session.creatorOwner) }
  })

  app.post('/api/external-api-keys', async (request, reply) => {
    const session = externalKeyManagerSession(request, reply)
    if (!session) return
    if (!externalApiKeyStore.enabled) {
      return reply.code(503).send({ error: 'external_api_keys_disabled', message: '未配置 usersFile 或 externalApiKeysFile，无法持久化外部 API Key。' })
    }
    const parsed = z.strictObject({ name: z.string().trim().min(1).max(60) }).safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_external_api_key', message: '请填写 1–60 字符的 Key 名称。' })
    const { apiKey, info } = externalApiKeyStore.create({
      name: parsed.data.name,
      username: session.username,
      creatorOwner: session.creatorOwner,
    })
    return reply.code(201).send({ apiKey, key: info })
  })

  app.delete<{ Params: { id: string } }>('/api/external-api-keys/:id', async (request, reply) => {
    const session = externalKeyManagerSession(request, reply)
    if (!session) return
    if (!externalApiKeyStore.deleteForCreator(request.params.id, session.creatorOwner)) {
      return reply.code(404).send({ error: 'external_api_key_not_found', message: 'API Key 不存在或已删除。' })
    }
    return { ok: true }
  })

  function taskJournal(reply: FastifyReply) {
    const journal = coordination?.journal
    if (!journal || !coordinator?.allows('taskBoard')) {
      void reply.code(503).send({ error: 'task_board_unavailable', message: 'Mais 待办服务未启用。' })
      return
    }
    return journal
  }

  app.get('/api/mais-bot/todos', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    const owner = nativeWebIdentity(request)
    if (!owner) return reply.code(401).send({ error: 'unauthorized' })
    const journal = taskJournal(reply)
    if (journal) return { tasks: journal.listTasks(owner, undefined, true) }
  })

  const nativeTaskFields = z.strictObject({
    title: z.string().trim().min(1).max(160),
    details: z.string().max(4000).optional(),
    confirmation: z.enum(MAIS_TASK_CONFIRMATIONS),
  })
  app.get('/api/native-tools/tasks', async (request, reply) => {
    const owner = authorizeNativeTools(request, reply)
    if (!owner) return
    const journal = taskJournal(reply)
    if (journal) return { tasks: journal.listTasks(owner, undefined, true) }
  })
  app.post('/api/native-tools/tasks', { bodyLimit: 24_000 }, async (request, reply) => {
    const owner = authorizeNativeTools(request, reply)
    if (!owner) return
    const journal = taskJournal(reply)
    if (!journal) return
    const body = nativeTaskFields.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_task' })
    const task = journal.createTask(owner, body.data)
    try { iosPush?.newTodo(owner, task.taskId) }
    catch { process.stderr.write('Mais iOS Todo notification could not be queued\n') }
    return reply.code(201).send({ task })
  })
  app.patch<{ Params: { taskId: string } }>('/api/native-tools/tasks/:taskId', { bodyLimit: 24_000 }, async (request, reply) => {
    const owner = authorizeNativeTools(request, reply)
    if (!owner) return
    const journal = taskJournal(reply)
    if (!journal) return
    const taskId = z.uuid().safeParse(request.params.taskId)
    const body = nativeTaskFields.partial().extend({
      confirmation: z.enum(MAIS_TASK_CONFIRMATIONS).nullable().optional(),
      status: z.enum(MAIS_TASK_STATUSES).optional(),
    }).safeParse(request.body)
    if (!taskId.success || !body.success || Object.keys(body.data).length === 0) {
      return reply.code(400).send({ error: 'invalid_task_update' })
    }
    if (!journal.task(owner, taskId.data)) return reply.code(404).send({ error: 'task_not_found' })
    return { task: journal.updateTask(owner, { taskId: taskId.data, ...body.data }) }
  })

  app.get('/api/nodes', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    return { nodes: registry.listNodes() }
  })

  async function runAcpPluginUpdateNotifications() {
    const targetVersion = latestAcpPluginVersion(staticRoot)
    if (!targetVersion) return undefined

    const candidates = registry.listNodes().filter(node =>
      node.agentInfo?.name === 'dsh-plugin-acp' && isAcpPluginVersionOlder(node.agentInfo.version, targetVersion),
    )
    const results = await Promise.all(candidates.map(async node => {
      const conn = registry.getConnection(node.serverId)
      if (!conn) return { serverId: node.serverId, status: 'failed' as const, reason: 'node_offline' }
      if (acpPluginUpdateInFlight.has(node.serverId)) {
        return { serverId: node.serverId, status: 'failed' as const, reason: 'update_in_progress' }
      }

      acpPluginUpdateInFlight.add(node.serverId)
      try {
        const created = await untilAbort(
          conn.callRpc('session.create', {}, randomUUID()),
          AbortSignal.timeout(10_000),
        )
        if (!created.result.ok) {
          acpPluginUpdateInFlight.delete(node.serverId)
          return { serverId: node.serverId, status: 'failed' as const, reason: 'session_create_failed' }
        }
        const value = created.result.value as { sessionId?: unknown }
        if (typeof value?.sessionId !== 'string' || !value.sessionId) {
          acpPluginUpdateInFlight.delete(node.serverId)
          return { serverId: node.serverId, status: 'failed' as const, reason: 'session_create_failed' }
        }
        if (registry.getConnection(node.serverId) !== conn) {
          acpPluginUpdateInFlight.delete(node.serverId)
          return { serverId: node.serverId, status: 'failed' as const, reason: 'node_offline' }
        }

        const sessionId = value.sessionId
        const prompt = [
          'Mais 后台管理员已触发本机 ACP 插件更新。',
          `请使用当前 DSH Profile 的插件管理器，将 @dsh-hub/dsh-plugin-acp 更新到 ${targetVersion}。`,
          `安装包路径为当前 Mais 连接配置的 hubUrl 下的 /plugins/dsh-plugin-acp-${targetVersion}.tgz。`,
          '保留已有的 Mais 连接地址、API Key 和其他插件。若 DSH 要求重启才能启用新版本，请按当前 Profile 的正常方式完成重启。',
          '完成后核验实际安装版本，并在本会话报告成功或失败。',
        ].join('\n')
        acpPluginUpdateInFlight.add(node.serverId)
        void conn.callRpc('session.prompt', {
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: prompt }],
        }, randomUUID()).then(result => {
          if (!result.result.ok) {
            app.log.warn({ serverId: node.serverId, sessionId }, 'ACP plugin update prompt was rejected')
          }
          acpPluginUpdateInFlight.delete(node.serverId)
        }, error => {
          app.log.warn({ serverId: node.serverId, sessionId, error }, 'ACP plugin update prompt did not complete')
          acpPluginUpdateInFlight.delete(node.serverId)
        })
        return { serverId: node.serverId, sessionId, status: 'started' as const }
      } catch {
        acpPluginUpdateInFlight.delete(node.serverId)
        return { serverId: node.serverId, status: 'failed' as const, reason: 'session_create_failed' }
      }
    }))

    return {
      targetVersion,
      notified: results.filter(result => result.status === 'started'),
      failed: results.filter(result => result.status === 'failed'),
      upToDate: registry.listNodes().filter(node =>
        node.agentInfo?.name === 'dsh-plugin-acp' && !isAcpPluginVersionOlder(node.agentInfo.version, targetVersion),
      ).length,
    }
  }

  async function sendAcpPluginUpdateResult(reply: FastifyReply) {
    const result = await runAcpPluginUpdateNotifications()
    if (!result) {
      return reply.code(503).send({
        error: 'acp_plugin_package_missing',
        message: '静态插件目录中没有可下载的 ACP 插件安装包，请先构建并发布插件包。',
      })
    }
    return result
  }

  app.post('/api/nodes/acp-plugin-update-notifications', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    const admin = auth.session && userStore.getUser(auth.session.username)
    if (admin?.role !== 'admin' || admin.createdAt !== auth.session?.userCreatedAt) {
      return reply.code(403).send({ error: 'admin_required', message: '仅管理员可以通知 ACP 插件更新。' })
    }
    return sendAcpPluginUpdateResult(reply)
  })

  app.post('/api/native-tools/acp-plugin-update-notifications', async (request, reply) => {
    const owner = authorizeNativeTools(request, reply)
    if (!owner) return
    const [username, userCreatedAt] = JSON.parse(owner) as [string, string]
    const admin = userStore.getUser(username)
    if (admin?.role !== 'admin' || admin.createdAt !== userCreatedAt) {
      return reply.code(403).send({ error: 'admin_required', message: '仅管理员可以通知 ACP 插件更新。' })
    }
    return sendAcpPluginUpdateResult(reply)
  })

  app.post('/api/nodes', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const parsed = addNodeBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    const node = registry.registerForwardNode(parsed.data)
    return { node }
  })

  app.post<{ Params: { serverId: string } }>('/api/nodes/:serverId/revoke-trust', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const revoked = registry.revokeTrust(request.params.serverId)
    if (!revoked) return reply.code(404).send({ error: 'trusted_node_not_found' })
    return { revoked: true }
  })

  app.patch<{ Params: { serverId: string } }>('/api/nodes/:serverId', async (request, reply) => {
    const auth = authenticateWebCaller(request, reply, config, userStore, sessionManager)
    if (!auth.ok) return
    const parsed = updateNodeBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    if (parsed.data.allowSubBots !== undefined) {
      const admin = auth.session && userStore.getUser(auth.session.username)
      if (admin?.role !== 'admin' || admin.createdAt !== auth.session?.userCreatedAt) {
        return reply.code(403).send({ error: 'admin_required', message: '仅管理员可以设置子 Bot 权限。' })
      }
    }
    const node = registry.updateNode(request.params.serverId, parsed.data)
    if (!node) return reply.code(404).send({ error: 'node_not_found' })
    if (parsed.data.displayName !== undefined && apiKeyStore.enabled) {
      apiKeyStore.renameByNodeId(request.params.serverId, parsed.data.displayName)
    }
    return { node }
  })

  app.delete<{ Params: { serverId: string } }>('/api/nodes/:serverId', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const removed = registry.removeNode(request.params.serverId)
    if (!removed) return reply.code(404).send({ error: 'node_not_found' })
    return { removed: true }
  })

  app.get('/api/sessions', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const parsed = sessionListQuerySchema.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_query', message: 'Invalid serverId' })
    const { serverId } = parsed.data
    if (serverId !== undefined && !requireOnlineConnection(registry, serverId, reply)) return
    return registry.listAllSessions(serverId)
  })

  app.post<{ Params: { serverId: string } }>('/api/nodes/:serverId/rpc', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const parsed = rpcBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }

    const serverId = request.params.serverId
    const conn = registry.getConnection(serverId)
    if (!conn) {
      const info = registry.getNodeInfo(serverId)
      if (!info) return reply.code(404).send({ error: 'node_not_found', serverId })
      if (parsed.data.method === 'session.prompt' && registry.supportsOfflinePrompts(serverId)) {
        const payload = parsed.data.payload as { sessionId?: unknown; mode?: unknown; content?: unknown } | null
        const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
        if (!sessionId) return reply.code(400).send({ error: 'invalid_request', message: 'sessionId is required' })
        const rawContent = Array.isArray(payload?.content) ? payload.content : []
        if (rawContent.length === 0 || rawContent.some(part => (
          !part || typeof part !== 'object' || (part as { type?: unknown }).type !== 'text'
        ))) {
          return reply.code(400).send({
            error: 'offline_prompt_text_only',
            message: '离线排队仅支持文本消息，请在节点上线后发送附件。',
          })
        }
        if (payload?.mode === 'steer') {
          return reply.code(409).send({
            error: 'offline_queue_only',
            message: '离线节点仅支持排队发送，不能中途插话。',
          })
        }
        const promptBlocks = buildAcpPromptBlocks(payload?.content)
        const text = promptBlocks.map(block => extractAcpContentText(block)).filter(Boolean).join('\n')
        if (!text.trim()) return reply.code(400).send({ error: 'invalid_request', message: 'Prompt content is empty' })
        const rpcId = parsed.data.rpcId ?? randomUUID()
        try {
          registry.enqueuePrompt(serverId, sessionId, text, rpcId)
        } catch (error) {
          return reply.code(409).send({
            error: 'prompt_conflict',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return { rpcId, result: { ok: true, value: { accepted: true, queued: true } } }
      }
      return reply.code(503).send({ error: 'node_offline', serverId, status: info.status })
    }

    if (parsed.data.method === 'session.prompt') {
      const sessionId = (parsed.data.payload as { sessionId?: unknown } | null)?.sessionId
      if (typeof sessionId === 'string' && conn.hasCoordinatorPrompt(sessionId)) {
        return reply.code(409).send({ error: 'session_busy', message: '该子会话正在执行主 Agent 的任务。' })
      }
    }

    const rpcId = parsed.data.rpcId ?? randomUUID()
    return conn.callRpc(parsed.data.method, parsed.data.payload, rpcId)
  })

  app.post<{ Params: { serverId: string } }>('/api/nodes/:serverId/typert', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const conn = requireOnlineConnection(registry, request.params.serverId, reply)
    if (!conn) return
    if (!conn.isDshNode) {
      return reply.code(400).send({ error: 'dsh_extension_unsupported' })
    }
    const parsed = typertBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    return conn.callDshTypert(parsed.data.endpoint, parsed.data.args)
  })

  app.post<{ Params: { serverId: string } }>('/api/nodes/:serverId/respond', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const conn = requireOnlineConnection(registry, request.params.serverId, reply)
    if (!conn) return
    const parsed = respondBodySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues })
    }
    return conn.respond(parsed.data as DshRespondExtParams)
  })

  app.get<{
    Params: { serverId: string }
    Querystring: { sessionId?: string; includeDescendants?: string }
  }>('/api/nodes/:serverId/session.export', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
    const conn = requireOnlineConnection(registry, request.params.serverId, reply)
    if (!conn) return
    if (!conn.isDshNode) {
      return reply.code(400).send({ error: 'dsh_extension_unsupported' })
    }
    const sessionId = request.query.sessionId
    if (!sessionId) {
      return reply.code(400).send({ error: 'sessionId query parameter is required' })
    }
    const includeDescendants = request.query.includeDescendants !== 'false'
    const exported = await conn.exportSessionLog(sessionId, includeDescendants)
    const buffer = Buffer.from(exported.dataBase64, 'base64')
    return reply
      .header('content-type', exported.contentType)
      .header('content-disposition', `attachment; filename="${exported.filename}"`)
      .send(buffer)
  })

  app.get<{
    Params: { serverId: string }
    Querystring: Record<string, unknown>
  }>('/api/nodes/:serverId/media', async (request, reply) => {
    if (!authenticateWebCaller(request, reply, config, userStore, sessionManager, true).ok) return
    const conn = requireOnlineConnection(registry, request.params.serverId, reply)
    if (!conn) return
    if (!conn.isDshNode) {
      return reply.code(400).send({ error: 'dsh_extension_unsupported' })
    }
    const q = request.query ?? {}
    const sessionId = typeof q.sessionId === 'string' ? q.sessionId.trim() : ''
    if (!sessionId) {
      return reply.code(400).send({ error: 'invalid_request', message: 'sessionId query parameter is required' })
    }

    if (typeof q.attachmentId === 'string' && q.attachmentId.trim()) {
      const attachment = parseAttachmentQuery(q)
      if (!attachment) {
        return reply.code(400).send({ error: 'invalid_attachment_query' })
      }
      const res = await conn.callDshTypert('session/attachment', {
        request: { sessionId, attachment },
      })
      if (!res.ok) {
        request.log.warn(
          { serverId: request.params.serverId, sessionId, code: res.error?.code, message: res.error?.message },
          'node media fetch failed',
        )
        const status = res.error?.code === 'session/attachment-invalid' ? 404 : 502
        return reply.code(status).send({ error: res.error?.code ?? 'media_fetch_failed', message: res.error?.message })
      }
      const rawData = (res.value as { data?: unknown } | undefined)?.data
      const buffer = decodeTypertBytes(rawData)
      if (!buffer) {
        return reply.code(502).send({ error: 'invalid_media_payload' })
      }
      if (buffer.byteLength > MAX_IMAGE_BYTES) {
        return reply.code(413).send({ error: 'media_too_large' })
      }
      return reply
        .headers(MEDIA_SECURITY_HEADERS)
        .header('content-type', attachment.mediaType)
        .header('cache-control', 'private, max-age=31536000, immutable')
        .send(buffer)
    }

    const filePath = typeof q.path === 'string' ? q.path.trim() : ''
    if (!filePath || filePath.includes('\0')) {
      return reply.code(400).send({ error: 'invalid_request', message: 'path or attachmentId is required' })
    }
    const mime = imageMimeForPath(filePath)
    if (!mime) {
      return reply.code(400).send({ error: 'unsupported_media_type' })
    }
    const res = await conn.callDshTypert('workspaceFiles/readBytes', {
      workspaceFileScopeId: sessionId,
      path: filePath,
      options: {},
    })
    if (!res.ok) {
      request.log.warn(
        { serverId: request.params.serverId, sessionId, code: res.error?.code, message: res.error?.message },
        'node media fetch failed',
      )
      const code = res.error?.code
      const status = code === 'workspace-file/too-large'
        ? 413
        : (code === 'workspace-file/not-found' || code === 'gateway/lookup-not-found' ? 404 : 502)
      return reply.code(status).send({ error: code ?? 'media_fetch_failed', message: res.error?.message })
    }
    const rawData = (res.value as { data?: unknown } | undefined)?.data
    const buffer = decodeTypertBytes(rawData)
    if (!buffer) {
      return reply.code(502).send({ error: 'invalid_media_payload' })
    }
    if (buffer.byteLength > MAX_IMAGE_BYTES) {
      return reply.code(413).send({ error: 'media_too_large' })
    }
    return reply
      .headers(MEDIA_SECURITY_HEADERS)
      .header('content-type', mime)
      .header('cache-control', 'private, max-age=300')
      .send(buffer)
  })

  // Standard ACP passthrough for explicit ACP callers or pure-ACP nodes
  app.post<{ Params: { serverId: string; method: string } }>(
    '/api/nodes/:serverId/acp',
    async (request, reply) => {
      if (!authenticateWebCaller(request, reply, config, userStore, sessionManager).ok) return
      const conn = requireOnlineConnection(registry, request.params.serverId, reply)
      if (!conn) return
      const body = request.body as { method?: string; params?: Record<string, unknown> }
      if (!body?.method) return reply.code(400).send({ error: 'method is required' })
      const params = (body.params ?? {}) as Record<string, unknown>

      switch (body.method) {
        case 'session/list':
          return conn.listSessions(params as never)
        case 'session/new':
          return conn.newSession(params as never)
        case 'session/load':
          return conn.loadSession(params as never)
        case 'session/resume':
          return conn.resumeSession(params as never)
        case 'session/close':
          return conn.closeSession(params as never)
        case 'session/fork':
          return conn.forkSession(params as never)
        case 'session/prompt':
          if (typeof params['sessionId'] === 'string' && conn.hasCoordinatorPrompt(params['sessionId'])) {
            return reply.code(409).send({ error: 'session_busy', message: '该子会话正在执行主 Agent 的任务。' })
          }
          return conn.prompt(params as never)
        case 'session/cancel':
          await conn.cancel(String(params['sessionId'] ?? ''))
          return { cancelled: true }
        case 'session/set_mode':
          return conn.setSessionMode(params as never)
        case 'session/set_config_option':
          return conn.setSessionConfigOption(params as never)
        default:
          return reply.code(400).send({ error: `Unsupported ACP method: ${body.method}` })
      }
    },
  )

  // Unified real-time WebSocket stream to the Web UI
  app.get('/api/events', {
    websocket: true,
    preValidation: async (request, reply) => {
      if (!authenticateWebCaller(request, reply, config, userStore, sessionManager, true).ok) return reply
    },
  }, (socket) => {
    const filter: UiSubscriptionFilter = {}

    // Send initial node inventory snapshot immediately on connect
    for (const node of registry.listNodes()) {
      const initial: HubDownlinkEvent = {
        serverId: node.serverId,
        channel: 'hub',
        frame: { type: 'hub/node-status', node },
      }
      socket.send(JSON.stringify(initial))
    }

    const unsubscribe = registry.subscribe((event) => {
      if (socket.readyState !== 1) return
      if (!matchesUiFilter(event, filter)) return
      socket.send(JSON.stringify(event))
    })

    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string
          serverIds?: string[] | null
          sessionIds?: string[] | null
        }
        if (msg.type === 'subscribe') {
          filter.serverIds = Array.isArray(msg.serverIds) ? new Set(msg.serverIds) : undefined
          filter.sessionIds = Array.isArray(msg.sessionIds) ? new Set(msg.sessionIds) : undefined
        }
      } catch {
        // Ignore malformed client control frames
      }
    })

    socket.once('close', () => {
      unsubscribe()
    })
  })

  // Optional static Vue 3 Web UI serving
  if (staticRoot) {
    const indexHtmlPath = join(staticRoot, 'index.html')
    let lastGoodIndexHtml = readFileSync(indexHtmlPath)
    const mimeMap: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
      '.ico': 'image/x-icon',
      '.woff2': 'font/woff2',
      '.tgz': 'application/gzip',
      '.md': 'text/markdown; charset=utf-8',
    }
    app.get('/*', async (request, reply) => {
      const urlPath = (request.url.split('?')[0] ?? '/').replace(/^\/+/, '')
      if (urlPath.startsWith('api/') || urlPath.startsWith('v1/')) {
        return reply.code(404).send({ error: 'not_found' })
      }
      const candidate = resolve(staticRoot, normalize(urlPath))
      if (urlPath && candidate.startsWith(staticRoot) && existsSync(candidate) && statSync(candidate).isFile()) {
        const mime = mimeMap[extname(candidate)] ?? 'application/octet-stream'
        return reply.type(mime).send(readFileSync(candidate))
      }
      if (urlPath && (urlPath.startsWith('assets/') || extname(urlPath) !== '')) {
        return reply.code(404).send({ error: 'not_found' })
      }
      try {
        lastGoodIndexHtml = readFileSync(indexHtmlPath)
      } catch {
        // Serve last known good shell if a concurrent build is mid-write.
      }
      return reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(lastGoodIndexHtml)
    })
  }

  return { app, registry, userStore, apiKeyStore }
}

function latestAcpPluginVersion(staticRoot: string | undefined): string | undefined {
  if (!staticRoot) return undefined
  const pluginsDir = join(staticRoot, 'plugins')
  if (!existsSync(pluginsDir)) return undefined
  try {
    const versions = readdirSync(pluginsDir)
      .filter(name => {
        const path = join(pluginsDir, name)
        return /^dsh-plugin-acp-\d+\.\d+\.\d+\.tgz$/.test(name)
          && existsSync(path)
          && statSync(path).isFile()
      })
      .map(name => /^dsh-plugin-acp-(\d+\.\d+\.\d+)\.tgz$/.exec(name)?.[1])
      .filter((version): version is string => version !== undefined)
    return versions.sort(compareAcpPluginVersions).at(-1)
  } catch {
    return undefined
  }
}

function isAcpPluginVersionOlder(installed: string | undefined, target: string): boolean {
  if (!installed) return true
  const installedMatch = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(installed)
  if (!installedMatch) return true
  const comparison = compareAcpPluginVersions(`${installedMatch[1]}.${installedMatch[2]}.${installedMatch[3]}`, target)
  return comparison < 0 || (comparison === 0 && installedMatch[4] !== undefined)
}

function compareAcpPluginVersions(left: string, right: string): number {
  const leftParts = left.split('.').map(Number)
  const rightParts = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const delta = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (delta !== 0) return delta
  }
  return 0
}

function resolveStaticRoot(explicitDir?: string): string | undefined {
  if (explicitDir && existsSync(join(explicitDir, 'index.html'))) {
    return resolve(explicitDir)
  }
  const monorepoUiDist = resolve(process.cwd(), 'packages/web-ui/dist')
  if (existsSync(join(monorepoUiDist, 'index.html'))) {
    return monorepoUiDist
  }
  return undefined
}

