<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import { handleMarkdownClick, renderSafeMarkdown } from '../utils/markdown.js'
import { botTextColorStyle, hexToRgba, resolveBotColor } from '../utils/botCatalog.js'
import {
  activeMentionToken, callStatusLabel, extractMentionedMemberIds, filterMentionCandidates,
  groupReplyProgress, isActiveRoundStatus, roundStatusLabel, scopePreviewText,
  type GroupCall, type GroupMessage, type GroupMember, type GroupScopeKind,
} from '../api/groupChat.js'
import ImageLightbox from './ImageLightbox.vue'
import ExternalApiKeyPanel from './ExternalApiKeyPanel.vue'

const props = defineProps<{ groupId: string }>()
const emit = defineEmits<{
  openRawSession: [serverId: string, sessionId: string]
  openRoster: []
  backToMain: []
}>()

const store = useHubStore()
const gc = store.groupChat

const scrollEl = ref<HTMLElement | null>(null)
const stickToBottom = ref(true)
const showScrollBottom = ref(false)
const highlightMessageId = ref<string>()
const mobileCardOpen = ref(false)
const showMembersPanel = ref(false)
const renamingGroup = ref(false)
const externalApiOpen = ref(false)
const groupNameDraft = ref('')
const renameBusy = ref(false)
const pickerOpen = ref(false)
const appendMode = ref(false)
const scopeKind = ref<GroupScopeKind>('auto')
const chipMemberIds = ref<string[]>([])
const quoteIds = ref<string[]>([])
const draftText = ref('')
const textareaEl = ref<HTMLTextAreaElement | null>(null)
const mentionQuery = ref<string | null>(null)
const mentionRange = ref<{ start: number; end: number } | null>(null)
const mentionIndex = ref(0)
const mentionCandidates = computed(() =>
  mentionQuery.value !== null ? filterMentionCandidates(mentionQuery.value, activeMembers.value).slice(0, 8) : [],
)
const busyRoundIds = ref<string[]>([])
const busyCallIds = ref<string[]>([])
const previewImage = ref<{ src: string; alt: string } | null>(null)
const highlightTimer = ref<ReturnType<typeof setTimeout> | undefined>()

// Member management state
const memberPanelTab = ref<'list' | 'add'>('list')
const addPicks = ref<string[]>([])
const addDedicated = ref<string[]>([])
const memberBusy = ref(false)
const removingMemberId = ref<string>()
const memberError = ref('')
const confirmRemoveId = ref<string>()

// Context / long-press menu
const contextMenu = ref<{ x: number; y: number; message: GroupMessage } | null>(null)
let longPressTimer: ReturnType<typeof setTimeout> | undefined

const activeMembers = computed(() => gc.members.filter(m => m.active))
const membersById = computed(() => new Map(activeMembers.value.map(m => [m.memberId, m])))

function memberNodeBotColor(memberId?: string, label?: string): string | undefined {
  const member = (memberId ? gc.members.find(m => m.memberId === memberId) : undefined)
    ?? (label ? gc.members.find(m => m.label === label) : undefined)
  return member ? store.nodeAppearance(member.serverId).botColor : undefined
}

function memberNameStyle(memberId?: string, label?: string): Record<string, string> {
  return botTextColorStyle(memberNodeBotColor(memberId, label))
}

function memberTintStyle(memberId?: string, label?: string): Record<string, string> {
  const hex = resolveBotColor(memberNodeBotColor(memberId, label)).hex
  if (!hex) return {}
  return {
    color: hex,
    backgroundColor: hexToRgba(hex, 0.12),
    boxShadow: `inset 0 0 0 1px ${hexToRgba(hex, 0.28)}`,
  }
}
const callsById = computed(() => gc.callsById)
const roundsById = computed(() => new Map(gc.rounds.map(r => [r.roundId, r])))

const headerProgress = computed(() => groupReplyProgress(gc.rounds, gc.calls))
const activeProgressText = computed(() => {
  const p = headerProgress.value
  if (!p) return `群成员 ${activeMembers.value.length} 人`
  if (p.total === 0) return activeMembers.value.length ? `群成员 ${activeMembers.value.length} 人` : p.round.status === 'queued' ? '排队中' : roundStatusLabel(p.round.status)
  return `已回复 ${p.replied}/${p.total}`
})

const progressCardRound = computed(() => {
  const p = headerProgress.value
  if (p && p.total > 0) return p.round
  const withCalls = [...gc.rounds].reverse().find(r => gc.calls.some(c => c.roundId === r.roundId))
  return p?.round ?? withCalls
})

const progressCardCalls = computed(() => {
  const r = progressCardRound.value
  if (!r) return []
  return gc.calls.filter(c => c.roundId === r.roundId)
})

const activeRound = computed(() => {
  const r = gc.activeRound
  return r && isActiveRoundStatus(r.status) ? r : undefined
})

const interventionRound = computed(() => {
  if (activeRound.value && (activeRound.value.status === 'planning' || activeRound.value.status === 'collecting')) return activeRound.value
  return [...gc.rounds].reverse().find(r => (r.hasLateReplies && ['completed', 'ended', 'failed'].includes(r.status)) || r.status === 'failed')
})

const lateReplyRound = computed(() => {
  const r = interventionRound.value
  return r && r.hasLateReplies && r.status !== 'planning' && r.status !== 'collecting' && r.status !== 'failed' ? r : undefined
})

const isCollectingActive = computed(() => activeRound.value?.status === 'collecting' && !activeRound.value.activeHostTurnId)
const appendRejectedCanQueue = computed(() => Boolean(gc.error && appendMode.value && /补充|collecting|下一议题|总结|变化/i.test(gc.error)))

const addCandidates = computed(() => {
  const existing = new Set(activeMembers.value.map(m => `${m.shareId}:${m.serverId}:${m.sessionId}`))
  const existingShareOriginal = new Set(activeMembers.value.filter(m => m.contextMode === 'original').map(m => m.shareId))
  return store.maisBotSessions
    .filter(bot => bot.canSend && !existingShareOriginal.has(bot.shareId) && !existing.has(`${bot.shareId}:${bot.serverId}:${bot.sessionId}`))
    .map(bot => ({ bot, nodeName: store.nodes.find(n => n.serverId === bot.serverId)?.displayName || bot.serverId }))
})

function memberChipLabel(memberId: string): string {
  const member = membersById.value.get(memberId)
  if (!member) return '@已移出成员'
  const sameLabel = activeMembers.value.filter(m => m.label === member.label)
  if (sameLabel.length > 1) {
    const nodeName = store.nodes.find(n => n.serverId === member.serverId)?.displayName || member.serverId
    return `@${member.label}·${nodeName}`
  }
  return `@${member.label}`
}

const effectiveScope = computed<{ kind: GroupScopeKind; memberIds: string[] }>(() => {
  if (scopeKind.value === 'members') return { kind: 'members', memberIds: chipMemberIds.value }
  return { kind: scopeKind.value, memberIds: [] }
})

const quotedItems = computed(() => quoteIds.value
  .map(id => gc.messages.find(m => m.id === id))
  .filter((m): m is GroupMessage => Boolean(m)))

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function callRowsForMessage(message: GroupMessage): GroupCall[] {
  return message.callIds
    .map(id => callsById.value.get(id))
    .filter((c): c is GroupCall => Boolean(c))
}

function cardProgress(rows: readonly GroupCall[]): string {
  return `已回复 ${rows.filter(c => c.status === 'replied').length}/${rows.length}`
}

