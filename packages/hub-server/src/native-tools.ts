import type { FastifyInstance, FastifyRequest } from 'fastify'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { joinedMessageInput, type SendJoinedMessage } from './bot-session-access.js'
import type { CoordinatorConfig } from './config.js'
import type { Coordinator, CoordinatorTools, MaisBotSummary } from './coordinator.js'
import { registerMaisTools, workerRoster } from './mais-tools.js'
import type { createNativeWebAccess } from './native-web-access.js'

/** A delegated task may run for minutes; keep it below the DSH tool-call budget. */
const TOOL_TIMEOUT_MS = 14 * 60_000

type NativeWeb = ReturnType<typeof createNativeWebAccess>

function bearerToken(request: FastifyRequest): string | undefined {
  const raw = request.headers.authorization
  return typeof raw === 'string' && raw.startsWith('Bearer ') ? raw.slice('Bearer '.length).trim() : undefined
}

/**
 * Owner-scoped MCP endpoint consumed by the account's own DSH instance.
 * The browser never sees this credential; it is stored only in that DSH profile.
 */
export function registerNativeToolsRoutes(app: FastifyInstance, deps: {
  readonly nativeWeb: NativeWeb
  readonly coordinator: Coordinator | undefined
  readonly identity: (request: FastifyRequest) => string | undefined
  readonly config: CoordinatorConfig | undefined
  readonly sendJoinedMessage: SendJoinedMessage
  readonly isCurrentOwner: (owner: string) => boolean
  readonly joinedBots: { list(owner: string): MaisBotSummary[] }
}): void {
  const seen = new Map<string, { lastSeen: number }>()
  const roster = workerRoster(deps.config)

  app.post('/api/native-tools/mcp', async (request, reply) => {
    const owner = deps.nativeWeb?.ownerForToolsToken(bearerToken(request))
    if (!owner || !deps.coordinator) return reply.code(401).send({ error: 'unauthorized' })
    if (!request.headers['content-type']?.startsWith('application/json')) {
      return reply.code(415).send({ error: 'json_required' })
    }
    const coordinator = deps.coordinator
    const signal = AbortSignal.timeout(TOOL_TIMEOUT_MS)
    const tools: CoordinatorTools = {
      list: () => coordinator.listWorkers(),
      listBots: () => deps.joinedBots.list(owner),
      listChildren: () => coordinator.listChildren(owner),
      listTasks: status => coordinator.listTasks(owner, status),
      createTask: input => coordinator.createTask(owner, input),
      updateTask: input => coordinator.updateTask(owner, input),
      delegate: args => coordinator.delegateOwner(owner, args, signal),
      delegateMany: args => coordinator.delegateManyOwner(owner, args, signal),
      handoff: args => coordinator.handoffOwner(owner, args, signal),
      listSchedules: () => coordinator.listSchedules(owner),
      createSchedule: input => coordinator.createSchedule(owner, input),
      cancelSchedule: scheduleId => coordinator.cancelSchedule(owner, scheduleId),
      remember: input => coordinator.remember(owner, input),
      recall: ({ key }) => coordinator.recall(owner, key),
      forget: key => coordinator.forget(owner, key),
    }
    const mcp = new McpServer({ name: 'mais-native-tools', version: '0.1.0' })
    registerMaisTools(mcp, tools, roster)
    mcp.registerTool('send_message', {
      description: 'Only when the user explicitly asks to send a message: queue plain text in an existing joined Bot session. Use the shareId from list_bots, not a workerId or serverId. Requires send permission and a live connection; does not delegate or create sessions. An accepted receipt means queued, not delivered or answered. Never automatically retry an unconfirmed send.',
      inputSchema: joinedMessageInput,
    }, async ({ shareId, text, requestId }) => {
      const { statusCode, body } = await deps.sendJoinedMessage(owner, shareId, { text, requestId }, () => deps.isCurrentOwner(owner))
      return { isError: statusCode !== 202, content: [{ type: 'text', text: JSON.stringify(body) }] }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    reply.hijack()
    reply.raw.once('close', () => void mcp.close().catch(() => {}))
    seen.set(owner, { lastSeen: Date.now() })
    try {
      await mcp.connect(transport)
      await transport.handleRequest(request.raw, reply.raw, request.body)
    } catch {
      if (!reply.raw.headersSent) reply.raw.writeHead(500).end()
      else reply.raw.destroy()
    }
  })

  app.get('/_mais_internal/native-tools/status', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    const secret = request.headers['x-mais-native-proxy']
    if (typeof secret !== 'string' || !deps.nativeWeb?.verifyProxy(secret)) return reply.code(404).send()
    const lastSeen = Math.max(0, ...[...seen.values()].map(entry => entry.lastSeen))
    return { configured: deps.nativeWeb.toolsConfiguredAny(), connected: seen.size > 0, lastSeen: lastSeen || null }
  })

  app.get('/api/mais-bot/native-tools/status', async (request, reply) => {
    void reply.header('cache-control', 'no-store')
    const owner = deps.identity(request)
    if (!owner) return reply.code(401).send({ error: 'unauthorized' })
    if (!deps.nativeWeb?.toolsConfigured(owner)) return { configured: false, connected: false, lastSeen: null }
    const entry = seen.get(owner)
    return { configured: true, connected: Boolean(entry), lastSeen: entry?.lastSeen ?? null }
  })
}
