import type { HubNodeInfo } from '@dsh-hub/protocol'
import type { MaisBotJoinedSession } from '../api/hubClient.js'
import type {
  ChatAttachmentItem,
  ChatTimelineNode,
  CoordinatorMessage,
  HubSessionView,
  SessionStatusCategory,
  ToolCallEntry,
} from '../types.js'
import type { MarkdownImageContext } from './mediaUrl.js'

import { isWorkspaceVisibleSession } from './sessionGroups.js'

export const MAX_RECENT_BOTS = 8

export interface RecentBotRecord {
  readonly serverId: string
  readonly sessionId: string
  readonly openedAt: number
  readonly title?: string
  readonly serverName?: string
  readonly modelLabel?: string
  readonly cwd?: string
  readonly summaryText?: string
  readonly lastMessageText?: string
  readonly lastMessageAt?: number
  readonly updatedAt?: number
}

export interface RecentBotItem {
  readonly key: string
  readonly serverId: string
  readonly sessionId: string
  readonly openedAt: number
  readonly displayName: string
  readonly alias?: string
  readonly originalTitle?: string
  readonly serverName: string
  readonly modelLabel?: string
  readonly cwd?: string
  readonly summaryText?: string
  readonly lastMessageText?: string
  readonly lastMessageAt?: number
  readonly statusCategory: SessionStatusCategory
  readonly online: boolean
  readonly isJoined: boolean
  readonly canSend: boolean
  readonly updatedAt: number
  readonly botShape?: string
  readonly botColor?: string
}

function optionalTrimmedString(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLen) : undefined
}

function optionalTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 8.64e15) {
    return undefined
  }
  return Math.trunc(value)
}

export function parseStoredRecentBots(raw: unknown, limit = MAX_RECENT_BOTS): RecentBotRecord[] {
  if (!Array.isArray(raw)) return []
  const byKey = new Map<string, RecentBotRecord>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const serverId = optionalTrimmedString(entry['serverId'], 256)
    const sessionId = optionalTrimmedString(entry['sessionId'], 256)
    const openedAt = optionalTimestamp(entry['openedAt'])
    if (!serverId || !sessionId || !openedAt) continue

    const record: RecentBotRecord = {
      serverId,
      sessionId,
      openedAt,
      ...(optionalTrimmedString(entry['title'], 256) ? { title: optionalTrimmedString(entry['title'], 256) } : {}),
      ...(optionalTrimmedString(entry['serverName'], 256) ? { serverName: optionalTrimmedString(entry['serverName'], 256) } : {}),
      ...(optionalTrimmedString(entry['modelLabel'], 256) ? { modelLabel: optionalTrimmedString(entry['modelLabel'], 256) } : {}),
      ...(optionalTrimmedString(entry['cwd'], 1024) ? { cwd: optionalTrimmedString(entry['cwd'], 1024) } : {}),
      ...(optionalTrimmedString(entry['summaryText'], 512) ? { summaryText: optionalTrimmedString(entry['summaryText'], 512) } : {}),
      ...(optionalTrimmedString(entry['lastMessageText'], 512) ? { lastMessageText: optionalTrimmedString(entry['lastMessageText'], 512) } : {}),
      ...(optionalTimestamp(entry['lastMessageAt']) ? { lastMessageAt: optionalTimestamp(entry['lastMessageAt']) } : {}),
      ...(optionalTimestamp(entry['updatedAt']) ? { updatedAt: optionalTimestamp(entry['updatedAt']) } : {}),
    }

    const key = `${serverId}::${sessionId}`
    const prev = byKey.get(key)
    if (!prev || record.openedAt > prev.openedAt) {
      byKey.set(key, record)
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.openedAt - a.openedAt)
    .slice(0, Math.max(0, limit))
}

