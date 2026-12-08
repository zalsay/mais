import { randomUUID } from 'node:crypto'
import type { CoordinatorEvent, CoordinatorExecutionStatus, CoordinatorRunKind, CoordinatorStatus, CoordinatorUsage, MaisTask, MaisTaskStatus, MaisSchedule, MaisBotModel, MaisBotModelConfig, MaisBotModelUpdate, MaisMemoryEntry } from '@dsh-hub/protocol'
import type { CoordinatorConfig } from './config.js'
import type { CoordinatorJournal, NewMaisSchedule } from './coordinator-journal.js'
import { untilAbort } from './until-abort.js'

export interface CoordinatorWorker {
  readonly transport?: object
  newSession(signal: AbortSignal): Promise<string>
  attachSession?(sessionId: string, signal: AbortSignal): Promise<void>
  confirmIdle?(sessionId: string, signal: AbortSignal): Promise<void>
  prompt(sessionId: string, task: string, signal: AbortSignal): Promise<string>
}

interface Delegation {
  serverId: string
  task: string
  thread?: string
  taskId?: string
}

type DelegationResult = { sessionId: string; text: string }
type BatchResult = { ok: true; result: DelegationResult } | { ok: false; message: string }

/** One native-session tool call may outlive a browser request, but not indefinitely. */
const NATIVE_DELEGATION_TIMEOUT_MS = 10 * 60_000

/** One session explicitly joined into Mais Bot; distinct from an ACP execution worker. */
export interface MaisBotSummary {
  readonly shareId: string
  readonly label: string
  readonly serverId: string
  readonly sessionId: string
  readonly online: boolean
  readonly canSend: boolean
}

export interface CoordinatorTools {
  list(): { id: string; name: string; online: boolean }[]
  listBots(): MaisBotSummary[]
  listChildren(): { serverId: string; thread: string }[]
  listTasks(status?: MaisTaskStatus): MaisTask[]
  createTask(input: { title: string; details?: string }): MaisTask
  updateTask(input: { taskId: string; status?: MaisTaskStatus; title?: string; details?: string }): MaisTask
  delegate(args: Delegation): Promise<DelegationResult>
  delegateMany(args: Delegation[]): Promise<BatchResult[]>
  handoff(args: Delegation & { taskId: string }): Promise<DelegationResult>
  listSchedules(): MaisSchedule[]
  createSchedule(input: NewMaisSchedule): MaisSchedule
  cancelSchedule(scheduleId: string): MaisSchedule
  remember(input: { key: string; value: string }): MaisMemoryEntry
  recall(input: { key?: string }): MaisMemoryEntry[]
  forget(key: string): boolean
}

export interface CoordinatorMain {
  readonly sessionId: string
  modelState?(): { current: string | null; models: readonly MaisBotModel[]; canSet: boolean }
  setModel?(model: string, signal: AbortSignal): Promise<void>
  prompt(sessionId: string, text: string, emit: (text: string) => void, signal: AbortSignal, requestId: string): Promise<void>
  isAlive(): boolean
  requestCancel?(sessionId: string): Promise<void>
  close(): void
}

interface Turn {
  readonly requestId: string
  readonly emit: (event: CoordinatorEvent) => void
  readonly signal: AbortSignal
  readonly hardSignal: AbortSignal
  readonly controller: AbortController
  readonly deadline: AbortSignal
  acceptingDelegates: boolean
  delegates: number
  readonly pending: Set<Promise<unknown>>
  done?: Promise<void>
}

interface ModelCatalog {
  readonly models: readonly MaisBotModel[]
  readonly defaultModel?: string
}

interface Conversation {
  mainSessionId?: string
  readonly children: Map<string, string>
  readonly attached: Map<string, object | undefined>
  readonly busyChildren: Set<string>
  main?: CoordinatorMain
  turn?: Turn
}

export class CoordinatorError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export class CoordinatorContextError extends Error {}
export class CoordinatorCancelledError extends Error {}
export class CoordinatorExecutionError extends Error {}

