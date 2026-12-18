import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { NodePendingPrompt } from '@dsh-hub/protocol'

export type NodePromptOutboxStatus = 'pending' | 'delivered'

interface StoredPrompt extends NodePendingPrompt {
  readonly serverId: string
  readonly status: NodePromptOutboxStatus
  readonly createdAt: number
}

/** Durable at-least-once prompt delivery for reverse ACP nodes. */
export class NodePromptOutbox {
  private readonly prompts = new Map<string, Map<string, StoredPrompt>>()

  constructor(private readonly path?: string) {
    if (!path) return
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
      if (Array.isArray(value)) for (const item of value) {
        if (item && typeof item === 'object' && typeof item.promptId === 'string'
          && typeof item.serverId === 'string' && typeof item.sessionId === 'string' && typeof item.text === 'string') {
          const prompts = this.nodePrompts(item.serverId)
          prompts.set(item.promptId, {
            promptId: item.promptId,
            serverId: item.serverId,
            sessionId: item.sessionId,
            text: item.text,
            status: item.status === 'delivered' ? 'delivered' : 'pending',
            createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
          })
        }
      }
    } catch { /* Missing or corrupt state starts empty. */ }
  }

  private save(): void {
    if (!this.path) return
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temp = `${this.path}.${process.pid}.tmp`
    const entries = [...this.prompts.values()].flatMap(prompts => [...prompts.values()])
    writeFileSync(temp, JSON.stringify(entries), { mode: 0o600 })
    renameSync(temp, this.path)
  }

  private nodePrompts(serverId: string): Map<string, StoredPrompt> {
    let prompts = this.prompts.get(serverId)
    if (!prompts) {
      prompts = new Map()
      this.prompts.set(serverId, prompts)
    }
    return prompts
  }

  enqueue(serverId: string, sessionId: string, text: string, promptId?: string): NodePendingPrompt {
    const id = promptId ?? randomUUID()
    const prompts = this.nodePrompts(serverId)
    const current = prompts.get(id)
    if (current) {
      if (current.serverId !== serverId || current.sessionId !== sessionId || current.text !== text) {
        throw new Error(`Prompt ${id} already exists with different delivery details`)
      }
      return current
    }
    const prompt: StoredPrompt = {
      promptId: id,
      serverId,
      sessionId,
      text,
      status: 'pending',
      createdAt: Date.now(),
    }
    prompts.set(id, prompt)
    this.save()
    return prompt
  }

  pending(serverId: string): NodePendingPrompt[] {
    const prompts = this.prompts.get(serverId)
    if (!prompts) return []
    const entries = [...prompts.values()].sort((a, b) => a.createdAt - b.createdAt)
    let changed = false
    for (const entry of entries) {
      if (entry.status === 'pending') {
        prompts.set(entry.promptId, { ...entry, status: 'delivered' })
        changed = true
      }
    }
    if (changed) this.save()
    return entries
      .map(({ promptId, sessionId, text }) => ({ promptId, sessionId, text }))
  }

  ack(serverId: string, promptId: string): boolean {
    const prompts = this.prompts.get(serverId)
    if (!prompts?.delete(promptId)) return false
    if (prompts.size === 0) this.prompts.delete(serverId)
    this.save()
    return true
  }
}
