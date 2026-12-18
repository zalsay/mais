import type { HubNodeInfo } from '@dsh-hub/protocol'
import type { MaisBotJoinedSession } from '../api/hubClient.js'
import type {
  ChatAttachmentItem,
  ChatTimelineNode,
  HubSessionView,
  SessionStatusCategory,
  ToolCallEntry,
} from '../types.js'

export interface JoinedBotItem {
  readonly key: string
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
  readonly displayName: string
  readonly alias?: string
  readonly originalTitle?: string
  readonly serverName: string
  readonly previewText: string
  readonly statusCategory: SessionStatusCategory
  readonly online: boolean
  readonly canSend: boolean
  readonly canSendOffline: boolean
  readonly source: 'config' | 'web'
  readonly updatedAt: number
  readonly botShape?: string
  readonly botColor?: string
}

/**
 * Build the Pure Bot roster strictly from sessions explicitly added to Mais Bot
 * (via card `更多操作 -> 加入到 Mais Bot` or server config). Unjoined sessions
 * are never included.
 */
export function buildJoinedBotsList(
  joinedSessions: ReadonlyArray<MaisBotJoinedSession>,
  liveSessions: ReadonlyArray<HubSessionView>,
  nodes: ReadonlyArray<HubNodeInfo>,
  appearanceLookup: (serverId: string) => { readonly botShape?: string; readonly botColor?: string },
  query = '',
): JoinedBotItem[] {
  const sessionByKey = new Map(liveSessions.map(s => [s.key, s]))
  const nodeById = new Map(nodes.map(n => [n.serverId, n]))
  const q = query.trim().toLowerCase()

  const items = joinedSessions.map((item): JoinedBotItem => {
    const key = `${item.serverId}::${item.sessionId}`
    const live = sessionByKey.get(key)
    const node = nodeById.get(item.serverId)
    const appearance = appearanceLookup(item.serverId)
    const online = node ? node.status === 'online' : item.online
    const canSendOffline = item.canSend
      && (node ? node.acceptsOfflinePrompts === true : item.acceptsOfflinePrompts === true)
    const originalTitle = live?.title?.trim() || item.label?.trim() || ''
    const displayName = item.alias?.trim() || originalTitle || `Bot ${item.sessionId.slice(0, 6)}`
    const serverName = live?.serverName || node?.displayName || item.serverId
    const previewText = !online
      ? `${serverName} · ${canSendOffline ? '离线，可排队' : '离线'}`
      : live?.summaryText?.trim()
        ? live.summaryText.trim()
        : item.canSend
          ? `${serverName} · 可对话`
          : `${serverName} · 只读共享`

    return {
      key,
      shareId: item.shareId,
      serverId: item.serverId,
      sessionId: item.sessionId,
      displayName,
      ...(item.alias?.trim() ? { alias: item.alias.trim() } : {}),
      ...(originalTitle ? { originalTitle } : {}),
      serverName,
      previewText,
      statusCategory: live?.statusCategory ?? 'idle',
      online,
      canSend: item.canSend,
      canSendOffline,
      source: item.source,
      updatedAt: live?.updatedAt ?? 0,
      botShape: appearance.botShape,
      botColor: appearance.botColor,
    }
  })

  items.sort((a, b) =>
    b.updatedAt - a.updatedAt
    || Number(b.online) - Number(a.online)
    || Number(b.canSend) - Number(a.canSend)
    || a.displayName.localeCompare(b.displayName, 'zh-CN'),
  )

  if (!q) return items
  return items.filter(bot =>
    bot.displayName.toLowerCase().includes(q)
    || bot.serverName.toLowerCase().includes(q)
    || bot.previewText.toLowerCase().includes(q),
  )
}

export function formatCoordinatorThinkingLabel(
  sessions: ReadonlyArray<HubSessionView>,
  dispatchedKeys: ReadonlySet<string>,
  cancelNotice?: string,
): string {
  if (cancelNotice) return cancelNotice
  const workers = sessions
    .filter(s => s.statusCategory === 'running' && dispatchedKeys.has(s.key))
    .map(s => s.title?.trim() || s.serverName)
  if (workers.length > 0) return `正在协调 ${workers.join('、')}`
  return 'Mais Bot 正在思考…'
}

