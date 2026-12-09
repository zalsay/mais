import { describe, expect, it } from 'vitest'
import { startWakeControlServer, WakeQueue } from '@dsh-hub/muse-agent-acp'

describe('WakeQueue', () => {
  it('delivers a prompt once per visibility window until resolved', async () => {
    const queue = new WakeQueue(1000)
    const settled = queue.enqueue('s1', 'do the thing')

    expect(queue.listPending(0).map(item => item.text)).toEqual(['do the thing'])
    expect(queue.listPending(500)).toEqual([])
    expect(queue.listPending(1000).map(item => item.sessionId)).toEqual(['s1'])

    expect(queue.resolve('s1', { text: 'done', state: 'completed' })).toBe(true)
    await expect(settled).resolves.toEqual({ text: 'done', state: 'completed' })
    expect(queue.size).toBe(0)
    expect(queue.listPending(5000)).toEqual([])
  })

  it('resolve on an unknown session returns false', () => {
    const queue = new WakeQueue()
    expect(queue.resolve('nope', { text: 'x', state: 'completed' })).toBe(false)
  })

  it('cancel rejects the pending prompt promise', async () => {
    const queue = new WakeQueue()
    const settled = queue.enqueue('s1', 'hello')
    const assertion = expect(settled).rejects.toThrow('cancelled')
    expect(queue.cancel('s1')).toBe(true)
    await assertion
    expect(queue.cancel('s1')).toBe(false)
  })

  it('keeps a per-session transcript for load replay', async () => {
    const queue = new WakeQueue()
    const settled = queue.enqueue('s1', 'question')
    queue.resolve('s1', { text: 'answer', state: 'completed' })
    await settled
    expect(queue.transcript('s1')).toEqual([
      { role: 'user', text: 'question' },
      { role: 'agent', text: 'answer', messageId: expect.any(String) },
    ])
    expect(queue.sessionIds()).toEqual(['s1'])
  })
})

describe('wake control server', () => {
  it('serves /pending and settles prompts via /resolve', async () => {
    const queue = new WakeQueue()
    const server = await startWakeControlServer(queue, '127.0.0.1', 0)
    const base = `http://127.0.0.1:${server.port}`
    try {
      const settled = queue.enqueue('sess-1', 'ping')
      const pending = (await (await fetch(`${base}/pending`)).json()) as {
        items: Array<{ sessionId: string; text: string }>
      }
      expect(pending.items).toEqual([
        expect.objectContaining({ sessionId: 'sess-1', text: 'ping' }),
      ])

      const bad = await fetch(`${base}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-1' }),
      })
      expect(bad.status).toBe(400)

      const ok = await fetch(`${base}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-1', text: 'pong', state: 'input-required' }),
      })
      expect(ok.status).toBe(200)
      await expect(settled).resolves.toEqual({ text: 'pong', state: 'input-required' })

      const missing = await fetch(`${base}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-1', text: 'again' }),
      })
      expect(missing.status).toBe(404)

      const health = (await (await fetch(`${base}/healthz`)).json()) as { status: string; pending: number }
      expect(health).toEqual({ status: 'ok', pending: 0 })
    } finally {
      await server.close()
    }
  })
})
