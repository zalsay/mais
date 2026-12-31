import { maisNativeWebEndpoint } from './maisNativeWeb.js'

export type GroupScopeKind = 'auto' | 'host' | 'members' | 'all'
export type GroupRoundStatus = 'queued' | 'planning' | 'collecting' | 'summarizing' | 'completed' | 'ended' | 'failed'
export type GroupCallStatus = 'pending' | 'waiting_idle' | 'dispatched' | 'replied' | 'timeout' | 'offline' | 'stopped' | 'unconfirmed'
export type GroupCallOrigin = 'initial' | 'followup' | 'user_append'
export type GroupMessageKind = 'text' | 'call_card' | 'summary'
export type GroupContextMode = 'original' | 'dedicated'

export interface GroupInfo {
  readonly groupId: string
  readonly creatorOwner: string
  readonly runtimeOwner: string
  readonly name: string
  readonly hostSessionId: string
  readonly hostCwd?: string
  readonly hostAgentPreset?: string
  readonly hostGeneration: number
  readonly pinned: boolean
  readonly memberVersion: number
  readonly lastActivityAt: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface GroupMember {
  readonly memberId: string
  readonly groupId: string
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
  readonly contextMode: GroupContextMode
  readonly label: string
  readonly role?: string
  readonly position: number
  readonly active: boolean
  readonly createdAt: number
}

export interface GroupRound {
  readonly roundId: string
  readonly groupId: string
  readonly clientMessageId: string
  readonly userMessageId: string
  readonly userText: string
  readonly scopeKind: GroupScopeKind
  readonly scopeMemberIds: readonly string[]
  readonly quoteMessageIds: readonly string[]
  readonly status: GroupRoundStatus
  readonly batch: number
  readonly autoFollowupUsed: boolean
  readonly version: number
  readonly summaryVersion: number
  readonly hasLateReplies: boolean
  readonly activeHostTurnId?: string
  readonly failureReason?: string
  readonly createdAt: number
  readonly startedAt?: number
  readonly endedAt?: number
  readonly updatedAt: number
}

export interface GroupCall {
  readonly callId: string
  readonly groupId: string
  readonly roundId: string
  readonly batch: number
  readonly memberId: string
  readonly memberLabel: string
  readonly role?: string
  readonly question: string
  readonly quoteMessageIds: readonly string[]
  readonly origin: GroupCallOrigin
  readonly status: GroupCallStatus
  readonly requestId: string
  readonly dispatchId?: string
  readonly deadlineAt: number
  readonly memberReplyMessageId?: string
  readonly dispatchedAt?: number
  readonly repliedAt?: number
  readonly late: boolean
  readonly failureNote?: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface GroupQuotePreview {
  readonly messageId: string
  readonly authorLabel: string
  readonly textPreview: string
}

export interface GroupMessage {
  readonly id: string
  readonly groupId: string
  readonly seq: number
  readonly authorKind: 'user' | 'host' | 'member' | 'system'
  readonly memberId?: string
  readonly authorLabel: string
  readonly roleLabel?: string
  readonly kind: GroupMessageKind
  readonly text: string
  readonly roundId?: string
  readonly callId?: string
  readonly callIds: readonly string[]
  readonly questionPreview?: string
  readonly quoteMessageIds: readonly string[]
  readonly quoteSnapshot: readonly GroupQuotePreview[]
  readonly late: boolean
  readonly summaryVersion?: number
  readonly createdAt: number
}

export interface GroupActiveRoundSummary {
  readonly roundId: string
  readonly status: GroupRoundStatus
  readonly replied: number
  readonly total: number
}

export type GroupListItem = GroupInfo & {
  readonly members: readonly GroupMember[]
  readonly activeRound: GroupActiveRoundSummary | null
}

export interface GroupSnapshot {
  readonly group: GroupInfo
  readonly members: readonly GroupMember[]
  readonly rounds: readonly GroupRound[]
  readonly calls: readonly GroupCall[]
  readonly messages: readonly GroupMessage[]
  readonly hasMoreMessages: boolean
  readonly nextBeforeSeq?: number
  readonly lastEventId: number
}

export interface GroupMessagesPage {
  readonly items: GroupMessage[]
  readonly hasMore: boolean
  readonly nextBeforeSeq?: number
}

export interface GroupStreamEvent {
  readonly seq: number
  readonly type: string
  readonly group?: GroupInfo
  readonly members?: readonly GroupMember[]
  readonly round?: GroupRound
  readonly call?: GroupCall
  readonly message?: GroupMessage
}

export interface GroupMutationResult {
  readonly round?: GroupRound
  readonly call?: GroupCall
  readonly message?: GroupMessage
  readonly appended?: boolean
  readonly deduped?: boolean
}

export class GroupChatApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message)
    this.name = 'GroupChatApiError'
  }
}

