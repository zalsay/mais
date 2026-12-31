import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { effectScope, ref } from 'vue'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  activeMentionToken, extractMentionedMemberIds, filterMentionCandidates,
  groupReplyProgress, maisGroupsEndpoint, mergeGroupMessages, scopePreviewText, upsertGroupCalls,
  type GroupCall, type GroupInfo, type GroupListItem, type GroupMember, type GroupMessage, type GroupRound,
} from '../src/api/groupChat.js'
import { readGroupEvents } from '../src/api/groupChat.js'
import { useGroupChat } from '../src/stores/groupChat.js'
import { useHubStore } from '../src/stores/hubStore.js'

const readSource = (rel: string) => readFile(resolve(process.cwd(), rel), 'utf8')

function makeGroup(id: string, overrides: Partial<GroupInfo> = {}): GroupInfo {
  return {
    groupId: id,
    creatorOwner: 'owner',
    runtimeOwner: 'owner',
    name: `群 ${id}`,
    hostSessionId: `host-${id}`,
    hostGeneration: 1,
    pinned: false,
    memberVersion: 1,
    lastActivityAt: 100,
    createdAt: 10,
    updatedAt: 10,
    ...overrides,
  }
}

function makeMember(id: string, groupId = 'g1', label = `成员${id}`): GroupMember {
  return {
    memberId: id,
    groupId,
    shareId: `share-${id}`,
    serverId: 'node-a',
    sessionId: `s-${id}`,
    contextMode: 'original',
    label,
    position: 1,
    active: true,
    createdAt: 10,
  }
}

function makeRound(id: string, status: GroupRound['status'], overrides: Partial<GroupRound> = {}): GroupRound {
  return {
    roundId: id,
    groupId: 'g1',
    clientMessageId: `cm-${id}`,
    userMessageId: `gm-${id}`,
    userText: `议题 ${id}`,
    scopeKind: 'auto',
    scopeMemberIds: [],
    quoteMessageIds: [],
    status,
    batch: 1,
    autoFollowupUsed: false,
    version: 1,
    summaryVersion: 0,
    hasLateReplies: false,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  }
}

function makeCall(id: string, roundId = 'r1', status: GroupCall['status'] = 'dispatched'): GroupCall {
  return {
    callId: id,
    groupId: 'g1',
    roundId,
    batch: 1,
    memberId: 'm1',
    memberLabel: '后端',
    question: '问题',
    quoteMessageIds: [],
    origin: 'initial',
    status,
    requestId: `req-${id}`,
    deadlineAt: Date.now() + 60000,
    late: false,
    createdAt: 100,
    updatedAt: 100,
  }
}

