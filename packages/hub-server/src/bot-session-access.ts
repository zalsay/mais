import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { extractBearerToken, sha256Hex, verifyTokenAgainstDigests } from '@dsh-hub/protocol'
import { z } from 'zod'
import { BotDispatchLedger, type DispatchReceipt } from './bot-dispatch-ledger.js'
import type { BotSessionGrant, HubServerConfig } from './config.js'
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
const renameTargetSchema = z.strictObject({ serverId: id, sessionId: id, name: z.string().trim().max(128) })
const readQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(30).default(15), beforeSeq: z.coerce.number().int().positive().optional() })
const requestIdShape = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
const sendBody = z.strictObject({ text: z.string().trim().min(1).max(4000).refine(text => !text.startsWith('/')), requestId: requestIdShape.optional() })
const createBotBody = z.strictObject({
  serverId: id,
  name: z.string().trim().min(1).max(40),
  role: z.string().trim().min(1).max(60),
  instructions: z.string().trim().min(1).max(2000),
})
const historyShape = z.object({ events: z.array(z.unknown()), hasMore: z.boolean().optional() })
const eventShape = z.object({ event: z.object({ seq: z.number().int().nonnegative(), type: z.string(), data: z.record(z.string(), z.unknown()) }) })
const recordShape = z.object({ source: z.object({ kind: z.string() }), content: z.array(z.unknown()) })
const textShape = z.object({ type: z.literal('text'), text: z.string() })
type HistoryEvent = z.infer<typeof eventShape>['event']
type TurnReply = { status: 'pending' | 'unavailable' } | { status: 'completed'; text: string }
const mentionRecordShape = z.strictObject({
  id: z.string().trim().min(1).max(120),
  role: z.enum(['user', 'assistant']),
  text: z.string().max(32_000),
  badge: z.string().max(200).optional(),
  thinkingAgent: z.string().max(200).optional(),
  mentionState: z.enum(['thinking', 'done', 'pending', 'error']).optional(),
  shareId: shareId.optional(),
  promptText: z.string().max(8000).optional(),
  baselineSeq: z.number().int().nonnegative().optional(),
  mentions: z.array(z.string().max(200)).max(20).optional(),
  sessionTarget: targetSchema.optional(),
  time: z.number().int().nonnegative(),
})
const mentionHistoryBody = z.strictObject({
  items: z.array(mentionRecordShape).min(1).max(50),
})
const optionalText = (maxLen: number) => z.string().trim().max(maxLen)
  .transform(value => value || undefined)
  .optional()
const optionalTimestamp = z.number().int().positive().max(8.64e15).optional()
const recentBotRecordShape = z.strictObject({
  serverId: id,
  sessionId: id,
  openedAt: z.number().int().positive().max(8.64e15),
  title: optionalText(256),
  serverName: optionalText(256),
  modelLabel: optionalText(256),
  cwd: optionalText(1024),
  summaryText: optionalText(512),
  lastMessageText: optionalText(512),
  lastMessageAt: optionalTimestamp,
  updatedAt: optionalTimestamp,
})

function active(grant: BotSessionGrant): boolean {
  return grant.expiresAt === undefined || Date.parse(grant.expiresAt) > Date.now()
}

function publicAssistantContent({ type, data }: HistoryEvent, pureAcp: boolean): unknown[] {
  if (pureAcp && type === 'assistant/chunk') {
    const chunk = data.chunk as { type?: unknown; text?: unknown } | null
    return chunk?.type === 'text-delta' && !data.fromResource ? [{ type: 'text', text: chunk.text }] : []
  }
  if (pureAcp || type !== 'assistant/message') return []
  const record = recordShape.safeParse(data.message)
  return record.success && record.data.source.kind === 'model' ? record.data.content : []
}

