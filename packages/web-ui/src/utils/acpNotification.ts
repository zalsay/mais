import type { HubDownlinkEvent } from '@dsh-hub/protocol'
import type { ChatTimelineNode, HubSessionView, ToolCallEntry } from '../types.js'

export type AcpSessionNotification = Extract<HubDownlinkEvent, { channel: 'acp' }>['notification']

function extractAcpText(block: unknown): string {
  if (!block || typeof block !== 'object') return ''
  const b = block as { type?: unknown; text?: unknown; name?: unknown; uri?: unknown; resource?: { text?: unknown } }
  if (b.type === 'text' && typeof b.text === 'string') return b.text
  if (b.type === 'resource_link' && typeof b.uri === 'string') {
    const label = typeof b.name === 'string' && b.name ? b.name : b.uri
    return `[${label}](${b.uri})`
  }
  if (b.type === 'resource' && b.resource && typeof b.resource.text === 'string') return b.resource.text
  return ''
}

function extractAcpToolOutput(content: unknown, rawOutput: unknown): string {
  if (Array.isArray(content) && content.length > 0) {
    const parts: string[] = []
    for (const raw of content) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as { type?: unknown; content?: unknown; path?: unknown; newText?: unknown; terminalId?: unknown }
      if (item.type === 'content') {
        const text = extractAcpText(item.content)
        if (text) parts.push(text)
      } else if (item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string') {
        parts.push(`[diff ${item.path}]\n${item.newText}`)
      } else if (item.type === 'terminal' && typeof item.terminalId === 'string') {
        parts.push(`[terminal ${item.terminalId}]`)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (typeof rawOutput === 'string') return rawOutput
  if (rawOutput !== undefined && rawOutput !== null) return JSON.stringify(rawOutput, null, 2)
  return ''
}

function mapAcpToolStatus(status: unknown): ToolCallEntry['status'] {
  if (status === 'completed') return 'completed'
  if (status === 'failed') return 'failed'
  return 'running'
}

/** Apply a text chunk with an explicit ACP message boundary, live or from history. */
export function appendIdentifiedAcpText(
  messages: ChatTimelineNode[], messageId: string, text: string, time: number, seq: number,
): ChatTimelineNode {
  const id = `acp-msg-${messageId}`
  const index = messages.length - 1
  const tail = messages[index]
  if (tail?.role === 'assistant' && tail.id === id) {
    return messages[index] = { ...tail, text: tail.text + text, isStreaming: true }
  }
  if (tail?.role === 'assistant' && tail.isStreaming) messages[index] = { ...tail, isStreaming: false }
  const reply: ChatTimelineNode = { id, seq, role: 'assistant', time, text, isStreaming: true }
  messages.push(reply)
  return reply
}

/**
 * Apply an ACP `session/update` notification onto a Hub session view.
 */
export function applyAcpSessionUpdate(
  session: HubSessionView,
  notification: AcpSessionNotification,
  now = Date.now(),
): HubSessionView {
  const update = notification.update as Record<string, unknown>
  const kind = update['sessionUpdate']
  const nextMessages = [...session.messages]
  let nextTodos = session.todos
  let nextTitle = session.title
  let nextRunning = session.running
  let nextStepLabel = session.stepLabel

  const ensureStreamingAssistant = (): ChatTimelineNode => {
    const tail = nextMessages[nextMessages.length - 1]
    if (tail?.role === 'assistant' && (tail.isStreaming || session.running)) {
      return tail
    }
    const created: ChatTimelineNode = {
      id: `acp-ast-${now}-${nextMessages.length}`,
      seq: 0,
      role: 'assistant',
      time: now,
      text: '',
      reasoning: '',
      toolCalls: [],
      isStreaming: true,
    }
    nextMessages.push(created)
    return created
  }

  switch (kind) {
    case 'user_message_chunk': {
      const text = extractAcpText(update['content'])
      if (text) {
        const tail = nextMessages[nextMessages.length - 1]
        if (tail?.role === 'user' && tail.seq === 0) {
          nextMessages[nextMessages.length - 1] = { ...tail, text: tail.text + text }
        } else {
          nextMessages.push({
            id: `acp-usr-${now}-${nextMessages.length}`,
            seq: 0,
            role: 'user',
            time: now,
            text,
          })
        }
      }
      break
    }
    case 'agent_message_chunk': {
      const text = extractAcpText(update['content'])
      if (text) {
        const messageId = update['messageId']
        if (typeof messageId === 'string' && messageId) {
          appendIdentifiedAcpText(nextMessages, messageId, text, now, 0)
        } else {
          const target = ensureStreamingAssistant()
          nextMessages[nextMessages.length - 1] = { ...target, text: target.text + text, isStreaming: true }
        }
        nextRunning = true
        nextStepLabel = '运行中…'
      }
      break
    }
    case 'agent_thought_chunk': {
      const text = extractAcpText(update['content'])
      if (text) {
        const target = ensureStreamingAssistant()
        nextMessages[nextMessages.length - 1] = {
          ...target,
          reasoning: (target.reasoning ?? '') + text,
          isStreaming: true,
        }
        nextRunning = true
        nextStepLabel = '运行中…'
      }
      break
    }
    case 'tool_call': {
      const callId = String(update['toolCallId'] ?? `tool-${now}`)
      const target = ensureStreamingAssistant()
      const existing = target.toolCalls ?? []
      const entry: ToolCallEntry = {
        callId,
        name: String(update['name'] || update['title'] || 'tool'),
        argumentsRaw: typeof update['rawInput'] === 'string'
          ? update['rawInput']
          : JSON.stringify(update['rawInput'] ?? {}),
        status: mapAcpToolStatus(update['status']),
      }
      const idx = existing.findIndex(item => item.callId === callId)
      const toolCalls = idx >= 0
        ? existing.map((item, i) => (i === idx ? { ...item, ...entry } : item))
        : [...existing, entry]
      nextMessages[nextMessages.length - 1] = { ...target, toolCalls, isStreaming: true }
      nextRunning = true
      nextStepLabel = '运行中…'
      break
    }
    case 'tool_call_update': {
      const callId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : ''
      if (callId) {
        for (let i = nextMessages.length - 1; i >= 0; i--) {
          const msg = nextMessages[i]!
          const calls = msg.toolCalls
          const idx = calls?.findIndex(c => c.callId === callId) ?? -1
          if (!calls || idx < 0) continue
          const prev = calls[idx]!
          const status = update['status'] ? mapAcpToolStatus(update['status']) : prev.status
          const output = update['content'] || update['rawOutput'] !== undefined
            ? extractAcpToolOutput(update['content'], update['rawOutput'])
            : prev.output
          const nextName = typeof update['name'] === 'string' && update['name']
            ? update['name']
            : typeof update['title'] === 'string' && update['title']
              ? update['title']
              : prev.name
          const updatedCalls = [...calls]
          updatedCalls[idx] = {
            ...prev,
            name: nextName,
            status,
            ...(output !== undefined ? { output } : {}),
            ...(status === 'failed' ? { isError: true } : {}),
          }
          nextMessages[i] = { ...msg, toolCalls: updatedCalls }
          break
        }
      }
      break
    }
    case 'plan': {
      const entries = update['entries']
      if (Array.isArray(entries)) {
        nextTodos = entries
          .filter((e): e is { content: string; status: 'pending' | 'in_progress' | 'completed' } =>
            Boolean(e && typeof e === 'object' && typeof (e as { content?: unknown }).content === 'string'),
          )
          .map(e => ({
            content: e.content,
            status: e.status === 'in_progress' || e.status === 'completed' ? e.status : 'pending',
          }))
      }
      break
    }
    case 'session_info_update': {
      if (typeof update['title'] === 'string' && update['title'].trim()) {
        nextTitle = update['title'].trim()
      }
      break
    }
    default:
      break
  }

  const lastMsg = nextMessages[nextMessages.length - 1]
  const statusCategory = session.pendingApproval || session.pendingQuestion
    ? 'pending'
    : nextRunning
      ? 'running'
      : session.lastError
        ? 'error'
        : 'idle'

  return {
    ...session,
    title: nextTitle,
    blank: false,
    running: nextRunning,
    statusCategory,
    stepLabel: nextStepLabel,
    updatedAt: now,
    messages: nextMessages,
    todos: nextTodos,
    summaryText: lastMsg?.text ? lastMsg.text.slice(0, 120) : session.summaryText,
    ...(lastMsg?.text
      ? {
          lastMessageText: lastMsg.text.replace(/\s+/g, ' ').trim().slice(0, 140),
          lastMessageAt: lastMsg.time || now,
        }
      : {}),
  }
}