export function upsertRecentBotRecord(
  existing: ReadonlyArray<RecentBotRecord>,
  incoming: Omit<RecentBotRecord, 'openedAt'> & { readonly openedAt?: number },
  limit = MAX_RECENT_BOTS,
): RecentBotRecord[] {
  const serverId = optionalTrimmedString(incoming.serverId, 256)
  const sessionId = optionalTrimmedString(incoming.sessionId, 256)
  if (!serverId || !sessionId) return [...existing]

  const key = `${serverId}::${sessionId}`
  const prior = existing.find(item => `${item.serverId}::${item.sessionId}` === key)
  const openedAt = optionalTimestamp(incoming.openedAt) ?? Date.now()

  const pickString = (next: string | undefined, prev: string | undefined, maxLen = 512): string | undefined =>
    optionalTrimmedString(next, maxLen) ?? optionalTrimmedString(prev, maxLen)
  const pickTime = (next: number | undefined, prev: number | undefined): number | undefined =>
    optionalTimestamp(next) ?? optionalTimestamp(prev)

  const title = pickString(incoming.title, prior?.title, 256)
  const serverName = pickString(incoming.serverName, prior?.serverName, 256)
  const modelLabel = pickString(incoming.modelLabel, prior?.modelLabel, 256)
  const cwd = pickString(incoming.cwd, prior?.cwd, 1024)
  const summaryText = pickString(incoming.summaryText, prior?.summaryText, 512)
  const lastMessageText = pickString(incoming.lastMessageText, prior?.lastMessageText, 512)
  const lastMessageAt = pickTime(incoming.lastMessageAt, prior?.lastMessageAt)
  const updatedAt = pickTime(incoming.updatedAt, prior?.updatedAt)

  const merged: RecentBotRecord = {
    serverId,
    sessionId,
    openedAt,
    ...(title ? { title } : {}),
    ...(serverName ? { serverName } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(cwd ? { cwd } : {}),
    ...(summaryText ? { summaryText } : {}),
    ...(lastMessageText ? { lastMessageText } : {}),
    ...(lastMessageAt ? { lastMessageAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }

  const remaining = existing.filter(item => `${item.serverId}::${item.sessionId}` !== key)
  return [merged, ...remaining]
    .sort((a, b) => b.openedAt - a.openedAt)
    .slice(0, Math.max(0, limit))
}

export function buildRecentBotsList(
  records: ReadonlyArray<RecentBotRecord>,
  liveSessions: ReadonlyArray<HubSessionView>,
  joinedSessions: ReadonlyArray<MaisBotJoinedSession>,
  nodes: ReadonlyArray<HubNodeInfo>,
  appearanceLookup: (serverId: string) => { readonly botShape?: string; readonly botColor?: string },
  options?: {
    readonly hideMissingNodes?: boolean
    readonly loadedServerIds?: ReadonlySet<string>
  },
): RecentBotItem[] {
  const sessionByKey = new Map(liveSessions.map(s => [s.key, s]))
  const joinedByKey = new Map(joinedSessions.map(j => [`${j.serverId}::${j.sessionId}`, j]))
  const nodeById = new Map(nodes.map(n => [n.serverId, n]))

  const items: RecentBotItem[] = []
  for (const record of records) {
    const key = `${record.serverId}::${record.sessionId}`
    const live = sessionByKey.get(key)
    const joined = joinedByKey.get(key)
    const node = nodeById.get(record.serverId)

    if (live && !isWorkspaceVisibleSession(live)) continue
    if (options?.hideMissingNodes && !node) continue
    if (options?.loadedServerIds?.has(record.serverId) && !live && !joined) continue

    const appearance = appearanceLookup(record.serverId)
    const originalTitle = live?.title?.trim() || joined?.label?.trim() || record.title?.trim() || ''
    const alias = joined?.alias?.trim() || undefined
    const displayName = alias || originalTitle || `Session ${record.sessionId.slice(0, 8)}`
    const online = node ? node.status === 'online' : (joined ? joined.online : false)
    const serverName = live?.serverName || node?.displayName || record.serverName || record.serverId

    items.push({
      key,
      serverId: record.serverId,
      sessionId: record.sessionId,
      openedAt: record.openedAt,
      displayName,
      ...(alias ? { alias } : {}),
      ...(originalTitle ? { originalTitle } : {}),
      serverName,
      ...(live?.modelLabel || record.modelLabel ? { modelLabel: live?.modelLabel || record.modelLabel } : {}),
      ...(live?.cwd || record.cwd ? { cwd: live?.cwd || record.cwd } : {}),
      ...(live?.summaryText || record.summaryText ? { summaryText: live?.summaryText || record.summaryText } : {}),
      ...(live?.lastMessageText ?? record.lastMessageText ? { lastMessageText: live?.lastMessageText ?? record.lastMessageText } : {}),
      ...(live?.lastMessageAt ?? record.lastMessageAt ? { lastMessageAt: live?.lastMessageAt ?? record.lastMessageAt } : {}),
      statusCategory: live?.statusCategory ?? 'idle',
      online,
      isJoined: Boolean(joined),
      canSend: joined ? joined.canSend : true,
      updatedAt: live?.updatedAt ?? record.updatedAt ?? record.openedAt,
      botShape: appearance.botShape,
      botColor: appearance.botColor,
    })
  }
  return items
}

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
  ...targetGroups: ReadonlyArray<ReadonlyArray<ConnectionTarget<T>>>
): ConnectionTarget<T>[] {
  const result: ConnectionTarget<T>[] = []
  const seen = new Set<string>()
  for (const group of targetGroups) {
    for (const item of group) {
      if (!item.key || seen.has(item.key)) continue
      seen.add(item.key)
      result.push(item)
    }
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

export function resolveMentionMarkdownImageContext(
  message: Pick<CoordinatorMessage, 'sessionTarget'>,
  fallback: MarkdownImageContext,
  options: { readonly baseUrl?: string; readonly token?: string; readonly cwd?: string } = {},
): MarkdownImageContext {
  const target = message.sessionTarget
  if (!target?.serverId || !target.sessionId) return fallback
  return {
    kind: 'node',
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.token ? { token: options.token } : {}),
    serverId: target.serverId,
    sessionId: target.sessionId,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  }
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