export function findTurnReply(history: z.infer<typeof historyShape>, dispatchId: string, pureAcp: boolean): TurnReply {
  let start: HistoryEvent | undefined
  let matched = false
  let otherPrompt = false
  let text = ''
  for (const raw of history.events) {
    const parsed = eventShape.safeParse(raw)
    if (!parsed.success) continue
    const event = parsed.data.event
    const { type, data } = event
    if (type === 'turn/start') {
      if (matched) return { status: 'unavailable' }
      start = event
      otherPrompt = false
    } else if (type === 'turn/end') {
      if (matched) {
        if (!start || start.data.turn !== data.turn || otherPrompt) return { status: 'unavailable' }
        return { status: 'completed', text: text.trim() }
      }
      start = undefined
    } else if (type === 'user/message' && !data.fromResource) {
      const source = data.source as { kind?: unknown; rpcId?: unknown } | undefined
      if (source?.kind !== 'user') continue
      if (source.rpcId === dispatchId) {
        if (!start) return { status: 'unavailable' }
        matched = true
      } else if (!pureAcp || source.rpcId !== undefined) otherPrompt = true
    } else if (matched) {
      const message = publicAssistantContent(event, pureAcp)
        .flatMap(block => {
          const parsed = textShape.safeParse(block)
          return parsed.success ? [parsed.data.text] : []
        }).join(pureAcp ? '' : '\n')
      if (message) text = pureAcp ? (text + message).slice(0, 16000) : message.slice(0, 16000)
    }
  }
  return { status: 'pending' }
}

export function briefHistory(history: z.infer<typeof historyShape>, limit: number, pureAcp: boolean, beforeSeq?: number) {
  const { events } = history
  let cursor: number | undefined
  let hasOlder = history.hasMore === true
  const messages: Array<{ seq: number; role: 'user' | 'assistant'; text: string }> = []
  let remaining = 24_000
  let truncated = false
  for (let i = events.length - 1; i >= 0; i--) {
    const res = eventShape.safeParse(events[i])
    if (!res.success) continue
    const { seq, type, data } = res.data.event
    if (beforeSeq !== undefined && seq >= beforeSeq) continue
    cursor = seq
    let role: 'user' | 'assistant' = 'assistant'
    let content: unknown[]
    if (type === 'user/message' && (data.source as { kind?: unknown } | null)?.kind === 'user' && !data.fromResource) {
      const record = recordShape.safeParse(data)
      if (!record.success) continue
      role = 'user'
      content = record.data.content
    } else {
      content = publicAssistantContent(res.data.event, pureAcp)
    }
    if (content.length === 0) continue
    let text = ''
    for (const block of content) {
      const parsed = textShape.safeParse(block)
      if (!parsed.success) continue
      const take = Math.max(0, Math.min(4000 - text.length, remaining))
      text += parsed.data.text.slice(0, take)
      if (parsed.data.text.length > take) truncated = true
      remaining -= Math.min(parsed.data.text.length, take)
    }
    if (text) messages.push({ seq, role, text })
    if (remaining === 0 || messages.length >= limit) { hasOlder ||= i > 0; break }
  }
  const hasMore = hasOlder && cursor !== undefined && cursor > 0
  return { messages: messages.reverse(), hasMore, ...(hasMore ? { nextBeforeSeq: cursor } : {}), ...(truncated ? { truncated: true } : {}) }
}

type OwnerAuthorizer = (request: FastifyRequest, reply: FastifyReply) => string | undefined
interface SessionRoster {
  readonly id: string
  readonly sessions: readonly BotSessionGrant[]
  readonly manageFromWeb?: boolean
}

export const builtinBotRosterId = (runtimeOwner: string): string => `${builtinPrefix}${sha256Hex(runtimeOwner)}`

export function subBotPromptPrefix(grant: Pick<BotSessionGrant, 'subBot'>): string {
  return grant.subBot ? `角色：${grant.subBot.role}\n角色指令：\n${grant.subBot.instructions}\n\n本次任务：\n` : ''
}

export interface GrantDispatchOptions {
  readonly allowOfflineOutbox?: boolean
  readonly skipWhenBusy?: boolean
  readonly sessionIdOverride?: string
}

export interface GrantDispatchResult {
  readonly status: number
  readonly body: Record<string, unknown>
}

export interface BotSessionAccessHandle {
  readonly ledger?: BotDispatchLedger
  readonly listBuiltinGrants: (runtimeOwner: string) => BotSessionGrant[]
  readonly findBuiltinGrant: (runtimeOwner: string, target: { readonly shareId: string }) => BotSessionGrant | undefined
  readonly isBuiltinGrantAllowed: (runtimeOwner: string, grant: BotSessionGrant, action: 'read' | 'send') => boolean
  readonly serializeBuiltinGrant: (grant: BotSessionGrant) => {
    shareId: string; serverId: string; sessionId: string; label: string; alias?: string
    online: boolean; canSend: boolean; acceptsOfflinePrompts?: boolean; role?: string; source: 'web'
  }
  readonly dispatchBuiltinGrant: (
    runtimeOwner: string,
    share: string,
    rawBody: unknown,
    reauthorize: () => boolean,
    options?: GrantDispatchOptions,
  ) => Promise<GrantDispatchResult>
  readonly setHostSessionGuard: (guard: ((sessionId: string) => boolean) | undefined) => void
}