export interface BotDisplayAssistantNode {
  readonly id: string
  readonly seq: number
  readonly role: 'assistant'
  readonly time: number
  readonly text: string
  readonly textParts: readonly string[]
  readonly attachments: readonly ChatAttachmentItem[]
  readonly reasoning: string
  readonly toolCalls: readonly ToolCallEntry[]
  readonly turnEnded: boolean
  readonly isStreaming: boolean
  readonly isThoughtStreaming: boolean
}

export type BotDisplayNonAssistantNode = Omit<ChatTimelineNode, 'role'> & {
  readonly role: 'user' | 'system-notice'
}

export type BotDisplayMessage = BotDisplayNonAssistantNode | BotDisplayAssistantNode

function hasVisibleAssistantContent(node: ChatTimelineNode): boolean {
  return Boolean(
    node.reasoning?.trim()
    || (node.toolCalls && node.toolCalls.length > 0)
    || (node.attachments && node.attachments.length > 0)
    || node.text.trim(),
  )
}

function mergeAttachments(group: ReadonlyArray<ChatTimelineNode>): ChatAttachmentItem[] {
  const merged: ChatAttachmentItem[] = []
  const seen = new Set<string>()
  for (const node of group) {
    for (const att of node.attachments ?? []) {
      const key = att.previewUrl || att.attachmentRef?.attachmentId || att.filePath || `${att.kind}:${att.name}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(att)
    }
  }
  return merged
}

function mergeToolCallLists(group: ReadonlyArray<ChatTimelineNode>): ToolCallEntry[] {
  const merged: ToolCallEntry[] = []
  for (const node of group) {
    for (const call of node.toolCalls ?? []) {
      const idx = merged.findIndex(existing => existing.callId === call.callId)
      if (idx >= 0) {
        const prev = merged[idx]!
        merged[idx] = {
          ...prev,
          ...call,
          name: call.name === 'tool' ? prev.name : call.name,
        }
      } else {
        merged.push(call)
      }
    }
  }
  return merged
}

/**
 * Merge consecutive assistant timeline nodes (no intervening user or system-notice
 * entry) into a single display item so multi-step reasoning and tool calls within one
 * bot reply collapse into one unified thought process block.
 */
export function buildBotDisplayMessages(messages: ReadonlyArray<ChatTimelineNode>): BotDisplayMessage[] {
  const result: BotDisplayMessage[] = []
  let assistantRun: ChatTimelineNode[] = []

  const flushRun = () => {
    if (assistantRun.length === 0) return
    const visible = assistantRun.filter(hasVisibleAssistantContent)
    assistantRun = []
    if (visible.length === 0) return
    const first = visible[0]!
    const last = visible[visible.length - 1]!
    const textParts = visible.map(n => n.text).filter(t => t.trim().length > 0)
    const reasoningParts = visible
      .map(n => n.reasoning ?? '')
      .filter(r => r.trim().length > 0)
    const toolCalls = mergeToolCallLists(visible)
    const attachments = mergeAttachments(visible)
    const turnEnded = Boolean(last.turnEnded)
    const isStreaming = Boolean(last.isStreaming && !turnEnded)
    result.push({
      id: first.id,
      seq: first.seq,
      role: 'assistant',
      time: first.time,
      text: textParts.join('\n\n'),
      textParts,
      attachments,
      reasoning: reasoningParts.join('\n\n'),
      toolCalls,
      turnEnded,
      isStreaming,
      isThoughtStreaming: Boolean(isStreaming && !last.text.trim() && attachments.length === 0),
    })
  }

  for (const m of messages) {
    if (m.role === 'assistant') {
      assistantRun.push(m)
      if (m.turnEnded) flushRun()
      continue
    }
    flushRun()
    result.push(m as BotDisplayNonAssistantNode)
  }
  flushRun()
  return result
}

export function resolveMentionAppearance(
  mention: string,
  sessionTarget: { readonly serverId: string; readonly sessionId: string } | undefined,
  maisBotSessions: ReadonlyArray<MaisBotJoinedSession>,
  sessions: ReadonlyArray<HubSessionView>,
  nodeAppearance: (serverId: string) => { readonly botShape?: string; readonly botColor?: string },
): { readonly label: string; readonly botShape?: string; readonly botColor?: string } {
  const cleanName = mention.trim().replace(/^@/, '')
  let serverId = sessionTarget?.serverId
  if (!serverId && cleanName) {
    const joined = maisBotSessions.find(item => item.alias === cleanName || item.label === cleanName)
    if (joined) {
      serverId = joined.serverId
    } else {
      const liveSession = sessions.find(s => s.title?.trim() === cleanName)
      if (liveSession) serverId = liveSession.serverId
    }
  }
  const appearance = serverId ? nodeAppearance(serverId) : {}
  return {
    label: mention,
    botShape: appearance.botShape,
    botColor: appearance.botColor,
  }
}

export function isJoinedBotHistoryLoading(
  bot: Pick<JoinedBotItem, 'online'> | undefined,
  session: Pick<HubSessionView, 'historyLoaded' | 'historyLoading' | 'historyError'> | undefined,
  connectionError?: string,
): boolean {
  if (!bot) return false
  if (session) {
    if (session.historyLoaded || session.historyError) return false
    return Boolean(session.historyLoading || bot.online)
  }
  return Boolean(bot.online && !connectionError)
}

export interface ConnectionTarget<T> {
  readonly key: string
  readonly status: SessionStatusCategory
  readonly target: T
}

export function selectConnectionTargets<T>(
  joinedTargets: ReadonlyArray<ConnectionTarget<T>>,
  serverTargets: ReadonlyArray<ConnectionTarget<T>>,
): ConnectionTarget<T>[] {
  const result: ConnectionTarget<T>[] = []
  const seen = new Set<string>()
  for (const item of joinedTargets) {
    if (!item.key || seen.has(item.key)) continue
    seen.add(item.key)
    result.push(item)
  }
  for (const item of serverTargets) {
    if (!item.key || seen.has(item.key)) continue
    seen.add(item.key)
    result.push(item)
  }
  return result
}

export function extractLatestMessagePreview(
  messages: ReadonlyArray<Pick<ChatTimelineNode, 'role' | 'text' | 'time' | 'attachments'>>,
): { readonly text: string; readonly time?: number } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    const collapsed = msg.text.replace(/\s+/g, ' ').trim()
    if (collapsed) {
      return {
        text: collapsed.slice(0, 140),
        ...(msg.time > 0 ? { time: msg.time } : {}),
      }
    }
    if (msg.attachments && msg.attachments.length > 0) {
      return {
        text: msg.attachments.some(a => a.kind === 'image') ? '[图片]' : '[附件]',
        ...(msg.time > 0 ? { time: msg.time } : {}),
      }
    }
  }
  return undefined
}

export function resolveSessionCardPreview(
  session: Pick<HubSessionView, 'lastMessageText' | 'lastError' | 'summaryText'> | undefined,
  options?: { readonly online?: boolean; readonly loading?: boolean },
): string {
  const latest = session?.lastMessageText?.trim()
  if (latest) return latest
  const err = session?.lastError?.trim()
  if (err) return err
  const summary = session?.summaryText?.trim() ?? ''
  if (summary && !summary.startsWith('工作目录：') && !/^Session\s+\S+$/.test(summary)) {
    return summary
  }
  if (options?.loading) return '读取最近对话…'
  if (options?.online === false) return '暂无最近对话记录'
  return '暂无对话内容'
}

function twoDigit(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatRecentMessageTime(timestamp?: number, now = Date.now()): string {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0 || timestamp > 8.64e15) {
    return ''
  }
  const d = new Date(timestamp)
  const ref = new Date(now)
  if (
    d.getFullYear() === ref.getFullYear()
    && d.getMonth() === ref.getMonth()
    && d.getDate() === ref.getDate()
  ) {
    return `${twoDigit(d.getHours())}:${twoDigit(d.getMinutes())}`
  }
  if (d.getFullYear() === ref.getFullYear()) {
    return `${twoDigit(d.getMonth() + 1)}-${twoDigit(d.getDate())} ${twoDigit(d.getHours())}:${twoDigit(d.getMinutes())}`
  }
  return `${d.getFullYear()}-${twoDigit(d.getMonth() + 1)}-${twoDigit(d.getDate())}`
}

export function isJoinedBotsListLoading(state: {
  readonly hydrated: boolean
  readonly joinedCount: number
  readonly sessionsLoading: boolean
  readonly accessAvailable: boolean | null
  readonly sessionsError?: string
  readonly connectionError?: string
}): boolean {
  if (state.sessionsError || state.connectionError || state.accessAvailable === false) return false
  if (!state.hydrated) return true
  return state.joinedCount === 0 && state.sessionsLoading
}
