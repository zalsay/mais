import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodePromptOutbox } from '../src/node-prompt-outbox.js'

describe('NodePromptOutbox', () => {
  it('persists prompts until acknowledged and isolates nodes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'node-prompt-outbox-'))
    const file = join(dir, 'prompts.json')
    try {
      const outbox = new NodePromptOutbox(file)
      outbox.enqueue('node-a', 's1', 'hello', 'p1')
      outbox.enqueue('node-b', 's2', 'other', 'p2')

      expect(outbox.pending('node-a')).toEqual([{ promptId: 'p1', sessionId: 's1', text: 'hello' }])
      expect(outbox.pending('node-b')).toEqual([{ promptId: 'p2', sessionId: 's2', text: 'other' }])
      expect(outbox.ack('node-b', 'p1')).toBe(false)
      expect(outbox.ack('node-a', 'p1')).toBe(true)
      expect(outbox.pending('node-a')).toEqual([])

      const reloaded = new NodePromptOutbox(file)
      expect(reloaded.pending('node-a')).toEqual([])
      expect(reloaded.pending('node-b')).toEqual([{ promptId: 'p2', sessionId: 's2', text: 'other' }])
      expect(statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('deduplicates by promptId and rejects conflicting reuse', () => {
    const outbox = new NodePromptOutbox()
    expect(outbox.enqueue('node', 's1', 'hello', 'p1').promptId).toBe('p1')
    expect(outbox.enqueue('node', 's1', 'hello', 'p1').promptId).toBe('p1')
    expect(outbox.pending('node')).toHaveLength(1)
    expect(() => outbox.enqueue('node', 's1', 'different', 'p1')).toThrow('different delivery details')
  })
})