function makeMessage(id: string, seq: number, overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    id,
    groupId: 'g1',
    seq,
    authorKind: 'member',
    memberId: 'm1',
    authorLabel: '后端',
    kind: 'text',
    text: `内容 ${id}`,
    callIds: [],
    quoteMessageIds: [],
    quoteSnapshot: [],
    late: false,
    createdAt: 1000 + seq,
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('group chat pure helpers and endpoint', () => {
  it('builds same-origin group endpoint preserving portal subpaths', () => {
    vi.stubGlobal('location', new URL('https://mais.test/portal/index.html'))
    expect(maisGroupsEndpoint('')).toBe('https://mais.test/portal/api/mais-bot/groups')
    expect(maisGroupsEndpoint('https://other.test')).toBeUndefined()
  })

  it('merges messages idempotently by id and sorts by seq, and upserts calls by callId', () => {
    const a = makeMessage('a', 2)
    const b = makeMessage('b', 1)
    const c = makeMessage('a', 2, { text: '更新后正文' })
    const merged = mergeGroupMessages([a], [b, c, a])
    expect(merged.map(m => m.id)).toEqual(['b', 'a'])
    expect(merged.find(m => m.id === 'a')?.text).toBe('内容 a') // messages are immutable: first write wins on replay

    const c1 = makeCall('c1', 'r1', 'pending')
    const c2 = makeCall('c2', 'r1', 'dispatched')
    const calls = upsertGroupCalls([c1, c2], [{ ...c1, status: 'replied' }])
    expect(calls.map(c => c.callId)).toEqual(['c1', 'c2'])
    expect(calls[0]!.status).toBe('replied')
    // Same-timestamp batch keeps model order from snapshot and ignores later reorder attempts.
    const b1 = { ...makeCall('z-first', 'r1'), createdAt: 500 }
    const b2 = { ...makeCall('a-second', 'r1'), createdAt: 500 }
    expect(upsertGroupCalls([], [b1, b2]).map(c => c.callId)).toEqual(['z-first', 'a-second'])
    expect(upsertGroupCalls([b1, b2], [b2, b1]).map(c => c.callId)).toEqual(['z-first', 'a-second'])
  })

  it('computes active reply progress and scope preview labels', () => {
    const m1 = makeMember('m1', 'g1', '后端')
    const m2 = makeMember('m2', 'g1', '测试')
    const rounds = [makeRound('r1', 'completed', { createdAt: 1 }), makeRound('r2', 'collecting', { createdAt: 2 })]
    const calls = [makeCall('c1', 'r2', 'replied'), makeCall('c2', 'r2', 'dispatched'), makeCall('c3', 'r1', 'replied')]
    expect(groupReplyProgress(rounds, calls)).toMatchObject({ replied: 1, total: 2, round: { roundId: 'r2' } })

    const doneOnly = [makeRound('r1', 'completed', { createdAt: 1 })]
    expect(groupReplyProgress(doneOnly, calls)?.round.roundId).toBe('r1')
    expect(groupReplyProgress([], [])).toBeUndefined()

    expect(scopePreviewText('auto', [], [m1])).toContain('未指定')
    expect(scopePreviewText('members', ['m1', 'm2'], [m1, m2])).toBe('@后端、@测试')
    expect(scopePreviewText('host', [], [m1])).toBe('仅主 Bot')
    expect(scopePreviewText('all', [], [m1])).toBe('全员回答')
  })

  it('reads NDJSON events across arbitrary chunk boundaries and ignores malformed lines', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const lines = [
      JSON.stringify({ seq: 5, type: 'message', message: { id: 'm5' } }),
      JSON.stringify({ seq: 6, type: 'heartbeat' }),
      'not-json',
      JSON.stringify({ type: 'no-seq' }),
    ].join('\n') + '\n'
    const bytes = new TextEncoder().encode(lines)
    const mid1 = 7
    const mid2 = bytes.length - 5
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, mid1))
        controller.enqueue(bytes.slice(mid1, mid2))
        controller.enqueue(bytes.slice(mid2))
        controller.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } })))
    const seen: Array<{ seq: number; type: string }> = []
    await readGroupEvents('', 'g1', 4, new AbortController().signal, e => seen.push({ seq: e.seq, type: e.type }))
    expect(seen).toEqual([{ seq: 5, type: 'message' }, { seq: 6, type: 'heartbeat' }])
  })
})

interface StreamHandle {
  after: number
  signal: AbortSignal | null | undefined
  push: (line: Record<string, unknown>) => void
  close: () => void
  aborted: boolean
}

