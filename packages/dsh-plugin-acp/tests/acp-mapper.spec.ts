import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import {
  acpPromptToDshParts,
  resolveNodeConfig,
  sessionEventToAcpUpdates,
  turnEndToAcpStopReason,
} from '@dsh-hub/dsh-plugin-acp'
import { sha256Hex } from '@dsh-hub/protocol'
import { createV2ApiProxyShim } from '../src/v2-adapter.js'

describe('@dsh-hub/dsh-plugin-acp config & mappers', () => {
  it('normalizes node config and hashes plaintext tokens', () => {
    const cfg = resolveNodeConfig({
      nodeId: '  gpu-01 ',
      listenPath: 'acp-custom',
      tokens: [{ id: 'dev', token: 'plain-123' }],
    })
    expect(cfg.nodeId).toBe('gpu-01')
    expect(cfg.displayName).toBe('gpu-01')
    expect(cfg.listenPath).toBe('/acp-custom')
    expect(cfg.tokenDigests).toEqual([{ id: 'dev', sha256: sha256Hex('plain-123') }])
  })

  it('maps ACP prompt content blocks into dsh PromptContentPart[]', () => {
    const parts = acpPromptToDshParts([
      { type: 'text', text: 'hello' },
      { type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' },
      { type: 'resource', resource: { uri: 'file:///b.ts', text: 'const x = 1' } },
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      { type: 'image', mimeType: 'image/bmp', data: 'skip' },
    ])
    expect(parts).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'text', text: '[resource_link name=a.ts uri=file:///a.ts]' },
      { type: 'text', text: 'const x = 1' },
      { type: 'image', mediaType: 'image/png', data: 'QUJD' },
    ])
  })

  it('maps TurnEndReason to ACP StopReason', () => {
    expect(turnEndToAcpStopReason({ kind: 'completed' })).toBe('end_turn')
    expect(turnEndToAcpStopReason({ kind: 'max-tokens' })).toBe('max_tokens')
    expect(turnEndToAcpStopReason({ kind: 'aborted' } as never)).toBe('cancelled')
    expect(turnEndToAcpStopReason({ kind: 'interrupted' } as never)).toBe('cancelled')
    expect(turnEndToAcpStopReason({ kind: 'blocked' } as never)).toBe('refusal')
  })

  it('projects SessionEvents for both live streaming and history replay', () => {
    const userEv = {
      seq: 1,
      time: 1000,
      type: 'user/message',
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } },
    } as unknown as SessionEvent
    expect(sessionEventToAcpUpdates(userEv, { includeUserMessages: false })).toEqual([])
    expect(sessionEventToAcpUpdates(userEv, { includeUserMessages: true })).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } },
    ])

    const msgEv = {
      seq: 2,
      time: 1001,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: 'plan' },
            { type: 'text', text: 'done' },
          ],
        },
      },
    } as unknown as SessionEvent
    expect(sessionEventToAcpUpdates(msgEv, { liveChunks: true })).toEqual([])
    expect(sessionEventToAcpUpdates(msgEv, { liveChunks: false })).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
    ])

    const todoEv = {
      seq: 3,
      time: 1002,
      type: 'todo/write',
      data: {
        todos: [
          { content: 'task 1', status: 'completed' },
          { content: 'task 2', status: 'in_progress' },
          { content: 'task 3', status: 'pending' },
        ],
      },
    } as unknown as SessionEvent
    expect(sessionEventToAcpUpdates(todoEv)).toEqual([
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'task 1', priority: 'medium', status: 'completed' },
          { content: 'task 2', priority: 'medium', status: 'in_progress' },
          { content: 'task 3', priority: 'medium', status: 'pending' },
        ],
      },
    ])
  })

  it('v2 adapter forwards AbortSignal to controller.prompt and streams session/event & assistant-stream frames', async () => {
    const listeners = new Map<string, Array<(...args: any[]) => void>>()
    const receivedSignals: unknown[] = []
    const controller = {
      prompt: async (_req: Record<string, unknown>, signal: AbortSignal) => {
        signal.throwIfAborted()
        receivedSignals.push(signal)
        return { accepted: true }
      },
      control: async function* (_signal: AbortSignal) {
        // idle control stream
      },
    }
    const mockCtx = {
      get: (key: string) => (key === 'sessionController' ? controller : undefined),
      on: (name: string, fn: (...args: any[]) => void) => {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {}
      },
    }
    const proxy = createV2ApiProxyShim(mockCtx as never)
    const ac = new AbortController()
    const stream = proxy.events.mux({ rpcId: 'r0' as never, payload: {} }, ac.signal)
    const iter = stream[Symbol.asyncIterator]()

    const promptRes = await proxy.sessions.prompt({
      rpcId: 'rpc-1' as never,
      payload: { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hello' }] },
    })
    expect(promptRes.result.ok).toBe(true)
    expect(receivedSignals).toHaveLength(1)
    expect(receivedSignals[0]).toBeInstanceOf(AbortSignal)

    const nextFramePromise = iter.next()
    for (const fn of listeners.get('session/event') ?? []) {
      fn({ id: 's-1' }, { seq: 1, time: 1000, type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } })
    }
    const first = await nextFramePromise
    expect(first.value?.payload).toMatchObject({
      type: 'session/event',
      sessionId: 's-1',
      event: { type: 'user/message' },
    })

    const chunkFramePromise = iter.next()
    for (const fn of listeners.get('agent/assistant-stream') ?? []) {
      fn({ agent: { session: { id: 's-1', seq: 2 } }, frame: { type: 'chunk', time: 1001, chunk: { type: 'text-delta', text: 'world' } } })
    }
    const second = await chunkFramePromise
    expect(second.value?.payload).toMatchObject({
      type: 'session/event',
      sessionId: 's-1',
      event: { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'world' } } },
    })
    ac.abort()
  })
})
