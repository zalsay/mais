import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

  it('deduplicates by promptId and runs same-session prompts in order', async () => {
    const queue = new WakeQueue(1000)
    const first = queue.enqueue('s1', 'same text', undefined, 'p1')
    const duplicate = queue.enqueue('s1', 'same text', undefined, 'p1')
    const second = queue.enqueue('s1', 'same text', undefined, 'p2')
    expect(queue.size).toBe(2)
    expect(queue.listPending(0).map(item => item.id)).toEqual(['p1'])

    expect(queue.resolve('s1', { text: 'one', state: 'completed' }, 'p1')).toBe(true)
    await expect(first).resolves.toEqual({ text: 'one', state: 'completed' })
    await expect(duplicate).resolves.toEqual({ text: 'one', state: 'completed' })
    expect(queue.listPending(1000).map(item => item.id)).toEqual(['p2'])

    expect(queue.resolve('s1', { text: 'two', state: 'completed' }, 'p2')).toBe(true)
    await expect(second).resolves.toEqual({ text: 'two', state: 'completed' })
    expect(queue.completedStatus('p1')).toBe('completed')
    expect(queue.completedStatus('p2')).toBe('completed')
  })

  it('persists pending prompts and transcripts across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wake-queue-'))
    const stateFile = join(dir, 'state.json')
    try {
      const first = new WakeQueue(1000, stateFile)
      void first.enqueue('s1', 'survive the restart')
      const settled = first.enqueue('s2', 'finished before')
      first.resolve('s2', { text: 'already answered', state: 'completed' })
      await settled

      // A fresh process on the same state file sees the pending prompt and
      // the transcript; resolving it routes the reply to the detached sink.
      const second = new WakeQueue(1000, stateFile)
      const replies: Array<{ sessionId: string; text: string }> = []
      second.detachedReplySink = (sessionId, reply) => {
        replies.push({ sessionId, text: reply.text })
      }
      expect(second.listPending().map(item => item.text)).toEqual(['survive the restart'])
      expect(second.transcript('s2')).toEqual([
        { role: 'user', text: 'finished before' },
        { role: 'agent', text: 'already answered', messageId: expect.any(String) },
      ])
      expect(second.resolve('s1', { text: 'late answer', state: 'completed' })).toBe(true)
      expect(replies).toEqual([{ sessionId: 's1', text: 'late answer' }])
      expect(second.size).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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

  it('posts proactive messages into a dedicated persisted session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muse-wake-proactive-'))
    const stateFile = join(dir, 'wake-state.json')
    const queue = new WakeQueue(60_000, stateFile)
    const emitted: Array<{ sessionId: string; text: string }> = []
    queue.onProactive = (sessionId, text) => { emitted.push({ sessionId, text }) }

    const sessionId = queue.postProactive('heads up')
    expect(sessionId).toBe(queue.proactiveSession)
    expect(queue.ensureProactiveSession()).toBe(sessionId)
    expect(emitted).toEqual([{ sessionId, text: 'heads up' }])
    expect(queue.transcript(sessionId)).toEqual([{ role: 'agent', text: 'heads up', proactive: true }])

    const revived = new WakeQueue(60_000, stateFile)
    expect(revived.proactiveSession).toBe(sessionId)
    expect(revived.transcript(sessionId)).toEqual([{ role: 'agent', text: 'heads up', proactive: true }])

    queue.postProactive('second')
    expect(queue.transcript(sessionId)).toHaveLength(2)
  })

  it('tracks unacked proactive messages across restarts until emission is acknowledged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muse-wake-proactive-ack-'))
    const stateFile = join(dir, 'wake-state.json')
    try {
      const queue = new WakeQueue(60_000, stateFile)
      queue.postProactive('one')
      queue.postProactive('two')
      expect(queue.unackedProactive()).toEqual(['one', 'two'])
      queue.ackProactive(1)
      expect(queue.unackedProactive()).toEqual(['two'])

      const revived = new WakeQueue(60_000, stateFile)
      expect(revived.unackedProactive()).toEqual(['two'])
      revived.ackProactive(1)
      expect(revived.unackedProactive()).toEqual([])

      // Prompt replies inside the proactive session are delivered through
      // the prompt path, never re-emitted as proactive messages.
      const sessionId = revived.proactiveSession!
      void revived.enqueue(sessionId, 'a question')
      expect(revived.resolve(sessionId, { text: 'an answer', state: 'completed' })).toBe(true)
      expect(revived.unackedProactive()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('serves POST /proactive on the control server', async () => {
    const queue = new WakeQueue()
    const seen: string[] = []
    queue.onProactive = (_sessionId, text) => { seen.push(text) }
    const server = await startWakeControlServer(queue, '127.0.0.1', 0)
    try {
      const base = `http://127.0.0.1:${server.port}`
      const bad = await fetch(`${base}/proactive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(bad.status).toBe(400)
      const ok = await fetch(`${base}/proactive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'sync this' }),
      })
      expect(ok.status).toBe(200)
      const body = await ok.json() as { ok: boolean; sessionId: string }
      expect(body.ok).toBe(true)
      expect(body.sessionId).toBe(queue.proactiveSession)
      expect(seen).toEqual(['sync this'])
    } finally {
      await server.close()
    }
  })
})