/** Same-origin URL so Mais login cookies and portal subpaths keep working. */
export function maisGroupsEndpoint(baseUrl: string): string | undefined {
  const entry = maisNativeWebEndpoint(baseUrl)
  return entry ? new URL('./groups', entry).href : undefined
}

export function groupEndpoint(baseUrl: string, groupId: string, subpath = ''): string | undefined {
  const root = maisGroupsEndpoint(baseUrl)
  if (!root || !groupId) return undefined
  return `${root}/${encodeURIComponent(groupId)}${subpath}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const BROWSER_REQUEST = {
  credentials: 'same-origin',
  mode: 'same-origin',
  redirect: 'error',
  cache: 'no-store',
} as const

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('accept', 'application/json')
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json')
  const response = await fetch(url, { ...BROWSER_REQUEST, ...init, headers })
  let body: unknown
  try { body = await response.json() } catch { body = undefined }
  if (!response.ok) {
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : undefined
    const message = isRecord(body) && typeof body.message === 'string' && body.message
      ? body.message
      : `群聊请求返回 HTTP ${response.status}`
    throw new GroupChatApiError(response.status, message, code)
  }
  return body as T
}

export async function fetchGroups(baseUrl: string, signal?: AbortSignal): Promise<{ available: boolean; groups: GroupListItem[] }> {
  const root = maisGroupsEndpoint(baseUrl)
  if (!root) throw new GroupChatApiError(503, '当前部署未开放群聊入口。', 'group_chat_unavailable')
  const data = await requestJson<{ available?: boolean; groups?: GroupListItem[] }>(root, { signal })
  return { available: data.available !== false, groups: Array.isArray(data.groups) ? data.groups : [] }
}

export async function createGroupRequest(
  baseUrl: string,
  input: { name: string; members: ReadonlyArray<{ shareId: string; contextMode: GroupContextMode }> },
  signal?: AbortSignal,
): Promise<{ group: GroupInfo; members: GroupMember[] }> {
  const root = maisGroupsEndpoint(baseUrl)
  if (!root) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  return requestJson(root, { method: 'POST', body: JSON.stringify(input), signal })
}

export async function fetchGroupSnapshot(baseUrl: string, groupId: string, signal?: AbortSignal): Promise<GroupSnapshot> {
  const url = groupEndpoint(baseUrl, groupId)
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  const data = await requestJson<Omit<GroupSnapshot, 'nextBeforeSeq'> & { nextBeforeSeq?: number }>(url, { signal })
  return data
}

export async function patchGroupRequest(
  baseUrl: string,
  groupId: string,
  patch: { name?: string; pinned?: boolean },
  signal?: AbortSignal,
): Promise<{ group: GroupInfo; members: GroupMember[] }> {
  const url = groupEndpoint(baseUrl, groupId)
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  return requestJson(url, { method: 'PATCH', body: JSON.stringify(patch), signal })
}

export async function fetchGroupMessages(
  baseUrl: string,
  groupId: string,
  beforeSeq?: number,
  signal?: AbortSignal,
): Promise<GroupMessagesPage> {
  const url = groupEndpoint(baseUrl, groupId, '/messages')
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  const parsed = new URL(url)
  if (beforeSeq !== undefined) parsed.searchParams.set('beforeSeq', String(beforeSeq))
  parsed.searchParams.set('limit', '50')
  return requestJson(parsed.href, { signal })
}

export async function addGroupMembersRequest(
  baseUrl: string,
  groupId: string,
  members: ReadonlyArray<{ shareId: string; contextMode: GroupContextMode }>,
  signal?: AbortSignal,
): Promise<{ members: GroupMember[] }> {
  const url = groupEndpoint(baseUrl, groupId, '/members')
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  return requestJson(url, { method: 'POST', body: JSON.stringify({ members }), signal })
}

export async function removeGroupMemberRequest(
  baseUrl: string,
  groupId: string,
  memberId: string,
  signal?: AbortSignal,
): Promise<{ members: GroupMember[]; calls: GroupCall[] }> {
  const url = groupEndpoint(baseUrl, groupId, `/members/${encodeURIComponent(memberId)}`)
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15_000)
  const onCallerAbort = () => ctrl.abort()
  if (signal) {
    if (signal.aborted) ctrl.abort()
    else signal.addEventListener('abort', onCallerAbort, { once: true })
  }
  try {
    return await requestJson(url, { method: 'DELETE', signal: ctrl.signal })
  } catch (err) {
    if (ctrl.signal.aborted && !signal?.aborted) {
      throw new GroupChatApiError(504, '移出请求超时（可能网络或网关中断），正在重新同步成员列表。')
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}

export async function postGroupMessageRequest(
  baseUrl: string,
  groupId: string,
  input: {
    clientMessageId: string
    text: string
    scopeKind: GroupScopeKind
    memberIds: readonly string[]
    quoteMessageIds: readonly string[]
    append: boolean
  },
  signal?: AbortSignal,
): Promise<GroupMutationResult> {
  const url = groupEndpoint(baseUrl, groupId, '/messages')
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  return requestJson(url, { method: 'POST', body: JSON.stringify(input), signal })
}

export async function groupRoundActionRequest(
  baseUrl: string,
  groupId: string,
  roundId: string,
  action: 'withdraw' | 'end' | 'summarize' | 'retry',
  signal?: AbortSignal,
): Promise<GroupMutationResult> {
  const url = groupEndpoint(baseUrl, groupId, `/rounds/${encodeURIComponent(roundId)}/${action}`)
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  return requestJson(url, { method: 'POST', body: '{}', signal })
}

export async function refreshGroupCallRequest(
  baseUrl: string,
  groupId: string,
  callId: string,
  signal?: AbortSignal,
): Promise<{ call: GroupCall }> {
  const url = groupEndpoint(baseUrl, groupId, `/calls/${encodeURIComponent(callId)}/refresh`)
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  return requestJson(url, { method: 'POST', body: '{}', signal })
}

export async function continueWaitGroupCallRequest(
  baseUrl: string,
  groupId: string,
  callId: string,
  signal?: AbortSignal,
): Promise<GroupMutationResult> {
  const url = groupEndpoint(baseUrl, groupId, `/calls/${encodeURIComponent(callId)}/continue-wait`)
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  return requestJson(url, { method: 'POST', body: '{}', signal })
}

export async function readGroupEvents(
  baseUrl: string,
  groupId: string,
  after: number,
  signal: AbortSignal,
  onEvent: (event: GroupStreamEvent) => void,
): Promise<void> {
  const url = groupEndpoint(baseUrl, groupId, '/events')
  if (!url) throw new GroupChatApiError(503, '当前部署未开放群聊入口。')
  const parsed = new URL(url)
  parsed.searchParams.set('after', String(Math.max(0, Math.trunc(after))))
  const response = await fetch(parsed, {
    ...BROWSER_REQUEST,
    signal,
    headers: { accept: 'application/x-ndjson' },
  })
  if (!response.ok) {
    let message = `群聊事件流返回 HTTP ${response.status}`
    try {
      const body = await response.json() as { message?: string }
      if (body.message) message = body.message
    } catch { /* keep status text */ }
    throw new GroupChatApiError(response.status, message)
  }
  if (!response.body || !response.headers.get('content-type')?.includes('application/x-ndjson')) {
    throw new Error('无效的群聊事件流。')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const parseLine = (line: string) => {
    if (!line.trim()) return
    if (line.length > 8_000_000) throw new Error('群聊事件过大。')
    let value: unknown
    try { value = JSON.parse(line) } catch { return }
    if (!isRecord(value) || typeof value.type !== 'string') return
    const seq = value.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return
    onEvent({ ...value, seq, type: value.type } as GroupStreamEvent)
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        if (!signal.aborted) parseLine(buffer + decoder.decode())
        return
      }
      buffer += decoder.decode(value, { stream: true })
      let offset = 0
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n', offset)) {
        if (signal.aborted) return
        parseLine(buffer.slice(offset, end))
        offset = end + 1
      }
      buffer = buffer.slice(offset)
      if (buffer.length > 8_000_000) throw new Error('群聊事件过大。')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function mergeGroupMessages(current: readonly GroupMessage[], incoming: readonly GroupMessage[]): GroupMessage[] {
  const byId = new Map<string, GroupMessage>()
  for (const message of current) byId.set(message.id, message)
  for (const message of incoming) if (!byId.has(message.id)) byId.set(message.id, message)
  return [...byId.values()].sort((a, b) => a.seq - b.seq)
}

export function upsertGroupCalls(current: readonly GroupCall[], incoming: readonly GroupCall[]): GroupCall[] {
  const byId = new Map<string, GroupCall>()
  for (const call of incoming) byId.set(call.callId, call)
  const result = current.map(call => byId.get(call.callId) ?? call)
  const existingIds = new Set(current.map(call => call.callId))
  for (const call of incoming) if (!existingIds.has(call.callId)) result.push(call)
  return result
}

export function upsertGroupRounds(current: readonly GroupRound[], incoming: readonly GroupRound[]): GroupRound[] {
  const byId = new Map<string, GroupRound>()
  for (const round of incoming) byId.set(round.roundId, round)
  const result = current.map(round => byId.get(round.roundId) ?? round)
  const existingIds = new Set(current.map(round => round.roundId))
  for (const round of incoming) if (!existingIds.has(round.roundId)) result.push(round)
  return result
}

const ACTIVE_ROUND_STATUSES: ReadonlySet<GroupRoundStatus> = new Set(['planning', 'collecting', 'summarizing'])

export function isActiveRoundStatus(status: GroupRoundStatus): boolean {
  return ACTIVE_ROUND_STATUSES.has(status)
}

export function activeGroupRound(rounds: readonly GroupRound[]): GroupRound | undefined {
  const active = rounds.filter(round => ACTIVE_ROUND_STATUSES.has(round.status))
  return active.at(-1)
}

/** Mobile header progress: active round's replied/total, else latest round, else undefined. */
export function groupReplyProgress(
  rounds: readonly GroupRound[],
  calls: readonly GroupCall[],
): { round: GroupRound; replied: number; total: number } | undefined {
  const round = activeGroupRound(rounds) ?? rounds.at(-1)
  if (!round) return undefined
  const roundCalls = calls.filter(call => call.roundId === round.roundId)
  return {
    round,
    replied: roundCalls.filter(call => call.status === 'replied').length,
    total: roundCalls.length,
  }
}

export function queuedGroupRounds(rounds: readonly GroupRound[]): GroupRound[] {
  return rounds.filter(round => round.status === 'queued')
}

export function scopePreviewText(
  scopeKind: GroupScopeKind,
  memberIds: readonly string[],
  members: readonly GroupMember[],
): string {
  if (scopeKind === 'host') return '仅主 Bot'
  if (scopeKind === 'all') return '全员回答'
  if (scopeKind === 'members' && memberIds.length > 0) {
    const labels = memberIds.map((id) => {
      const member = members.find(item => item.memberId === id)
      return member ? `@${member.label}` : '@未知成员'
    })
    return labels.join('、')
  }
  return '未指定（由主 Bot 按需分工）'
}

export function callStatusLabel(status: GroupCallStatus): string {
  switch (status) {
    case 'pending': return '待派发'
    case 'waiting_idle': return '等待空闲'
    case 'dispatched': return '已入队'
    case 'replied': return '已回复'
    case 'timeout': return '超时未派发'
    case 'offline': return '离线跳过'
    case 'stopped': return '已停止'
    case 'unconfirmed': return '待核实'
  }
}

export function roundStatusLabel(status: GroupRoundStatus): string {
  switch (status) {
    case 'queued': return '排队中'
    case 'planning': return '主 Bot 分工中'
    case 'collecting': return '收集回复中'
    case 'summarizing': return '总结中'
    case 'completed': return '已完成'
    case 'ended': return '已结束'
    case 'failed': return '已失败'
  }
}

const MENTION_TRAILING_BOUNDARY = /^[\s@，。！？、；：,.!?;:\][()（）【】]/

export function extractMentionedMemberIds(
  text: string,
  members: readonly { memberId: string; label: string }[],
): string[] {
  const candidates = members
    .filter(m => m.label.trim().length > 0)
    .slice()
    .sort((a, b) => b.label.length - a.label.length)
  const result: string[] = []
  const seen = new Set<string>()
  let i = 0
  while (i < text.length) {
    if (text[i] !== '@') { i++; continue }
    if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]!)) { i++; continue }
    let matched = false
    for (const m of candidates) {
      const tokenLen = m.label.length + 1
      if (text.startsWith(m.label, i + 1)) {
        const nextChar = text[i + tokenLen]
        if (nextChar === undefined || MENTION_TRAILING_BOUNDARY.test(nextChar)) {
          if (!seen.has(m.memberId)) {
            seen.add(m.memberId)
            result.push(m.memberId)
          }
          i += tokenLen
          matched = true
          break
        }
      }
    }
    if (!matched) i++
  }
  return result
}

export function activeMentionToken(text: string, caret: number): { start: number; end: number; query: string } | null {
  const clamped = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, clamped)
  const match = /@([^\s@]{0,30})$/.exec(before)
  if (!match || match.index === undefined) return null
  if (match.index > 0 && /[A-Za-z0-9_]/.test(text[match.index - 1]!)) return null
  return { start: match.index, end: clamped, query: match[1] ?? '' }
}

export function filterMentionCandidates(
  query: string,
  members: readonly { memberId: string; label: string; role?: string }[],
): Array<{ memberId: string; label: string; role?: string }> {
  const q = query.trim().toLowerCase()
  return members.filter(m =>
    !q || m.label.toLowerCase().includes(q) || (m.role?.toLowerCase().includes(q) ?? false),
  )
}