function installGroupFetchMock(overrides: {
  groups?: GroupListItem[]
  snapshots?: Record<string, Record<string, unknown>>
  olderPage?: Record<string, unknown>
  onPostMessage?: (body: Record<string, unknown>) => Record<string, unknown>
} = {}) {
  const streams: StreamHandle[] = []
  const requests: Array<{ url: URL; method: string; body?: Record<string, unknown> }> = []
  const group1 = makeGroup('g1', { name: '发布评估' })
  const defaultMembers = [makeMember('m1', 'g1', '后端'), makeMember('m2', 'g1', '测试')]
  const defaultList = ['g1', 'g2'].map(id => ({ ...makeGroup(id), members: defaultMembers, activeRound: null }))
  const defaultSnapshot = {
    group: group1,
    members: defaultMembers,
    rounds: [makeRound('r1', 'collecting')],
    calls: [makeCall('c1'), makeCall('c2')],
    messages: [makeMessage('msg1', 1, { authorKind: 'user', text: '第一问' })],
    hasMoreMessages: true,
    nextBeforeSeq: 1,
    lastEventId: 20,
  }

  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://mais.test')
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    requests.push({ url, method, body })

    if (url.pathname === '/api/mais-bot/groups' && method === 'GET') {
      return Response.json({ available: true, groups: overrides.groups ?? defaultList })
    }
    if (url.pathname === '/api/mais-bot/groups' && method === 'POST') {
      const g = makeGroup('g-created', { name: String(body?.name ?? '') })
      return Response.json({ group: g, members: [] }, { status: 201 })
    }
    if (url.pathname.endsWith('/events')) {
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
      let aborted = false
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controllerRef = controller
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            handle.aborted = true
            try { controller.close() } catch { /* closed */ }
          }, { once: true })
        },
        cancel() {
          aborted = true
          handle.aborted = true
        },
      })
      const handle: StreamHandle = {
        after: Number(url.searchParams.get('after') ?? '0'),
        signal: init?.signal,
        push(line) {
          if (aborted) return
          controllerRef?.enqueue(encoder.encode(`${JSON.stringify(line)}\n`))
        },
        close() {
          if (aborted) return
          aborted = true
          try { controllerRef?.close() } catch { /* closed */ }
        },
        aborted: false,
      }
      streams.push(handle)
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } })
    }
    const match = url.pathname.match(/^\/api\/mais-bot\/groups\/([^/]+)(\/.*)?$/)
    if (match) {
      const gid = decodeURIComponent(match[1]!)
      const sub = match[2] ?? ''
      if (!sub && method === 'GET') {
        return Response.json(overrides.snapshots?.[gid] ?? { ...defaultSnapshot, group: { ...group1, groupId: gid }, members: defaultMembers.map(m => ({ ...m, groupId: gid })) })
      }
      if (sub === '/messages' && method === 'GET') {
        return Response.json(overrides.olderPage ?? { items: [], hasMore: false })
      }
      if (sub === '/messages' && method === 'POST') {
        const text = String(body?.text ?? '')
        const userMsg = makeMessage(`server-${body?.clientMessageId}`, 99, { authorKind: 'user', text, groupId: gid })
        return Response.json(overrides.onPostMessage ? overrides.onPostMessage(body!) : { round: makeRound('r-new', 'queued'), message: userMsg, deduped: false }, { status: 201 })
      }
      if (sub.includes('/withdraw')) {
        return Response.json({ round: makeRound('r-q', 'ended', { status: 'ended' }) })
      }
      if (sub.includes('/summarize') || sub.includes('/end')) {
        return Response.json({ round: makeRound('r1', 'summarizing') })
      }
      if (sub.includes('/refresh')) {
        return Response.json({ call: makeCall('c-un', 'r1', 'dispatched') })
      }
    }
    return Response.json({ error: 'not_found', message: `Unhandled ${method} ${url.pathname}` }, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, streams, requests }
}

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

