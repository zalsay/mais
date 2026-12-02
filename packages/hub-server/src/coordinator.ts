import type { CoordinatorEvent } from '@dsh-hub/protocol'

export interface CoordinatorWorker {
  newSession(signal: AbortSignal): Promise<string>
  prompt(sessionId: string, task: string, signal: AbortSignal): Promise<string>
}

export interface CoordinatorTools {
  list(): { id: string; name: string; online: boolean }[]
  delegate(args: { serverId: string; task: string; thread?: string }): Promise<{ sessionId: string; text: string }>
}

export interface CoordinatorMain {
  readonly sessionId: string
  prompt(id: string, text: string, emit: (text: string) => void, signal: AbortSignal): Promise<void>
  isAlive(): boolean
  close(): void
}

interface Turn {
  readonly emit: (event: CoordinatorEvent) => void
  readonly signal: AbortSignal
  acceptingDelegates: boolean
  delegates: number
  readonly pending: Set<Promise<unknown>>
}

interface Conversation {
  readonly children: Map<string, string>
  readonly busyChildren: Set<string>
  main?: CoordinatorMain
  turn?: Turn
}

export class CoordinatorError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export class Coordinator {
  private readonly conversations = new Map<string, Conversation>()
  private readonly lifetime = new AbortController()

  constructor(private readonly deps: {
    worker: (id: string) => CoordinatorWorker | undefined
    list?: CoordinatorTools['list']
    openMain: (owner: string, tools: CoordinatorTools, signal: AbortSignal) => Promise<CoordinatorMain>
  }) {}

  /** Reserve synchronously; caller may map conflicts before opening a stream. */
  start(owner: string, text: string, emit: Turn['emit'], signal?: AbortSignal): Promise<void> {
    if (this.lifetime.signal.aborted) throw new CoordinatorError(503, '主 Agent 服务正在关闭。')
    let conversation = this.conversations.get(owner)
    if (!conversation) {
      if (this.conversations.size >= 8) throw new CoordinatorError(503, '主 Agent 会话已达容量上限。')
      conversation = { children: new Map(), busyChildren: new Set() }
      this.conversations.set(owner, conversation)
    }
    if (conversation.turn) throw new CoordinatorError(409, '主 Agent 正在处理上一条消息。')
    if (conversation.main && !conversation.main.isAlive()) {
      throw new CoordinatorError(503, '主 Agent 会话已断开，无法恢复原上下文。')
    }
    const turn: Turn = {
      emit, acceptingDelegates: true, delegates: 0, pending: new Set(),
      signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(240_000), ...(signal ? [signal] : [])]),
    }
    conversation.turn = turn
    return this.runTurn(owner, conversation, text, turn)
  }

  async run(owner: string, text: string, emit: Turn['emit'], signal?: AbortSignal): Promise<void> {
    return this.start(owner, text, emit, signal)
  }

  private async runTurn(owner: string, conversation: Conversation, text: string, turn: Turn): Promise<void> {
    try {
      conversation.main ??= await this.deps.openMain(owner, {
        list: () => this.deps.list?.() ?? [],
        delegate: args => this.delegate(conversation, args),
      }, turn.signal)
      const main = conversation.main
      const cancel = () => main.close()
      turn.signal.addEventListener('abort', cancel, { once: true })
      try {
        if (turn.signal.aborted) { cancel(); turn.signal.throwIfAborted() }
        await main.prompt(main.sessionId, text, chunk => turn.emit({ type: 'text', text: chunk }), turn.signal)
      } finally {
        turn.acceptingDelegates = false
        await Promise.allSettled(turn.pending)
        turn.signal.removeEventListener('abort', cancel)
      }
    } finally {
      conversation.turn = undefined
      if (!conversation.main) this.conversations.delete(owner)
    }
  }

  private async delegate(conversation: Conversation, args: Parameters<CoordinatorTools['delegate']>[0]) {
    const turn = conversation.turn
    if (!turn?.acceptingDelegates) throw new Error('No active coordinator turn')
    turn.signal.throwIfAborted()
    if (turn.delegates >= 8) throw new Error('Delegation limit reached for this turn')
    const worker = this.deps.worker(args.serverId)
    if (!worker) throw new Error('Execution node is not allow-listed or offline')
    const key = JSON.stringify([args.serverId, args.thread ?? 'default'])
    if (conversation.busyChildren.has(key)) throw new Error('Child session already has a running task')
    if (!conversation.children.has(key) && conversation.children.size + conversation.busyChildren.size >= 32) throw new Error('Child session limit reached')
    turn.delegates++
    conversation.busyChildren.add(key)
    const task = (async () => {
      let id = conversation.children.get(key)
      if (!id) {
        id = await worker.newSession(turn.signal)
        conversation.children.set(key, id)
      }
      turn.emit({ type: 'worker', serverId: args.serverId, sessionId: id, status: 'running' })
      try {
        return { sessionId: id, text: await worker.prompt(id, args.task, turn.signal) }
      } finally {
        turn.emit({ type: 'worker', serverId: args.serverId, sessionId: id, status: 'finished' })
      }
    })()
    turn.pending.add(task)
    try { return await task }
    finally { turn.pending.delete(task); conversation.busyChildren.delete(key) }
  }

  close(): void {
    this.lifetime.abort()
    for (const conversation of this.conversations.values()) conversation.main?.close()
    this.conversations.clear()
  }
}
