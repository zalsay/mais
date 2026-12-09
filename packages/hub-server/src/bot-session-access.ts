import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { extractBearerToken, sha256Hex, verifyTokenAgainstDigests } from '@dsh-hub/protocol'
import { z } from 'zod'
import { BotDispatchLedger, type DispatchReceipt } from './bot-dispatch-ledger.js'
import type { BotSessionGrant, HubServerConfig } from './config.js'
import type { MaisBotSummary } from './coordinator.js'
import type { NodeRegistry } from './node-registry.js'
import { untilAbort } from './until-abort.js'

const id = z.string().trim().min(1).max(128)
const builtinPrefix = 'mais_builtin:'
const shareId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const access = z.array(z.strictObject({
  id: id.refine(value => !value.startsWith(builtinPrefix)), sha256: z.string().regex(/^[a-f0-9]{64}$/), manageFromWeb: z.boolean().optional(),
  sessions: z.array(z.strictObject({ shareId, serverId: id, sessionId: id, label: z.string().trim().min(1).max(128).optional(),
    canRead: z.boolean().optional(), canSend: z.boolean().optional(), expiresAt: z.iso.datetime().optional() })).max(100),
})).max(100)
const targetSchema = z.strictObject({ serverId: id, sessionId: id })
const readQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(30).default(15) })
const requestIdShape = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
const sendBody = z.strictObject({ text: z.string().trim().min(1).max(4000).refine(text => !text.startsWith('/')), requestId: requestIdShape.optional() })
export const joinedMessageInput = sendBody.extend({ shareId: shareId.describe('Share ID from list_bots, not a workerId or serverId.') })
const historyShape = z.object({ events: z.array(z.unknown()), hasMore: z.boolean().optional() })
const eventShape = z.object({ event: z.object({ seq: z.number(), type: z.string(), data: z.record(z.string(), z.unknown()) }) })
const recordShape = z.object({ content: z.array(z.unknown()) })
const textShape = z.object({ type: z.literal('text'), text: z.string() })

function active(grant: BotSessionGrant): boolean {
  return grant.expiresAt === undefined || Date.parse(grant.expiresAt) > Date.now()
}

function briefHistory(events: unknown[], limit: number) {
  const messages: Array<{ seq: number; role: 'user' | 'assistant'; text: string }> = []
  let remaining = 24_000
  let truncated = false
  for (let i = events.length - 1; i >= 0; i--) {
    const res = eventShape.safeParse(events[i])
    if (!res.success) continue
    const { seq, type, data } = res.data.event
    const role = type === 'user/message' ? 'user' : type === 'assistant/message' ? 'assistant' : undefined
    if (!role) continue
    if (role === 'user' && (data.source as { kind?: unknown } | null)?.kind !== 'user') continue
    const record = recordShape.safeParse(role === 'user' ? data : data.message)
    if (!record.success) continue
    let text = ''
    for (const block of record.data.content) {
      const parsed = textShape.safeParse(block)
      if (!parsed.success) continue
      const take = Math.max(0, Math.min(4000 - text.length, remaining))
      text += parsed.data.text.slice(0, take)
      if (parsed.data.text.length > take) truncated = true
      remaining -= Math.min(parsed.data.text.length, take)
    }
    if (text) messages.push({ seq, role, text })
    if (remaining === 0 || messages.length >= limit) { truncated ||= i > 0; break }
  }
  return { messages: messages.reverse(), truncated }
}

type OwnerAuthorizer = (request: FastifyRequest, reply: FastifyReply) => string | undefined
type SendResult = { statusCode: number; body: object }
export type SendJoinedMessage = (owner: string, share: string, body: unknown, reauthorize: () => boolean) => Promise<SendResult>

function sendResult(statusCode: number, body: object): SendResult {
  return { statusCode, body }
}

function sendResponse(reply: FastifyReply, result: SendResult) {
  return reply.sent ? reply : reply.code(result.statusCode).send(result.body)
}