describe('useGroupChat store state and stream', () => {
  it('sorts group list pinned-first then lastActivityAt and tracks open/close groups with stream abort', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const unpinned = makeGroup('g1', { lastActivityAt: 500 })
    const olderPinned = makeGroup('g2', { pinned: true, lastActivityAt: 100 })
    const newerPinned = makeGroup('g3', { pinned: true, lastActivityAt: 900 })
    const list = [unpinned, olderPinned, newerPinned].map(g => ({ ...g, members: [], activeRound: null }))
    installGroupFetchMock({ groups: list })
    const scope = effectScope()
    const gc = scope.run(() => useGroupChat(ref('')))!
    await gc.refreshGroups()
    expect(gc.groups.value.map(g => g.groupId)).toEqual(['g3', 'g2', 'g1'])

    await gc.openGroup('g1')
    expect(gc.activeGroupId.value).toBe('g1')
    expect(gc.group.value?.groupId).toBe('g1')
    expect(gc.messages.value.map(m => m.id)).toEqual(['msg1'])
    expect(gc.hasMoreMessages.value).toBe(true)
    expect(gc.nextBeforeSeq.value).toBe(1)

    gc.closeGroup()
    await flushMicrotasks()
    expect(gc.activeGroupId.value).toBeNull()
    expect(gc.messages.value).toEqual([])
    scope.stop()
  })

  it('applies incremental NDJSON events idempotently, separates event cursor from message seq and tracks unread', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const mock = installGroupFetchMock()
    const scope = effectScope()
    const gc = scope.run(() => useGroupChat(ref('')))!
    await gc.openGroup('g1')
    await flushMicrotasks()
    expect(mock.streams).toHaveLength(1)
    const s = mock.streams[0]!
    expect(s.after).toBe(20)

    // Replay of old event (seq <= cursor) is ignored.
    s.push({ seq: 15, type: 'message', message: makeMessage('old-replay', 50) })
    // Business events > cursor apply once.
    s.push({ seq: 21, type: 'message', message: makeMessage('msg2', 2, { text: '成员答复' }) })
    s.push({ seq: 22, type: 'call', call: makeCall('c1', 'r1', 'replied') })
    s.push({ seq: 23, type: 'round', round: makeRound('r1', 'collecting', { summaryVersion: 0, hasLateReplies: false }) })
    s.push({ seq: 24, type: 'group', group: makeGroup('g1', { name: '新群名' }), members: [makeMember('m1')] })
    s.push({ seq: 999, type: 'heartbeat' })
    // Duplicate delivery of seq 21 ignored.
    s.push({ seq: 21, type: 'message', message: makeMessage('msg2-dup', 2) })
    await flushMicrotasks(20)

    expect(gc.lastEventId.value).toBe(24)
    expect(gc.messages.value.map(m => m.id)).toEqual(['msg1', 'msg2'])
    expect(gc.unreadCount.value).toBe(1)
    expect(gc.callsById.value.get('c1')?.status).toBe('replied')
    expect(gc.calls.value).toHaveLength(2)
    expect(gc.group.value?.name).toBe('新群名')
    expect(gc.members.value).toHaveLength(1)
    gc.markRead()
    expect(gc.unreadCount.value).toBe(0)

    // Closing stream and reconnecting resumes after last business cursor (24), not heartbeat (999).
    vi.useFakeTimers()
    s.close()
    await flushMicrotasks(20)
    await vi.advanceTimersByTimeAsync(1100)
    vi.useRealTimers()
    await flushMicrotasks(20)
    expect(mock.streams.length).toBe(2)
    expect(mock.streams[1]!.after).toBe(24)

    // Server reset triggers snapshot refetch and clean reconnect.
    const resyncStream = mock.streams[1]!
    resyncStream.push({ seq: 0, type: 'reset' })
    resyncStream.close()
    await flushMicrotasks(30)
    expect(mock.streams.length).toBe(3)
    expect(mock.streams[2]!.after).toBe(20)

    scope.stop()
    await flushMicrotasks()
    expect(mock.streams[2]!.aborted).toBe(true)
  })

  it('merges older pages, sends structured messages with stable clientMessageId, and aborts prior group stream on switch', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const olderMsg = makeMessage('msg0', 0, { authorKind: 'user', text: '更早的问题' })
    const postBodies: Array<Record<string, unknown>> = []
    const mock = installGroupFetchMock({
      olderPage: { items: [olderMsg], hasMore: false },
      onPostMessage: (body) => {
        postBodies.push(body)
        const round = makeRound('r-queued', 'queued', { scopeKind: body.scopeKind as GroupRound['scopeKind'] })
        const userMsg = makeMessage('msg-user-new', 50, { authorKind: 'user', text: String(body.text), roundId: 'r-queued' })
        return { round, deduped: false, message: userMsg }
      },
    })
    const scope = effectScope()
    const gc = scope.run(() => useGroupChat(ref('')))!
    await gc.openGroup('g1')
    await flushMicrotasks()
    expect(gc.loadOlder).toBeTypeOf('function')

    const loaded = await gc.loadOlder()
    expect(loaded).toBe(true)
    expect(gc.messages.value.map(m => m.id)).toEqual(['msg0', 'msg1'])
    expect(gc.hasMoreMessages.value).toBe(false)
    expect(gc.nextBeforeSeq.value).toBeUndefined()

    const ok = await gc.sendMessage({ text: '只问后端', scopeKind: 'members', memberIds: ['m1'], quoteMessageIds: ['msg0'], append: false })
    expect(ok).toBe(true)
    expect(postBodies[0]).toMatchObject({ text: '只问后端', scopeKind: 'members', memberIds: ['m1'], quoteMessageIds: ['msg0'], append: false })
    expect(String(postBodies[0]!.clientMessageId)).toMatch(/^[A-Za-z0-9_-]{1,128}$/)
    expect(gc.rounds.value.some(r => r.roundId === 'r-queued' && r.status === 'queued')).toBe(true)
    expect(gc.messages.value.some(m => m.id === 'msg-user-new')).toBe(true)
    await expect(gc.withdrawRound('r-queued')).resolves.toBe(true)

    // Switching group aborts previous stream.
    await gc.openGroup('g2')
    await flushMicrotasks()
    expect(gc.activeGroupId.value).toBe('g2')
    expect(mock.streams[0]!.aborted).toBe(true)
    scope.stop()
  })

  it('exposes groupChat on useHubStore so active group survives component unmount', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {}, setItem: () => {} })
    installGroupFetchMock()
    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.groupChat.openGroup('g1')
      expect(store.groupChat.activeGroupId).toBe('g1')
      // Simulates switching to raw session workspace (BotWorkspaceView unmounts -> stopStream) and returning.
      store.groupChat.stopStream()
      expect(store.groupChat.activeGroupId).toBe('g1')
      await store.groupChat.openGroup('g1')
      expect(store.groupChat.group?.groupId).toBe('g1')
    } finally {
      disposePinia(pinia)
    }
  })
})