export async function registerBotSessionRoutes(app: FastifyInstance, config: HubServerConfig, registry: NodeRegistry,
  authorizeOwner: OwnerAuthorizer, authorizeToolsOwner: OwnerAuthorizer): Promise<BotSessionAccessHandle> {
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
  const creating = new Set<string>()
  let hostSessionGuard: ((sessionId: string) => boolean) | undefined

  function grants(bot: SessionRoster): BotSessionGrant[] {
    const fromConfig = bot.sessions
    if (!bot.manageFromWeb || !ledger) return [...fromConfig]
    return [...fromConfig, ...ledger.listGrants(bot.id).filter(grant => !fromConfig.some(fixed =>
      fixed.shareId === grant.shareId || (fixed.serverId === grant.serverId && fixed.sessionId === grant.sessionId)))]
  }

  function isAllowed(bot: SessionRoster, grant: BotSessionGrant, action: 'read' | 'send'): boolean {
    const current = grants(bot).find(item => item.shareId === grant.shareId && item.serverId === grant.serverId && item.sessionId === grant.sessionId)
    return Boolean(current && active(current) && (action === 'read' ? current.canRead !== false : canSend(current)))
  }

  function canSend(grant: BotSessionGrant): boolean {
    return grant.canSend === true && (!grant.subBot || registry.getNodeInfo(grant.serverId)?.allowSubBots === true)
  }

  function serializeGrant(grant: BotSessionGrant) {
    const acceptsOfflinePrompts = registry.supportsOfflinePrompts(grant.serverId)
    return {
      shareId: grant.shareId,
      serverId: grant.serverId,
      sessionId: grant.sessionId,
      label: grant.alias ?? grant.label ?? grant.sessionId,
      ...(grant.alias ? { alias: grant.alias } : {}),
      online: Boolean(registry.getConnection(grant.serverId)),
      canSend: canSend(grant),
      ...(acceptsOfflinePrompts ? { acceptsOfflinePrompts: true } : {}),
      ...(grant.subBot ? { role: grant.subBot.role } : {}),
      source: 'web' as const,
    }
  }

  async function executeGrantDispatch(
    bot: SessionRoster,
    grant: BotSessionGrant,
    rawBody: unknown,
    reauthorize: () => boolean,
    options: GrantDispatchOptions = {},
  ): Promise<GrantDispatchResult | undefined> {
    if (grant.canSend !== true) return { status: 403, body: { error: 'bot_session_read_only', message: '此共享会话未授权发送消息。' } }
    if (!canSend(grant)) return { status: 403, body: { error: 'sub_bots_disabled', message: '这台服务器已关闭子 Bot 派单。' } }
    const body = sendBody.safeParse(rawBody)
    if (!body.success) return { status: 400, body: { error: 'invalid_message', message: '仅支持普通文本和合法请求 ID，不能发送斜杠命令或指定派送模式。' } }
    if (!ledger) return { status: 503, body: { error: 'dispatch_ledger_unavailable' } }
    const targetSessionId = options.sessionIdOverride ?? grant.sessionId
    const attempt = { ...grant, sessionId: targetSessionId, botId: bot.id, requestId: body.data.requestId ?? randomUUID(), text: body.data.text }
    const promptText = subBotPromptPrefix(grant) + attempt.text
    let claimed = false
    let accepted = false
    try {
      const existing = ledger.lookup(attempt)
      if (existing) return existingReceiptResult(grant.shareId, attempt.requestId, existing)
      const conn = registry.getConnection(grant.serverId)
      if (!conn) {
        if (options.allowOfflineOutbox === false || !registry.supportsOfflinePrompts(grant.serverId)) {
          return { status: 503, body: { error: 'node_offline', message: '远程节点离线。' } }
        }
        if (!reauthorize()) return undefined
        if (!isAllowed(bot, grant, 'send')) return { status: 404, body: { error: 'bot_session_not_found', message: '会话授权已撤销或已过期。' } }
        const claim = ledger.claim(attempt)
        if (claim.kind !== 'new') return existingReceiptResult(grant.shareId, attempt.requestId, claim)
        claimed = true
        registry.enqueuePrompt(grant.serverId, targetSessionId, promptText, claim.dispatchId)
        accepted = true
      } else {
        const signal = AbortSignal.timeout(8000)
        const known = await untilAbort(registry.listAllSessions(grant.serverId), signal)
        if (known.errors.length || registry.getConnection(grant.serverId) !== conn) throw new Error('Remote list unavailable')
        const knownSession = known.items.find(item => item.sessionId === targetSessionId)
        if (!knownSession) return { status: 404, body: { error: 'shared_session_missing', message: '原远程会话不存在。' } }
        if (!reauthorize()) return undefined
        if (!isAllowed(bot, grant, 'send')) return { status: 404, body: { error: 'bot_session_not_found', message: '会话授权已撤销或已过期。' } }
        const sessionRunning = knownSession.running === true
        if (conn.hasCoordinatorPrompt(targetSessionId) || (options.skipWhenBusy === true && sessionRunning)) {
          return { status: 409, body: { error: 'session_busy', message: '该会话正在执行任务。' } }
        }
        signal.throwIfAborted()
        const claim = ledger.claim(attempt)
        if (claim.kind !== 'new') return existingReceiptResult(grant.shareId, attempt.requestId, claim)
        claimed = true
        const rpc = await untilAbort(conn.callRpc('session.prompt', {
          sessionId: targetSessionId, mode: 'queue', content: [{ type: 'text', text: promptText }],
        }, claim.dispatchId), signal)
        accepted = rpc.result.ok && (rpc.result.value as { accepted?: unknown } | null)?.accepted === true
      }
    } catch {
      if (!claimed) return { status: 503, body: { requestId: attempt.requestId, error: 'dispatch_unavailable', message: '本次没有发起入队，请使用原请求 ID 查询或重试。' } }
    }
    try {
      ledger.finish(attempt, accepted ? 'accepted' : 'unconfirmed')
      const receipt = ledger.read(attempt)
      if (receipt) return receiptResult(grant.shareId, receipt)
    } catch {
      // The intent remains durable; don't report confirmed success without a durable receipt.
    }
    return receiptResult(grant.shareId, { requestId: attempt.requestId, status: 'unconfirmed', updatedAt: Date.now() })
  }

  async function sendToGrant(bot: SessionRoster, grant: BotSessionGrant, rawBody: unknown, reply: FastifyReply, reauthorize: () => boolean) {
    const result = await executeGrantDispatch(bot, grant, rawBody, reauthorize)
    if (!result) return
    return reply.code(result.status).send(result.body)
  }

  const prefix = '/api/mais-bot'
  const managePath = `${prefix}/session-access`
  function authorizeBuiltInRoster(request: FastifyRequest, reply: FastifyReply, authorize: OwnerAuthorizer = authorizeOwner): SessionRoster | undefined {
    void reply.header('cache-control', 'no-store')
    const owner = authorize(request, reply)
    if (!owner) return
    if (!ledger) {
      void reply.code(503).send({ error: 'dispatch_ledger_unavailable', message: 'Mais Bot 会话存储不可用。' })
      return
    }
    return { id: builtinBotRosterId(owner), sessions: [], manageFromWeb: true }
  }

  function rosterForOwner(runtimeOwner: string): SessionRoster {
    return { id: builtinBotRosterId(runtimeOwner), sessions: [], manageFromWeb: true }
  }

  function rejectsGroupHostCaller(request: FastifyRequest, reply: FastifyReply, native: boolean): boolean {
    if (!native || !hostSessionGuard) return false
    const caller = request.headers['x-mais-agent-session']
    if (typeof caller !== 'string' || !caller || !hostSessionGuard(caller)) return false
    void reply.code(403).send({ error: 'group_host_direct_send_forbidden', message: '群聊主持会话请通过 mais_group_call 提交点名计划，不要直接派单。' })
    return true
  }

  function registerJoinedRoutes(path: string, authorize: OwnerAuthorizer, native: boolean) {
    const roster = (request: FastifyRequest, reply: FastifyReply) => authorizeBuiltInRoster(request, reply, authorize)
    app.get<{ Params: { shareId: string }; Querystring: unknown }>(`${path}/:shareId`, async (request, reply) => {
      const bot = roster(request, reply)
      if (!bot) return
      const grant = findGrant(bot, request.params.shareId, reply)
      if (!grant) return
      return readFromGrant(bot, grant, request.query, reply, () => roster(request, reply)?.id === bot.id)
    })
    app.get(path, async (request, reply) => {
      const bot = roster(request, reply)
      if (!bot) return
      const sessions = grants(bot)
        .filter(grant => active(grant) && (grant.canRead !== false || grant.canSend === true))
        .map(serializeGrant)
      if (native) {
        const servers = registry.listNodes().filter(node => node.allowSubBots)
          .map(node => ({ serverId: node.serverId, name: node.displayName, online: node.status === 'online' }))
        return {
          bots: sessions.map(({ shareId, label, online, canSend, acceptsOfflinePrompts, role }) => ({
            shareId, label, online, canSend,
            ...(acceptsOfflinePrompts ? { acceptsOfflinePrompts: true } : {}),
            ...(role ? { role } : {}),
          })),
          ...(servers.length ? { servers } : {}),
        }
      }
      return { botId: 'mais-bot', sessions }
    })
    app.post<{ Params: { shareId: string } }>(`${path}/:shareId/messages`, { bodyLimit: 32_000 }, async (request, reply) => {
      if (rejectsGroupHostCaller(request, reply, native)) return
      const bot = roster(request, reply)
      if (!bot) return
      const parsedShare = shareId.safeParse(request.params.shareId)
      if (!parsedShare.success) return reply.code(400).send({ error: 'invalid_share_id' })
      const grant = grants(bot).find(entry => entry.shareId === parsedShare.data && active(entry))
      if (!grant) return reply.code(404).send({ error: 'bot_session_not_found', message: '会话未加入 Mais Bot 或授权已过期。' })
      return sendToGrant(bot, grant, request.body, reply, () => roster(request, reply)?.id === bot.id)
    })
    if (native) app.get<{ Params: { shareId: string; requestId: string }; Querystring: { reply?: string } }>(`${path}/:shareId/messages/:requestId`, async (request, reply) => {
      const bot = roster(request, reply)
      if (!bot) return
      const grant = findGrant(bot, request.params.shareId, reply)
      if (!grant) return
      const receipt = dispatchReceipt(bot, grant, request.params.requestId, reply)
      if (request.query.reply !== '1' || reply.sent || !('accepted' in receipt)) return receipt
      const unavailable = { ...receipt, reply: { status: 'unavailable' } }
      if (!isAllowed(bot, grant, 'read')) return unavailable
      const dispatchId = ledger?.readDispatchId({ ...grant, botId: bot.id, requestId: receipt.requestId })
      if (!dispatchId) return unavailable
      const conn = registry.getConnection(grant.serverId)
      if (!conn) return unavailable
      try {
        const signal = AbortSignal.timeout(8000)
        const rpc = await untilAbort(conn.callRpc('session.history', { sessionId: grant.sessionId, maxMessages: 100 }, randomUUID()), signal)
        if (roster(request, reply)?.id !== bot.id) return
        if (!isAllowed(bot, grant, 'read')) return reply.code(404).send({ error: 'bot_session_not_found' })
        if (!rpc.result.ok || registry.getConnection(grant.serverId) !== conn) return unavailable
        const history = historyShape.parse(rpc.result.value)
        return { ...receipt, reply: findTurnReply(history, dispatchId, !conn.isDshNode) }
      } catch {
        return unavailable
      }
    })
  }

  registerJoinedRoutes(`${prefix}/sessions`, authorizeOwner, false)
  registerJoinedRoutes('/api/native-tools/bots', authorizeToolsOwner, true)

  const recentBotsQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(50).default(8) })
  app.get('/api/native-tools/recent-bots', async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply, authorizeToolsOwner)
    if (!bot || !ledger) return
    const parsed = recentBotsQuery.safeParse(request.query ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_query', message: 'limit 必须是 1–50 的整数。' })
    const activeGrants = grants(bot).filter(grant => active(grant))
    const items = ledger.listRecentBots(bot.id, parsed.data.limit).map(item => {
      const grant = activeGrants.find(entry => entry.serverId === item.serverId && entry.sessionId === item.sessionId)
      return {
        serverId: item.serverId,
        sessionId: item.sessionId,
        ...(item.title ? { title: item.title } : {}),
        ...(item.serverName ? { serverName: item.serverName } : {}),
        ...(item.modelLabel ? { modelLabel: item.modelLabel } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {}),
        ...(item.lastMessageText ? { lastMessageText: item.lastMessageText } : {}),
        ...(item.lastMessageAt !== undefined ? { lastMessageAt: item.lastMessageAt } : {}),
        ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
        openedAt: item.openedAt,
        online: Boolean(registry.getConnection(item.serverId)),
        joined: Boolean(grant),
        ...(grant ? { shareId: grant.shareId, canSend: canSend(grant) } : {}),
      }
    })
    return { items }
  })

  const allSessionsQuery = z.strictObject({
    serverId: id.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(60),
    includeSubagents: z.enum(['true', 'false']).default('false'),
  })
  app.get('/api/native-tools/all-sessions', async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply, authorizeToolsOwner)
    if (!bot || !ledger) return
    const parsed = allSessionsQuery.safeParse(request.query ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_query', message: 'serverId、limit（1–200）或 includeSubagents 参数无效。' })
    const { serverId, limit, includeSubagents } = parsed.data
    if (serverId !== undefined && !registry.listNodes().some(node => node.serverId === serverId)) {
      return reply.code(404).send({ error: 'node_not_found', message: '指定节点不存在。' })
    }
    let listed: Awaited<ReturnType<NodeRegistry['listAllSessions']>>
    try {
      listed = await untilAbort(registry.listAllSessions(serverId), AbortSignal.timeout(20_000))
    } catch {
      return reply.code(503).send({ error: 'sessions_unavailable', message: '读取节点会话列表失败或超时。' })
    }
    const activeGrants = grants(bot).filter(grant => active(grant))
    const matched = listed.items.filter(session => includeSubagents === 'true' || (session.origin !== 'subagent' && !session.parentSessionId))
    const sessions = matched.slice(0, limit).map(session => {
      const grant = activeGrants.find(entry => entry.serverId === session.serverId && entry.sessionId === session.sessionId)
      return {
        serverId: session.serverId,
        serverName: session.serverName,
        sessionId: session.sessionId,
        ...(session.title ? { title: session.title } : {}),
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.agentPreset ? { agentPreset: session.agentPreset } : {}),
        running: session.running,
        blank: session.blank,
        updatedAt: session.updatedAt,
        joined: Boolean(grant),
        ...(grant ? { shareId: grant.shareId } : {}),
      }
    })
    const offlineServers = registry.listNodes()
      .filter(node => node.status !== 'online' && (serverId === undefined || node.serverId === serverId))
      .map(node => ({ serverId: node.serverId, name: node.displayName, status: node.status }))
    return { total: matched.length, returned: sessions.length, sessions, errors: listed.errors, offlineServers }
  })

  app.post('/api/native-tools/bots', { bodyLimit: 12_000 }, async (request, reply) => {
    if (rejectsGroupHostCaller(request, reply, true)) return
    const bot = authorizeBuiltInRoster(request, reply, authorizeToolsOwner)
    if (!bot || !ledger) return
    const body = createBotBody.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_sub_bot', message: '请指定服务器、助理名称、角色标签和具体指令。' })
    const { serverId, name, role, instructions } = body.data
    if (!registry.getNodeInfo(serverId)?.allowSubBots) {
      return reply.code(403).send({ error: 'sub_bots_disabled', message: '这台服务器未开启子 Bot。' })
    }
    if (creating.has(bot.id)) return reply.code(409).send({ error: 'sub_bot_creation_in_progress' })
    const current = grants(bot)
    const normalizeName = (value: string) => value.normalize('NFKC').toLowerCase()
    if (current.some(grant => [grant.alias, grant.label].some(label => label && normalizeName(label) === normalizeName(name)))) {
      return reply.code(409).send({ error: 'sub_bot_name_taken', message: '已有同名 Bot，请先查看列表。' })
    }
    if (current.length >= 100) return reply.code(409).send({ error: 'bot_grant_limit', message: '每个账号最多可加入 100 个会话。' })
    const conn = connectionFor({ serverId }, reply)
    if (!conn) return
    creating.add(bot.id)
    try {
      const signal = AbortSignal.timeout(8000)
      const result = await untilAbort(conn.callRpc('session.create', conn.isDshNode ? {} : { cwd: '/' }, randomUUID()), signal)
      if (!result.result.ok) return reply.code(502).send({ error: 'sub_bot_creation_failed', message: '远程节点未创建会话。' })
      const sessionId = z.object({ sessionId: id }).parse(result.result.value).sessionId
      if (authorizeBuiltInRoster(request, reply, authorizeToolsOwner)?.id !== bot.id) return
      if (registry.getConnection(serverId) !== conn || !registry.getNodeInfo(serverId)?.allowSubBots) {
        throw new Error('Node authorization changed')
      }
      const renamed = await untilAbort(conn.callRpc('session.rename', { sessionId, title: name }, randomUUID()), signal)
      if (!renamed.result.ok) throw new Error('Remote session rename failed')
      if (authorizeBuiltInRoster(request, reply, authorizeToolsOwner)?.id !== bot.id) return
      if (registry.getConnection(serverId) !== conn || !registry.getNodeInfo(serverId)?.allowSubBots) {
        throw new Error('Node authorization changed')
      }
      const grant = ledger.saveGrant(bot.id, { serverId, sessionId }, name, true, { role, instructions })
      if (!grant) throw new Error('Bot roster limit reached')
      return reply.code(201).send({ shareId: grant.shareId, name, role, serverId })
    } catch {
      return reply.code(502).send({ error: 'sub_bot_creation_unconfirmed', message: '未确认助理是否就绪，请核对服务器会话，不要自动重试。' })
    } finally {
      creating.delete(bot.id)
    }
  })

  app.get(managePath, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    const parsed = targetSchema.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_session_target' })
    const target = parsed.data
    const grant = grants(bot).find(item => item.serverId === target.serverId && item.sessionId === target.sessionId)
    return { botId: 'mais-bot', shareId: grant?.shareId ?? null, canSend: Boolean(grant && active(grant) && canSend(grant)),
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
    return { botId: 'mais-bot', shareId: grant.shareId, canSend: canSend(grant), source: 'web', session: serializeGrant(grant) }
  })
  app.post(`${managePath}/revoke`, { bodyLimit: 4096 }, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    const parsed = targetSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_session_target' })
    ledger!.revokeGrant(bot.id, parsed.data)
    return { botId: 'mais-bot', shareId: null, canSend: false, source: null }
  })
  app.patch(managePath, { bodyLimit: 4096 }, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    if (!request.headers['content-type']?.startsWith('application/json')) return reply.code(415).send({ error: 'json_required' })
    const parsed = renameTargetSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_bot_name', message: 'Bot 名称格式无效。' })
    const nextAlias = parsed.data.name || null
    const updated = ledger!.renameGrant(bot.id, { serverId: parsed.data.serverId, sessionId: parsed.data.sessionId }, nextAlias)
    if (!updated) return reply.code(404).send({ error: 'bot_session_not_found', message: '会话尚未加入 Mais Bot。' })
    return { botId: 'mais-bot', shareId: updated.shareId, canSend: canSend(updated), source: 'web', session: serializeGrant(updated) }
  })
  app.get(`${prefix}/mention-history`, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    return { items: ledger!.listMentionRecords(bot.id, 100) }
  })
  app.put(`${prefix}/mention-history`, { bodyLimit: 128_000 }, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    if (!request.headers['content-type']?.startsWith('application/json')) return reply.code(415).send({ error: 'json_required' })
    const parsed = mentionHistoryBody.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_mention_history', message: '@Bot 记录格式无效。' })
    for (const item of parsed.data.items) {
      ledger!.upsertMentionRecord(bot.id, item)
    }
    return { ok: true }
  })
  app.get(`${prefix}/recent-bots`, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    return { items: ledger!.listRecentBots(bot.id, 8) }
  })
  app.put(`${prefix}/recent-bots`, { bodyLimit: 16_384 }, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    if (!request.headers['content-type']?.startsWith('application/json')) return reply.code(415).send({ error: 'json_required' })
    const parsed = recentBotRecordShape.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_recent_bot', message: '最近 Bot 记录格式无效。' })
    return { items: ledger!.upsertRecentBot(bot.id, parsed.data, 8) }
  })
  app.delete(`${prefix}/recent-bots`, async (request, reply) => {
    const bot = authorizeBuiltInRoster(request, reply)
    if (!bot) return
    const query = (request.query && typeof request.query === 'object' ? request.query : {}) as Record<string, unknown>
    if (query.serverId === undefined && query.sessionId === undefined) {
      ledger!.clearRecentBots(bot.id)
      return { items: [] }
    }
    const parsed = targetSchema.safeParse({ serverId: query.serverId, sessionId: query.sessionId })
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_session_target' })
    ledger!.removeRecentBot(bot.id, parsed.data)
    return { items: ledger!.listRecentBots(bot.id, 8) }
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
      ...(registry.supportsOfflinePrompts(grant.serverId) ? { acceptsOfflinePrompts: true } : {}),
    })) }
  })

  async function readFromGrant(bot: SessionRoster, grant: BotSessionGrant, rawQuery: unknown, reply: FastifyReply, reauthorize: () => boolean) {
    if (grant.canRead === false) return reply.code(404).send({ error: 'bot_session_not_found', message: '会话未共享或授权已过期。' })
    const query = readQuery.safeParse(rawQuery)
    if (!query.success) return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须为 1–30 的整数，beforeSeq 必须为正整数。' })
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
      const rpc = await untilAbort(conn.callRpc('session.history', { sessionId: grant.sessionId, maxMessages: query.data.limit, beforeSeq: query.data.beforeSeq }, randomUUID()), signal)
      if (!rpc.result.ok) throw new Error('Remote history unavailable')
      const history = historyShape.parse(rpc.result.value)
      if (!reauthorize()) return
      if (!isAllowed(bot, grant, 'read')) return reply.code(404).send({ error: 'bot_session_not_found', message: '会话授权已撤销或已过期。' })
      const page = briefHistory(history, query.data.limit, !conn.isDshNode, query.data.beforeSeq)
      return { shareId: grant.shareId, label: grant.label ?? grant.shareId, running: session.running, ...page }
    } catch {
      return reply.code(502).send({ error: 'remote_history_unavailable', message: '无法读取原会话历史。' })
    }
  }

  app.get<{ Params: { shareId: string }; Querystring: unknown }>('/api/bot-sessions/:shareId', async (request, reply) => {
    const allowed = grantFor(request, reply)
    if (!allowed) return
    return readFromGrant(allowed.bot, allowed.grant, request.query, reply, () => true)
  })

  function receiptResult(shareId: string, receipt: DispatchReceipt): GrantDispatchResult {
    const result = { shareId, ...receipt, accepted: receipt.status === 'accepted' }
    if (receipt.status === 'accepted') return { status: 202, body: result }
    if (receipt.status === 'sending') return { status: 409, body: { ...result, error: 'dispatch_pending', message: '正在确认原请求是否入队。' } }
    return { status: 502, body: { ...result, error: 'remote_send_unconfirmed', message: '未确认是否入队；请核对原会话，不要自动重试。' } }
  }

  function existingReceiptResult(
    shareId: string,
    requestId: string,
    outcome: { readonly kind: 'conflict' } | { readonly kind: 'existing'; readonly receipt: DispatchReceipt },
  ): GrantDispatchResult {
    if (outcome.kind === 'conflict') return { status: 409, body: { requestId, error: 'request_id_conflict', message: '该请求 ID 已绑定其他内容或会话。' } }
    return receiptResult(shareId, outcome.receipt)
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
    return sendToGrant(access.bot, access.grant, request.body, reply, () => true)
  })

  return {
    ledger,
    listBuiltinGrants: (runtimeOwner) => grants(rosterForOwner(runtimeOwner)),
    findBuiltinGrant: (runtimeOwner, target) => {
      if (!shareId.safeParse(target.shareId).success) return undefined
      return grants(rosterForOwner(runtimeOwner)).find(entry => entry.shareId === target.shareId && active(entry))
    },
    isBuiltinGrantAllowed: (runtimeOwner, grant, action) => isAllowed(rosterForOwner(runtimeOwner), grant, action),
    serializeBuiltinGrant: (grant) => serializeGrant(grant),
    dispatchBuiltinGrant: async (runtimeOwner, share, rawBody, reauthorize, options) => {
      if (!shareId.safeParse(share).success) return { status: 400, body: { error: 'invalid_share_id' } }
      const bot = rosterForOwner(runtimeOwner)
      const grant = grants(bot).find(entry => entry.shareId === share && active(entry))
      if (!grant) return { status: 404, body: { error: 'bot_session_not_found', message: '会话未加入 Mais Bot 或授权已过期。' } }
      const result = await executeGrantDispatch(bot, grant, rawBody, reauthorize, options)
      return result ?? { status: 503, body: { error: 'dispatch_authorization_lost' } }
    },
    setHostSessionGuard: (guard) => { hostSessionGuard = guard },
  }
}