export class Coordinator {
  private readonly conversations = new Map<string, Conversation>()
  private readonly modelChanges = new Map<string, Promise<void>>()
  private readonly lifetime = new AbortController()

  constructor(private readonly deps: {
    worker: (id: string) => CoordinatorWorker | undefined
    list?: CoordinatorTools['list']
    journal?: CoordinatorJournal
    openMain: (owner: string, tools: CoordinatorTools, signal: AbortSignal, restore?: string, model?: string) => Promise<CoordinatorMain>
    models?: readonly MaisBotModel[]
    defaultModel?: string
    nativeDefault?: boolean
    mainSessionForOwner?: (owner: string) => string | undefined
    listBots?: (owner: string) => MaisBotSummary[]
    loadModelCatalog?: (owner: string) => Promise<ModelCatalog | undefined>
    nativeSettingsUrl?: string
    policy?: CoordinatorConfig['policy']
  }) {}

  start(owner: string, text: string, emit: Turn['emit'], signal?: AbortSignal, requestId: string = randomUUID()): Promise<void> {
    if (this.lifetime.signal.aborted) throw new CoordinatorError(503, '主 Agent 服务正在关闭。')
    if (this.modelChanges.has(owner)) throw new CoordinatorError(409, 'Mais Bot 正在切换模型。')
    let conversation = this.conversationFor(owner)
    if (conversation.turn) throw new CoordinatorError(409, '主 Agent 正在处理上一条消息。')
    if (conversation.main && !conversation.main.isAlive()) {
      if (!this.deps.journal) throw new CoordinatorError(503, '主 Agent 会话已断开，无法恢复原上下文。')
      conversation.main.close()
      conversation.main = undefined
    }
    const reserve = this.deps.journal?.reserve(owner, requestId, text)
    if (reserve && reserve !== 'new') {
      throw new CoordinatorError(409, reserve === 'conflict' ? '请求 ID 已绑定其他内容。' : '请求 ID 已使用，请查询原轮次，不会重复派单。')
    }
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(240_000)
    const hardSignal = AbortSignal.any([this.lifetime.signal, deadline, ...(signal ? [signal] : [])])
    const turn: Turn = {
      requestId, emit, controller, deadline, hardSignal, acceptingDelegates: true, delegates: 0, pending: new Set(),
      signal: AbortSignal.any([hardSignal, controller.signal]),
    }
    conversation.turn = turn
    this.conversations.set(owner, conversation)
    turn.done = this.runTurn(owner, conversation, text, turn)
    return turn.done
  }

  async run(owner: string, text: string, emit: Turn['emit'], signal?: AbortSignal): Promise<void> {
    return this.start(owner, text, emit, signal)
  }

  status(owner: string, requestId?: string): CoordinatorStatus {
    const conversation = this.conversations.get(owner)
    const sessionId = conversation?.mainSessionId ?? this.deps.mainSessionForOwner?.(owner) ?? this.deps.journal?.bindings(owner).mainSessionId
    return {
      ...(sessionId ? { main: { sessionId, connected: conversation?.main?.isAlive() ?? false } } : {}),
      turns: this.deps.journal?.turns(owner, requestId) ?? [],
      activeRequestId: conversation?.turn?.requestId ?? null,
    }
  }

  private async readModelCatalog(owner: string) {
    try { return await this.deps.loadModelCatalog?.(owner) }
    catch { throw new CoordinatorError(503, '暂时无法从 Mais Bot 专用 DSH 读取模型列表，请稍后刷新。') }
  }

  async modelConfig(owner: string): Promise<MaisBotModelConfig> {
    return this.modelConfigSnapshot(owner, await this.readModelCatalog(owner))
  }