function cardOriginLabel(rows: readonly GroupCall[], roleLabel?: string): string {
  if (roleLabel === '点名') return '指定成员派发'
  const origin = rows[0]?.origin
  if (origin === 'followup') return '主 Bot · 追问'
  if (origin === 'user_append') return '主 Bot · 补充点名'
  return '主 Bot · 主持'
}

function roundScopeBadge(message: GroupMessage): string {
  if (message.authorKind !== 'user' || !message.roundId) return ''
  const round = roundsById.value.get(message.roundId)
  if (!round) return ''
  return scopePreviewText(round.scopeKind, round.scopeMemberIds, activeMembers.value)
}

function latestSummaryVersionFor(roundId?: string): number {
  if (!roundId) return 0
  return gc.messages.filter(m => m.kind === 'summary' && m.roundId === roundId).reduce((max, m) => Math.max(max, m.summaryVersion ?? 1), 0)
}

function scrollToBottom(behavior: ScrollBehavior = 'auto'): void {
  const pane = scrollEl.value
  if (!pane) return
  pane.scrollTo({ top: pane.scrollHeight, behavior })
  stickToBottom.value = true
  showScrollBottom.value = false
  gc.markRead()
}

function isNearBottom(): boolean {
  const pane = scrollEl.value
  if (!pane) return true
  return pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 48
}

let olderBusy = false
async function loadOlderPreservingAnchor(): Promise<void> {
  const pane = scrollEl.value
  if (!pane || olderBusy || !gc.hasMoreMessages) return
  olderBusy = true
  const previousHeight = pane.scrollHeight
  const previousTop = pane.scrollTop
  try {
    const loaded = await gc.loadOlder()
    if (loaded) {
      await nextTick()
      if (scrollEl.value === pane) {
        pane.scrollTop = pane.scrollHeight - previousHeight + previousTop
      }
    }
  } finally {
    olderBusy = false
  }
}

function onScroll(): void {
  const pane = scrollEl.value
  if (!pane) return
  const near = isNearBottom()
  stickToBottom.value = near
  showScrollBottom.value = !near
  if (near) gc.markRead()
  if (pane.scrollTop < 48 && gc.hasMoreMessages && !gc.loadingOlder) void loadOlderPreservingAnchor()
}

function highlight(id: string): void {
  highlightMessageId.value = id
  if (highlightTimer.value) clearTimeout(highlightTimer.value)
  highlightTimer.value = setTimeout(() => {
    if (highlightMessageId.value === id) highlightMessageId.value = undefined
  }, 2400)
}

async function jumpToMessage(messageId: string): Promise<void> {
  contextMenu.value = null
  mobileCardOpen.value = false
  let el = document.getElementById(`gmsg-${messageId}`)
  let guard = 0
  while (!el && gc.hasMoreMessages && guard < 20) {
    guard++
    const loaded = await gc.loadOlder()
    await nextTick()
    el = document.getElementById(`gmsg-${messageId}`)
    if (!loaded) break
  }
  if (el) {
    stickToBottom.value = false
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    highlight(messageId)
  }
}

function onMarkdownClick(event: MouseEvent): void {
  handleMarkdownClick(event, (src, alt) => {
    previewImage.value = { src, alt }
  })
}

function onCallRowClick(call: GroupCall): void {
  if (call.status === 'replied' && call.memberReplyMessageId) {
    void jumpToMessage(call.memberReplyMessageId)
  } else {
    const member = membersById.value.get(call.memberId)
    if (member) emit('openRawSession', member.serverId, member.sessionId)
  }
}

function openRawSessionForCall(call: GroupCall): void {
  const member = membersById.value.get(call.memberId)
  if (member) emit('openRawSession', member.serverId, member.sessionId)
}

function goMemberRawSession(member: GroupMember): void {
  emit('openRawSession', member.serverId, member.sessionId)
}

function goContextMemberRawSession(): void {
  const ctx = contextMenu.value
  contextMenu.value = null
  if (!ctx?.message.memberId) return
  const member = membersById.value.get(ctx.message.memberId)
  if (member) goMemberRawSession(member)
}

function quoteContextMessage(): void {
  const ctx = contextMenu.value
  contextMenu.value = null
  if (ctx) quoteIds.value = [ctx.message.id]
}

async function refreshCall(callId: string): Promise<void> {
  if (busyCallIds.value.includes(callId)) return
  busyCallIds.value = [...busyCallIds.value, callId]
  try { await gc.refreshCall(callId) } finally { busyCallIds.value = busyCallIds.value.filter(id => id !== callId) }
}

async function continueWait(callId: string): Promise<void> {
  if (busyCallIds.value.includes(callId)) return
  busyCallIds.value = [...busyCallIds.value, callId]
  try { await gc.continueWaitCall(callId) } finally { busyCallIds.value = busyCallIds.value.filter(id => id !== callId) }
}

async function runRoundAction(roundId: string, kind: 'withdraw' | 'end' | 'summarize' | 'retry'): Promise<void> {
  if (busyRoundIds.value.includes(roundId)) return
  busyRoundIds.value = [...busyRoundIds.value, roundId]
  try {
    if (kind === 'withdraw') await gc.withdrawRound(roundId)
    else if (kind === 'end') await gc.endRound(roundId)
    else if (kind === 'summarize') await gc.summarizeRound(roundId)
    else await gc.retryRound(roundId)
  } finally {
    busyRoundIds.value = busyRoundIds.value.filter(id => id !== roundId)
  }
}

function startFollowup(message: GroupMessage): void {
  contextMenu.value = null
  if (message.memberId && membersById.value.has(message.memberId)) {
    scopeKind.value = 'members'
    chipMemberIds.value = [message.memberId]
  } else {
    scopeKind.value = 'host'
    chipMemberIds.value = []
  }
  quoteIds.value = [message.id]
  appendMode.value = false
}

function addChip(memberId: string): void {
  if (scopeKind.value !== 'members') {
    scopeKind.value = 'members'
    chipMemberIds.value = []
  }
  if (!chipMemberIds.value.includes(memberId)) chipMemberIds.value = [...chipMemberIds.value, memberId]
  pickerOpen.value = false
}

function removeChip(memberId: string): void {
  chipMemberIds.value = chipMemberIds.value.filter(id => id !== memberId)
  if (chipMemberIds.value.length === 0) scopeKind.value = 'auto'
}

function setSpecialScope(kind: 'host' | 'all'): void {
  scopeKind.value = kind
  chipMemberIds.value = []
  pickerOpen.value = false
}

function removeScopeChip(): void {
  scopeKind.value = 'auto'
  chipMemberIds.value = []
}

function removeQuote(messageId: string): void {
  quoteIds.value = quoteIds.value.filter(id => id !== messageId)
}

function onComposerBlur(): void {
  setTimeout(() => {
    if (document.activeElement !== textareaEl.value) closeMention()
  }, 120)
}

function closeMention(): void {
  mentionQuery.value = null
  mentionRange.value = null
  mentionIndex.value = 0
}

function updateMentionState(): void {
  const el = textareaEl.value
  if (!el) { closeMention(); return }
  const token = activeMentionToken(draftText.value, el.selectionStart ?? draftText.value.length)
  if (!token) { closeMention(); return }
  mentionQuery.value = token.query
  mentionRange.value = { start: token.start, end: token.end }
  mentionIndex.value = 0
}

