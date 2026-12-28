import type { HubSessionView } from '../types.js'

/**
 * Subagent sessions are internal DSH children. They can only be addressed
 * through their durable parent, so they are not ordinary workspace sessions.
 */
export function isWorkspaceVisibleSession(session: Pick<HubSessionView, 'origin' | 'parentSessionId'>): boolean {
  return session.origin !== 'subagent' && !session.parentSessionId
}

/**
 * A display-only title group. The member sessions retain their own IDs and
 * are still opened individually; grouping only changes the home-page view.
 */
export interface SessionTitleGroup {
  readonly key: string
  readonly title: string
  readonly serverId: string
  readonly serverName: string
  readonly primary: HubSessionView
  readonly sessions: readonly HubSessionView[]
}

function groupKey(session: HubSessionView): string {
  const title = session.title?.trim()
  if (!title) return `session:${session.key}`
  return `title:${JSON.stringify([session.serverId, session.cwd || null, title])}`
}

/**
 * Groups titled sessions by node, workspace and exact trimmed title.
 * Untitled sessions deliberately remain one group per session.
 */
export function groupSessionsByTitle(sessions: readonly HubSessionView[]): SessionTitleGroup[] {
  const groups = new Map<string, HubSessionView[]>()
  for (const session of sessions.toSorted((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    const key = groupKey(session)
    const members = groups.get(key)
    if (members) members.push(session)
    else groups.set(key, [session])
  }

  return [...groups.entries()].map(([key, members]) => {
    const primary = members[0]!
    return {
      key,
      title: primary.title?.trim() || `Session ${primary.sessionId.slice(0, 8)}`,
      serverId: primary.serverId,
      serverName: primary.serverName,
      primary,
      sessions: members,
    }
  })
}

/**
 * Orders node buckets by the node list order rather than session recency so
 * concurrently active nodes do not reorder the workspace sections. Server IDs
 * missing from the node list are appended in their original order.
 */
export function orderServerIdsByNodes(
  serverIds: Iterable<string>,
  nodeServerIds: readonly string[],
): string[] {
  const remaining = new Set(serverIds)
  const ordered: string[] = []
  for (const serverId of nodeServerIds) {
    if (remaining.delete(serverId)) ordered.push(serverId)
  }
  return [...ordered, ...remaining]
}
