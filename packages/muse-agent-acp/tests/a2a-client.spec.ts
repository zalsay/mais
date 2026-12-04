import { describe, expect, it, vi } from 'vitest'
import { A2aClient, A2aError, extractTaskText, type A2aTask } from '@dsh-hub/muse-agent-acp'

function taskWith(overrides: Partial<A2aTask>): A2aTask {
  return {
    id: 'task-1',
    contextId: 'ctx-1',
    status: { state: 'submitted' },
    artifacts: [],
    history: [],
    ...overrides,
  }
}

describe('A2aClient', () => {
  it('posts JSON-RPC with bearer auth and returns the task', async () => {
    const seen: { url: string; init: RequestInit }[] = []
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 'x',
        result: taskWith({ status: { state: 'submitted' } }),
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const client = new A2aClient({ baseUrl: 'http://127.0.0.1:9877/', token: 'sekret', fetchImpl })
    const task = await client.sendMessage('hello', 'ctx-9')
    expect(task.id).toBe('task-1')

    expect(seen).toHaveLength(1)
    const { url, init } = seen[0]!
    expect(url).toBe('http://127.0.0.1:9877/')
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer sekret')
    const body = JSON.parse(init.body as string) as {
      method: string
      params: { message: { role: string; contextId?: string; parts: { kind: string; text: string }[] } }
    }
    expect(body.method).toBe('message/send')
    expect(body.params.message.role).toBe('user')
    expect(body.params.message.contextId).toBe('ctx-9')
    expect(body.params.message.parts).toEqual([{ kind: 'text', text: 'hello' }])
  })

  it('unwraps the { tasks: [...] } envelope from tasks/list', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 'x',
      result: { tasks: [taskWith({ id: 't-9' })] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    const client = new A2aClient({ baseUrl: 'http://127.0.0.1:9877/', fetchImpl })
    const tasks = await client.listTasks()
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.id).toBe('t-9')
  })

  it('maps JSON-RPC errors to A2aError', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 'x',
      error: { code: -32001, message: 'unauthorized' },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    const client = new A2aClient({ baseUrl: 'http://127.0.0.1:9877/', fetchImpl })
    await expect(client.getTask('nope')).rejects.toMatchObject({ name: 'A2aError', code: -32001 })
    await expect(client.getTask('nope')).rejects.toBeInstanceOf(A2aError)
  })
})

describe('extractTaskText', () => {
  it('prefers the status message text', () => {
    const task = taskWith({
      status: {
        state: 'completed',
        message: { role: 'agent', parts: [{ kind: 'text', text: 'final answer' }] },
      },
      artifacts: [{ artifactId: 'a1', name: 'result', parts: [{ kind: 'text', text: 'artifact text' }] }],
    })
    expect(extractTaskText(task)).toBe('final answer')
  })

  it('falls back to artifacts, then to the last agent history message', () => {
    const withArtifact = taskWith({
      status: { state: 'completed', message: null },
      artifacts: [{ artifactId: 'a1', name: 'result', parts: [{ kind: 'text', text: 'from artifact' }] }],
    })
    expect(extractTaskText(withArtifact)).toBe('from artifact')

    const withHistory = taskWith({
      status: { state: 'failed', message: null },
      history: [
        { role: 'user', parts: [{ kind: 'text', text: 'question' }] },
        { role: 'agent', parts: [{ kind: 'text', text: 'older' }] },
        { role: 'agent', parts: [{ kind: 'text', text: 'latest agent note' }] },
      ],
    })
    expect(extractTaskText(withHistory)).toBe('latest agent note')
  })

  it('returns empty string when there is no text anywhere', () => {
    expect(extractTaskText(taskWith({}))).toBe('')
  })
})
