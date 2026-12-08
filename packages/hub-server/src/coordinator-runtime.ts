import { type AgentCapabilities, type ClientSideConnection } from '@agentclientprotocol/sdk'
import { workerRoster } from './mais-tools.js'
import type { CoordinatorConfig } from './config.js'
import { Coordinator, CoordinatorCancelledError, CoordinatorContextError, CoordinatorError, CoordinatorExecutionError, type MaisBotSummary } from './coordinator.js'
import { CoordinatorJournal } from './coordinator-journal.js'
import { AcpPromptStoppedError } from './node-connection.js'
import type { createNativeWebAccess } from './native-web-access.js'
import type { NodeRegistry } from './node-registry.js'
import { untilAbort } from './until-abort.js'
import { openDshNativeMain } from './dsh-native-main.js'

async function restoreSession(
  connection: Pick<ClientSideConnection, 'loadSession' | 'resumeSession'>,
  capabilities: AgentCapabilities | undefined,
  sessionId: string, cwd: string, signal: AbortSignal,
): Promise<void> {
  const params = { sessionId, cwd, mcpServers: [] }
  if (capabilities?.sessionCapabilities?.resume != null) {
    await untilAbort(connection.resumeSession(params), signal)
  } else if (capabilities?.loadSession) {
    await untilAbort(connection.loadSession(params), signal)
  } else {
    throw new CoordinatorContextError('ACP Agent 未声明原会话恢复能力。')
  }
}

export async function createCoordinator(config: CoordinatorConfig, registry: NodeRegistry, nativeWeb?: ReturnType<typeof createNativeWebAccess>, joinedBots?: { list(owner: string): MaisBotSummary[] }): Promise<{ coordinator: Coordinator; journal?: CoordinatorJournal }> {
  const workers = new Map(config.workers.map(worker => [worker.serverId, worker.cwd]))
  if (workers.size !== config.workers.length || config.workers.some(worker => !worker.serverId || !/^(?:\/|[A-Za-z]:[\\/])/.test(worker.cwd))) {
    throw new Error('Coordinator worker IDs must be unique and worker directories must be absolute')
  }
  const roster = workerRoster(config)
  if (roster.size !== workers.size || [...roster.keys()].some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    throw new Error('Coordinator worker aliases must be unique and use 1–64 letters, digits, underscores or hyphens')
  }
  const maxDelegationsPerTurn = config.policy?.maxDelegationsPerTurn ?? 8
  const maxChildren = config.policy?.maxChildren ?? 32
  if (!Number.isInteger(maxDelegationsPerTurn) || maxDelegationsPerTurn < 1 || maxDelegationsPerTurn > 32
    || !Number.isInteger(maxChildren) || maxChildren < 1 || maxChildren > 128) throw new Error('Invalid Mais coordinator policy limits')
  for (const feature of ['taskBoard', 'schedules', 'memory'] as const) {
    if (config.policy?.[feature] !== undefined && typeof config.policy[feature] !== 'boolean') throw new Error(`Invalid Mais policy: ${feature}`)
  }
  const journal = config.stateFile ? await CoordinatorJournal.open(config.stateFile) : undefined
  try {
    if (journal && nativeWeb) {
      for (const owner of nativeWeb.owners()) {
        const existing = journal.bindings(owner).mainSessionId
        if (existing && existing !== nativeWeb.sessionIdForOwner(owner)) {
          throw new Error('Mais native Web session must match the existing owner binding')
        }
      }
    }
  } catch (error) { journal?.close(); throw error }
  const coordinator = new Coordinator({
    journal,
    policy: { ...config.policy, maxDelegationsPerTurn, maxChildren },
    listBots: owner => joinedBots?.list(owner) ?? [],
    mainSessionForOwner: owner => nativeWeb?.sessionIdForOwner(owner),
    openMain: (owner, _tools, signal) => {
      const bound = nativeWeb?.runtime(owner)
      if (!bound) throw new CoordinatorContextError('主 Agent 尚未绑定原生 DSH 会话。')
      return openDshNativeMain(bound, signal)
    },
    list: () => Array.from(workers.keys(), id => {
      const info = registry.getNodeInfo(id)
      return { id, name: info?.displayName ?? id, online: Boolean(registry.getConnection(id)) }
    }),
    worker: id => {
      const cwd = workers.get(id)
      const conn = cwd === undefined ? undefined : registry.getConnection(id)
      if (!cwd || !conn) return undefined
      const confirmIdle = conn.isDshNode ? async (sessionId: string, signal: AbortSignal) => {
        const snapshot = await untilAbort(registry.listAllSessions(id), signal)
        if (snapshot.errors.length || registry.getConnection(id) !== conn) throw new Error('无法核对执行 Agent 的原会话。')
        const session = snapshot.items.find(item => item.sessionId === sessionId)
        if (!session) throw new CoordinatorContextError('执行 Agent 的原子会话不存在。')
        if (session.running || conn.hasCoordinatorPrompt(sessionId)) throw new CoordinatorError(409, '原子会话仍在运行，本次未派发。')
      } : undefined
      return {
        transport: conn,
        confirmIdle,
        attachSession: async (sessionId, signal) => {
          await confirmIdle?.(sessionId, signal)
          try { await restoreSession(conn, conn.agentCapabilities, sessionId, cwd, signal) }
          catch (error) {
            if (signal.aborted) throw error
            throw new CoordinatorContextError('执行 Agent 无法恢复原子会话，未创建替代会话。')
          }
        },
        newSession: async signal => (await untilAbort(conn.newSession({ cwd, mcpServers: [] }), signal)).sessionId,
        prompt: async (sessionId, task, signal) => {
          const cancel = () => void conn.cancel(sessionId).catch(() => {})
          signal.throwIfAborted()
          signal.addEventListener('abort', cancel, { once: true })
          try {
            return await conn.promptWithText(sessionId, task, signal)
          } catch (error) {
            if (error instanceof AcpPromptStoppedError) {
              if (error.reason === 'cancelled') throw new CoordinatorCancelledError('执行 Agent 已确认取消。')
              throw new CoordinatorExecutionError(`执行 Agent 已停止（${error.reason}）。`)
            }
            throw new Error('执行 Agent 请求失败；原子会话不会被自动替换。')
          } finally { signal.removeEventListener('abort', cancel) }
        },
      }
    },
  })
  return { coordinator, journal }
}