async function pickMentionCandidate(member: { memberId: string; label: string }): Promise<void> {
  const el = textareaEl.value
  const caret = el?.selectionStart ?? draftText.value.length
  const range = mentionRange.value ?? (() => {
    const token = activeMentionToken(draftText.value, caret)
    return token ? { start: token.start, end: token.end } : null
  })()
  if (!range) { closeMention(); return }
  const insert = `@${member.label} `
  const nextText = `${draftText.value.slice(0, range.start)}${insert}${draftText.value.slice(range.end)}`
  draftText.value = nextText
  addChip(member.memberId)
  closeMention()
  const nextCaret = range.start + insert.length
  await nextTick()
  if (textareaEl.value) {
    textareaEl.value.focus()
    textareaEl.value.setSelectionRange(nextCaret, nextCaret)
  }
}

async function submitComposer(overrideAppend?: boolean): Promise<void> {
  const text = draftText.value.trim()
  if (!text || gc.sending) return
  const append = overrideAppend ?? (appendMode.value && Boolean(activeRound.value))
  const typedIds = extractMentionedMemberIds(text, activeMembers.value)
  const baseEff = effectiveScope.value
  const eff = typedIds.length > 0
    ? { kind: 'members' as const, memberIds: [...new Set([...baseEff.memberIds, ...typedIds])] }
    : baseEff
  closeMention()
  const ok = await gc.sendMessage({
    text,
    scopeKind: eff.kind,
    memberIds: eff.memberIds,
    quoteMessageIds: quoteIds.value,
    append,
  })
  if (ok) {
    draftText.value = ''
    scopeKind.value = 'auto'
    chipMemberIds.value = []
    quoteIds.value = []
    appendMode.value = false
    stickToBottom.value = true
    await nextTick()
    scrollToBottom()
  }
}

function onComposerKeydown(event: KeyboardEvent): void {
  if (mentionQuery.value !== null) {
    if (event.key === 'ArrowDown' && mentionCandidates.value.length > 0) {
      event.preventDefault()
      mentionIndex.value = (mentionIndex.value + 1) % mentionCandidates.value.length
      return
    }
    if (event.key === 'ArrowUp' && mentionCandidates.value.length > 0) {
      event.preventDefault()
      mentionIndex.value = (mentionIndex.value - 1 + mentionCandidates.value.length) % mentionCandidates.value.length
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.isComposing && mentionCandidates.value.length > 0) {
      event.preventDefault()
      const chosen = mentionCandidates.value[mentionIndex.value]
      if (chosen) void pickMentionCandidate(chosen)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeMention()
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void submitComposer()
  }
}

function openContextMenu(message: GroupMessage, event: MouseEvent): void {
  if (message.authorKind !== 'member' && message.authorKind !== 'host') return
  contextMenu.value = null
  const x = Math.min(Math.max(8, event.clientX), Math.max(8, window.innerWidth - 200))
  const y = Math.min(Math.max(8, event.clientY), Math.max(8, window.innerHeight - 170))
  contextMenu.value = { x, y, message }
}

function startLongPress(message: GroupMessage): void {
  cancelLongPress()
  if (message.authorKind !== 'member') return
  longPressTimer = setTimeout(() => {
    const pane = scrollEl.value?.getBoundingClientRect()
    contextMenu.value = {
      x: (pane ? pane.left + pane.width / 2 : window.innerWidth / 2) - 90,
      y: Math.max(90, window.innerHeight * 0.45),
      message,
    }
  }, 520)
}

function cancelLongPress(): void {
  if (longPressTimer) clearTimeout(longPressTimer)
  longPressTimer = undefined
}

async function submitRenameGroup(): Promise<void> {
  const name = groupNameDraft.value.trim()
  if (!name || name.length > 60 || renameBusy.value) return
  renameBusy.value = true
  try {
    await gc.renameGroup(props.groupId, name)
    renamingGroup.value = false
  } finally {
    renameBusy.value = false
  }
}

function openMembersPanel(): void {
  memberPanelTab.value = 'list'
  addPicks.value = []
  addDedicated.value = []
  memberError.value = ''
  confirmRemoveId.value = undefined
  showMembersPanel.value = true
}

async function addSelectedMembers(): Promise<void> {
  if (!addPicks.value.length || memberBusy.value) return
  memberBusy.value = true
  memberError.value = ''
  try {
    await gc.addMembers(addPicks.value.map(shareId => ({ shareId, contextMode: addDedicated.value.includes(shareId) ? 'dedicated' : 'original' })))
    addPicks.value = []
    addDedicated.value = []
    memberPanelTab.value = 'list'
  } catch (err) {
    memberError.value = err instanceof Error ? err.message : '添加成员失败'
  } finally {
    memberBusy.value = false
  }
}

async function removeMember(memberId: string): Promise<void> {
  if (removingMemberId.value) return
  if (confirmRemoveId.value !== memberId) {
    confirmRemoveId.value = memberId
    memberError.value = ''
    return
  }
  removingMemberId.value = memberId
  memberError.value = ''
  try {
    await gc.removeMember(memberId)
    confirmRemoveId.value = undefined
  } catch (err) {
    confirmRemoveId.value = undefined
    try { await gc.refreshActiveGroupSnapshot() } catch { /* keep current list */ }
    memberError.value = err instanceof Error ? err.message : '移出成员失败，已重新同步成员列表。'
  } finally {
    removingMemberId.value = undefined
  }
}

function handleGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    contextMenu.value = null
    pickerOpen.value = false
    mobileCardOpen.value = false
  }
}

watch(() => [gc.messages.length, gc.messages.at(-1)?.text], async () => {
  if (stickToBottom.value) {
    await nextTick()
    scrollToBottom()
  } else {
    showScrollBottom.value = true
  }
})

watch(() => gc.activeRound?.status, (status) => {
  if (appendMode.value && status !== 'collecting') appendMode.value = false
})

watch(() => props.groupId, (id) => {
  if (id) void enterGroup()
})

async function enterGroup(): Promise<void> {
  stickToBottom.value = true
  await gc.openGroup(props.groupId)
  await nextTick()
  scrollToBottom()
}

onMounted(() => {
  void enterGroup()
  window.addEventListener('keydown', handleGlobalKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleGlobalKeydown)
  cancelLongPress()
  if (highlightTimer.value) clearTimeout(highlightTimer.value)
  gc.stopStream()
})
</script>