  private modelConfigSnapshot(owner: string, native?: ModelCatalog): MaisBotModelConfig {
    const state = this.conversations.get(owner)
    const journal = this.deps.journal
    const prefs = journal?.botModelPreferences(owner)
    const sessionExists = Boolean(state?.mainSessionId ?? this.deps.mainSessionForOwner?.(owner) ?? journal?.bindings(owner).mainSessionId)
    const main = state?.main?.isAlive() ? state.main : undefined
    const live = main?.modelState?.()
    const sessionConnected = Boolean(main)
    const declared = new Set(live?.models.map(model => model.id))
    const catalog = native?.models ?? (live?.models.length ? live.models : (this.deps.models ?? []))
    const overrides = new Map(prefs?.models.map(model => [model.id, model]))
    const models = catalog.map(model => ({ ...model, displayName: overrides.get(model.id)?.name,
      available: Boolean(native) || !sessionConnected || declared.has(model.id), selectable: overrides.get(model.id)?.selectable ?? true }))
    return {
      nativeSettingsUrl: this.deps.nativeSettingsUrl ?? null,
      models,
      defaultModel: native ? null : prefs?.defaultModel ?? null,
      selectedModel: prefs?.selectedModel ?? null,
      serverDefaultModel: (native ? native.defaultModel : this.deps.defaultModel) ?? null,
      currentModel: live?.current ?? null,
      sessionExists,
      sessionConnected,
      // A persisted session may not be attached until the next turn after a Hub restart.
      // Save the preference now; runTurn applies it while restoring the same session.
      canSelect: Boolean(journal && (!sessionConnected || (main?.setModel && (native || live?.canSet)))
        && models.some(model => model.available && model.selectable)),
      canSave: Boolean(journal && !native),
      busy: Boolean(state?.turn || this.modelChanges.has(owner)),
    }
  }

