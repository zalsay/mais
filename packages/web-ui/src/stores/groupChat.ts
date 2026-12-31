import { computed, onScopeDispose, ref, type Ref } from 'vue'
import {
  activeGroupRound, addGroupMembersRequest, continueWaitGroupCallRequest, createGroupRequest,
  fetchGroupMessages, fetchGroupSnapshot, fetchGroups, groupRoundActionRequest,
  isActiveRoundStatus, maisGroupsEndpoint, mergeGroupMessages, patchGroupRequest,
  postGroupMessageRequest, queuedGroupRounds, readGroupEvents, refreshGroupCallRequest,
  removeGroupMemberRequest, upsertGroupCalls, upsertGroupRounds,
  type GroupCall, type GroupContextMode, type GroupInfo, type GroupListItem, type GroupMember,
  type GroupMessage, type GroupRound, type GroupScopeKind, type GroupStreamEvent,
} from '../api/groupChat.js'

const STREAM_RECONNECT_MIN_MS = 1000
const STREAM_RECONNECT_MAX_MS = 15000

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function sortGroupList(items: readonly GroupListItem[]): GroupListItem[] {
  return [...items].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActivityAt - a.lastActivityAt || a.groupId.localeCompare(b.groupId))
}

export function createClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `gcm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
}

export function useGroupChat(baseUrl: Readonly<Ref<string>>) {
  const groups = ref<GroupListItem[]>([])
  const available = ref(true)
  const groupsLoading = ref(false)
  const groupsError = ref<string>()
  const activeGroupId = ref<string | null>(null)
  const group = ref<GroupInfo | null>(null)
  const members = ref<GroupMember[]>([])
  const rounds = ref<GroupRound[]>([])
  const calls = ref<GroupCall[]>([])
  const messages = ref<GroupMessage[]>([])
  const hasMoreMessages = ref(false)
  const nextBeforeSeq = ref<number>()
  const lastEventId = ref(0)
  const loadingGroup = ref(false)
  const loadingOlder = ref(false)
  const sending = ref(false)
  const error = ref<string>()
  const unreadCount = ref(0)
  const connected = ref(false)

  let openEpoch = 0
  let streamController: AbortController | undefined
  let snapshotController: AbortController | undefined
  let groupListTimer: ReturnType<typeof setTimeout> | undefined

  const activeRound = computed(() => activeGroupRound(rounds.value))
  const queuedRounds = computed(() => queuedGroupRounds(rounds.value))
  const hasActiveRound = computed(() => Boolean(activeRound.value && isActiveRoundStatus(activeRound.value.status)))
  const callsById = computed(() => new Map(calls.value.map(call => [call.callId, call])))

  function clearActiveState(): void {
    group.value = null
    members.value = []
    rounds.value = []
    calls.value = []
    messages.value = []
    hasMoreMessages.value = false
    nextBeforeSeq.value = undefined
    lastEventId.value = 0
    unreadCount.value = 0
    error.value = undefined
  }

  function stopStream(): void {
    streamController?.abort()
    streamController = undefined
    connected.value = false
  }

  async function refreshGroups(): Promise<void> {
    if (!maisGroupsEndpoint(baseUrl.value)) {
      available.value = false
      groups.value = []
      return
    }
    groupsLoading.value = true
    try {
      const result = await fetchGroups(baseUrl.value)
      available.value = result.available
      groups.value = sortGroupList(result.groups)
      groupsError.value = undefined
      if (activeGroupId.value && !result.groups.some(item => item.groupId === activeGroupId.value)) {
        openEpoch++
        stopStream()
        activeGroupId.value = null
        clearActiveState()
      }
    } catch (err) {
      groupsError.value = err instanceof Error ? err.message : '读取群列表失败'
    } finally {
      groupsLoading.value = false
    }
  }

  function scheduleGroupsRefresh(): void {
    if (groupListTimer) return
    groupListTimer = setTimeout(() => {
      groupListTimer = undefined
      void refreshGroups()
    }, 300)
  }

  function isStaleMemberMeta(next: GroupInfo): boolean {
    return group.value?.groupId === next.groupId && next.memberVersion < group.value.memberVersion
  }

  function applyGroupMeta(next: GroupInfo, nextMembers?: readonly GroupMember[]): void {
    if (!isStaleMemberMeta(next)) {
      group.value = next
      if (nextMembers) members.value = [...nextMembers]
    }
    const existing = groups.value.find(item => item.groupId === next.groupId)
    if (existing && !isStaleMemberMeta(next)) {
      groups.value = sortGroupList(groups.value.map(item => item.groupId === next.groupId
        ? { ...next, members: nextMembers ?? item.members, activeRound: item.activeRound }
        : item))
    }
  }

  function applyEvent(event: GroupStreamEvent): void {
    if (event.type === 'heartbeat' || event.type === 'reset') return
    if (event.type === 'group' && event.group && event.group.groupId === activeGroupId.value) {
      applyGroupMeta(event.group, event.members)
      scheduleGroupsRefresh()
    } else if (event.type === 'round' && event.round) {
      rounds.value = upsertGroupRounds(rounds.value, [event.round])
      scheduleGroupsRefresh()
    } else if (event.type === 'call' && event.call) {
      calls.value = upsertGroupCalls(calls.value, [event.call])
      if (event.call.status !== 'replied') scheduleGroupsRefresh()
    } else if (event.type === 'message' && event.message && event.message.groupId === activeGroupId.value) {
      const already = messages.value.some(item => item.id === event.message!.id)
      messages.value = mergeGroupMessages(messages.value, [event.message])
      if (!already && event.message.authorKind !== 'user') unreadCount.value += 1
    }
  }

  function mergeSnapshot(snap: NonNullable<Awaited<ReturnType<typeof fetchGroupSnapshot>>>): void {
    applyGroupMeta(snap.group, snap.members)
    rounds.value = upsertGroupRounds(rounds.value, snap.rounds)
    calls.value = upsertGroupCalls(calls.value, snap.calls)
    messages.value = mergeGroupMessages(messages.value, snap.messages)
    if (messages.value.length === snap.messages.length) {
      hasMoreMessages.value = snap.hasMoreMessages
      nextBeforeSeq.value = snap.nextBeforeSeq
    }
    lastEventId.value = Math.max(lastEventId.value, snap.lastEventId)
  }

  async function refreshActiveGroupSnapshot(): Promise<void> {
    const gid = activeGroupId.value
    if (!gid) return
    const snap = await fetchGroupSnapshot(baseUrl.value, gid)
    if (activeGroupId.value !== gid) return
    mergeSnapshot(snap)
  }

  function runStream(groupId: string, epoch: number): void {
    const ctrl = new AbortController()
    streamController = ctrl
    void (async () => {
      let delay = STREAM_RECONNECT_MIN_MS
      while (!ctrl.signal.aborted && activeGroupId.value === groupId && epoch === openEpoch) {
        let needReset = false
        try {
          connected.value = true
          await readGroupEvents(baseUrl.value, groupId, lastEventId.value, ctrl.signal, (event) => {
            if (ctrl.signal.aborted || epoch !== openEpoch || activeGroupId.value !== groupId) return
            if (event.type === 'heartbeat') return
            if (event.type === 'reset') {
              needReset = true
              return
            }
            if (event.seq <= lastEventId.value) return
            applyEvent(event)
            lastEventId.value = event.seq
          })
        } catch (err) {
          if (ctrl.signal.aborted || epoch !== openEpoch) break
          error.value = err instanceof Error ? err.message : '群聊连接中断，正在重连。'
        } finally {
          if (streamController === ctrl) connected.value = false
        }
        if (ctrl.signal.aborted || epoch !== openEpoch || activeGroupId.value !== groupId) break

        if (needReset) {
          try {
            const snap = await fetchGroupSnapshot(baseUrl.value, groupId, ctrl.signal)
            if (ctrl.signal.aborted || epoch !== openEpoch || activeGroupId.value !== groupId) break
            lastEventId.value = snap.lastEventId
            mergeSnapshot(snap)
            lastEventId.value = snap.lastEventId
            error.value = undefined
            delay = STREAM_RECONNECT_MIN_MS
            continue
          } catch {
            if (ctrl.signal.aborted || epoch !== openEpoch) break
          }
        }

        if (errIsPermanentUnavailable(ctrl.signal)) break
        await sleep(delay, ctrl.signal)
        delay = Math.min(delay * 2, STREAM_RECONNECT_MAX_MS)
      }
      if (streamController === ctrl) {
        streamController = undefined
        connected.value = false
      }
    })()
  }

  function errIsPermanentUnavailable(signal: AbortSignal): boolean {
    return signal.aborted || !maisGroupsEndpoint(baseUrl.value)
  }

  async function openGroup(groupId: string): Promise<void> {
    if (!groupId) return
    const epoch = ++openEpoch
    stopStream()
    snapshotController?.abort()
    activeGroupId.value = groupId
    error.value = undefined
    unreadCount.value = 0
    if (group.value?.groupId !== groupId || messages.value.length === 0) {
      clearActiveState()
      activeGroupId.value = groupId
      loadingGroup.value = true
    }
    const ctrl = new AbortController()
    snapshotController = ctrl
    try {
      const snap = await fetchGroupSnapshot(baseUrl.value, groupId, ctrl.signal)
      if (ctrl.signal.aborted || epoch !== openEpoch || activeGroupId.value !== groupId) return
      if (!isStaleMemberMeta(snap.group)) {
        group.value = snap.group
        members.value = [...snap.members]
      }
      rounds.value = upsertGroupRounds([], snap.rounds)
      calls.value = upsertGroupCalls([], snap.calls)
      messages.value = mergeGroupMessages([], snap.messages)
      hasMoreMessages.value = snap.hasMoreMessages
      nextBeforeSeq.value = snap.nextBeforeSeq
      lastEventId.value = snap.lastEventId
      loadingGroup.value = false
      runStream(groupId, epoch)
      void refreshGroups()
    } catch (err) {
      if (ctrl.signal.aborted || epoch !== openEpoch || activeGroupId.value !== groupId) return
      loadingGroup.value = false
      error.value = err instanceof Error ? err.message : '读取群聊失败'
    }
  }

  function closeGroup(): void {
    openEpoch++
    stopStream()
    snapshotController?.abort()
    snapshotController = undefined
    activeGroupId.value = null
    loadingGroup.value = false
    clearActiveState()
  }

  async function loadOlder(): Promise<boolean> {
    const gid = activeGroupId.value
    const before = nextBeforeSeq.value
    if (!gid || before === undefined || loadingOlder.value || !hasMoreMessages.value) return false
    loadingOlder.value = true
    try {
      const page = await fetchGroupMessages(baseUrl.value, gid, before)
      if (activeGroupId.value !== gid) return false
      messages.value = mergeGroupMessages(page.items, messages.value)
      hasMoreMessages.value = page.hasMore
      nextBeforeSeq.value = page.nextBeforeSeq
      return page.items.length > 0
    } catch (err) {
      error.value = err instanceof Error ? err.message : '读取更早消息失败'
      return false
    } finally {
      loadingOlder.value = false
    }
  }

  async function createGroup(input: { name: string; members: ReadonlyArray<{ shareId: string; contextMode: GroupContextMode }> }): Promise<GroupInfo> {
    const created = await createGroupRequest(baseUrl.value, input)
    await refreshGroups()
    await openGroup(created.group.groupId)
    return created.group
  }

  async function renameGroup(groupId: string, name: string): Promise<void> {
    const result = await patchGroupRequest(baseUrl.value, groupId, { name })
    applyGroupMeta(result.group, result.members)
    await refreshGroups()
  }

  async function togglePin(groupOrId: string | GroupInfo): Promise<void> {
    const target = typeof groupOrId === 'string' ? groups.value.find(item => item.groupId === groupOrId) : groupOrId
    if (!target) return
    const result = await patchGroupRequest(baseUrl.value, target.groupId, { pinned: !target.pinned })
    if (activeGroupId.value === target.groupId) applyGroupMeta(result.group, result.members)
    groups.value = sortGroupList(groups.value.map(item => item.groupId === target.groupId ? { ...result.group, members: result.members, activeRound: item.activeRound } : item))
  }

  async function addMembers(items: ReadonlyArray<{ shareId: string; contextMode: GroupContextMode }>): Promise<void> {
    const gid = activeGroupId.value
    if (!gid || !items.length) return
    const result = await addGroupMembersRequest(baseUrl.value, gid, items)
    if (activeGroupId.value !== gid) return
    members.value = [...result.members]
    void refreshGroups()
  }

  async function removeMember(memberId: string): Promise<void> {
    const gid = activeGroupId.value
    if (!gid) return
    const result = await removeGroupMemberRequest(baseUrl.value, gid, memberId)
    if (activeGroupId.value !== gid) return
    const nextMembers = result.members.filter(m => m.memberId !== memberId && m.active)
    members.value = nextMembers
    calls.value = upsertGroupCalls(calls.value, result.calls)
    groups.value = sortGroupList(groups.value.map(item => item.groupId === gid
      ? { ...item, members: nextMembers }
      : item))
    await Promise.allSettled([refreshGroups(), refreshActiveGroupSnapshot()])
  }

  async function syncLatestMessages(groupId: string): Promise<void> {
    try {
      const page = await fetchGroupMessages(baseUrl.value, groupId)
      if (activeGroupId.value !== groupId) return
      messages.value = mergeGroupMessages(messages.value, page.items)
    } catch { /* stream will catch up */ }
  }

  async function sendMessage(input: {
    text: string
    scopeKind: GroupScopeKind
    memberIds: readonly string[]
    quoteMessageIds?: readonly string[]
    append?: boolean
    clientMessageId?: string
  }): Promise<boolean> {
    const gid = activeGroupId.value
    if (!gid || sending.value) return false
    sending.value = true
    error.value = undefined
    try {
      const result = await postGroupMessageRequest(baseUrl.value, gid, {
        clientMessageId: input.clientMessageId ?? createClientMessageId(),
        text: input.text,
        scopeKind: input.scopeKind,
        memberIds: [...input.memberIds],
        quoteMessageIds: [...(input.quoteMessageIds ?? [])],
        append: input.append ?? false,
      })
      if (activeGroupId.value !== gid) return true
      if (result.round) rounds.value = upsertGroupRounds(rounds.value, [result.round])
      if (result.message) messages.value = mergeGroupMessages(messages.value, [result.message])
      await syncLatestMessages(gid)
      void refreshGroups()
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : '发送群消息失败'
      return false
    } finally {
      sending.value = false
    }
  }

  async function roundAction(roundId: string, action: 'withdraw' | 'end' | 'summarize' | 'retry'): Promise<boolean> {
    const gid = activeGroupId.value
    if (!gid) return false
    error.value = undefined
    try {
      const result = await groupRoundActionRequest(baseUrl.value, gid, roundId, action)
      if (activeGroupId.value !== gid) return true
      if (result.round) rounds.value = upsertGroupRounds(rounds.value, [result.round])
      void refreshGroups()
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : '议题操作失败'
      return false
    }
  }

  async function refreshCall(callId: string): Promise<boolean> {
    const gid = activeGroupId.value
    if (!gid) return false
    try {
      const result = await refreshGroupCallRequest(baseUrl.value, gid, callId)
      if (activeGroupId.value === gid) calls.value = upsertGroupCalls(calls.value, [result.call])
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : '重新核实失败'
      return false
    }
  }

  async function continueWaitCall(callId: string): Promise<boolean> {
    const gid = activeGroupId.value
    if (!gid) return false
    try {
      const result = await continueWaitGroupCallRequest(baseUrl.value, gid, callId)
      if (activeGroupId.value === gid && result.call) calls.value = upsertGroupCalls(calls.value, [result.call])
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : '继续等待失败'
      return false
    }
  }

  function markRead(): void {
    unreadCount.value = 0
  }

  onScopeDispose(() => {
    openEpoch++
    stopStream()
    snapshotController?.abort()
    if (groupListTimer) clearTimeout(groupListTimer)
  })

  return {
    groups,
    available,
    groupsLoading,
    groupsError,
    activeGroupId,
    group,
    members,
    rounds,
    calls,
    callsById,
    messages,
    hasMoreMessages,
    nextBeforeSeq,
    lastEventId,
    activeRound,
    queuedRounds,
    hasActiveRound,
    loadingGroup,
    loadingOlder,
    sending,
    error,
    unreadCount,
    connected,
    refreshGroups,
    openGroup,
    closeGroup,
    stopStream,
    loadOlder,
    createGroup,
    renameGroup,
    togglePin,
    addMembers,
    removeMember,
    refreshActiveGroupSnapshot,
    sendMessage,
    withdrawRound: (roundId: string) => roundAction(roundId, 'withdraw'),
    endRound: (roundId: string) => roundAction(roundId, 'end'),
    summarizeRound: (roundId: string) => roundAction(roundId, 'summarize'),
    retryRound: (roundId: string) => roundAction(roundId, 'retry'),
    refreshCall,
    continueWaitCall,
    markRead,
  }
}