function builtInRoster(owner: string): SessionRoster {
  return { id: `${builtinPrefix}${sha256Hex(owner)}`, sessions: [], manageFromWeb: true }
}

interface SessionRoster {
  readonly id: string
  readonly sessions: readonly BotSessionGrant[]
  readonly manageFromWeb?: boolean
}

/** Sessions the user joined into the built-in Mais Bot; the source of truth for "my Bots". */
export function joinedBotsFor(ledger: BotDispatchLedger | undefined, registry: NodeRegistry, owner: string): MaisBotSummary[] {
  if (!ledger) return []
  return ledger.listGrants(builtInRoster(owner).id)
    .filter(grant => active(grant) && (grant.canRead !== false || grant.canSend === true))
    .map(grant => ({
      shareId: grant.shareId,
      label: grant.label ?? grant.sessionId,
      serverId: grant.serverId,
      sessionId: grant.sessionId,
      online: Boolean(registry.getConnection(grant.serverId)),
      canSend: grant.canSend === true,
    }))
}

export async function registerBotSessionRoutes(app: FastifyInstance, config: HubServerConfig, registry: NodeRegistry,
  authorizeOwner: OwnerAuthorizer, publishRoster: (list: (owner: string) => MaisBotSummary[]) => void,
  authorizeToolsOwner: OwnerAuthorizer): Promise<{ sendJoinedMessage: SendJoinedMessage }> {
  const bots = access.parse(config.botSessionAccess ?? [])
  if (bots.length && !config.usersFile?.trim() && config.webTokenDigests.length === 0) {
    throw new Error('Bot session access requires authentication on the Hub web/API endpoints')
  }
  if (new Set(bots.map(bot => bot.id)).size !== bots.length || new Set(bots.map(bot => bot.sha256)).size !== bots.length
    || bots.some(bot => bot.sessions.length !== new Set(bot.sessions.map(grant => grant.shareId)).size
      || [...config.webTokenDigests, ...config.apiKeyDigests, ...config.nodeTokenDigests].some(key => key.sha256.toLowerCase() === bot.sha256))) {
    throw new Error('Bot session access requires unique identities, token digests and per-Bot share IDs; do not reuse other credentials')
  }
  const ledgerPath = config.botDispatchLedgerFile?.trim()
  const managedBots = bots.filter(bot => bot.manageFromWeb)
  if (managedBots.length > 1 || (managedBots.length && (!config.usersFile?.trim() || !ledgerPath))) {
    throw new Error('Legacy external web grants require one managed Bot, personal accounts, and botDispatchLedgerFile')
  }
  if (bots.some(bot => bot.sessions.some(grant => grant.canSend)) && !ledgerPath) {
    throw new Error('Bot send grants require botDispatchLedgerFile')
  }
  // The same ledger serves both rosters. Personal installations get a private
  // sidecar automatically; external send grants still require explicit configuration.
  const usersFile = config.usersFile?.trim()
  const ledger = ledgerPath
    ? await BotDispatchLedger.open(ledgerPath)
    : usersFile
      ? await BotDispatchLedger.open(`${usersFile}.mais-bot.sqlite`).catch(error => {
        // Optional personal rosters must not prevent ordinary Hub access.
        app.log.error({ err: error }, 'Could not open the built-in Mais Bot ledger')
        return undefined
      })
      : undefined
  if (ledger) app.addHook('onClose', async () => ledger.close())

  function grants(bot: SessionRoster): BotSessionGrant[] {
    const fromConfig = bot.sessions
    if (!bot.manageFromWeb || !ledger) return [...fromConfig]
    return [...fromConfig, ...ledger.listGrants(bot.id).filter(grant => !fromConfig.some(fixed =>
      fixed.shareId === grant.shareId || (fixed.serverId === grant.serverId && fixed.sessionId === grant.sessionId)))]
  }

  function isAllowed(bot: SessionRoster, grant: BotSessionGrant, action: 'read' | 'send'): boolean {
    const current = grants(bot).find(item => item.shareId === grant.shareId && item.serverId === grant.serverId && item.sessionId === grant.sessionId)
    return Boolean(current && active(current) && (action === 'read' ? current.canRead !== false : current.canSend === true))
  }

  publishRoster(owner => joinedBotsFor(ledger, registry, owner))

  function serializeGrant(grant: BotSessionGrant) {
    return {
      shareId: grant.shareId,
      serverId: grant.serverId,
      sessionId: grant.sessionId,
      label: grant.label ?? grant.sessionId,
      online: Boolean(registry.getConnection(grant.serverId)),
      canSend: grant.canSend === true,
      source: 'web' as const,
    }
  }

  async function sendToGrant(bot: SessionRoster, grant: BotSessionGrant, rawBody: unknown, reauthorize: () => boolean): Promise<SendResult> {
    if (grant.canSend !== true) return sendResult(403, { error: 'bot_session_read_only', message: '此共享会话未授权发送消息。' })
    const body = sendBody.safeParse(rawBody)
    if (!body.success) return sendResult(400, { error: 'invalid_message', message: '仅支持普通文本和合法请求 ID，不能发送斜杠命令或指定派送模式。' })
    if (!ledger) return sendResult(503, { error: 'dispatch_ledger_unavailable' })
    const attempt = { ...grant, botId: bot.id, requestId: body.data.requestId ?? randomUUID(), text: body.data.text }
    let claimed = false
    let accepted = false
    try {
      const existing = ledger.lookup(attempt)
      if (existing) return resultForLookup(grant.shareId, attempt.requestId, existing)
      const conn = registry.getConnection(grant.serverId)
      if (!conn) return sendResult(503, { error: 'node_offline', message: '远程节点离线。' })
      const signal = AbortSignal.timeout(8000)
      const known = await untilAbort(registry.listAllSessions(grant.serverId), signal)
      if (known.errors.length || registry.getConnection(grant.serverId) !== conn) throw new Error('Remote list unavailable')
      if (!known.items.some(item => item.sessionId === grant.sessionId)) return sendResult(404, { error: 'shared_session_missing', message: '原远程会话不存在。' })
      if (!reauthorize()) return sendResult(401, { error: 'unauthorized', message: '当前账号授权已失效。' })
      if (!isAllowed(bot, grant, 'send')) return sendResult(404, { error: 'bot_session_not_found', message: '会话授权已撤销或已过期。' })
      if (conn.hasCoordinatorPrompt(grant.sessionId)) return sendResult(409, { error: 'session_busy', message: '该会话正在为主 Agent 执行任务。' })
      signal.throwIfAborted()
      const claim = ledger.claim(attempt)
      if (claim.kind !== 'new') return resultForLookup(grant.shareId, attempt.requestId, claim)
      claimed = true
      const rpc = await untilAbort(conn.callRpc('session.prompt', {
        sessionId: grant.sessionId, mode: 'queue', content: [{ type: 'text', text: attempt.text }],
      }, claim.dispatchId), signal)
      accepted = rpc.result.ok && (rpc.result.value as { accepted?: unknown } | null)?.accepted === true
    } catch {
      if (!claimed) return sendResult(503, { requestId: attempt.requestId, error: 'dispatch_unavailable', message: '本次没有发起入队，请使用原请求 ID 查询或重试。' })
    }
    try {
      ledger.finish(attempt, accepted ? 'accepted' : 'unconfirmed')
      const receipt = ledger.read(attempt)
      if (receipt) return resultForReceipt(grant.shareId, receipt)
    } catch {
      // The intent remains durable; don't report confirmed success without a durable receipt.
    }
    return resultForReceipt(grant.shareId, { requestId: attempt.requestId, status: 'unconfirmed', updatedAt: Date.now() })
  }

  const prefix = '/api/mais-bot'
  const managePath = `${prefix}/session-access`
  function authorizeBuiltInRoster(request: FastifyRequest, reply: FastifyReply, authorize: OwnerAuthorizer = authorizeOwner) {
    void reply.header('cache-control', 'no-store')
    const owner = authorize(request, reply)
    if (!owner) return
    if (!ledger) {
      void reply.code(503).send({ error: 'dispatch_ledger_unavailable', message: 'Mais Bot 会话存储不可用。' })
      return
    }
    return { ...builtInRoster(owner), owner }
  }

  const sendJoinedMessage: SendJoinedMessage = async (owner, share, body, reauthorize) => {
    if (!reauthorize()) return sendResult(401, { error: 'unauthorized', message: '当前账号授权已失效。' })
    if (!ledger) return sendResult(503, { error: 'dispatch_ledger_unavailable', message: 'Mais Bot 会话存储不可用。' })
    const parsedShare = shareId.safeParse(share)
    if (!parsedShare.success) return sendResult(400, { error: 'invalid_share_id' })
    const bot = builtInRoster(owner)
    const grant = grants(bot).find(entry => entry.shareId === parsedShare.data && active(entry))
    if (!grant) return sendResult(404, { error: 'bot_session_not_found', message: '会话未加入 Mais Bot 或授权已过期。' })
    return sendToGrant(bot, grant, body, reauthorize)
  }

  function registerJoinedRoutes(path: string, authorize: OwnerAuthorizer, native: boolean) {
    function access(request: FastifyRequest, reply: FastifyReply) {
      return authorizeBuiltInRoster(request, reply, authorize)
    }
    app.get(path, async (request, reply) => {
      const bot = access(request, reply)
      if (!bot) return
      if (native) return { bots: joinedBotsFor(ledger, registry, bot.owner).map(({ serverId: _, sessionId: __, ...item }) => item) }
      return {
        botId: 'mais-bot',
        sessions: grants(bot)
          .filter(grant => active(grant) && (grant.canRead !== false || grant.canSend === true))
          .map(serializeGrant),
      }
    })
    app.get<{ Params: { shareId: string }; Querystring: unknown }>(`${path}/:shareId`, async (request, reply) => {
      const bot = access(request, reply)
      if (!bot) return
      const grant = findGrant(bot, request.params.shareId, reply)
      if (!grant) return
      return readFromGrant(bot, grant, request.query, reply, () => access(request, reply)?.id === bot.id)
    })
    app.post<{ Params: { shareId: string } }>(`${path}/:shareId/messages`, { bodyLimit: 32_000 }, async (request, reply) => {
      void reply.header('cache-control', 'no-store')
      const owner = authorize(request, reply)
      if (!owner) return
      const result = await sendJoinedMessage(owner, request.params.shareId, request.body, () => authorize(request, reply) === owner)
      return sendResponse(reply, result)
    })
    if (native) app.get<{ Params: { shareId: string; requestId: string } }>(`${path}/:shareId/messages/:requestId`, async (request, reply) => {
      const bot = access(request, reply)
      if (!bot) return
      const grant = findGrant(bot, request.params.shareId, reply)
      if (!grant) return
      return dispatchReceipt(bot, grant, request.params.requestId, reply)
    })
  }
  registerJoinedRoutes(`${prefix}/sessions`, authorizeOwner, false)
  registerJoinedRoutes('/api/native-tools/bots', authorizeToolsOwner, true)

  app.get(managePath, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    const parsed = targetSchema.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_session_target' })
    const target = parsed.data
    const grant = grants(bot).find(item => item.serverId === target.serverId && item.sessionId === target.sessionId)
    return { botId: 'mais-bot', shareId: grant?.shareId ?? null, canSend: Boolean(grant && active(grant) && grant.canSend),
      source: grant ? 'web' : null }
  })
  app.post(managePath, { bodyLimit: 4096 }, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    const parsed = targetSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_session_target' })
    const { serverId, sessionId } = parsed.data
    const target = { serverId, sessionId }
    const conn = connectionFor(target, reply)
    if (!conn) return
    let label = sessionId
    try {
      const snapshot = await untilAbort(registry.listAllSessions(serverId), AbortSignal.timeout(8000))
      if (snapshot.errors.length || registry.getConnection(serverId) !== conn) throw new Error('Remote list unavailable')
      const session = snapshot.items.find(item => item.sessionId === sessionId)
      if (!session) return reply.code(404).send({ error: 'shared_session_missing', message: '原远程会话不存在。' })
      label = session.title?.trim().slice(0, 128) || label
    } catch {
      return reply.code(502).send({ error: 'remote_sessions_unavailable', message: '无法核对原会话，未加入 Mais Bot。' })
    }
    if (authorizeBuiltInRoster(request, reply)?.id !== bot.id) return
    const grant = ledger!.saveGrant(bot.id, target, label, true)
    if (!grant) return reply.code(409).send({ error: 'bot_grant_limit', message: '每个账号最多可加入 100 个会话。' })
    return { botId: 'mais-bot', shareId: grant.shareId, canSend: grant.canSend === true, source: 'web', session: serializeGrant(grant) }
  })
  app.post(`${managePath}/revoke`, { bodyLimit: 4096 }, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    const parsed = targetSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_session_target' })
    ledger!.revokeGrant(bot.id, parsed.data)
    return { botId: 'mais-bot', shareId: null, canSend: false, source: null }
  })

  function authenticate(request: FastifyRequest, reply: FastifyReply) {
    void reply.header('cache-control', 'no-store')
    const token = extractBearerToken(request.headers.authorization)
    const bot = token && /^mais_share_[a-f0-9]{64}$/.test(token) ? verifyTokenAgainstDigests(token, bots) : undefined
    if (!bot) void reply.code(401).send({ error: 'invalid_bot_token', message: 'Bot 会话凭证无效。' })
    return bots.find(entry => entry.id === bot?.id)
  }
  function findGrant(bot: SessionRoster, share: string, reply: FastifyReply) {
    const grant = grants(bot).find(entry => entry.shareId === share && active(entry))
    if (!grant) void reply.code(404).send({ error: 'bot_session_not_found', message: '会话未加入，或授权已过期。' })
    return grant
  }

  function grantFor(request: FastifyRequest<{ Params: { shareId: string } }>, reply: FastifyReply) {
    const bot = authenticate(request, reply)
    if (!bot) return
    const grant = findGrant(bot, request.params.shareId, reply)
    return grant && { bot, grant }
  }
  function connectionFor(grant: Pick<BotSessionGrant, 'serverId'>, reply: FastifyReply) {
    const conn = registry.getConnection(grant.serverId)
    if (!conn) { void reply.code(503).send({ error: 'node_offline', message: '远程节点离线。' }); return }
    return conn
  }

  app.get('/api/bot-sessions', async (request, reply) => {
    const bot = authenticate(request, reply)
    if (!bot) return
    return { sessions: grants(bot).filter(grant => active(grant) && grant.canRead !== false).map(grant => ({
      shareId: grant.shareId, label: grant.label ?? grant.shareId,
      online: Boolean(registry.getConnection(grant.serverId)), canSend: grant.canSend === true,
    })) }
  })

  async function readFromGrant(bot: SessionRoster, grant: BotSessionGrant, rawQuery: unknown, reply: FastifyReply, reauthorize: () => boolean) {
    if (grant.canRead === false) return reply.code(404).send({ error: 'bot_session_not_found', message: '会话未共享或授权已过期。' })
    const query = readQuery.safeParse(rawQuery)
    if (!query.success) return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须是 1–30 的整数。' })
    const conn = connectionFor(grant, reply)
    if (!conn) return
    try {
      const signal = AbortSignal.timeout(8000)
      const meta = await untilAbort(registry.listAllSessions(grant.serverId), signal)
      if (meta.errors.length || registry.getConnection(grant.serverId) !== conn) throw new Error('Remote list unavailable')
      const session = meta.items.find(item => item.sessionId === grant.sessionId)
      if (!session) return reply.code(404).send({ error: 'shared_session_missing', message: '原远程会话不存在。' })
      if (!reauthorize()) return
      if (!isAllowed(bot, grant, 'read')) return reply.code(404).send({ error: 'bot_session_not_found', message: '会话授权已撤销或已过期。' })
      const rpc = await untilAbort(conn.callRpc('session.history', { sessionId: grant.sessionId, maxMessages: query.data.limit }, randomUUID()), signal)
      if (!rpc.result.ok) throw new Error('Remote history unavailable')
      const history = historyShape.parse(rpc.result.value)
      if (!reauthorize()) return
      if (!isAllowed(bot, grant, 'read')) return reply.code(404).send({ error: 'bot_session_not_found', message: '会话授权已撤销或已过期。' })
      const { messages, truncated } = briefHistory(history.events, query.data.limit)
      return { shareId: grant.shareId, label: grant.label ?? grant.shareId, running: session.running, messages, hasMore: Boolean(history.hasMore) || truncated }
    } catch {
      return reply.code(502).send({ error: 'remote_history_unavailable', message: '无法读取原会话历史。' })
    }
  }

  app.get<{ Params: { shareId: string }; Querystring: unknown }>('/api/bot-sessions/:shareId', async (request, reply) => {
    const allowed = grantFor(request, reply)
    if (!allowed) return
    return readFromGrant(allowed.bot, allowed.grant, request.query, reply, () => true)
  })

  function resultForReceipt(shareId: string, receipt: DispatchReceipt) {
    const result = { shareId, ...receipt, accepted: receipt.status === 'accepted' }
    if (receipt.status === 'accepted') return sendResult(202, result)
    if (receipt.status === 'sending') return sendResult(409, { ...result, error: 'dispatch_pending', message: '正在确认原请求是否入队。' })
    return sendResult(502, { ...result, error: 'remote_send_unconfirmed', message: '未确认是否入队；请核对原会话，不要自动重试。' })
  }

  function resultForLookup(shareId: string, requestId: string, lookup: NonNullable<ReturnType<BotDispatchLedger['lookup']>>) {
    if (lookup.kind === 'conflict') return sendResult(409, { requestId, error: 'request_id_conflict', message: '该请求 ID 已绑定其他内容或会话。' })
    return resultForReceipt(shareId, lookup.receipt)
  }

  function dispatchReceipt(bot: SessionRoster, grant: BotSessionGrant, requestId: string, reply: FastifyReply) {
    if (grant.canRead === false && grant.canSend !== true) return reply.code(404).send({ error: 'dispatch_not_found' })
    if (!requestIdShape.safeParse(requestId).success) return reply.code(400).send({ error: 'invalid_request_id' })
    const receipt = ledger?.read({ ...grant, botId: bot.id, requestId })
    if (!receipt) return reply.code(404).send({ error: 'dispatch_not_found' })
    return { shareId: grant.shareId, ...receipt, accepted: receipt.status === 'accepted' }
  }

  app.get<{ Params: { shareId: string; requestId: string } }>('/api/bot-sessions/:shareId/messages/:requestId', async (request, reply) => {
    const access = grantFor(request, reply)
    if (!access) return
    return dispatchReceipt(access.bot, access.grant, request.params.requestId, reply)
  })

  app.post<{ Params: { shareId: string } }>('/api/bot-sessions/:shareId/messages', { bodyLimit: 32_000 }, async (request, reply) => {
    const access = grantFor(request, reply)
    if (!access) return
    return sendResponse(reply, await sendToGrant(access.bot, access.grant, request.body, () => true))
  })
  return { sendJoinedMessage }
}