<template>
  <div class="group-chat-view relative flex min-h-0 flex-1 flex-col overflow-hidden" @click="contextMenu = null">
    <!-- Mobile top bar: back/roster, group name, replied x/y -->
    <header class="group-mobile-top flex items-center gap-2 border-b border-studio-border/80 bg-studio-bg px-3 py-2.5 md:hidden">
      <button type="button" class="mobile-header-disc" aria-label="返回 Bot 列表" @click="emit('openRoster')">
        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_back</span>
      </button>
      <div class="min-w-0 flex-1">
        <div class="truncate text-[15px] font-semibold text-studio-ink">{{ gc.group?.name || '群聊' }}</div>
        <div v-if="gc.hasActiveRound" class="text-[11px] text-studio-accent">{{ gc.activeRound ? roundStatusLabel(gc.activeRound.status) : '' }}</div>
      </div>
      <button
        type="button"
        class="rounded-full border border-studio-border bg-studio-panel px-3 py-1 text-xs font-medium text-studio-ink"
        :aria-expanded="mobileCardOpen"
        aria-label="已回复进度，点击展开点名卡"
        @click="mobileCardOpen = !mobileCardOpen"
      >
        {{ activeProgressText }}
      </button>
    </header>

    <!-- Desktop group header -->
    <div class="hidden md:flex items-center justify-between gap-3 border-b border-studio-border/80 bg-studio-bg px-5 py-2.5">
      <div class="flex min-w-0 items-center gap-2">
        <button type="button" class="rounded-lg p-1 text-studio-muted hover:bg-studio-panel hover:text-studio-ink" aria-label="返回 Mais Bot" title="返回主 Bot" @click="emit('backToMain')">
          <span class="material-symbols-outlined text-base">arrow_back</span>
        </button>
        <span class="material-symbols-outlined text-xl text-studio-accent">forum</span>
        <input
          v-if="renamingGroup"
          v-model="groupNameDraft"
          type="text"
          maxlength="60"
          class="w-56 rounded-lg border border-studio-border bg-studio-panel px-2 py-1 text-sm text-studio-ink"
          aria-label="群名"
          @keydown.enter.prevent="submitRenameGroup"
          @keydown.esc.prevent="renamingGroup = false"
        />
        <span v-else class="truncate text-sm font-semibold text-studio-ink">{{ gc.group?.name || '群聊' }}</span>
        <template v-if="renamingGroup">
          <button type="button" class="rounded-lg bg-studio-accent px-2.5 py-1 text-xs text-white" :disabled="renameBusy" @click="submitRenameGroup">保存</button>
          <button type="button" class="rounded-lg px-2 py-1 text-xs text-studio-muted" @click="renamingGroup = false">取消</button>
        </template>
        <span v-else class="text-xs text-studio-muted">群成员 {{ activeMembers.length }} 人</span>
        <button
          v-if="headerProgress && headerProgress.total > 0"
          type="button"
          class="rounded-full bg-studio-accent-soft px-2.5 py-0.5 text-xs text-studio-accent"
          :aria-expanded="mobileCardOpen"
          @click="mobileCardOpen = !mobileCardOpen"
        >
          {{ activeProgressText }}
        </button>
      </div>
      <div v-if="!renamingGroup" class="flex items-center gap-1.5 text-xs">
        <button type="button" class="rounded-lg border border-studio-border px-2.5 py-1 text-studio-muted hover:text-studio-ink" @click="openMembersPanel">
          成员 / 添加
        </button>
        <button type="button" class="rounded-lg border border-studio-border px-2.5 py-1 text-studio-muted hover:text-studio-ink" @click="groupNameDraft = gc.group?.name || ''; renamingGroup = true">
          改名
        </button>
        <button type="button" class="rounded-lg border border-studio-border px-2.5 py-1 text-studio-muted hover:text-studio-ink" :disabled="!gc.group" @click="gc.group && gc.togglePin(gc.group)">
          {{ gc.group?.pinned ? '取消置顶' : '置顶' }}
        </button>
        <button type="button" class="rounded-lg border border-studio-border px-2.5 py-1 text-studio-muted hover:text-studio-ink" aria-label="外部 API Key" title="用外部 API Key 调用主 Bot 对群聊会话" data-group-external-api @click="externalApiOpen = true">
          外部 API
        </button>
      </div>
    </div>

    <!-- Mobile secondary action row -->
    <div class="flex items-center justify-between border-b border-studio-border/50 bg-studio-bg px-3 py-1.5 text-[11px] text-studio-muted md:hidden">
      <span>{{ activeMembers.length }} 位团队 Bot · {{ gc.connected ? '实时同步中' : '连接恢复中' }}</span>
      <div class="flex items-center gap-3">
        <button type="button" class="text-studio-accent" @click="openMembersPanel">管理成员</button>
        <button type="button" class="text-studio-accent" @click="groupNameDraft = gc.group?.name || ''; renamingGroup = true">改名</button>
        <button type="button" class="text-studio-accent" :disabled="!gc.group" @click="gc.group && gc.togglePin(gc.group)">{{ gc.group?.pinned ? '取消置顶' : '置顶' }}</button>
        <button type="button" class="text-studio-accent" data-group-external-api-mobile @click="externalApiOpen = true">外部 API</button>
      </div>
    </div>
    <div v-if="renamingGroup" class="flex items-center gap-2 border-b border-studio-border/60 bg-studio-bg px-3 py-2 md:hidden">
      <input
        v-model="groupNameDraft"
        type="text"
        maxlength="60"
        class="min-w-0 flex-1 rounded-lg border border-studio-border bg-studio-panel px-2.5 py-1.5 text-sm text-studio-ink"
        aria-label="修改群名"
        @keydown.enter.prevent="submitRenameGroup"
      />
      <button type="button" class="rounded-lg bg-studio-accent px-3 py-1.5 text-xs text-white" :disabled="renameBusy" @click="submitRenameGroup">保存</button>
      <button type="button" class="text-xs text-studio-muted" @click="renamingGroup = false">取消</button>
    </div>

    <!-- Expandable progress call card triggered by top replied x/y -->
    <div v-if="mobileCardOpen" class="z-20 border-b border-studio-border bg-studio-panel px-4 py-3 shadow-lg">
      <div class="mb-2 flex items-center justify-between text-xs">
        <span class="font-semibold text-studio-ink">当前议题点名卡</span>
        <button type="button" class="text-studio-accent" @click="mobileCardOpen = false">收起</button>
      </div>
      <p v-if="!progressCardCalls.length" class="py-2 text-xs text-studio-muted">当前议题尚未创建点名调用。</p>
      <div v-else class="max-h-64 overflow-y-auto divide-y divide-studio-border/50">
        <div
          v-for="call in progressCardCalls"
          :key="`progress-${call.callId}`"
          class="flex cursor-pointer items-start gap-2 py-2 text-xs hover:bg-studio-bg/40"
          @click="onCallRowClick(call)"
        >
          <div class="min-w-0 flex-1">
            <div class="text-sm font-bold" :style="memberNameStyle(call.memberId, call.memberLabel)">@{{ call.memberLabel }} <span class="ml-1 text-xs font-normal text-studio-muted">{{ call.role || '' }}</span></div>
            <div class="mt-0.5 line-clamp-2 text-studio-muted">{{ call.question }}</div>
          </div>
          <span class="shrink-0 rounded-full border border-studio-border px-2 py-0.5 text-[11px]" :class="{ 'text-emerald-500 border-emerald-500/40': call.status === 'replied', 'text-amber-400': call.status === 'unconfirmed' || call.status === 'timeout' }">
            {{ callStatusLabel(call.status) }}
          </span>
        </div>
      </div>
    </div>

    <!-- Queued next-topic strip -->
    <div v-if="gc.queuedRounds.length" class="group-queue-strip border-b border-studio-border/60 bg-studio-accent-soft px-4 py-2">
      <div class="mx-auto flex max-w-6xl flex-col gap-1.5">
        <div v-for="(round, idx) in gc.queuedRounds" :key="round.roundId" class="flex items-center justify-between gap-3 text-xs">
          <div class="min-w-0 flex-1 truncate text-studio-ink">
            <span class="mr-1.5 rounded bg-studio-accent px-1.5 py-0.5 text-[10px] text-white">下一议题 #{{ idx + 1 }}</span>
            {{ round.userText }}
          </div>
          <button
            type="button"
            class="shrink-0 rounded-md border border-studio-border bg-studio-bg px-2 py-0.5 text-studio-muted hover:text-studio-ink disabled:opacity-50"
            :disabled="busyRoundIds.includes(round.roundId)"
            @click="runRoundAction(round.roundId, 'withdraw')"
          >
            撤回
          </button>
        </div>
      </div>
    </div>

    <!-- Message stream -->
    <div class="relative flex min-h-0 flex-1 flex-col">
      <div ref="scrollEl" class="group-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4" @scroll.passive="onScroll">
        <div class="mx-auto flex max-w-6xl flex-col gap-3.5">
          <div v-if="gc.loadingGroup && !gc.messages.length" class="py-16 text-center text-sm text-studio-muted">正在读取群聊…</div>
          <template v-else>
            <div v-if="gc.hasMoreMessages" class="flex justify-center">
              <button type="button" class="rounded-full border border-studio-border bg-studio-panel px-3 py-1 text-xs text-studio-muted hover:text-studio-ink" :disabled="gc.loadingOlder" @click="loadOlderPreservingAnchor">
                {{ gc.loadingOlder ? '正在加载…' : '加载更早消息' }}
              </button>
            </div>
            <div v-if="!gc.messages.length" class="py-14 text-center text-sm text-studio-muted">
              <p class="font-medium text-studio-ink">{{ gc.group?.name }}</p>
              <p class="mt-2 text-xs">在下方提问即可让主 Bot 主持讨论；只有上方成员标签 chip 才会限定发言范围。</p>
            </div>

            <template v-for="message in gc.messages" :key="message.id">
              <!-- System notice -->
              <div v-if="message.authorKind === 'system'" :id="`gmsg-${message.id}`" class="self-center rounded-full bg-studio-panel/80 px-3 py-1 text-center text-[11px] text-studio-muted">
                {{ message.text }}
              </div>

              <!-- Call card -->
              <div
                v-else-if="message.kind === 'call_card'"
                :id="`gmsg-${message.id}`"
                class="group-call-card rounded-2xl border border-studio-border bg-studio-panel p-3.5 shadow-sm"
                :class="{ 'ring-2 ring-studio-accent': highlightMessageId === message.id }"
              >
                <div class="mb-2 flex items-center justify-between text-xs">
                  <span class="font-semibold text-studio-ink">{{ cardOriginLabel(callRowsForMessage(message), message.roleLabel) }}</span>
                  <span class="text-studio-muted">{{ cardProgress(callRowsForMessage(message)) }} · {{ formatTime(message.createdAt) }}</span>
                </div>
                <p v-if="message.text" class="bt-md mb-3 text-sm text-studio-ink" v-html="renderSafeMarkdown(message.text)" @click="onMarkdownClick"></p>
                <div class="divide-y divide-studio-border/60">
                  <div
                    v-for="call in callRowsForMessage(message)"
                    :key="call.callId"
                    class="py-2.5 first:pt-0 last:pb-0"
                    :class="{ 'cursor-pointer': call.status === 'replied' || Boolean(membersById.get(call.memberId)) }"
                    :data-call-id="call.callId"
                    @click="onCallRowClick(call)"
                  >
                    <div class="flex items-start justify-between gap-3">
                      <div class="min-w-0 flex-1">
                        <div class="flex flex-wrap items-center gap-1.5 text-xs">
                          <span class="text-sm font-bold" :style="memberNameStyle(call.memberId, call.memberLabel)">@{{ call.memberLabel }}</span>
                          <span v-if="call.role" class="rounded bg-studio-bg px-1.5 py-0.5 text-[10px] text-studio-muted">{{ call.role }}</span>
                        </div>
                        <p class="mt-1 text-sm leading-relaxed text-studio-ink">{{ call.question }}</p>
                      </div>
                      <span
                        class="shrink-0 rounded-full border px-2 py-0.5 text-[11px]"
                        :class="{
                          'border-emerald-500/40 bg-emerald-500/10 text-emerald-500': call.status === 'replied',
                          'border-amber-500/40 bg-amber-500/10 text-amber-400': call.status === 'unconfirmed' || call.status === 'timeout',
                          'border-studio-border text-studio-muted': !['replied', 'unconfirmed', 'timeout'].includes(call.status),
                        }"
                      >
                        {{ callStatusLabel(call.status) }}
                      </span>
                    </div>
                    <div class="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-studio-muted">
                      <span class="truncate">{{ call.failureNote || (call.late ? '迟到补收的回复以「补充」显示' : call.status === 'dispatched' ? '已发到成员会话，等待回复' : '') }}</span>
                      <div class="flex items-center gap-2" @click.stop>
                        <button
                          v-if="call.status === 'unconfirmed'"
                          type="button"
                          class="rounded-md border border-amber-500/40 px-2 py-0.5 text-amber-400 disabled:opacity-50"
                          :disabled="busyCallIds.includes(call.callId)"
                          @click="refreshCall(call.callId)"
                        >
                          重新核实
                        </button>
                        <button
                          v-if="call.status === 'timeout'"
                          type="button"
                          class="rounded-md border border-studio-border px-2 py-0.5 text-studio-accent disabled:opacity-50"
                          :disabled="busyCallIds.includes(call.callId)"
                          @click="continueWait(call.callId)"
                        >
                          继续等
                        </button>
                        <button
                          v-if="membersById.get(call.memberId)"
                          type="button"
                          class="rounded-md border border-studio-border px-2 py-0.5 text-studio-muted hover:text-studio-ink"
                          @click="openRawSessionForCall(call)"
                        >
                          去原会话处理
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- Summary -->
              <div
                v-else-if="message.kind === 'summary'"
                :id="`gmsg-${message.id}`"
                class="rounded-2xl border border-studio-accent/40 bg-studio-panel p-4 shadow-sm"
                :class="{ 'ring-2 ring-studio-accent': highlightMessageId === message.id }"
              >
                <div class="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div class="flex items-center gap-2">
                    <span class="font-semibold text-studio-accent">主 Bot · 结论</span>
                    <span class="rounded bg-studio-accent-soft px-1.5 py-0.5 text-[10px] text-studio-accent">第 {{ message.summaryVersion || 1 }} 版</span>
                    <span v-if="(message.summaryVersion || 1) < latestSummaryVersionFor(message.roundId)" class="text-[10px] text-studio-muted">（已有更新版本）</span>
                  </div>
                  <span class="text-studio-muted">{{ formatTime(message.createdAt) }}</span>
                </div>
                <div class="bt-md text-sm text-studio-ink" v-html="renderSafeMarkdown(message.text)" @click="onMarkdownClick"></div>
                <div v-if="message.quoteSnapshot.length" class="mt-3 border-t border-studio-border/60 pt-2.5">
                  <div class="mb-1.5 text-[11px] font-medium text-studio-muted">结论来源（点击跳转原话）</div>
                  <div class="flex flex-col gap-1.5">
                    <button
                      v-for="quote in message.quoteSnapshot"
                      :key="`${message.id}-${quote.messageId}`"
                      type="button"
                      class="flex items-start gap-2 rounded-lg border border-studio-border/60 bg-studio-bg/60 px-2.5 py-1.5 text-left text-xs hover:border-studio-accent/50"
                      @click="jumpToMessage(quote.messageId)"
                    >
                      <span class="shrink-0 font-medium text-studio-ink">{{ quote.authorLabel }}</span>
                      <span class="line-clamp-2 min-w-0 flex-1 text-studio-muted">{{ quote.textPreview }}</span>
                      <span class="material-symbols-outlined text-xs text-studio-muted">arrow_forward</span>
                    </button>
                  </div>
                </div>
              </div>

              <!-- User message -->
              <div
                v-else-if="message.authorKind === 'user'"
                :id="`gmsg-${message.id}`"
                class="flex flex-col items-end self-end max-w-[80%]"
                :class="{ 'ring-2 ring-studio-accent rounded-2xl': highlightMessageId === message.id }"
              >
                <div class="mb-1 flex items-center gap-2 text-[11px] text-studio-muted">
                  <span v-if="roundScopeBadge(message)" class="rounded-full bg-studio-panel px-2 py-0.5 text-[10px]">{{ roundScopeBadge(message) }}</span>
                  <span>我 · {{ formatTime(message.createdAt) }}</span>
                </div>
                <div class="rounded-2xl rounded-tr-md bg-studio-accent-soft px-4 py-2.5 text-sm leading-6 text-studio-ink whitespace-pre-wrap">{{ message.text }}</div>
              </div>

              <!-- Host text / member reply bubbles -->
              <div
                v-else
                :id="`gmsg-${message.id}`"
                class="flex flex-col items-start max-w-[80%]"
                :class="{ 'ring-2 ring-studio-accent rounded-2xl': highlightMessageId === message.id }"
                @contextmenu.prevent="openContextMenu(message, $event)"
                @touchstart.passive="startLongPress(message)"
                @touchmove.passive="cancelLongPress"
                @touchend.passive="cancelLongPress"
                @touchcancel.passive="cancelLongPress"
              >
                <div class="mb-1 flex flex-wrap items-center gap-1.5 text-xs">
                  <span data-group-sender-name class="inline-flex items-center rounded-lg px-2 py-0.5 text-base font-bold leading-6" :class="message.authorKind === 'host' ? 'bg-studio-accent text-white' : 'bg-studio-accent-soft text-studio-ink ring-1 ring-studio-accent/35'" :style="message.authorKind === 'host' ? undefined : memberTintStyle(message.memberId, message.authorLabel)">{{ message.authorKind === 'host' ? 'Mais' : message.authorLabel }}</span>
                  <span v-if="message.roleLabel" class="rounded bg-studio-panel px-1.5 py-0.5 text-[10px] text-studio-muted">{{ message.roleLabel }}</span>
                  <span v-if="message.late" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-400">补充</span>
                  <span class="text-[11px] text-studio-muted">{{ formatTime(message.createdAt) }}</span>
                </div>
                <div class="group-bubble rounded-2xl rounded-tl-md border border-studio-border bg-studio-panel px-4 py-2.5 text-studio-ink">
                  <div v-if="message.questionPreview" class="mb-2 line-clamp-2 border-l-2 border-studio-accent/50 pl-2 text-xs text-studio-muted">
                    ↳ 回复：{{ message.questionPreview }}
                  </div>
                  <div class="bt-md text-sm text-studio-ink" v-html="renderSafeMarkdown(message.text)" @click="onMarkdownClick"></div>
                </div>
                <button
                  v-if="message.authorKind === 'member'"
                  type="button"
                  class="mt-1 text-[11px] text-studio-muted hover:text-studio-accent"
                  @click="startFollowup(message)"
                >
                  追问{{ message.authorLabel }}
                </button>
              </div>
            </template>
          </template>
        </div>
      </div>

      <!-- Centered scroll-to-bottom button with unread count -->
      <button
        v-if="showScrollBottom"
        type="button"
        class="absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full border border-studio-border bg-studio-panel px-3 py-1.5 text-xs font-medium text-studio-ink shadow-lg hover:border-studio-accent"
        aria-label="滚动到底部"
        @click="scrollToBottom('smooth')"
      >
        <span class="material-symbols-outlined text-base text-studio-accent">keyboard_arrow_down</span>
        <span v-if="gc.unreadCount > 0">未读 {{ gc.unreadCount }} 条</span>
        <span v-else>回到底部</span>
      </button>
    </div>

    <!-- Composer -->
    <div class="group-composer bg-transparent px-3 pb-3 pt-2 sm:px-5">
      <div class="mx-auto max-w-6xl">
        <div v-if="gc.error" role="alert" class="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <span>{{ gc.error }}</span>
          <div class="flex items-center gap-2">
            <button v-if="appendRejectedCanQueue" type="button" class="rounded-md bg-studio-accent px-2 py-1 text-white" @click="submitComposer(false)">改为下一议题发送</button>
            <button type="button" class="text-studio-muted hover:text-studio-ink" @click="gc.error = undefined">关闭</button>
          </div>
        </div>

        <!-- Intervention bar (late-reply summary moves onto quick-chip row right side) -->
        <div v-if="interventionRound && !lateReplyRound" class="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex flex-wrap items-center gap-1.5 text-studio-muted">
            <span class="rounded-full bg-studio-panel px-2 py-0.5">{{ roundStatusLabel(interventionRound.status) }}</span>
            <span v-if="interventionRound.hasLateReplies" class="text-amber-400">有迟到补充回复</span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <template v-if="interventionRound.status === 'planning' || interventionRound.status === 'collecting'">
              <button
                type="button"
                class="rounded-lg border px-2.5 py-1"
                :class="appendMode ? 'border-studio-accent bg-studio-accent text-white' : 'border-studio-border text-studio-ink hover:border-studio-accent'"
                @click="appendMode = !appendMode"
              >
                补充点名
              </button>
              <button
                v-if="!interventionRound.activeHostTurnId"
                type="button"
                class="rounded-lg border border-studio-border px-2.5 py-1 text-studio-ink hover:border-studio-accent disabled:opacity-50"
                :disabled="busyRoundIds.includes(interventionRound.roundId)"
                @click="runRoundAction(interventionRound.roundId, 'summarize')"
              >
                现在总结
              </button>
              <button
                type="button"
                class="rounded-lg border border-studio-border px-2.5 py-1 text-studio-muted hover:text-studio-ink disabled:opacity-50"
                :disabled="busyRoundIds.includes(interventionRound.roundId)"
                @click="runRoundAction(interventionRound.roundId, 'end')"
              >
                结束本轮
              </button>
            </template>
            <button
              v-if="interventionRound.status === 'failed'"
              type="button"
              class="rounded-lg border border-studio-accent/50 px-2.5 py-1 text-studio-accent disabled:opacity-50"
              :disabled="busyRoundIds.includes(interventionRound.roundId)"
              @click="runRoundAction(interventionRound.roundId, 'retry')"
            >
              重试
            </button>
            <button
              v-if="interventionRound.status !== 'planning' && interventionRound.status !== 'collecting' && interventionRound.hasLateReplies"
              type="button"
              class="rounded-lg border border-studio-accent/50 px-2.5 py-1 text-studio-accent disabled:opacity-50"
              :disabled="busyRoundIds.includes(interventionRound.roundId)"
              @click="runRoundAction(interventionRound.roundId, 'summarize')"
            >
              更新总结
            </button>
          </div>
        </div>

        <!-- Structured chips area -->
        <div v-if="chipMemberIds.length || scopeKind === 'host' || scopeKind === 'all' || appendMode || quotedItems.length" class="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
          <span v-if="appendMode" class="inline-flex items-center gap-1 rounded-full border border-studio-accent bg-studio-accent-soft px-2.5 py-1 text-studio-accent">
            补充点名到当前议题
            <button type="button" aria-label="取消补充点名" @click="appendMode = false"><span class="material-symbols-outlined text-xs">close</span></button>
          </span>
          <span v-if="scopeKind === 'host'" class="inline-flex items-center gap-1 rounded-full bg-studio-accent-soft px-2.5 py-1 text-studio-accent">
            仅主 Bot
            <button type="button" aria-label="移除仅主 Bot 标签" @click="removeScopeChip"><span class="material-symbols-outlined text-xs">close</span></button>
          </span>
          <span v-if="scopeKind === 'all'" class="inline-flex items-center gap-1 rounded-full bg-studio-accent-soft px-2.5 py-1 text-studio-accent">
            全员回答
            <button type="button" aria-label="移除全员回答标签" @click="removeScopeChip"><span class="material-symbols-outlined text-xs">close</span></button>
          </span>
          <span v-for="memberId in chipMemberIds" :key="`chip-${memberId}`" class="inline-flex items-center gap-1 rounded-full bg-studio-accent-soft px-2.5 py-1 text-studio-accent" :style="memberTintStyle(memberId)">
            {{ memberChipLabel(memberId) }}
            <button type="button" :aria-label="`移除 ${memberChipLabel(memberId)} 标签`" @click="removeChip(memberId)"><span class="material-symbols-outlined text-xs">close</span></button>
          </span>
          <span v-for="quote in quotedItems" :key="`quote-${quote.id}`" class="inline-flex max-w-full items-center gap-1 rounded-lg border border-studio-border bg-studio-panel px-2 py-1 text-[11px] text-studio-muted">
            <span class="truncate">引用 {{ quote.authorLabel }}：{{ quote.text.slice(0, 40) }}</span>
            <button type="button" aria-label="移除引用" @click="removeQuote(quote.id)"><span class="material-symbols-outlined text-xs">close</span></button>
          </span>
        </div>

        <!-- Member quick avatar/chip strip + picker -->
        <div class="mb-2 flex items-center justify-between gap-2 pb-0.5">
          <div class="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto mobile-scroll-hidden">
            <div class="relative shrink-0">
              <button
                type="button"
                class="rounded-full border border-studio-border bg-studio-panel px-2.5 py-1 text-xs font-medium text-studio-accent hover:border-studio-accent"
                aria-label="@ 选择成员范围"
                :aria-expanded="pickerOpen"
                @click="pickerOpen = !pickerOpen"
              >
                @ 指定成员
              </button>
              <div
                v-if="pickerOpen"
                class="absolute bottom-full left-0 z-30 mb-2 w-64 max-w-[80vw] rounded-xl border border-studio-border bg-studio-panel p-2 shadow-xl"
                role="menu"
                aria-label="选择发言范围"
              >
                <button type="button" class="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs text-studio-ink hover:bg-studio-bg" role="menuitem" @click="setSpecialScope('host')">
                  <span>仅主 Bot 回答</span><span class="text-studio-muted">不点名团队 Bot</span>
                </button>
                <button type="button" class="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs text-studio-ink hover:bg-studio-bg" role="menuitem" @click="setSpecialScope('all')">
                  <span>全员回答</span><span class="text-studio-muted">全部团队 Bot</span>
                </button>
                <div class="my-1 border-t border-studio-border/60" />
                <button
                  v-for="member in activeMembers"
                  :key="`picker-${member.memberId}`"
                  type="button"
                  class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-studio-ink hover:bg-studio-bg"
                  role="menuitemcheckbox"
                  :aria-checked="chipMemberIds.includes(member.memberId)"
                  @click="chipMemberIds.includes(member.memberId) ? removeChip(member.memberId) : addChip(member.memberId)"
                >
                  <span class="truncate" :style="memberNameStyle(member.memberId, member.label)">{{ memberChipLabel(member.memberId) }} <span class="text-studio-muted">{{ member.role || '' }}</span></span>
                  <span class="shrink-0 text-[10px] text-studio-muted">{{ member.contextMode === 'dedicated' ? '专用上下文' : '原会话' }}</span>
                </button>
              </div>
            </div>
            <button
              v-for="member in activeMembers"
              :key="`quick-${member.memberId}`"
              type="button"
              class="shrink-0 rounded-full border px-2.5 py-1 text-xs"
              :class="chipMemberIds.includes(member.memberId) ? 'border-studio-accent bg-studio-accent-soft text-studio-accent' : 'border-studio-border text-studio-muted hover:text-studio-ink'"
              :style="memberNameStyle(member.memberId, member.label)"
              @click="chipMemberIds.includes(member.memberId) ? removeChip(member.memberId) : addChip(member.memberId)"
            >
              {{ memberChipLabel(member.memberId) }}
            </button>
          </div>
          <div v-if="lateReplyRound" class="ml-auto flex shrink-0 items-center gap-2 text-xs" data-late-reply-actions>
            <span class="rounded-full bg-studio-panel px-2 py-0.5 text-studio-muted">{{ roundStatusLabel(lateReplyRound.status) }}</span>
            <span class="text-amber-400">有迟到补充回复</span>
            <button
              type="button"
              class="rounded-lg border border-studio-accent/50 px-2.5 py-1 text-studio-accent disabled:opacity-50"
              :disabled="busyRoundIds.includes(lateReplyRound.roundId)"
              @click="runRoundAction(lateReplyRound.roundId, 'summarize')"
            >
              更新总结
            </button>
          </div>
        </div>

        <div class="relative">
          <div
            v-if="mentionQuery !== null && mentionCandidates.length"
            class="absolute bottom-full left-0 z-30 mb-2 w-80 max-w-full rounded-xl border border-studio-border bg-studio-panel p-1.5 shadow-2xl"
            role="listbox"
            aria-label="@ 选择要派发的成员"
            data-mention-menu
          >
            <div class="px-2 py-1 text-[11px] text-studio-muted">选择成员（Enter 选中后按指定成员派发，Esc 关闭）</div>
            <button
              v-for="(m, idx) in mentionCandidates"
              :key="m.memberId"
              type="button"
              role="option"
              :aria-selected="idx === mentionIndex"
              data-mention-option
              class="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs text-studio-ink"
              :class="idx === mentionIndex ? 'bg-studio-accent-soft text-studio-accent' : 'hover:bg-studio-bg'"
              @mousedown.prevent="pickMentionCandidate(m)"
            >
              <span class="font-semibold" :style="memberNameStyle(m.memberId, m.label)">@{{ m.label }}</span>
              <span class="text-[11px] text-studio-muted">{{ m.role || '团队 Bot' }}</span>
            </button>
          </div>
          <div data-group-input-box class="flex items-end gap-2 rounded-2xl border border-studio-border/70 bg-studio-panel/55 p-2.5 shadow-sm backdrop-blur-xl transition-colors focus-within:border-studio-accent/70">
            <textarea
              ref="textareaEl"
              v-model="draftText"
              rows="2"
              maxlength="16000"
              class="max-h-36 min-h-[40px] min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1 text-sm leading-5 text-studio-ink outline-none placeholder:text-studio-muted"
              placeholder="交给主 Bot 分工，或输入 @ 选择成员"
              aria-label="群消息输入框"
              @input="updateMentionState"
              @click="updateMentionState"
              @blur="onComposerBlur"
              @keydown="onComposerKeydown"
            />
            <button
              type="button"
              class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-studio-accent/85 text-white shadow-sm backdrop-blur-md transition-colors hover:bg-studio-accent disabled:opacity-40"
              aria-label="发送群消息"
              :disabled="!draftText.trim() || gc.sending"
              @click="submitComposer()"
            >
              <span class="material-symbols-outlined text-lg">{{ gc.sending ? 'hourglass_top' : 'arrow_upward' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Context / long-press menu -->
    <Teleport to="body">
      <div v-if="contextMenu" class="fixed inset-0 z-50" @click="contextMenu = null" @contextmenu.prevent="contextMenu = null">
        <div
          role="menu"
          aria-label="消息操作"
          class="fixed w-52 rounded-xl border border-studio-border bg-studio-panel p-1.5 shadow-2xl"
          :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
          @click.stop
        >
          <button
            v-if="contextMenu.message.memberId"
            type="button"
            role="menuitem"
            class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-bg"
            @click="startFollowup(contextMenu.message)"
          >
            <span class="material-symbols-outlined text-sm text-studio-accent">reply</span>
            <span>追问{{ contextMenu.message.authorLabel }}</span>
          </button>
          <button
            v-else
            type="button"
            role="menuitem"
            class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-bg"
            @click="quoteContextMessage"
          >
            <span class="material-symbols-outlined text-sm text-studio-accent">format_quote</span>
            <span>引用此消息</span>
          </button>
          <button
            v-if="contextMenu.message.memberId && membersById.get(contextMenu.message.memberId)"
            type="button"
            role="menuitem"
            class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-studio-muted hover:bg-studio-bg"
            @click="goContextMemberRawSession"
          >
            <span class="material-symbols-outlined text-sm">open_in_new</span>
            <span>去原会话处理</span>
          </button>
        </div>
      </div>
    </Teleport>

    <!-- Member management modal -->
    <Teleport to="body">
      <div v-if="showMembersPanel" class="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-black/60 p-0 sm:p-4" @click.self="showMembersPanel = false">
        <div role="dialog" aria-modal="true" aria-label="群成员管理" class="w-full sm:max-w-md max-h-[85dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-studio-border bg-studio-bg text-studio-ink shadow-2xl">
          <div class="flex items-center justify-between border-b border-studio-border px-4 py-3">
            <h3 class="text-sm font-semibold">群成员管理（{{ activeMembers.length }}）</h3>
            <button type="button" aria-label="关闭成员管理" @click="showMembersPanel = false"><span class="material-symbols-outlined">close</span></button>
          </div>
          <div class="flex gap-2 border-b border-studio-border/60 px-4 py-2 text-xs">
            <button type="button" class="rounded-lg px-3 py-1.5" :class="memberPanelTab === 'list' ? 'bg-studio-accent text-white' : 'text-studio-muted'" @click="memberPanelTab = 'list'">当前成员</button>
            <button type="button" class="rounded-lg px-3 py-1.5" :class="memberPanelTab === 'add' ? 'bg-studio-accent text-white' : 'text-studio-muted'" @click="memberPanelTab = 'add'">添加成员</button>
          </div>
          <div class="flex-1 overflow-y-auto p-4">
            <template v-if="memberPanelTab === 'list'">
              <div v-for="member in activeMembers" :key="member.memberId" class="mb-2 flex items-start justify-between gap-2 rounded-xl border border-studio-border bg-studio-panel p-3" :data-member-row="member.memberId">
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-sm font-medium" :style="memberNameStyle(member.memberId, member.label)">{{ member.label }}</span>
                    <span class="rounded bg-studio-bg px-1.5 py-0.5 text-[10px] text-studio-muted">{{ member.role || '已加入 Bot' }}</span>
                    <span class="text-[10px] text-studio-accent">{{ member.contextMode === 'dedicated' ? '专用上下文' : '原会话' }}</span>
                  </div>
                  <div class="mt-1 text-xs text-studio-muted">{{ member.serverId }}</div>
                  <div class="mt-2 flex flex-wrap gap-2 text-[11px]">
                    <button type="button" class="text-studio-accent" @click="goMemberRawSession(member)">去原会话处理</button>
                    <button
                      type="button"
                      class="rounded px-1.5 py-0.5 font-medium text-red-400 hover:bg-red-500/10 disabled:opacity-50"
                      :data-remove-member="member.memberId"
                      :disabled="Boolean(removingMemberId)"
                      @click="removeMember(member.memberId)"
                    >
                      {{ removingMemberId === member.memberId ? '正在移出…' : confirmRemoveId === member.memberId ? '确认移出（停止未完成的派发）' : '移出群' }}
                    </button>
                  </div>
                </div>
              </div>
            </template>
            <template v-else>
              <p v-if="!addCandidates.length" class="text-xs text-studio-muted">没有更多可加入的已授权团队 Bot。</p>
              <div v-for="item in addCandidates" :key="`add-${item.bot.shareId}`" class="mb-2 rounded-xl border border-studio-border bg-studio-panel p-3">
                <label class="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    :checked="addPicks.includes(item.bot.shareId)"
                    @change="addPicks = addPicks.includes(item.bot.shareId) ? addPicks.filter(id => id !== item.bot.shareId) : [...addPicks, item.bot.shareId]"
                  />
                  <span class="font-medium text-studio-ink">{{ item.bot.label }}</span>
                  <span class="text-studio-muted">{{ item.nodeName }} · {{ item.bot.online ? '在线' : '离线' }}</span>
                </label>
                <label v-if="addPicks.includes(item.bot.shareId)" class="mt-2 flex items-center gap-2 text-[11px] text-studio-muted cursor-pointer">
                  <input
                    type="checkbox"
                    :checked="addDedicated.includes(item.bot.shareId)"
                    @change="addDedicated = addDedicated.includes(item.bot.shareId) ? addDedicated.filter(id => id !== item.bot.shareId) : [...addDedicated, item.bot.shareId]"
                  />
                  <span>专为本群新建上下文</span>
                </label>
              </div>
              <button
                type="button"
                class="mt-2 w-full rounded-xl bg-studio-accent py-2 text-xs font-medium text-white disabled:opacity-50"
                :disabled="!addPicks.length || memberBusy"
                @click="addSelectedMembers"
              >
                {{ memberBusy ? '添加中…' : `添加所选成员（${addPicks.length}）` }}
              </button>
            </template>
          </div>
          <div v-if="memberError" class="shrink-0 border-t border-studio-border bg-studio-bg px-4 py-2.5" data-member-error-bar>
            <p role="alert" class="rounded-lg bg-red-500/10 p-2 text-xs text-red-400">{{ memberError }}</p>
          </div>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="externalApiOpen"
        class="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 md:p-6"
        @click.self="externalApiOpen = false"
      >
        <div role="dialog" aria-modal="true" aria-label="外部 API Key 接入" class="w-full max-w-5xl max-h-[90vh] overflow-y-auto rounded-2xl bg-studio-bg border border-studio-border p-4 md:p-6 flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold text-studio-ink">外部 API Key 接入</h3>
            <button type="button" aria-label="关闭外部 API Key 弹窗" class="text-studio-muted hover:text-studio-ink" @click="externalApiOpen = false">
              <span aria-hidden="true" class="material-symbols-outlined">close</span>
            </button>
          </div>
          <ExternalApiKeyPanel :initial-group-id="groupId" compact />
        </div>
      </div>
    </Teleport>

    <ImageLightbox v-if="previewImage" :src="previewImage.src" :alt="previewImage.alt" @close="previewImage = null" />
  </div>
</template>

<style scoped>
.group-call-card {
  transition: box-shadow 0.2s ease;
}
</style>
