import { randomUUID } from 'node:crypto'

/**
 * Minimal JSON-RPC 2.0 client for the Muse personal agent's A2A task service
 * (the service behind `POST http://127.0.0.1:9877/` by default).
 *
 * The A2A task lifecycle is: message/send -> submitted -> working ->
 * completed | failed | input-required | canceled. A follow-up message/send
 * carrying the same contextId resumes an input-required task.
 */

export interface A2aPart {
  readonly kind: string
  readonly text?: string
  readonly data?: unknown
  readonly file?: { readonly name: string; readonly mimeType?: string; readonly bytes?: string }
}

export interface A2aMessage {
  readonly role: string
  readonly parts: readonly A2aPart[]
  readonly messageId?: string
}

export interface A2aTask {
  readonly id: string
  readonly contextId: string
  readonly status: {
    readonly state: string
    readonly message?: A2aMessage | null
    readonly timestamp?: string
  }
  readonly artifacts: readonly {
    readonly artifactId: string
    readonly name: string
    readonly parts: readonly A2aPart[]
  }[]
  readonly history: readonly A2aMessage[]
  readonly metadata?: Record<string, unknown>
}

export const A2A_TERMINAL_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'canceled',
  'rejected',
])

export class A2aError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.name = 'A2aError'
    this.code = code
  }
}

export interface A2aClientOptions {
  /** Base URL of the A2A service; a POST to this URL carries the JSON-RPC body. */
  readonly baseUrl: string
  /** Bearer token for the A2A service (never logged). */
  readonly token?: string
  /** Injectable fetch for tests. */
  readonly fetchImpl?: typeof fetch
}

export class A2aClient {
  private readonly baseUrl: string
  private readonly token?: string
  private readonly fetchImpl: typeof fetch

  constructor(options: A2aClientOptions) {
    this.baseUrl = options.baseUrl
    this.token = options.token
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private async rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(this.baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    })
    if (!res.ok) {
      throw new A2aError(res.status, `A2A ${method} failed with HTTP ${res.status}`)
    }
    const body = (await res.json()) as {
      result?: T
      error?: { code: number; message: string }
    }
    if (body.error) {
      throw new A2aError(body.error.code, body.error.message)
    }
    if (body.result === undefined) {
      throw new A2aError(-32000, `A2A ${method} returned no result`)
    }
    return body.result
  }

  /** Send a user message; creates a new task or resumes an input-required one in the same context. */
  async sendMessage(text: string, contextId?: string): Promise<A2aTask> {
    const message: Record<string, unknown> = {
      role: 'user',
      parts: [{ kind: 'text', text }],
      messageId: randomUUID(),
    }
    if (contextId) message['contextId'] = contextId
    return this.rpc<A2aTask>('message/send', { message })
  }

  async getTask(id: string): Promise<A2aTask> {
    return this.rpc<A2aTask>('tasks/get', { id })
  }

  async listTasks(limit = 50): Promise<A2aTask[]> {
    // The A2A service wraps the list in an object: { tasks: [...] }.
    // Accept a bare array too so other A2A implementations keep working.
    const result = await this.rpc<A2aTask[] | { tasks: A2aTask[] }>('tasks/list', { limit })
    return Array.isArray(result) ? result : result.tasks
  }

  async cancelTask(id: string): Promise<A2aTask> {
    return this.rpc<A2aTask>('tasks/cancel', { id })
  }
}

function partsText(parts: readonly A2aPart[] | undefined): string {
  if (!parts) return ''
  return parts
    .filter(part => part.kind === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('')
}

/**
 * Extract the agent's reply text from a task: the status message carries the
 * final agent message for terminal / input-required states; fall back to the
 * result artifact, then to the last agent message in history.
 */
export function extractTaskText(task: A2aTask): string {
  const fromStatus = partsText(task.status.message?.parts)
  if (fromStatus) return fromStatus
  for (const artifact of task.artifacts) {
    const text = partsText(artifact.parts)
    if (text) return text
  }
  for (let i = task.history.length - 1; i >= 0; i -= 1) {
    const entry = task.history[i]
    if (entry && entry.role === 'agent') {
      const text = partsText(entry.parts)
      if (text) return text
    }
  }
  return ''
}
