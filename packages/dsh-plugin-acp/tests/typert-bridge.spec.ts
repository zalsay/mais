import { describe, expect, it } from 'vitest'
import { DSH_EXT_METHODS } from '@dsh-hub/protocol'
import { createDshAcpBridge } from '../src/bridge.js'
import { resolveNodeConfig } from '../src/config.js'

describe('dsh-plugin-acp Typert bridge', () => {
  const logger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  }

  it('passes a live owner peer to typertGateway.invoke and encodes Uint8Array payloads as $base64', async () => {
    const calls: Array<Record<string, unknown>> = []
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const ctx = {
      get: () => undefined,
    }
    const bridgeFactory = createDshAcpBridge({
      ctx: ctx as never,
      apiProxy: { events: { mux: async function* () {} } } as never,
      agents: {} as never,
      typertGateway: {
        invoke: async (request: Record<string, unknown>) => {
          calls.push(request)
          return {
            absolutePath: '/workspace/qr-code.png',
            data: pngBytes,
          }
        },
      } as never,
      config: resolveNodeConfig({ hubUrl: 'http://127.0.0.1:1', apiKey: 'k' }),
      logger,
    })

    const agent = bridgeFactory({
      closed: new Promise<void>(() => {}),
      sessionUpdate: async () => undefined,
      extNotification: async () => undefined,
    } as never)

    const result = await agent.extMethod!(DSH_EXT_METHODS.typert, {
      endpoint: 'workspaceFiles/readBytes',
      args: { workspaceFileScopeId: 's1', path: '/workspace/qr-code.png', options: {} },
    })

    expect(calls).toHaveLength(1)
    const peer = calls[0]!.peer as {
      id: string
      principal: { kind: string }
      interactions: string
      signal: AbortSignal
      dispose: () => Promise<void>
    }
    expect(peer).toBeDefined()
    expect(peer.id).toMatch(/^acp-bridge:/)
    expect(peer.principal).toEqual({ kind: 'owner' })
    expect(peer.interactions).toBe('answer')
    expect(peer.signal.aborted).toBe(false)
    expect(typeof peer.dispose).toBe('function')

    expect(result).toEqual({
      ok: true,
      value: {
        absolutePath: '/workspace/qr-code.png',
        data: { $base64: Buffer.from(pngBytes).toString('base64') },
      },
    })
  })

  it('prefers ctx.get("connection").browserPeer when present and alive', async () => {
    const browserSignal = new AbortController().signal
    const browserPeer = {
      id: 'native-browser-peer',
      principal: { kind: 'owner' },
      interactions: 'answer',
      signal: browserSignal,
    }
    const calls: Array<Record<string, unknown>> = []
    const bridgeFactory = createDshAcpBridge({
      ctx: {
        get: (key: string) => key === 'connection' ? { browserPeer } : undefined,
      } as never,
      apiProxy: { events: { mux: async function* () {} } } as never,
      agents: {} as never,
      typertGateway: {
        invoke: async (request: Record<string, unknown>) => {
          calls.push(request)
          return { ok: true }
        },
      } as never,
      config: resolveNodeConfig({ hubUrl: 'http://127.0.0.1:1', apiKey: 'k' }),
      logger,
    })

    const agent = bridgeFactory({
      closed: new Promise<void>(() => {}),
      sessionUpdate: async () => undefined,
      extNotification: async () => undefined,
    } as never)
    await agent.extMethod!(DSH_EXT_METHODS.typert, {
      endpoint: 'session/projections',
      args: { request: { sessionId: 's1' } },
    })

    expect(calls[0]!.peer).toBe(browserPeer)
  })
})