describe('group member removal store and UI resilience', () => {
  function installRemoveMock(initialMembers: GroupMember[], initialVersion: number) {
    let memberVersion = initialVersion
    let currentMembers = [...initialMembers]
    let staleMode = false
    let failDeleteAfterServerCommit = false
    const group = makeGroup('g1', { memberVersion })
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'DELETE' && url.includes('/members/')) {
        memberVersion++
        currentMembers = currentMembers.filter(m => !url.endsWith(`/${m.memberId}`))
        if (failDeleteAfterServerCommit) throw new TypeError('Failed to fetch')
        return new Response(JSON.stringify({ members: currentMembers, calls: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/events')) {
        const stream = new ReadableStream({ start() {} })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
      }
      if (method === 'GET' && /\/groups\/g1(\?|$)/.test(url)) {
        return new Response(JSON.stringify({
          group: { ...group, memberVersion: staleMode ? initialVersion : memberVersion },
          members: staleMode ? initialMembers : currentMembers,
          rounds: [], calls: [], messages: [], hasMoreMessages: false, lastEventId: memberVersion,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ available: true, groups: [{ ...group, memberVersion, members: currentMembers, activeRound: null }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    return {
      setStale: (v: boolean) => { staleMode = v },
      failDeleteAfterCommit: (v: boolean) => { failDeleteAfterServerCommit = v },
    }
  }

  it('updates members on remove and rejects stale lower-memberVersion snapshots', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const ctrl = installRemoveMock([makeMember('m1'), makeMember('m2')], 3)
    const scope = effectScope()
    const gc = scope.run(() => useGroupChat(ref('')))!
    try {
      await gc.openGroup('g1')
      await gc.refreshGroups()
      expect(gc.members.value.map(m => m.memberId)).toEqual(['m1', 'm2'])
      expect(gc.groups.value.find(g => g.groupId === 'g1')?.members).toHaveLength(2)
      await gc.removeMember('m2')
      expect(gc.members.value.map(m => m.memberId)).toEqual(['m1'])
      expect(gc.groups.value.find(g => g.groupId === 'g1')?.members.map(m => m.memberId)).toEqual(['m1'])
      expect(gc.group.value?.memberVersion).toBe(4)

      ctrl.setStale(true)
      await gc.refreshActiveGroupSnapshot()
      expect(gc.members.value.map(m => m.memberId)).toEqual(['m1'])
      expect(gc.group.value?.memberVersion).toBe(4)
    } finally {
      scope.stop()
    }
  })

  it('self-heals via snapshot when DELETE fails after server committed removal', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    const ctrl = installRemoveMock([makeMember('m1'), makeMember('m2')], 1)
    ctrl.failDeleteAfterCommit(true)
    const scope = effectScope()
    const gc = scope.run(() => useGroupChat(ref('')))!
    try {
      await gc.openGroup('g1')
      await expect(gc.removeMember('m2')).rejects.toThrow('Failed to fetch')
      expect(gc.members.value.map(m => m.memberId)).toEqual(['m1', 'm2'])
      await gc.refreshActiveGroupSnapshot()
      expect(gc.members.value.map(m => m.memberId)).toEqual(['m1'])
    } finally {
      scope.stop()
    }
  })

  it('keeps remove feedback visible outside scroll container with busy label and self-heal', async () => {
    const src = await readSource('packages/web-ui/src/components/GroupChatView.vue')
    expect(src.indexOf('class="flex-1 overflow-y-auto p-4"')).toBeLessThan(src.indexOf('data-member-error-bar'))
    expect(src).toContain("'正在移出…'")
    expect(src).toContain('await gc.refreshActiveGroupSnapshot()')
    expect(src).toContain(':disabled="Boolean(removingMemberId)"')
  })
})

describe('group chat UI source contracts', () => {
  it('wires group sidebar, group view switch and Main Bot plus menu in BotWorkspaceView without touching existing menu items', async () => {
    const src = await readSource('packages/web-ui/src/components/BotWorkspaceView.vue')
    const plusBlock = src.slice(src.indexOf('data-bot-plus-menu'), src.indexOf('<input ref="imageInputEl"'))
    expect(plusBlock).toContain('新建群聊')
    expect(plusBlock).toContain('openGroupCreateFromPlus')
    expect(plusBlock).toContain('Bot 机器人')
    expect(plusBlock).toContain('快速指令')
    expect(plusBlock).toContain('上传图片')
    expect(plusBlock).toContain('上传文件')

    const mobileSheet = src.slice(src.indexOf('class="mobile-bottom-sheet"'))
    expect(mobileSheet).toContain('新建群聊')
    expect(mobileSheet).toContain('openGroupCreateFromPlus')

    expect(src).toContain('data-group-section')
    expect(src).toContain('v-if="canUseGroupChat"')
    expect(src).toContain('<GroupChatView')
    expect(src).toContain('v-if="activeGroupId"')
    expect(src).toContain('<header v-if="!activeGroupId" class="mobile-topbar mobile-topbar--overlay md:hidden">')
    expect(src).toContain('store.groupChat.closeGroup()')
    expect(src).toContain("store.groupChat.togglePin(target)")
    expect(src).toContain('<GroupCreateModal')
  })

  it('implements group view interactions per design spec', async () => {
    const src = await readSource('packages/web-ui/src/components/GroupChatView.vue')
    // Mobile top bar: back, group name and replied x/y toggle.
    expect(src).toContain('aria-label="返回 Bot 列表"')
    expect(src).toContain('aria-label="已回复进度，点击展开点名卡"')
    expect(src).toContain('activeProgressText')
    expect(src).toContain('mobileCardOpen = !mobileCardOpen')

    // Composer: pure textarea, structured deletable chips above it, scope preview and @ picker.
    expect(src).toContain('placeholder="交给主 Bot 分工，或输入 @ 选择成员"')
    expect(src).toContain('extractMentionedMemberIds(text, activeMembers.value)')
    expect(src).toContain('data-mention-menu')
    expect(src).not.toContain('contenteditable')
    expect(src.indexOf('chipMemberIds')).toBeLessThan(src.indexOf('<textarea'))
    expect(src).toContain('memberChipLabel')
    expect(src).not.toContain('手打的 @ 仅作文字')
    expect(src).not.toContain('scopePreviewLabel')
    expect(src).not.toContain('发送范围：')
    expect(src).toContain("setSpecialScope('host')")
    expect(src).toContain("setSpecialScope('all')")

    // Call card rows, live status badges, jump, re-check, continue wait and raw session.
    expect(src).toContain('message.callIds')
    expect(src).toContain('callStatusLabel(call.status)')
    expect(src).toContain('call.memberReplyMessageId')
    expect(src).toContain('去原会话处理')
    expect(src).toContain('重新核实')
    expect(src).toContain('继续等')
    expect(src).not.toContain('session/cancel')

    // Member bubbles: prominent sender name badge, role, time, question preview, late badge, markdown and long-press/context follow-up.
    expect(src).toContain('data-group-sender-name')
    expect(src).toContain("message.authorKind === 'host' ? 'Mais' : message.authorLabel")
    expect(src).not.toContain('主 Bot · ${message.authorLabel}')
    expect(src).toContain('text-base font-bold leading-6')
    expect(src).toContain('message.roleLabel')
    expect(src).toContain('message.questionPreview')
    expect(src).toContain('message.late')
    expect(src).toContain('renderSafeMarkdown(message.text)')
    expect(src).toContain('@contextmenu.prevent="openContextMenu(message, $event)"')
    expect(src).toContain('startLongPress(message)')
    expect(src).toContain('追问{{ contextMenu.message.authorLabel }}')

    // Summary sources clickable and versioned, never overwritten.
    expect(src).toContain('message.quoteSnapshot')
    expect(src).toContain('jumpToMessage(quote.messageId)')
    expect(src).toContain('第 {{ message.summaryVersion || 1 }} 版')
    expect(src).toContain('latestSummaryVersionFor(message.roundId)')

    // Interventions, queue withdraw, late update, retry and error fallback.
    for (const label of ['补充点名', '现在总结', '结束本轮', '更新总结', '重试', '下一议题', '撤回', '改为下一议题发送']) {
      expect(src).toContain(label)
    }
    expect(src).toContain('runRoundAction(round.roundId, \'withdraw\')')
    expect(src).toContain('hasLateReplies')
    // Late-reply summary (已完成 / 有迟到补充回复 / 更新总结) sits on the right of the quick-chip row instead of its own bar.
    expect(src).toContain('v-if="interventionRound && !lateReplyRound"')
    const actionsIdx = src.indexOf('data-late-reply-actions')
    expect(actionsIdx).toBeGreaterThan(src.indexOf('@ 指定成员'))
    expect(actionsIdx).toBeLessThan(src.indexOf('<textarea'))
    const lateBlock = src.slice(actionsIdx, src.indexOf('</button>', actionsIdx) + 9)
    expect(lateBlock).toContain('roundStatusLabel(lateReplyRound.status)')
    expect(lateBlock).toContain('有迟到补充回复')
    expect(lateBlock).toContain('更新总结')

    // Scroll anchors, unread badge above composer and pagination preservation.
    expect(src).toContain('未读 {{ gc.unreadCount }} 条')
    expect(src).toContain('pane.scrollHeight - previousHeight + previousTop')
    expect(src).toContain('loadOlderPreservingAnchor')
  })

  it('documents member context modes and visibility notices in GroupCreateModal and return button in App.vue', async () => {
    const modal = await readSource('packages/web-ui/src/components/GroupCreateModal.vue')
    expect(modal).toContain('专为本群新建上下文')
    expect(modal).toContain("contextMode: (isDedicated(shareId) ? 'dedicated' : 'original')")
    expect(modal).toContain("bot.role || '已加入 Bot'")
    expect(modal).toContain('在线')
    expect(modal).toContain('可发送')
    expect(modal).toContain('发送群消息即允许主 Bot 在本群内按需点名')
    expect(modal).toContain('原会话的既有读者可见')
    expect(modal).not.toContain('解散群')

    const app = await readSource('packages/web-ui/src/App.vue')
    expect(app).toContain('返回群聊')
    expect(app).toContain('store.groupChat?.activeGroupId')
    expect(app).toContain("function returnToGroupChat(): void {\n  setViewMode('bot')\n}")
  })

  it('uses 80% max width on both left and right bubbles with a wide message lane', async () => {
    const src = await readSource('packages/web-ui/src/components/GroupChatView.vue')
    expect(src).toContain('items-end self-end max-w-[80%]')
    expect(src).toContain('items-start max-w-[80%]')
    expect(src).not.toContain('sm:max-w-[78%]')
    expect(src).not.toContain('sm:max-w-[82%]')
    expect(src).toContain('mx-auto flex max-w-6xl flex-col gap-3.5')
  })

  it('puts group chats in a separated bottom sidebar section below a first-3 collapsible Bot list', async () => {
    const src = await readSource('packages/web-ui/src/components/BotWorkspaceView.vue')
    const listStart = src.indexOf('<div class="bt-list"')
    const listEnd = src.indexOf('<!-- DS Bot .dsb-side-foot -->', listStart)
    expect(listStart).toBeGreaterThan(-1)
    expect(listEnd).toBeGreaterThan(listStart)
    const list = src.slice(listStart, listEnd)

    const mainIdx = list.indexOf('class="bt-tile-wrap"')
    const botLoopIdx = list.indexOf('v-for="bot in visibleJoinedBots"')
    const expandIdx = list.indexOf('data-bots-expand-toggle')
    const groupIdx = list.indexOf('data-group-section')
    expect(mainIdx).toBeGreaterThan(-1)
    expect(botLoopIdx).toBeGreaterThan(mainIdx)
    expect(expandIdx).toBeGreaterThan(botLoopIdx)
    expect(groupIdx).toBeGreaterThan(expandIdx)
    // Exactly one group section and one bot loop inside .bt-list (mention pickers stay outside).
    expect(list.indexOf('data-group-section', groupIdx + 1)).toBe(-1)
    expect(list.slice(groupIdx)).not.toContain('</div>\n\n        <!-- Group')
    expect(list).toContain('class="bt-group-section mt-2 border-t border-studio-border pt-1 pb-1"')
    expect(list).toContain('class="flex items-center justify-between px-3 pb-3 pt-2 text-[11px] text-studio-muted"')

    expect(src).toContain('const COLLAPSED_BOT_COUNT = 3')
    expect(src).toContain('joinedBots.value.slice(0, COLLAPSED_BOT_COUNT)')
    expect(src).toContain('v-if="joinedBots.length > COLLAPSED_BOT_COUNT"')
    expect(src).toContain('{{ botsExpanded ? \'收起\' : \'展开\' }}')
    expect(src).toContain('@click="botsExpanded = !botsExpanded"')
    // Plus menu mention list still renders full joinedBots.
    expect(src).toContain('v-for="bot in joinedBots"')
  })
})

describe('@ 提及解析', () => {
  const members = [
    { memberId: 'm-be', label: '后端' },
    { memberId: 'm-qa', label: '测试' },
    { memberId: 'm-qa2', label: '测试助手', role: 'QA' },
  ]

  it('extracts hand-typed @成员名 with Chinese/ASCII boundaries in first-appearance order', () => {
    expect(extractMentionedMemberIds('@后端，帮我看下这个接口', members)).toEqual(['m-be'])
    expect(extractMentionedMemberIds('@测试助手 和 @后端 一起看下', members)).toEqual(['m-qa2', 'm-be'])
    expect(extractMentionedMemberIds('@测试助手@后端', members)).toEqual(['m-qa2', 'm-be'])
    expect(extractMentionedMemberIds('普通消息没有提及', members)).toEqual([])
    expect(extractMentionedMemberIds('邮箱 user@example.com 不是提及', members)).toEqual([])
    expect(extractMentionedMemberIds('@测试A（不存在的后缀）', members)).toEqual([])
  })

  it('detects active @ token at caret and filters mention candidates by label or role', () => {
    const text = '请 @测试'
    const tok = activeMentionToken(text, text.length)
    expect(tok).toEqual({ start: 2, end: text.length, query: '测试' })
    expect(activeMentionToken('a@te', 4)).toBeNull()
    expect(activeMentionToken('没有提及', 4)).toBeNull()
    expect(filterMentionCandidates('测试', members).map(m => m.memberId)).toEqual(['m-qa', 'm-qa2'])
    expect(filterMentionCandidates('qa', members).map(m => m.memberId)).toEqual(['m-qa2'])
    expect(filterMentionCandidates('', members)).toHaveLength(3)
  })
})

describe('group member node color styling', () => {
  it('resolves preset and hex node colors for member labels', async () => {
    const { botTextColorStyle, hexToRgba } = await import('../src/utils/botCatalog.js')
    expect(botTextColorStyle('deepseek').color).toBe('#4D6BFE')
    expect(botTextColorStyle('#FF6B1A').color).toBe('#FF6B1A')
    expect(botTextColorStyle(undefined).color).toBe('var(--color-studio-accent)')
    expect(hexToRgba('#4D6BFE', 0.12)).toBe('rgba(77, 107, 254, 0.12)')
  })

  it('binds node appearance colors to member names across group chat surfaces', async () => {
    const src = await readSource('packages/web-ui/src/components/GroupChatView.vue')
    expect(src).toContain('store.nodeAppearance(member.serverId).botColor')
    expect(src).toContain(':style="message.authorKind === \'host\' ? undefined : memberTintStyle(message.memberId, message.authorLabel)"')
    expect(src).toContain(':style="memberNameStyle(call.memberId, call.memberLabel)"')
    expect(src).toContain(':style="memberNameStyle(member.memberId, member.label)"')
    expect(src).toContain(':style="memberNameStyle(m.memberId, m.label)"')
  })
})