  async updateModelConfig(owner: string, update: MaisBotModelUpdate): Promise<MaisBotModelConfig> {
    const journal = this.deps.journal
    if (!journal || this.lifetime.signal.aborted) throw new CoordinatorError(503, 'Mais Bot 模型配置暂不可用。')
    const native = await this.readModelCatalog(owner)
    if (this.lifetime.signal.aborted) throw new CoordinatorError(503, 'Mais Bot 模型配置暂不可用。')
    const config = this.modelConfigSnapshot(owner, native)
    if (config.busy) throw new CoordinatorError(409, 'Mais Bot 正在处理消息或切换模型，请稍后重试。')
    const previous = journal.botModelPreferences(owner)
    if (update.action === 'preferences') {
      if (native) throw new CoordinatorError(409, '原生主 Agent 的默认模型由专用 DSH 配置管理。')
      const known = new Set(config.models.map(model => model.id))
      const overrides = new Map(update.models.map(model => [model.id, model]))
      if (overrides.size !== update.models.length || update.models.some(model => !known.has(model.id)) ||
        (update.defaultModel !== null && (!known.has(update.defaultModel) || overrides.get(update.defaultModel)?.selectable === false))) {
        throw new CoordinatorError(400, '请选择 Mais Bot 已提供且允许选择的模型。')
      }
      const selectedModel = previous.selectedModel && overrides.get(previous.selectedModel)?.selectable === false ? null : previous.selectedModel
      // If the ACP is temporarily disconnected, retain preferences for its undisclosed models.
      const undisclosed = previous.models.filter(model => !known.has(model.id))
      journal.saveBotModelPreferences(owner, { models: [...undisclosed, ...update.models], defaultModel: update.defaultModel, selectedModel })
    } else {
      if (update.model !== null && !config.models.some(model => model.id === update.model && model.selectable)) {
        throw new CoordinatorError(400, '请选择 Mais Bot 已提供且允许选择的模型。')
      }
      if (!config.sessionConnected) {
        journal.saveBotModelPreferences(owner, { ...previous, selectedModel: update.model })
      } else {
        const main = this.conversations.get(owner)?.main
        if (update.model === null || !config.canSelect || !main?.setModel ||
          !config.models.some(model => model.id === update.model && model.available)) {
          throw new CoordinatorError(409, '当前主会话不支持切换到该模型，已保留原会话。')
        }
        const change = main.setModel(update.model, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)]))
        this.modelChanges.set(owner, change)
        try {
          await change
          journal.saveBotModelPreferences(owner, { ...previous, selectedModel: update.model })
        } finally { this.modelChanges.delete(owner) }
      }
    }
    return this.modelConfigSnapshot(owner, native)
  }

  usage(owner: string): CoordinatorUsage { return this.deps.journal?.usage(owner) ?? { turns: {}, remoteRuns: {} } }

  listTasks(owner: string, status?: MaisTaskStatus): MaisTask[] {
    return this.deps.journal?.listTasks(owner, status) ?? []
  }

  allows(feature: 'taskBoard' | 'memory' | 'schedules'): boolean { return this.deps.policy?.[feature] !== false }

  private activeJournal(conversation: Conversation, feature: 'taskBoard' | 'memory' | 'schedules'): CoordinatorJournal {
    if (!this.allows(feature)) throw new Error('Mais Bot 策略未启用此功能。')
    const turn = conversation.turn
    if (!turn?.acceptingDelegates) throw new Error('没有可操作持久状态的活动轮次。')
    turn.signal.throwIfAborted()
    if (!this.deps.journal) throw new Error('Mais 持久化账本未启用。')
    return this.deps.journal
  }

  cancel(owner: string, requestId: string): boolean {
    const turn = this.conversations.get(owner)?.turn
    if (!turn || turn.requestId !== requestId || turn.signal.aborted) return false
    turn.controller.abort(new Error('Coordinator cancellation requested'))
    return true
  }

  private executionState(turn: Turn, error: unknown, started: boolean): CoordinatorExecutionStatus {
    if (error instanceof CoordinatorContextError) return 'context_unavailable'
    if (error instanceof CoordinatorCancelledError) return 'cancelled'
    if (error instanceof CoordinatorExecutionError) return 'failed'
    if (turn.deadline.aborted) return 'timed_out'
    if (!started) return turn.controller.signal.aborted ? 'cancelled' : 'failed'
    // Cancel requested, timeout and transport failure are not acknowledgements from the remote agent.
    return 'unconfirmed'
  }

  private async runTurn(owner: string, conversation: Conversation, text: string, turn: Turn): Promise<void> {
    const journal = this.deps.journal
    let status: CoordinatorExecutionStatus = 'failed'
    let submitted = false
    try {
      if (!conversation.main) {
        const prior = conversation.mainSessionId
        const prefs = journal?.botModelPreferences(owner)
        const model = prefs?.selectedModel ?? (prior || this.deps.nativeDefault ? undefined : prefs?.defaultModel ?? undefined)
        if (!prior && model && this.deps.models && !this.deps.models.some(item => item.id === model)) {
          throw new CoordinatorContextError('主 Agent 所选模型已不在服务端目录，请在个人中心更新设置。')
        }
        const main = await this.deps.openMain(owner, {
          list: () => this.deps.list?.() ?? [],
          listBots: () => this.deps.listBots?.(owner) ?? [],
          listChildren: () => Array.from(conversation.children.keys(), key => {
            const [serverId, thread] = JSON.parse(key) as [string, string]
            return { serverId, thread }
          }),
          listTasks: status => this.activeJournal(conversation, 'taskBoard').listTasks(owner, status),
          createTask: input => this.activeJournal(conversation, 'taskBoard').createTask(owner, input),
          updateTask: input => this.activeJournal(conversation, 'taskBoard').updateTask(owner, input),
          delegate: args => this.delegate(owner, conversation, args),
          delegateMany: args => this.delegateMany(owner, conversation, args),
          handoff: args => this.delegate(owner, conversation, args, 'handoff'),
          remember: input => this.activeJournal(conversation, 'memory').remember(owner, input),
          recall: ({ key }) => this.activeJournal(conversation, 'memory').recallMemory(owner, key),
          forget: key => this.activeJournal(conversation, 'memory').forgetMemory(owner, key),
          listSchedules: () => this.activeJournal(conversation, 'schedules').listSchedules(owner),
          createSchedule: input => this.activeJournal(conversation, 'schedules').createSchedule(owner, input),
          cancelSchedule: scheduleId => {
            const schedule = this.activeJournal(conversation, 'schedules').cancelSchedule(owner, scheduleId)
            if (!schedule) throw new Error('计划不存在或已结束。')
            return schedule
          },
        }, turn.signal, prior, model)
        if (prior && main.sessionId !== prior) {
          main.close()
          throw new CoordinatorContextError('主 Agent 未恢复原会话，已停止本轮。')
        }
        try { if (!prior) journal?.persistMain(owner, main.sessionId) } catch (error) { main.close(); throw error }
        conversation.mainSessionId = main.sessionId
        conversation.main = main
      }
      const main = conversation.main
      turn.signal.throwIfAborted()
      const cancelGrace = new AbortController()
      const mainSignal = main.requestCancel ? AbortSignal.any([turn.hardSignal, cancelGrace.signal]) : turn.signal
      let timer: ReturnType<typeof setTimeout> | undefined
      const requestCancel = () => {
        timer = setTimeout(() => cancelGrace.abort(turn.controller.signal.reason), 5_000)
        timer.unref()
        void main.requestCancel?.(main.sessionId).catch(() => cancelGrace.abort(turn.controller.signal.reason))
      }
      const close = () => main.close()
      if (main.requestCancel) turn.controller.signal.addEventListener('abort', requestCancel, { once: true })
      mainSignal.addEventListener('abort', close, { once: true })
      try {
        submitted = true
        await main.prompt(main.sessionId, text, chunk => turn.emit({ type: 'text', text: chunk }), mainSignal, turn.requestId)
        status = 'completed'
      } finally {
        turn.acceptingDelegates = false
        await Promise.allSettled(turn.pending)
        if (timer) clearTimeout(timer)
        turn.controller.signal.removeEventListener('abort', requestCancel)
        mainSignal.removeEventListener('abort', close)
      }
    } catch (error) {
      status = this.executionState(turn, error, submitted)
      throw error
    } finally {
      conversation.turn = undefined
      if (!conversation.mainSessionId) this.conversations.delete(owner)
      journal?.finish(owner, turn.requestId, status)
    }
  }

  private async delegateMany(owner: string, conversation: Conversation, args: Delegation[]): Promise<BatchResult[]> {
    const turn = conversation.turn
    if (!turn?.acceptingDelegates) throw new Error('No active coordinator turn')
    if (args.length < 1 || args.length + turn.delegates > (this.deps.policy?.maxDelegationsPerTurn ?? 8)) throw new Error('Delegation limit reached for this turn')
    const keys = new Set(args.map(({ serverId, thread }) => JSON.stringify([serverId, thread ?? 'default'])))
    if (keys.size !== args.length) throw new Error('Parallel tasks must target distinct child sessions')
    return Promise.all(args.map(async item => {
      try { return { ok: true, result: await this.delegate(owner, conversation, item) } }
      catch (error) { return { ok: false, message: error instanceof Error ? error.message : 'Delegation failed' } }
    }))
  }

  private async delegate(owner: string, conversation: Conversation, args: Delegation, kind: CoordinatorRunKind = 'delegate'): Promise<DelegationResult> {
    const turn = conversation.turn
    if (!turn?.acceptingDelegates) throw new Error('No active coordinator turn')
    turn.signal.throwIfAborted()
    if (turn.delegates >= (this.deps.policy?.maxDelegationsPerTurn ?? 8)) throw new Error('Delegation limit reached for this turn')
    const worker = this.deps.worker(args.serverId)
    if (!worker) throw new Error('Execution node is not allow-listed or offline')
    const thread = args.thread ?? 'default'
    const key = JSON.stringify([args.serverId, thread])
    if (kind === 'handoff' && !conversation.children.has(key)) throw new Error('交接只能发往原有子会话，未创建替代会话。')
    if (conversation.busyChildren.has(key)) throw new Error('Child session already has a running task')
    if (!conversation.children.has(key) && new Set([...conversation.children.keys(), ...conversation.busyChildren]).size >= (this.deps.policy?.maxChildren ?? 32)) throw new Error('Child session limit reached')
    turn.delegates++
    conversation.busyChildren.add(key)
    const journal = this.deps.journal
    const runId = randomUUID()
    const task = (async () => {
      let id = conversation.children.get(key)
      let submitted = false
      let prompt: Promise<string> | undefined
      let status: CoordinatorExecutionStatus = 'failed'
      if (id && journal?.childNeedsReconciliation(owner, { serverId: args.serverId, thread, sessionId: id })) {
        if (!worker.confirmIdle) throw new CoordinatorContextError('原子会话的上一次执行仍未确认，当前节点无法核对。')
        await worker.confirmIdle(id, turn.signal)
      }
      if (args.taskId && (!journal || !this.allows('taskBoard'))) throw new Error('任务板账本或策略未启用。')
      journal?.beginRun(owner, turn.requestId, runId, args.serverId, thread, id, args.taskId, kind)
      try {
        if (id) {
          if (!conversation.attached.has(key) || conversation.attached.get(key) !== worker.transport) {
            if (!worker.attachSession) throw new CoordinatorContextError('执行 Agent 不支持恢复原子会话。')
            await worker.attachSession(id, turn.signal)
          }
        } else {
          id = await worker.newSession(turn.signal)
          journal?.persistChild(owner, { serverId: args.serverId, thread, sessionId: id })
          conversation.children.set(key, id)
        }
        conversation.attached.set(key, worker.transport)
        journal?.updateRun(owner, turn.requestId, runId, 'running', id)
        turn.signal.throwIfAborted()
        journal?.markRunSubmitted(owner, turn.requestId, runId)
        submitted = true
        turn.emit({ type: 'worker', serverId: args.serverId, sessionId: id, status: 'running' })
        prompt = worker.prompt(id, args.task, turn.signal)
        const text = await untilAbort(prompt, turn.signal)
        status = 'completed'
        return { sessionId: id, text }
      } catch (error) {
        status = this.executionState(turn, error, submitted)
        throw error
      } finally {
        journal?.updateRun(owner, turn.requestId, runId, status, id)
        // Only the original ACP prompt response can settle an ambiguous run.
        if (journal && prompt && (status === 'unconfirmed' || status === 'timed_out')) {
          const settle = (outcome: 'completed' | 'cancelled' | 'failed') => journal.settleLateRun(owner, turn.requestId, runId, outcome)
          void prompt.then(() => settle('completed'), error => {
            if (error instanceof CoordinatorCancelledError) settle('cancelled')
            else if (error instanceof CoordinatorExecutionError) settle('failed')
          }).catch(() => {})
        }
        if (id && submitted) turn.emit({ type: 'worker', serverId: args.serverId, sessionId: id, status: 'finished', outcome: status })
      }
    })()
    turn.pending.add(task)
    try { return await task }
    finally { turn.pending.delete(task); conversation.busyChildren.delete(key) }
  }

  private conversationFor(owner: string): Conversation {
    let conversation = this.conversations.get(owner)
    if (!conversation) {
      if (this.conversations.size >= 8) throw new CoordinatorError(503, '主 Agent 会话已达容量上限。')
      const bindings = this.deps.journal?.bindings(owner)
      conversation = {
        mainSessionId: this.deps.mainSessionForOwner?.(owner) ?? bindings?.mainSessionId,
        children: new Map(bindings?.children.map(child => [JSON.stringify([child.serverId, child.thread]), child.sessionId])),
        attached: new Map(), busyChildren: new Set(),
      }
      this.conversations.set(owner, conversation)
    }
    return conversation
  }

  private ledgerFor(feature: 'taskBoard' | 'memory' | 'schedules'): CoordinatorJournal {
    if (!this.allows(feature)) throw new Error('Mais Bot 策略未启用此功能。')
    if (!this.deps.journal) throw new Error('Mais 持久化账本未启用。')
    return this.deps.journal
  }

  /** Owner-scoped tools for the native DSH main session; no chat turn is required. */
  listWorkers(): { id: string; name: string; online: boolean }[] { return this.deps.list?.() ?? [] }

  listChildren(owner: string): { serverId: string; thread: string }[] {
    return [...this.conversationFor(owner).children.keys()].map(key => {
      const [serverId, thread] = JSON.parse(key) as [string, string]
      return { serverId, thread }
    })
  }

  createTask(owner: string, input: { title: string; details?: string }): MaisTask {
    return this.ledgerFor('taskBoard').createTask(owner, input)
  }

  updateTask(owner: string, input: { taskId: string; status?: MaisTaskStatus; title?: string; details?: string }): MaisTask {
    return this.ledgerFor('taskBoard').updateTask(owner, input)
  }

  remember(owner: string, input: { key: string; value: string }): MaisMemoryEntry {
    return this.ledgerFor('memory').remember(owner, input)
  }

  recall(owner: string, key?: string): MaisMemoryEntry[] {
    return this.ledgerFor('memory').recallMemory(owner, key)
  }

  forget(owner: string, key: string): boolean {
    return this.ledgerFor('memory').forgetMemory(owner, key)
  }

  listSchedules(owner: string): MaisSchedule[] {
    return this.ledgerFor('schedules').listSchedules(owner)
  }

  createSchedule(owner: string, input: NewMaisSchedule): MaisSchedule {
    return this.ledgerFor('schedules').createSchedule(owner, input)
  }

  cancelSchedule(owner: string, scheduleId: string): MaisSchedule {
    const schedule = this.ledgerFor('schedules').cancelSchedule(owner, scheduleId)
    if (!schedule) throw new Error('计划不存在或已结束。')
    return schedule
  }

  private nativeTurn(owner: string, signal: AbortSignal, requestId = `native-${randomUUID()}`): { conversation: Conversation; turn: Turn } {
    if (this.lifetime.signal.aborted) throw new CoordinatorError(503, '主 Agent 服务正在关闭。')
    const conversation = this.conversationFor(owner)
    if (conversation.turn) throw new CoordinatorError(409, '主 Agent 正在处理上一条消息。')
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(NATIVE_DELEGATION_TIMEOUT_MS)
    const hardSignal = AbortSignal.any([this.lifetime.signal, deadline, signal])
    const turn: Turn = {
      requestId, emit: () => {}, controller, deadline, hardSignal,
      acceptingDelegates: true, delegates: 0, pending: new Set(),
      signal: AbortSignal.any([hardSignal, controller.signal]),
    }
    conversation.turn = turn
    return { conversation, turn }
  }

  private releaseNativeTurn(owner: string, conversation: Conversation): void {
    conversation.turn = undefined
    if (!conversation.mainSessionId) this.conversations.delete(owner)
  }

  async delegateOwner(owner: string, args: Delegation, signal: AbortSignal): Promise<DelegationResult> {
    const { conversation } = this.nativeTurn(owner, signal)
    try { return await this.delegate(owner, conversation, args) }
    finally { this.releaseNativeTurn(owner, conversation) }
  }

  async handoffOwner(owner: string, args: Delegation & { taskId: string }, signal: AbortSignal): Promise<DelegationResult> {
    const { conversation } = this.nativeTurn(owner, signal)
    try { return await this.delegate(owner, conversation, args, 'handoff') }
    finally { this.releaseNativeTurn(owner, conversation) }
  }

  async delegateManyOwner(owner: string, args: Delegation[], signal: AbortSignal): Promise<BatchResult[]> {
    const { conversation } = this.nativeTurn(owner, signal)
    try { return await this.delegateMany(owner, conversation, args) }
    finally { this.releaseNativeTurn(owner, conversation) }
  }

  async close(): Promise<void> {
    this.lifetime.abort()
    const pending = [...this.conversations.values()].map(conversation => {
      conversation.main?.close()
      return conversation.turn?.done
    })
    await Promise.allSettled([...pending, ...this.modelChanges.values()])
    this.conversations.clear()
  }
}
