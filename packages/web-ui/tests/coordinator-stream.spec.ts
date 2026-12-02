import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const pinia = createPinia()
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals() })

it('keeps the coordinator in the left panel and consumes streaming worker and reply frames', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  const encoder = new TextEncoder()
  const fetch = vi.fn(async () => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(encoder.encode('{"type":"worker","serverId":"worker","sessionId":"child-1","status":"running"}\n{"type":"tex'))
      stream.enqueue(encoder.encode('t","text":"第一段"}\n{"type":"text","text":" 第二段"}\n{"type":"worker","serverId":"worker","sessionId":"child-1","status":"finished"}\n{"type":"done"}\n'))
      stream.close()
    },
  }), { headers: { 'content-type': 'application/x-ndjson' } }))
  vi.stubGlobal('fetch', fetch)
  setActivePinia(pinia)
  const store = useHubStore()
  await store.sendCoordinatorDispatch('continue')
  expect(fetch.mock.calls).toHaveLength(1)
  expect(fetch.mock.calls[0]?.[0]).toBe('/api/coordinator/turn')
  expect(store.activeSession).toBeNull()
  expect(store.coordinatorMessages.map(msg => msg.text)).toEqual(['continue', '第一段 第二段'])
  expect(store.coordinatorDispatchedKeys.size).toBe(0)
  expect(store.coordinatorBusy).toBe(false)
})
