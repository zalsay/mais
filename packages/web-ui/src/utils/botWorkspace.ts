import type { HubNodeInfo } from '@dsh-hub/protocol'
import type { MaisBotJoinedSession } from '../api/hubClient.js'
import type { HubSessionView, SessionStatusCategory } from '../types.js'

export interface JoinedBotItem {
  readonly key: string
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
  readonly displayName: string
  readonly serverName: string
  readonly previewText: string
  readonly statusCategory: SessionStatusCategory
  readonly online: boolean
  readonly canSend: boolean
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
    const displayName = live?.title?.trim() || item.label?.trim() || `Bot ${item.sessionId.slice(0, 6)}`
    const serverName = live?.serverName || node?.displayName || item.serverId
    const previewText = !online
      ? `${serverName} · 离线`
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
      serverName,
      previewText,
      statusCategory: live?.statusCategory ?? 'idle',
      online,
      canSend: item.canSend,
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
