import type {
  ContentBlock as AcpContentBlock,
  PlanEntry,
  SessionNotification,
  SessionUpdate,
  StopReason,
  ToolKind,
} from '@agentclientprotocol/sdk'
import type { PromptContentPart } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session/types'

/** Map dsh tool names onto ACP ToolKind categories. */
export function inferToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase()
  if (lower.includes('read') || lower === 'glob' || lower === 'grep' || lower.includes('search')) {
    return 'read'
  }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('replace')) {
    return 'edit'
  }
  if (lower.includes('delete') || lower.includes('remove')) return 'delete'
  if (lower.includes('bash') || lower.includes('pwsh') || lower.includes('terminal') || lower.includes('exec')) {
    return 'execute'
  }
  if (lower.includes('fetch') || lower.includes('web')) return 'fetch'
  return 'other'
}

/** Convert ACP prompt blocks into dsh PromptContentPart[]. */
export function acpPromptToDshParts(blocks: readonly AcpContentBlock[]): PromptContentPart[] {
  const parts: PromptContentPart[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'resource_link') {
      const label = block.name || block.uri
      parts.push({ type: 'text', text: `[resource_link name=${label} uri=${block.uri}]` })
    } else if (block.type === 'resource') {
      if ('text' in block.resource && typeof block.resource.text === 'string') {
        parts.push({ type: 'text', text: block.resource.text })
      }
    } else if (block.type === 'image') {
      const mediaType = block.mimeType
      if (mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/webp' || mediaType === 'image/gif') {
        parts.push({ type: 'image', mediaType, data: block.data })
      }
    }
  }
  return parts
}

/** Map dsh TurnEndReason onto ACP StopReason. */
export function turnEndToAcpStopReason(reason: TurnEndReason): StopReason {
  switch (reason.kind) {
    case 'completed':
      return 'end_turn'
    case 'max-tokens':
      return 'max_tokens'
    case 'aborted':
    case 'interrupted':
      return 'cancelled'
    case 'blocked':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

/**
 * Project a dsh SessionEvent into zero or more ACP SessionUpdate objects.
 * Used identically for live streaming and `session/load` history replay.
 */
export function sessionEventToAcpUpdates(
  event: SessionEvent,
  options: { readonly includeUserMessages?: boolean; readonly liveChunks?: boolean } = {},
): SessionUpdate[] {
  const updates: SessionUpdate[] = []
  const liveChunks = options.liveChunks ?? true

  switch (event.type) {
    case 'user/message': {
      if (!options.includeUserMessages) break
      const msg = event.data as { content?: Array<{ type: string; text?: string }> }
      for (const block of msg.content ?? []) {
        if (block.type === 'text' && block.text) {
          updates.push({
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: block.text },
          })
        }
      }
      break
    }
    case 'assistant/chunk': {
      if (!liveChunks) break
      const chunk = event.data.chunk
      if (chunk.type === 'text-delta' && chunk.text.length > 0) {
        updates.push({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: chunk.text },
        })
      } else if (chunk.type === 'reasoning-delta' && chunk.text.length > 0) {
        updates.push({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: chunk.text },
        })
      }
      break
    }
    case 'assistant/message': {
      if (!liveChunks) {
        const msg = event.data.message as { content?: Array<{ type: string; text?: string }> }
        for (const block of msg.content ?? []) {
          if (block.type === 'reasoning' && block.text) {
            updates.push({
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: block.text },
            })
          } else if (block.type === 'text' && block.text) {
            updates.push({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: block.text },
            })
          }
        }
      }
      break
    }
    case 'tool/call': {
      const rawInput = safeParseJson(event.data.arguments)
      updates.push({
        sessionUpdate: 'tool_call',
        toolCallId: event.data.callId,
        title: event.data.name,
        name: event.data.name,
        kind: inferToolKind(event.data.name),
        status: 'in_progress',
        rawInput,
      })
      break
    }
    case 'tool/result': {
      const block = event.data.message.content[0] as unknown as {
        callId: string
        isError?: boolean
        content?: unknown
      }
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId: block.callId,
        status: event.data.error || block.isError ? 'failed' : 'completed',
        rawOutput: block.content,
        ...(event.data.meta !== undefined ? { _meta: { dshToolMeta: event.data.meta } } : {}),
      })
      break
    }
    case 'todo/write': {
      const entries: PlanEntry[] = event.data.todos.map(todo => ({
        content: todo.content,
        priority: 'medium',
        status: todo.status === 'in_progress'
          ? 'in_progress'
          : todo.status === 'completed'
            ? 'completed'
            : 'pending',
      }))
      updates.push({
        sessionUpdate: 'plan',
        entries,
      })
      break
    }
    default:
      break
  }

  // Carry dsh title updates if present on dynamic event extensions.
  if ((event.type as string) === 'session/title') {
    const titleData = event.data as { title?: string }
    if (typeof titleData.title === 'string') {
      updates.push({
        sessionUpdate: 'session_info_update',
        title: titleData.title,
        updatedAt: new Date(event.time).toISOString(),
      })
    }
  }

  return updates
}

export function wrapSessionNotification(sessionId: string, update: SessionUpdate): SessionNotification {
  return { sessionId, update }
}
