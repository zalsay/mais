<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ReasoningEffort } from '@dsh-hub/protocol'
import { formatModelSwitchError, formatReasoningEffortLabel, isReasoningEffort, normalizeReasoningEffort, resolveSessionModelEfforts } from '../utils/reasoningEffort.js'
import { useHubStore } from '../stores/hubStore.js'
import type { BotGoalState, CoordinatorMessage, HubSessionView, QueuedMessageItem, SessionStatusCategory, ToolCallEntry } from '../types.js'
import { botAccentStyle, botStatusDotStyle, botTextColorStyle, effectiveBotColor, nodeAvatarBoxStyle, serverThemeStyle } from '../utils/botCatalog.js'
import { buildBotDisplayMessages, buildJoinedBotsList, formatCoordinatorThinkingLabel, formatRecentMessageTime, isJoinedBotHistoryLoading, isJoinedBotsListLoading, resolveMentionAppearance, resolveMentionMarkdownImageContext, type JoinedBotItem } from '../utils/botWorkspace.js'
import { createMobilePaneSwipeHandlers } from '../utils/mobileSwipe.js'
import { handleMarkdownClick, renderSafeMarkdown } from '../utils/markdown.js'
import { loadDraftCache, saveDraftCache } from '../utils/draftCache.js'
import type { MarkdownImageContext } from '../utils/mediaUrl.js'
import BotIcon from './BotIcon.vue'
import ChatImageGallery from './ChatImageGallery.vue'
import ImageLightbox from './ImageLightbox.vue'
import MaisBotDefaultModelCard from './MaisBotDefaultModelCard.vue'
import MaisBotThinkingPill from './MaisBotThinkingPill.vue'
import MaisGoalBar from './MaisGoalBar.vue'
import MaisInteractionCards from './MaisInteractionCards.vue'
import MaisNativeChatEntry from './MaisNativeChatEntry.vue'
import MaisQueueDock from './MaisQueueDock.vue'
import PersonalAgentAvatar from './PersonalAgentAvatar.vue'
import ReasoningEffortSlider from './ReasoningEffortSlider.vue'
import StudioSelect, { type StudioSelectOption } from './StudioSelect.vue'
import { maisNativeChatEndpoint, type NativeQuestionAnswerEntry } from '../api/maisNativeChat.js'
import { maisBotModelButtonTitle, maisBotModelSelector, maisBotModelStatusText } from '../utils/maisBotModel.js'
import { useResizableSidebar } from '../utils/resizableSidebar.js'
import GroupCreateModal from './GroupCreateModal.vue'
import GroupChatView from './GroupChatView.vue'
import { maisGroupsEndpoint } from '../api/groupChat.js'
import { transcribeAudio } from '../api/speech.js'
import { VoicePcmRecorder } from '../utils/speechAudio.js'
import { stopTtsPlayback } from '../utils/ttsPlayback.js'
import MessageTtsButton from './MessageTtsButton.vue'

const props = withDefaults(defineProps<{
  desktopRosterOpen?: boolean
  mobileRosterOpen?: boolean
  mobileDetailsOpen?: boolean
}>(), {
  desktopRosterOpen: true,
  mobileRosterOpen: false,
  mobileDetailsOpen: false,
})

const emit = defineEmits<{
  'update:mobileRosterOpen': [open: boolean]
  'update:mobileDetailsOpen': [open: boolean]
  openWorkspace: []
  openRawSession: [serverId: string, sessionId: string]
  openCoordinator: [trigger: HTMLElement]
}>()

const store = useHubStore()

const isMobileViewport = ref(false)
let mobileMediaQuery: MediaQueryList | undefined
const syncMobileViewport = () => {
  isMobileViewport.value = mobileMediaQuery?.matches ?? false
}

const selectedBotKey = ref<'main' | string>('main')
const activeGroupId = computed(() => store.groupChat.activeGroupId)
const legacyMainChat = computed(() => store.maisNativeWeb.kind === 'legacy')
const nativeMainChat = computed(() => store.maisNativeWeb.kind === 'native')
const canUseGroupChat = computed(() => nativeMainChat.value && Boolean(maisGroupsEndpoint(store.hubBaseUrl)))
watch(canUseGroupChat, (ready) => {
  if (ready) void store.groupChat.refreshGroups()
}, { immediate: true })
const groupCreateOpen = ref(false)
const groupMenuId = ref<string>()
const groupMenuPos = ref<{ top?: string; bottom?: string; right: string } | null>(null)
const activeSideMenuGroup = computed(() => groupMenuId.value ? store.groupChat.groups.find(g => g.groupId === groupMenuId.value) : undefined)
const groupRenamingId = ref<string>()
const groupRenameDraft = ref('')
const groupRenameBusy = ref(false)
const groupRenameError = ref('')

function closeGroupMenu(): void {
  groupMenuId.value = undefined
  groupMenuPos.value = null
}

function toggleGroupMenu(groupId: string, event: MouseEvent): void {
  if (groupMenuId.value === groupId) {
    closeGroupMenu()
    return
  }
  closeSideMenu()
  sideTopMenuOpen.value = false
  const rect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect()
  if (rect && typeof window !== 'undefined') {
    const spaceBelow = window.innerHeight - rect.bottom
    const openUp = spaceBelow < 180 && rect.top > spaceBelow
    groupMenuPos.value = {
      right: `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`,
      ...(openUp
        ? { bottom: `${Math.max(8, Math.round(window.innerHeight - rect.top + 4))}px` }
        : { top: `${Math.round(rect.bottom + 4)}px` }),
    }
  } else {
    groupMenuPos.value = null
  }
  groupMenuId.value = groupId
}

function selectGroup(groupId: string): void {
  selectedBotKey.value = 'main'
  detailsOpen.value = false
  plusMenuOpen.value = false
  plusSubMenu.value = null
  closeGroupMenu()
  closeSideMenu()
  rosterOpenMobile.value = false
  void store.groupChat.openGroup(groupId)
}

function openGroupCreateModal(): void {
  closeGroupMenu()
  groupCreateOpen.value = true
}

function openGroupCreateFromPlus(): void {
  plusMenuOpen.value = false
  plusSubMenu.value = null
  groupCreateOpen.value = true
}

function startGroupRename(groupId: string, currentName: string): void {
  closeGroupMenu()
  groupRenamingId.value = groupId
  groupRenameDraft.value = currentName
  groupRenameError.value = ''
}

async function submitGroupRename(groupId: string): Promise<void> {
  const name = groupRenameDraft.value.trim()
  if (!name || name.length > 60 || groupRenameBusy.value) return
  groupRenameBusy.value = true
  groupRenameError.value = ''
  try {
    await store.groupChat.renameGroup(groupId, name)
    groupRenamingId.value = undefined
  } catch (err) {
    groupRenameError.value = err instanceof Error ? err.message : '无法修改群名'
  } finally {
    groupRenameBusy.value = false
  }
}

function toggleGroupPinFromMenu(): void {
  const target = activeSideMenuGroup.value
  closeGroupMenu()
  if (target) void store.groupChat.togglePin(target)
}

function onGroupCreated(groupId: string): void {
  selectedBotKey.value = 'main'
  rosterOpenMobile.value = false
  void store.groupChat.openGroup(groupId)
}
const mainDefaultModelEndpoint = computed(() => nativeMainChat.value ? maisNativeChatEndpoint(store.hubBaseUrl) : undefined)
const mainChatAvailable = computed(() => legacyMainChat.value || nativeMainChat.value)
const previewImage = ref<{ src: string; alt: string } | null>(null)
const nativeMarkdownImageCtx = computed<MarkdownImageContext>(() => ({
  kind: 'native',
  baseUrl: store.hubBaseUrl,
  sessionId: store.nativeChat.sessionId,
}))
function mainBubbleImageContext(message: CoordinatorMessage): MarkdownImageContext {
  const session = message.sessionTarget
    ? store.sessions.find(s => s.serverId === message.sessionTarget?.serverId && s.sessionId === message.sessionTarget?.sessionId)
    : undefined
  return resolveMentionMarkdownImageContext(message, nativeMarkdownImageCtx.value, {
    baseUrl: store.hubBaseUrl,
    token: store.webToken,
    ...(session?.cwd ? { cwd: session.cwd } : {}),
  })
}
function onBotMarkdownClick(event: MouseEvent): void {
  handleMarkdownClick(event, (src, alt) => {
    previewImage.value = { src, alt }
  })
}
let pagingMainHistory = false
const localRosterOpenMobile = ref(false)
const rosterOpenMobile = computed({
  get: () => props.mobileRosterOpen || localRosterOpenMobile.value,
  set: (val: boolean) => {
    localRosterOpenMobile.value = val
    emit('update:mobileRosterOpen', val)
  },
})
const detailsOpen = ref(props.mobileDetailsOpen)
watch(detailsOpen, (open) => {
  emit('update:mobileDetailsOpen', open)
})
watch(() => props.mobileDetailsOpen, (open) => {
  if (open !== detailsOpen.value) detailsOpen.value = open
})
const searchOpen = ref(false)
const searchQuery = ref('')
function botDraftScope(key: string): string {
  return `bot:${store.currentUser?.username ?? 'anon'}:${key || 'main'}`
}

let draftBotKey = selectedBotKey.value
const draftText = ref(loadDraftCache(botDraftScope(draftBotKey)))
const isMultiline = ref(false)
const composerEl = ref<HTMLTextAreaElement | null>(null)
const scrollContainerEl = ref<HTMLElement | null>(null)
const showScrollToBottom = ref(false)
const plusMenuOpen = ref(false)
const plusSubMenu = ref<'bots' | 'quick' | null>(null)
watch(plusMenuOpen, open => { if (!open) plusSubMenu.value = null })
const fileInputEl = ref<HTMLInputElement | null>(null)
const imageInputEl = ref<HTMLInputElement | null>(null)

interface PendingAttachment {
  readonly id: string
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly dataBase64: string
  readonly previewUrl?: string
}

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_SINGLE_BYTES = 15 * 1024 * 1024
const attachments = ref<PendingAttachment[]>([])
const attachmentError = ref('')
const removeBusy = ref(false)
const removeError = ref('')
const modelError = ref('')
let accessAbort: AbortController | undefined

const expandedReasoning = ref<Record<string, boolean>>({})
const expandedTools = ref<Record<string, boolean>>({})
const copiedMessageKey = ref('')
const editingUserMessageId = ref<string | null>(null)
const editingUserText = ref('')
let copyResetTimer: ReturnType<typeof setTimeout> | undefined

const voiceState = ref<'idle' | 'starting' | 'recording' | 'transcribing'>('idle')
const voiceError = ref('')
let voiceRecorder: VoicePcmRecorder | null = null
let voiceRun = 0

const voiceButtonIcon = computed(() => {
  if (voiceState.value === 'starting' || voiceState.value === 'transcribing') return 'progress_activity'
  return 'mic'
})

const voiceButtonLabel = computed(() => {
  if (voiceState.value === 'recording') return '停止录音并识别'
  if (voiceState.value === 'starting') return '正在开启麦克风…'
  if (voiceState.value === 'transcribing') return '正在识别语音…'
  return '语音输入（调用 Magpie ASR）'
})

function appendVoiceTranscript(text: string): void {
  const prev = draftText.value.trimEnd()
  if (!prev) {
    draftText.value = text
    return
  }
  const needSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(text)
  draftText.value = prev + (needSpace ? ' ' : '') + text
}

async function finishVoiceRecording(): Promise<void> {
  if (voiceState.value !== 'recording' || !voiceRecorder) return
  const recorder = voiceRecorder
  voiceRecorder = null
  voiceState.value = 'transcribing'
  const run = ++voiceRun
  try {
    const captured = recorder.stop()
    if (captured.durationMs < 300 || !captured.audioBase64) throw new Error('录音时间太短，请说话后再停止。')
    const text = (await transcribeAudio(store.hubBaseUrl, store.webToken, {
      audioBase64: captured.audioBase64,
      mimeType: captured.mimeType,
    })).trim()
    if (run !== voiceRun) return
    if (!text) voiceError.value = '未识别到清晰语音，请靠近麦克风再试。'
    else appendVoiceTranscript(text)
  } catch (error) {
    if (run === voiceRun) voiceError.value = error instanceof Error ? error.message : '语音识别失败。'
  } finally {
    if (run === voiceRun) voiceState.value = 'idle'
  }
}

async function toggleVoiceInput(): Promise<void> {
  voiceError.value = ''
  if (voiceState.value === 'recording') {
    await finishVoiceRecording()
    return
  }
  if (voiceState.value !== 'idle') return
  stopTtsPlayback()
  const recorder = new VoicePcmRecorder({
    onAutoStop: () => { void finishVoiceRecording() },
    onStreamEnd: () => { void finishVoiceRecording() },
  })
  voiceRecorder = recorder
  voiceState.value = 'starting'
  try {
    await recorder.start()
    if (voiceRecorder !== recorder) {
      recorder.cancel()
      return
    }
    voiceState.value = 'recording'
  } catch (error) {
    recorder.cancel()
    if (voiceRecorder === recorder) voiceRecorder = null
    voiceState.value = 'idle'
    voiceError.value = error instanceof Error ? error.message : '无法开启麦克风录音。'
  }
}

watch(selectedBotKey, () => {
  if (voiceState.value === 'idle') return
  voiceRun += 1
  voiceRecorder?.cancel()
  voiceRecorder = null
  voiceState.value = 'idle'
})

function copyMessageText(key: string, text: string): void {
  if (!text) return
  void navigator.clipboard?.writeText(text).then(() => {
    copiedMessageKey.value = key
    if (copyResetTimer !== undefined) clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => {
      if (copiedMessageKey.value === key) copiedMessageKey.value = ''
    }, 1500)
  }).catch(() => undefined)
}

function startEditUserMessage(id: string, text: string): void {
  editingUserMessageId.value = id
  editingUserText.value = text
  void nextTick(() => {
    const input = replicaRef.value?.querySelector<HTMLTextAreaElement>('[data-user-edit-input]')
    input?.focus()
    if (input) {
      const len = input.value.length
      input.setSelectionRange(len, len)
    }
  })
}

function cancelEditUserMessage(): void {
  editingUserMessageId.value = null
  editingUserText.value = ''
}

function handleEditUserKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    cancelEditUserMessage()
    return
  }
  if (event.key !== 'Enter' || event.isComposing) return
  if (isMobileViewport.value) {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault()
      void submitEditUserMessage()
    }
    return
  }
  if (!event.shiftKey) {
    event.preventDefault()
    void submitEditUserMessage()
  }
}

const joinedBots = computed<JoinedBotItem[]>(() =>
  buildJoinedBotsList(
    store.maisBotSessions,
    store.sessions,
    store.nodes,
    store.nodeAppearance,
    searchQuery.value,
  ),
)

const allJoinedBotsCount = computed(() => store.maisBotSessions.length)
const botsExpanded = ref(false)
const COLLAPSED_BOT_COUNT = 3
const visibleJoinedBots = computed(() =>
  botsExpanded.value || searchQuery.value.trim() ? joinedBots.value : joinedBots.value.slice(0, COLLAPSED_BOT_COUNT),
)
watch(selectedBotKey, (key) => {
  if (!key || key === 'main') return
  const idx = joinedBots.value.findIndex(b => b.key === key)
  if (idx >= COLLAPSED_BOT_COUNT) botsExpanded.value = true
}, { immediate: true })

const hasHydratedRoster = ref(
  store.hubConnected
  && (!store.currentUser || (!store.maisBotSessionsLoading && store.maisBotAccessAvailable !== null)),
)

watch(
  () => store.currentUser?.username,
  () => {
    hasHydratedRoster.value = false
  },
)

watch(
  () => [
    store.hubConnected,
    Boolean(store.currentUser),
    store.maisBotSessionsLoading,
    store.maisBotAccessAvailable,
  ],
  () => {
    if (
      store.hubConnected
      && (!store.currentUser || (!store.maisBotSessionsLoading && store.maisBotAccessAvailable !== null))
    ) {
      hasHydratedRoster.value = true
    }
  },
  { immediate: true },
)

const isJoinedBotsLoading = computed(() =>
  isJoinedBotsListLoading({
    hydrated: hasHydratedRoster.value,
    joinedCount: allJoinedBotsCount.value,
    sessionsLoading: store.maisBotSessionsLoading,
    accessAvailable: store.maisBotAccessAvailable,
    sessionsError: store.maisBotSessionsError,
    connectionError: store.connectionError,
  }),
)

const activeJoinedBot = computed<JoinedBotItem | undefined>(() =>
  selectedBotKey.value === 'main'
    ? undefined
    : buildJoinedBotsList(store.maisBotSessions, store.sessions, store.nodes, store.nodeAppearance)
        .find(bot => bot.key === selectedBotKey.value),
)

function isOfflineQueuedMessage(msg: CoordinatorMessage): boolean {
  return msg.mentionState === 'thinking'
    && msg.text.includes('已离线排队，节点上线后处理')
}

const activeJoinedSession = computed<HubSessionView | undefined>(() => {
  const bot = activeJoinedBot.value
  if (!bot) return undefined
  if (store.activeSession?.key === bot.key) return store.activeSession
  return store.sessions.find(s => s.key === bot.key)
})
const joinedMarkdownImageCtx = computed<MarkdownImageContext | undefined>(() => {
  const bot = activeJoinedBot.value
  if (!bot) return undefined
  return {
    kind: 'node',
    baseUrl: store.hubBaseUrl,
    token: store.webToken,
    serverId: bot.serverId,
    sessionId: bot.sessionId,
    cwd: activeJoinedSession.value?.cwd,
  }
})

const isActiveJoinedHistoryLoading = computed(() =>
  isJoinedBotHistoryLoading(activeJoinedBot.value, activeJoinedSession.value, store.connectionError),
)

watch(
  () => [
    selectedBotKey.value,
    store.hubConnected,
    activeJoinedBot.value?.serverId,
    activeJoinedBot.value?.sessionId,
    activeJoinedBot.value?.online,
    activeJoinedSession.value?.key,
    activeJoinedSession.value?.historyLoaded,
    activeJoinedSession.value?.historyLoading,
    activeJoinedSession.value?.historyError,
  ],
  () => {
    const bot = activeJoinedBot.value
    if (!bot || !bot.online || !store.hubConnected) return
    const session = activeJoinedSession.value
    if (session && (session.historyLoaded || session.historyLoading || session.historyError)) return
    void store.openSession(bot.serverId, bot.sessionId)
  },
  { immediate: true },
)

const joinedDisplayMessages = computed(() =>
  buildBotDisplayMessages(activeJoinedSession.value?.messages ?? []),
)

const activeJoinedTailId = computed<string | undefined>(() => {
  if (!activeJoinedSession.value?.running) return undefined
  const last = joinedDisplayMessages.value.at(-1)
  return last?.role === 'assistant' && !last.turnEnded ? last.id : undefined
})

const showJoinedPendingThought = computed(() =>
  Boolean(
    activeJoinedSession.value?.running
    && !activeJoinedSession.value?.pendingApproval
    && !activeJoinedSession.value?.pendingQuestion
    && !activeJoinedTailId.value,
  ),
)

const mainThemeStyle = computed(() =>
  activeJoinedBot.value ? serverThemeStyle(activeJoinedBot.value.botColor) : undefined,
)

const currentBotName = computed(() =>
  selectedBotKey.value === 'main'
    ? 'Mais Bot'
    : (activeJoinedBot.value?.displayName ?? 'Bot'),
)

const isCurrentRunning = computed(() => {
  if (selectedBotKey.value === 'main') {
    return nativeMainChat.value ? store.nativeChat.running : store.coordinatorBusy || Boolean(store.coordinatorActiveId)
  }
  return Boolean(activeJoinedSession.value?.running)
})

const currentQueue = computed<readonly QueuedMessageItem[]>(() => {
  if (selectedBotKey.value === 'main') {
    return nativeMainChat.value ? store.nativeChat.queue : []
  }
  return activeJoinedSession.value?.queue ?? []
})

const hasVisibleQueue = computed(() => currentQueue.value.some(item => item.placement !== 'context'))

const currentQueueBusyId = computed(() =>
  selectedBotKey.value === 'main' && nativeMainChat.value ? store.nativeChat.updatingQueueId : null,
)

const currentGoal = computed<BotGoalState | null>(() => {
  if (selectedBotKey.value === 'main') {
    return nativeMainChat.value ? store.nativeChat.goal : null
  }
  return activeJoinedSession.value?.goal ?? null
})

const currentGoalBusy = computed(() =>
  selectedBotKey.value === 'main' && nativeMainChat.value ? store.nativeChat.updatingGoal : false,
)

const supportsQueueWhileRunning = computed(() =>
  isCurrentRunning.value && (selectedBotKey.value !== 'main' || nativeMainChat.value),
)

const sendButtonLabel = computed(() => {
  if (selectedBotKey.value === 'main') return isCurrentRunning.value ? '插话发送' : '发送消息'
  return supportsQueueWhileRunning.value ? '排队发送' : '发送消息'
})

const canSendToCurrent = computed(() => {
  if (selectedBotKey.value === 'main') return nativeMainChat.value ? store.nativeChat.canSubmit : legacyMainChat.value && !store.maisBotModelSaving
  const bot = activeJoinedBot.value
  return Boolean(bot && bot.canSend && (bot.online || bot.canSendOffline))
})

const mainBotMood = computed(() =>
  (nativeMainChat.value ? store.nativeChat.running : store.coordinatorBusy || Boolean(store.coordinatorActiveId)) ? 'running' : store.avatarMood,
)

const mainThinkingActive = computed(() =>
  nativeMainChat.value
    ? (store.nativeChat.running || store.nativeChat.submitting)
      && !store.nativeChat.pendingQuestion
      && !store.nativeChat.pendingApproval
    : store.coordinatorBusy || Boolean(store.coordinatorActiveId) || Boolean(store.coordinatorCancelNotice),
)

const mainThinkingLabel = computed(() =>
  nativeMainChat.value ? (store.nativeChat.cancelRequested ? '已请求停止' : store.nativeChat.submitting ? '正在发送…' : 'Mais Bot 正在处理…') :
    formatCoordinatorThinkingLabel(store.sessions, store.coordinatorDispatchedKeys, store.coordinatorCancelNotice),
)

const openingTimeLabel = computed(() => {
  const firstTs = selectedBotKey.value === 'main'
    ? store.mainChatMessages[0]?.time
    : activeJoinedSession.value?.messages[0]?.time
  if (!firstTs) return ''
  const d = new Date(firstTs)
  const today = new Date()
  const sameDay = d.toDateString() === today.toDateString()
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  return sameDay ? `今天 ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
})

const mainModelSelector = computed(() => maisBotModelSelector(store.maisBotModelConfig))

const mainModelDisabled = computed(() =>
  store.maisBotModelSaving || store.maisBotModelLoading || isCurrentRunning.value || mainModelSelector.value.disabled,
)

const mainModelStatus = computed(() =>
  maisBotModelStatusText(store.maisBotModelConfig, mainModelSelector.value, {
    saving: store.maisBotModelSaving,
    loading: store.maisBotModelLoading,
  }),
)

const mainModelButtonTitle = computed(() => maisBotModelButtonTitle(mainModelSelector.value, mainModelStatus.value))

const maisBotSelectedModelProvider = computed(() => {
  const config = store.maisBotModelConfig
  const id = mainModelSelector.value.selected || config?.defaultModel || config?.serverDefaultModel
  return config?.models.find(m => m.id === id)?.provider
})

const joinedBotModelOptions = computed<StudioSelectOption[]>(() => {
  const models = activeJoinedSession.value?.models
  if (!models) return []
  const opts: StudioSelectOption[] = []
  for (const group of models.groups) {
    for (const model of group.models) {
      opts.push({
        value: `${group.id}::${model.id}`,
        label: `${group.name} / ${model.name}`,
      })
    }
  }
  return opts
})

const joinedBotCurrentModelValue = computed(() => {
  const current = activeJoinedSession.value?.models?.current
  return current?.provider && current?.model ? `${current.provider}::${current.model}` : ''
})

const joinedBotModelDisplayOptions = computed<StudioSelectOption[]>(() =>
  joinedBotModelOptions.value.length > 0
    ? joinedBotModelOptions.value
    : [{
        value: '',
        label: activeJoinedSession.value?.historyLoading ? '正在加载模型…' : '暂无可用模型',
        disabled: true,
      }],
)

const mainReasoningEffort = computed<ReasoningEffort>(() =>
  normalizeReasoningEffort(store.maisBotModelConfig?.reasoningEffort),
)

const joinedBotEffortControls = computed(() =>
  resolveSessionModelEfforts(activeJoinedSession.value?.models),
)

const joinedBotReasoningEffort = computed<string>(() =>
  joinedBotEffortControls.value.value,
)

const nativeMainEffectiveSelection = computed(() =>
  store.nativeChat.modelDetails?.current ?? store.nativeChat.modelDetails?.default ?? null,
)

const nativeMainModelOptions = computed<StudioSelectOption[]>(() =>
  (store.nativeChat.modelDetails?.models ?? []).map(m => ({
    value: `${m.provider}::${m.model}`,
    label: m.label,
  })),
)

const nativeMainModelDisplayOptions = computed<StudioSelectOption[]>(() =>
  nativeMainModelOptions.value.length > 0
    ? nativeMainModelOptions.value
    : [{
        value: '',
        label: store.nativeChat.modelPending ? '正在加载模型…' : '暂无可用模型',
        disabled: true,
      }],
)

const nativeMainCurrentModelValue = computed(() => {
  const sel = nativeMainEffectiveSelection.value
  return sel?.provider && sel?.model ? `${sel.provider}::${sel.model}` : ''
})

const nativeMainEffortControls = computed(() => {
  const sel = nativeMainEffectiveSelection.value
  const entry = sel
    ? store.nativeChat.modelDetails?.models.find(m => m.provider === sel.provider && m.model === sel.model)
    : undefined
  const rawEfforts = entry?.reasoning?.efforts
  if (!rawEfforts || rawEfforts.length === 0) {
    return {
      efforts: [] as Array<{ readonly id: string; readonly name: string }>,
      value: '',
      sliderAvailable: false,
    }
  }
  const efforts = rawEfforts.map(({ id, name }) => ({
    id,
    name: id === 'off'
      ? '关闭'
      : id === 'max'
        ? '最高'
        : isReasoningEffort(id)
          ? formatReasoningEffortLabel(id)
          : (name || id),
  }))
  const hasId = (candidate: string | undefined): candidate is string =>
    typeof candidate === 'string' && efforts.some(e => e.id === candidate)
  const value = hasId(sel?.reasoningEffort)
    ? sel.reasoningEffort
    : hasId(entry?.reasoning?.defaultEffort)
      ? entry.reasoning.defaultEffort
      : efforts[0]!.id
  return {
    efforts,
    value,
    sliderAvailable: efforts.length > 1,
  }
})

const nativeMainModelError = computed(() =>
  modelError.value || store.nativeChat.modelError || '',
)

function ensureNativeMainModels(): void {
  if (nativeMainChat.value && mainDefaultModelEndpoint.value && !store.nativeChat.modelDetails && !store.nativeChat.modelPending) {
    void store.nativeChat.loadModels()
  }
}

function ensureJoinedBotModels(): void {
  const bot = activeJoinedBot.value
  if (bot && joinedBotModelOptions.value.length === 0) {
    void store.refreshSessionModels(bot.serverId, bot.sessionId)
  }
}

function blurMobileComposer(): void {
  composerEl.value?.blur()
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur()
  }
}

function openMobilePlusMenu(): void {
  blurMobileComposer()
  plusMenuOpen.value = true
}

function closeMobilePlusMenu(): void {
  blurMobileComposer()
  plusMenuOpen.value = false
}

function insertCoordinatorMention(bot: JoinedBotItem): void {
  plusSubMenu.value = null
  plusMenuOpen.value = false
  const prefix = draftText.value && !/\s$/.test(draftText.value) ? ' ' : ''
  draftText.value = `${draftText.value}${prefix}@${bot.displayName} `
  if (isMobileViewport.value) blurMobileComposer()
  else void nextTick(() => composerEl.value?.focus())
}

function insertQuickStartPrompt(prompt: string): void {
  plusSubMenu.value = null
  plusMenuOpen.value = false
  draftText.value = prompt
  if (isMobileViewport.value) blurMobileComposer()
  else void nextTick(() => composerEl.value?.focus())
}

function formatMessageTime(ts?: number): string {
  return formatRecentMessageTime(ts)
}

function statusText(status: SessionStatusCategory): string {
  switch (status) {
    case 'running': return '思考中'
    case 'pending': return '待确认'
    case 'error': return '需处理'
    default: return '空闲'
  }
}

const toolStatusLabels: Record<ToolCallEntry['status'], string> = {
  running: '执行中', completed: '已完成', failed: '失败', unconfirmed: '结果未确认',
}

function toolStatus(call: ToolCallEntry, messageId?: string): ToolCallEntry['status'] {
  const canBeRunning = Boolean(
    activeJoinedSession.value?.running
    && (!messageId || activeJoinedTailId.value === messageId),
  )
  return call.status === 'running' && !canBeRunning ? 'unconfirmed' : call.status
}

function isThoughtActive(message: {
  readonly id?: string
  readonly isStreaming?: boolean
  readonly isThoughtStreaming?: boolean
  readonly turnEnded?: boolean
  readonly text?: string
  readonly toolCalls?: ReadonlyArray<ToolCallEntry>
}): boolean {
  if (!activeJoinedSession.value?.running || message.turnEnded) return false
  if (message.id && activeJoinedTailId.value !== message.id) return false
  if (message.toolCalls?.some(tc => toolStatus(tc, message.id) === 'running')) return true
  if (message.isThoughtStreaming !== undefined) return message.isThoughtStreaming
  return Boolean(message.isStreaming && !message.text?.trim())
}

async function selectBot(key: 'main' | string): Promise<void> {
  if (store.groupChat.activeGroupId) store.groupChat.closeGroup()
  selectedBotKey.value = key
  plusMenuOpen.value = false
  plusSubMenu.value = null
  rosterOpenMobile.value = false
  removeError.value = ''
  modelError.value = ''
  cancelEditUserMessage()
  clearAttachments()
  if (key !== 'main') {
    const bot = buildJoinedBotsList(store.maisBotSessions, store.sessions, store.nodes, store.nodeAppearance)
      .find(item => item.key === key)
    if (bot) {
      await store.openSession(bot.serverId, bot.sessionId)
    }
  }
  await nextTick()
  scrollToBottom()
  composerEl.value?.focus()
}

async function loadMainHistory(): Promise<void> {
  const pane = scrollContainerEl.value
  if (!pane || pagingMainHistory) return
  const previous = pane.scrollHeight - pane.scrollTop
  pagingMainHistory = true
  try {
    if (await store.nativeChat.loadOlder()) {
      await nextTick()
      if (scrollContainerEl.value === pane) pane.scrollTop = pane.scrollHeight - previous
      updateScrollState()
    }
  } finally { pagingMainHistory = false }
}

function updateScrollState(): void {
  const pane = scrollContainerEl.value
  if (!pane) {
    showScrollToBottom.value = false
    return
  }
  showScrollToBottom.value = pane.scrollHeight - pane.scrollTop - pane.clientHeight > 24
}

function scrollToBottom(behavior: ScrollBehavior = 'auto'): void {
  const pane = scrollContainerEl.value
  if (!pane) return
  if (behavior === 'smooth') {
    pane.scrollTo({ top: pane.scrollHeight, behavior })
  } else {
    pane.scrollTop = pane.scrollHeight
  }
  updateScrollState()
}

watch(
  () => [
    selectedBotKey.value,
    store.mainChatMessages.length,
    store.mainChatMessages.at(-1)?.text,
    store.nativeChat.pendingQuestion?.id,
    store.nativeChat.pendingApproval?.id,
    mainThinkingActive.value,
    mainThinkingLabel.value,
    currentQueue.value.length,
    showJoinedPendingThought.value,
    activeJoinedSession.value?.messages.length,
    activeJoinedSession.value?.messages.at(-1)?.text,
  ],
  () => {
    if (!pagingMainHistory) void nextTick(scrollToBottom)
  },
)

watch(activeJoinedBot, (bot) => {
  if (selectedBotKey.value !== 'main' && !bot && !store.maisBotSessionsLoading) {
    selectedBotKey.value = 'main'
  }
})

function resizeTextarea(): void {
  const el = composerEl.value
  if (!el) return
  el.style.height = 'auto'
  if (!draftText.value) {
    el.style.height = ''
    isMultiline.value = false
    return
  }
  const h = Math.min(el.scrollHeight, 168)
  el.style.height = `${h}px`
  isMultiline.value = h > 36 || draftText.value.includes('\n')
}

watch(draftText, (text) => {
  saveDraftCache(botDraftScope(draftBotKey), text)
  void nextTick(resizeTextarea)
})

watch(selectedBotKey, (key) => {
  if (key !== draftBotKey) {
    draftBotKey = key
    draftText.value = loadDraftCache(botDraftScope(key))
  }
})

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

async function handlePickedFiles(files: FileList | null): Promise<void> {
  if (!files || files.length === 0) return
  attachmentError.value = ''
  for (const file of Array.from(files)) {
    if (file.size > MAX_SINGLE_BYTES) {
      attachmentError.value = `文件 "${file.name}" 超过 15 MB 限制`
      continue
    }
    try {
      const dataBase64 = await readFileAsBase64(file)
      const isImage = IMAGE_MIME_TYPES.has(file.type)
      const previewUrl = isImage ? URL.createObjectURL(file) : undefined
      attachments.value.push({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        kind: isImage ? 'image' : 'file',
        name: file.name || (isImage ? 'image.png' : 'file'),
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        dataBase64,
        previewUrl,
      })
    } catch {
      attachmentError.value = `读取文件 "${file.name}" 失败`
    }
  }
}

function removeAttachment(id: string): void {
  const target = attachments.value.find(a => a.id === id)
  if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
  attachments.value = attachments.value.filter(a => a.id !== id)
}

function clearAttachments(): PendingAttachment[] {
  const items = [...attachments.value]
  for (const item of attachments.value) {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
  }
  attachments.value = []
  attachmentError.value = ''
  return items
}

async function dispatchCurrentBotPrompt(
  text: string,
  outgoingAttachments: PendingAttachment[] = [],
  mode?: 'queue' | 'steer',
): Promise<void> {
  const effectiveMode = mode ?? (selectedBotKey.value === 'main' ? 'steer' : 'queue')
  if (selectedBotKey.value === 'main') {
    if (nativeMainChat.value) await store.sendNativeMainMessage(text, effectiveMode, outgoingAttachments)
    else void store.sendCoordinatorDispatch(text)
    return
  }
  const bot = activeJoinedBot.value
  if (!bot) return
  if (store.activeSession?.key !== bot.key) {
    await store.openSession(bot.serverId, bot.sessionId)
    if (store.activeSession?.key !== bot.key) return
  }
  const payload = outgoingAttachments.map(att => ({
    kind: att.kind,
    name: att.name,
    mimeType: att.mimeType,
    size: att.size,
    dataBase64: att.dataBase64,
  }))
  try {
    await store.sendPrompt(text, effectiveMode, payload)
  } catch {
    // Error notice is appended onto session timeline by hubStore
  }
}

async function mutateCurrentQueue(
  itemId: string,
  action: { kind: 'edit'; text: string } | { kind: 'remove' } | { kind: 'steer' },
): Promise<void> {
  if (selectedBotKey.value === 'main') {
    if (nativeMainChat.value) await store.nativeChat.updateQueueItem(itemId, action)
    return
  }
  await store.updateQueueItem(itemId, action)
}

function handleQueueEdit(itemId: string, text: string): void {
  void mutateCurrentQueue(itemId, { kind: 'edit', text })
}

function handleQueueSteer(itemId: string): void {
  void mutateCurrentQueue(itemId, { kind: 'steer' })
}

function handleQueueRemove(itemId: string): void {
  void mutateCurrentQueue(itemId, { kind: 'remove' })
}

async function mutateCurrentGoal(
  action: { kind: 'edit'; objective: string } | { kind: 'pause' } | { kind: 'resume' } | { kind: 'clear' },
): Promise<void> {
  if (selectedBotKey.value === 'main') {
    if (nativeMainChat.value) await store.nativeChat.updateGoal(action)
    return
  }
  const bot = activeJoinedBot.value
  await store.updateSessionGoal(action, bot ? { serverId: bot.serverId, sessionId: bot.sessionId } : undefined)
}

async function submitEditUserMessage(): Promise<void> {
  if (selectedBotKey.value === 'main' && !mainChatAvailable.value) return
  const text = editingUserText.value.trim()
  if (!text || !canSendToCurrent.value) return
  cancelEditUserMessage()
  await dispatchCurrentBotPrompt(text)
}

async function submitMessage(explicitMode?: 'queue' | 'steer'): Promise<void> {
  if (selectedBotKey.value === 'main' && !mainChatAvailable.value) return
  const text = draftText.value.trim()
  const hasAtt = attachments.value.length > 0

  if (isCurrentRunning.value && !text && !hasAtt) {
    if (selectedBotKey.value === 'main') {
      if (nativeMainChat.value) await store.nativeChat.cancel()
      else await store.cancelCoordinatorTurn()
    }
    else await store.cancelActiveSession()
    return
  }

  if (!text && !hasAtt) return
  if (!canSendToCurrent.value) return

  const outgoingAttachments = clearAttachments()
  draftText.value = ''
  await dispatchCurrentBotPrompt(text, outgoingAttachments, explicitMode)
}

function handleComposerKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.isComposing) return
  if (isMobileViewport.value) {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault()
      void submitMessage(selectedBotKey.value === 'main' ? 'steer' : undefined)
    }
    return
  }
  if (!event.shiftKey) {
    event.preventDefault()
    const mode: 'queue' | 'steer' = selectedBotKey.value === 'main'
      ? (event.metaKey || event.ctrlKey ? 'queue' : 'steer')
      : (event.metaKey || event.ctrlKey ? 'steer' : 'queue')
    void submitMessage(mode)
  }
}

function toggleSearch(): void {
  searchOpen.value = !searchOpen.value
  if (!searchOpen.value) searchQuery.value = ''
}

async function removeJoinedBot(bot: JoinedBotItem): Promise<void> {
  if (removeBusy.value || bot.source !== 'web') return
  accessAbort?.abort()
  const ctrl = accessAbort = new AbortController()
  removeBusy.value = true
  removeError.value = ''
  try {
    await store.setMaisBotSessionMembership(
      { serverId: bot.serverId, sessionId: bot.sessionId },
      false,
      ctrl.signal,
    )
    if (selectedBotKey.value === bot.key) {
      selectedBotKey.value = 'main'
    }
  } catch (err) {
    if (!ctrl.signal.aborted) {
      removeError.value = err instanceof Error ? err.message : '无法从 Mais Bot 移除会话'
    }
  } finally {
    if (accessAbort === ctrl) {
      accessAbort = undefined
      removeBusy.value = false
    }
  }
}

const renamingBot = ref(false)
const renameDraft = ref('')
const renameBusy = ref(false)
const renameError = ref('')
const renameInputEl = ref<HTMLInputElement | null>(null)
let renameAbort: AbortController | undefined

watch(() => [selectedBotKey.value, detailsOpen.value], () => {
  renameAbort?.abort()
  renameAbort = undefined
  renamingBot.value = false
  renameBusy.value = false
  renameError.value = ''
})

function startRenameBot(): void {
  const bot = activeJoinedBot.value
  if (!bot || bot.source !== 'web' || renameBusy.value) return
  renameDraft.value = bot.alias ?? bot.displayName
  renameError.value = ''
  renamingBot.value = true
  void nextTick(() => {
    renameInputEl.value?.focus()
    renameInputEl.value?.select()
  })
}

function cancelRenameBot(): void {
  renameAbort?.abort()
  renameAbort = undefined
  renamingBot.value = false
  renameBusy.value = false
  renameError.value = ''
}

async function submitRenameBot(clearAlias = false): Promise<void> {
  const bot = activeJoinedBot.value
  if (!bot || bot.source !== 'web' || renameBusy.value) return
  const nextName = clearAlias ? '' : renameDraft.value.trim()
  renameAbort?.abort()
  const ctrl = renameAbort = new AbortController()
  renameBusy.value = true
  renameError.value = ''
  try {
    await store.renameMaisBotSession(
      { serverId: bot.serverId, sessionId: bot.sessionId },
      nextName,
      ctrl.signal,
    )
    if (!ctrl.signal.aborted) {
      renamingBot.value = false
    }
  } catch (err) {
    if (!ctrl.signal.aborted) {
      renameError.value = err instanceof Error ? err.message : '无法重命名 Bot'
    }
  } finally {
    if (renameAbort === ctrl) {
      renameAbort = undefined
      renameBusy.value = false
    }
  }
}

// Desktop sidebar top ··· menu (search / refresh / invite)
const sideTopMenuOpen = ref(false)

function runSideTopAction(action: 'search' | 'refresh' | 'invite'): void {
  sideTopMenuOpen.value = false
  if (action === 'search') toggleSearch()
  else if (action === 'refresh') void store.refreshMaisBotSessions()
  else emit('openWorkspace')
}

// Sidebar row ··· menu + inline rename (synced with workbench via store.renameMaisBotSession)
const sideCopyFailed = ref(false)
const sideMenuKey = ref<string>()
const sideMenuPos = ref<{ top?: string; bottom?: string; right: string } | null>(null)
const activeSideMenuBot = computed(() =>
  sideMenuKey.value ? joinedBots.value.find(b => b.key === sideMenuKey.value) : undefined,
)
const sideRenamingKey = ref<string>()
const sideRenameDraft = ref('')
const sideRenameBusy = ref(false)
const sideRenameError = ref('')
const sideRenameInputEl = ref<HTMLInputElement | null>(null)
let sideRenameAbort: AbortController | undefined

function closeSideMenu(): void {
  sideMenuKey.value = undefined
  sideMenuPos.value = null
  closeGroupMenu()
}

function toggleSideMenu(key: string, event: MouseEvent): void {
  sideCopyFailed.value = false
  if (sideMenuKey.value === key) {
    closeSideMenu()
    return
  }
  sideTopMenuOpen.value = false
  const rect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect()
  if (rect && typeof window !== 'undefined') {
    const spaceBelow = window.innerHeight - rect.bottom
    const openUp = spaceBelow < 156 && rect.top > spaceBelow
    sideMenuPos.value = {
      right: `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`,
      ...(openUp
        ? { bottom: `${Math.max(8, Math.round(window.innerHeight - rect.top + 4))}px` }
        : { top: `${Math.round(rect.bottom + 4)}px` }),
    }
  } else {
    sideMenuPos.value = null
  }
  sideMenuKey.value = key
}

watch(rosterOpenMobile, (open) => {
  if (!open) closeSideMenu()
})

watch(selectedBotKey, () => {
  closeSideMenu()
})

async function copySideBotName(bot: JoinedBotItem): Promise<void> {
  try {
    await navigator.clipboard.writeText(bot.displayName)
    if (sideMenuKey.value === bot.key) closeSideMenu()
  } catch {
    if (sideMenuKey.value === bot.key) sideCopyFailed.value = true
  }
}

function startSideRename(bot: JoinedBotItem): void {
  if (bot.source !== 'web' || sideRenameBusy.value) return
  closeSideMenu()
  sideRenamingKey.value = bot.key
  sideRenameDraft.value = bot.alias ?? bot.displayName
  sideRenameError.value = ''
  void nextTick(() => {
    sideRenameInputEl.value?.focus()
    sideRenameInputEl.value?.select()
  })
}

function cancelSideRename(): void {
  sideRenameAbort?.abort()
  sideRenameAbort = undefined
  sideRenamingKey.value = undefined
  sideRenameBusy.value = false
  sideRenameError.value = ''
}

async function submitSideRename(bot: JoinedBotItem, clearAlias = false): Promise<void> {
  if (bot.source !== 'web' || sideRenameBusy.value) return
  const nextName = clearAlias ? '' : sideRenameDraft.value.trim()
  sideRenameAbort?.abort()
  const ctrl = sideRenameAbort = new AbortController()
  sideRenameBusy.value = true
  sideRenameError.value = ''
  try {
    await store.renameMaisBotSession(
      { serverId: bot.serverId, sessionId: bot.sessionId },
      nextName,
      ctrl.signal,
    )
    if (!ctrl.signal.aborted) sideRenamingKey.value = undefined
  } catch (err) {
    if (!ctrl.signal.aborted) {
      sideRenameError.value = err instanceof Error ? err.message : '无法重命名 Bot'
    }
  } finally {
    if (sideRenameAbort === ctrl) {
      sideRenameAbort = undefined
      sideRenameBusy.value = false
    }
  }
}

function removeFromSideMenu(bot: JoinedBotItem): void {
  closeSideMenu()
  void removeJoinedBot(bot)
}

async function changeMainModel(nextValue: string): Promise<void> {
  modelError.value = ''
  try {
    await store.updateMaisBotModelConfig({
      action: 'select',
      model: nextValue || null,
      reasoningEffort: mainReasoningEffort.value,
    })
  } catch (err) {
    modelError.value = formatModelSwitchError(err)
  }
}

async function changeMainReasoningEffort(effort: ReasoningEffort): Promise<void> {
  if (mainModelDisabled.value) return
  const cfg = store.maisBotModelConfig
  const connectedTarget = (
    mainModelSelector.value.selected
    || cfg?.currentModel
    || cfg?.defaultModel
    || cfg?.serverDefaultModel
    || cfg?.models.find(m => m.available && m.selectable)?.id
    || null
  )
  modelError.value = ''
  try {
    await store.updateMaisBotModelConfig({
      action: 'select',
      model: cfg?.sessionConnected ? connectedTarget : (mainModelSelector.value.selected || null),
      reasoningEffort: effort,
    })
  } catch (err) {
    modelError.value = formatModelSwitchError(err)
  }
}

async function changeJoinedBotModel(nextValue: string): Promise<void> {
  const sep = nextValue.indexOf('::')
  if (sep <= 0) return
  const provider = nextValue.slice(0, sep)
  const model = nextValue.slice(sep + 2)
  if (!provider || !model) return
  modelError.value = ''
  try {
    await store.selectModel(provider, model, activeJoinedSession.value?.key)
  } catch (err) {
    modelError.value = formatModelSwitchError(err)
  }
}

async function changeJoinedBotReasoningEffort(effort: string): Promise<void> {
  const current = activeJoinedSession.value?.models?.current
  let provider = current?.provider ?? ''
  let model = current?.model ?? ''
  if (!provider || !model) {
    const first = joinedBotModelOptions.value[0]?.value ?? ''
    const sep = first.indexOf('::')
    if (sep <= 0) return
    provider = first.slice(0, sep)
    model = first.slice(sep + 2)
  }
  modelError.value = ''
  try {
    await store.selectModel(provider, model, activeJoinedSession.value?.key, effort)
  } catch (err) {
    modelError.value = formatModelSwitchError(err)
  }
}

async function changeNativeMainModel(nextValue: string): Promise<void> {
  const sep = nextValue.indexOf('::')
  if (sep <= 0) return
  const provider = nextValue.slice(0, sep)
  const model = nextValue.slice(sep + 2)
  if (!provider || !model) return
  modelError.value = ''
  try {
    await store.nativeChat.updateModel('session-model', { provider, model })
  } catch (err) {
    modelError.value = formatModelSwitchError(err)
  }
}

async function changeNativeMainReasoningEffort(effort: string): Promise<void> {
  const sel = nativeMainEffectiveSelection.value
  let provider = sel?.provider ?? ''
  let model = sel?.model ?? ''
  if (!provider || !model) {
    const first = nativeMainModelOptions.value[0]?.value ?? ''
    const sep = first.indexOf('::')
    if (sep <= 0) return
    provider = first.slice(0, sep)
    model = first.slice(sep + 2)
  }
  modelError.value = ''
  try {
    await store.nativeChat.updateModel('session-model', { provider, model, reasoningEffort: effort })
  } catch (err) {
    modelError.value = formatModelSwitchError(err)
  }
}

function mentionAppearance(
  mention: string,
  sessionTarget?: { readonly serverId: string; readonly sessionId: string },
) {
  return resolveMentionAppearance(mention, sessionTarget, store.maisBotSessions, store.sessions, store.nodeAppearance)
}

async function submitJoinedQuestionAnswers(answers: readonly NativeQuestionAnswerEntry[]): Promise<void> {
  await store.respondQuestion(answers, { targetKey: activeJoinedSession.value?.key })
}

async function cancelJoinedQuestion(): Promise<void> {
  await store.cancelQuestion({ targetKey: activeJoinedSession.value?.key })
}

function handleOutsidePointerDown(event: PointerEvent): void {
  const target = event.target instanceof Element ? event.target : null
  if (plusMenuOpen.value && (!target || (!target.closest('[data-bot-plus-menu]') && !target.closest('.mobile-bottom-sheet')))) {
    if (isMobileViewport.value) blurMobileComposer()
    plusMenuOpen.value = false
  }
  if (sideMenuKey.value && (!target || !target.closest('[data-side-row-menu]'))) {
    closeSideMenu()
  }
  if (groupMenuId.value && (!target || !target.closest('[data-group-row-menu]'))) {
    closeGroupMenu()
  }
  if (sideTopMenuOpen.value && (!target || !target.closest('[data-side-top-menu]'))) {
    sideTopMenuOpen.value = false
  }
}

const mainQuickStarts = [
  '帮我总结最近各任务的进展',
  '把当前待办拆成可执行的步骤',
  '查看有哪些 Bot 已加入团队',
]

watch(() => store.hubConnected, (connected) => {
  if (connected) void store.refreshMaisBotSessions()
}, { immediate: true })

watch([detailsOpen, selectedBotKey], ([open, key]) => {
  if (open && key === 'main' && store.currentUser) void store.refreshMaisBotModelConfig()
})

watch([() => selectedBotKey.value, mainDefaultModelEndpoint], ([key, endpoint]) => {
  if (key === 'main' && endpoint && !store.nativeChat.modelDetails && !store.nativeChat.modelPending) {
    void store.nativeChat.loadModels()
  }
}, { immediate: true })

const swipeHandlers = createMobilePaneSwipeHandlers({
  side: 'left',
  isEnabled: () => isMobileViewport.value && !detailsOpen.value,
  isOpen: () => rosterOpenMobile.value,
  onOpen: () => { rosterOpenMobile.value = true },
  onClose: () => { rosterOpenMobile.value = false },
})

onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mobileMediaQuery = window.matchMedia('(max-width: 767px)')
    syncMobileViewport()
    mobileMediaQuery.addEventListener('change', syncMobileViewport)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', closeSideMenu)
  }
  document.addEventListener('pointerdown', handleOutsidePointerDown, true)
  void nextTick(() => {
    scrollToBottom()
    updateScrollState()
  })
})

const replicaRef = ref<HTMLElement | null>(null)
const sidebarEl = ref<HTMLElement | null>(null)

const {
  minWidth: sidebarMinWidth,
  resizing: resizingSidebar,
  sidebarWidth,
  sidebarStyle: sidebarResizeStyle,
  maxWidth: maxSidebarWidth,
  startResize: startSidebarResize,
  stopResize: stopSidebarResize,
  resetWidth: resetSidebarWidth,
  onResizerKeydown: onSidebarResizerKeydown,
} = useResizableSidebar({
  storageKey: 'dsh_bot_sidebar_width',
  defaultWidth: 280,
  minWidth: 220,
  containerEl: replicaRef,
  sidebarEl,
  isDisabled: () => isMobileViewport.value,
  cssVar: '--dsb-side-width',
})

onBeforeUnmount(() => {
  voiceRun += 1
  voiceRecorder?.cancel()
  voiceRecorder = null
  stopSidebarResize()
  mobileMediaQuery?.removeEventListener('change', syncMobileViewport)
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', closeSideMenu)
  }
  document.removeEventListener('pointerdown', handleOutsidePointerDown, true)
  accessAbort?.abort()
  store.groupChat.stopStream()
  clearAttachments()
})
</script>

<template>
  <section
    ref="replicaRef"
    aria-label="纯 Bot 对话工作区"
    class="dsb-replica"
    :class="{ 'is-drawer-open': rosterOpenMobile }"
    @touchstart.passive="swipeHandlers.onTouchstart"
    @touchmove.passive="swipeHandlers.onTouchmove"
    @touchcancel="swipeHandlers.onTouchcancel"
    @touchend="swipeHandlers.onTouchend"
  >
    <!-- Mobile scrim -->
    <div
      v-if="rosterOpenMobile"
      class="dsb-scrim md:hidden"
      aria-hidden="true"
      @click="rosterOpenMobile = false"
    />

    <!-- DS Bot Left Sidebar (resizable up to 50% width on desktop, glass overlay drawer on mobile) -->
    <aside
      ref="sidebarEl"
      aria-label="已加入的会话 列表"
      class="dsb-side bt-side"
      :class="{ 'is-open': rosterOpenMobile, 'is-desktop-hidden': !desktopRosterOpen }"
      :style="sidebarResizeStyle"
    >
      <div
        v-if="desktopRosterOpen"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整左侧栏宽度"
        title="拖动调整宽度（最大半屏），双击恢复默认"
        :aria-valuemin="sidebarMinWidth"
        :aria-valuemax="maxSidebarWidth()"
        :aria-valuenow="sidebarWidth"
        tabindex="0"
        class="sidebar-resizer hidden md:block"
        :class="{ 'is-dragging': resizingSidebar }"
        @pointerdown="startSidebarResize"
        @dblclick="resetSidebarWidth"
        @keydown="onSidebarResizerKeydown"
      />
      <!-- Mobile Drawer Top Bar (cc-sandbox MOBILE-02: left close, center title, right action capsule) -->
      <div class="dsb-side-mobile-head md:hidden">
        <div class="mobile-topbar__side">
          <button
            type="button"
            class="mobile-header-disc"
            aria-label="收起 Bot 列表"
            @click="rosterOpenMobile = false"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">chevron_left</span>
          </button>
        </div>
        <div class="mobile-topbar__center">
          <span class="mobile-topbar__title">Bot 列表</span>
        </div>
        <div class="mobile-topbar__side mobile-topbar__side--right">
          <div class="mobile-header-capsule">
            <button
              type="button"
              class="mobile-header-disc"
              aria-label="搜索 Bot"
              @click="toggleSearch"
            >
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">search</span>
            </button>
            <button
              type="button"
              class="mobile-header-disc"
              aria-label="去工作台加入更多 Bot"
              @click="rosterOpenMobile = false; emit('openWorkspace')"
            >
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">add</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Desktop .bt-side-top -->
      <div class="bt-side-top hidden md:flex">
        <div
          data-side-top-menu
          class="bt-side-top-menu"
          @keydown.esc.stop="sideTopMenuOpen = false"
          @focusout="($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) || (sideTopMenuOpen = false)"
        >
          <button
            type="button"
            class="bt-round"
            aria-label="更多操作"
            title="更多操作"
            :aria-expanded="sideTopMenuOpen"
            @click.stop="closeSideMenu(); sideTopMenuOpen = !sideTopMenuOpen"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">more_horiz</span>
          </button>
          <div v-if="sideTopMenuOpen" class="studio-dropdown-panel bt-row-dropdown">
            <button type="button" class="bt-row-dropdown-item" @click="runSideTopAction('search')">
              <span aria-hidden="true" class="material-symbols-outlined">search</span>
              <span>{{ searchOpen ? '关闭搜索' : '搜索 Bot' }}</span>
            </button>
            <button type="button" class="bt-row-dropdown-item" :disabled="store.maisBotSessionsLoading" @click="runSideTopAction('refresh')">
              <span aria-hidden="true" class="material-symbols-outlined" :class="{ 'animate-spin': store.maisBotSessionsLoading }">refresh</span>
              <span>{{ store.maisBotSessionsLoading ? '刷新中…' : '刷新列表' }}</span>
            </button>
            <button type="button" class="bt-row-dropdown-item" @click="runSideTopAction('invite')">
              <span aria-hidden="true" class="material-symbols-outlined">add</span>
              <span>去工作台加入 Bot</span>
            </button>
          </div>
        </div>
      </div>

      <div v-if="searchOpen" class="dsb-side-search">
        <input
          v-model="searchQuery"
          type="search"
          aria-label="过滤已加入的会话"
          placeholder="搜索 Bot…"
          class="dsb-search-input"
        />
      </div>

      <!-- DS Bot .bt-list -->
      <div class="bt-list" @scroll="closeSideMenu">
        <!-- Main Bot Spotlight Tile (.bt-tile-wrap > .bt-tile) -->
        <div class="bt-tile-wrap">
          <button
            type="button"
            class="bt-tile"
            :aria-current="selectedBotKey === 'main' && !activeGroupId ? 'page' : undefined"
            @click="selectBot('main')"
          >
            <span class="bt-tile-ava">
              <PersonalAgentAvatar :mood="mainBotMood" :size="58" :interactive="false" />
            </span>
            <span class="bt-tile-title">
              <span class="bt-tile-star" aria-hidden="true">★</span>
              <span class="bt-tile-name">Mais Bot</span>
            </span>
            <span class="bt-chip">总管</span>
          </button>
        </div>

        <!-- Joined Bots (.bt-row) strictly from store.maisBotSessions -->
        <div
          v-if="isJoinedBotsLoading"
          class="dsb-side-loading-panel"
          role="status"
          aria-live="polite"
        >
          <div class="dsb-side-loading-head">
            <span aria-hidden="true" class="dsb-side-spinner" />
            <span>正在加载已加入的 Bot…</span>
          </div>
          <div
            v-for="(width, idx) in ['72%', '58%', '80%', '48%']"
            :key="idx"
            aria-hidden="true"
            class="bt-row-skeleton"
          >
            <span class="bt-ava-skeleton" />
            <span class="bt-title-skeleton" :style="{ width }" />
          </div>
        </div>

        <div
          v-else-if="allJoinedBotsCount === 0"
          class="dsb-side-empty-box"
        >
          <p>
            {{
              store.maisBotAccessAvailable === false
                ? (store.maisBotSessionsError || '当前账号暂无法管理已加入的会话。')
                : '暂未加入任何会话。\n在工作台会话卡片右上角「…」→「加入到 Mais Bot」加入后，才会出现在这里。'
            }}
          </p>
          <button
            v-if="store.maisBotAccessAvailable !== false"
            type="button"
            class="bt-soft bt-soft-sm"
            @click="emit('openWorkspace')"
          >
            去工作台加入
          </button>
        </div>

        <div v-else-if="joinedBots.length === 0" class="dsb-side-empty">
          没有匹配的 Bot
        </div>

        <template v-else>
          <div
            v-for="bot in visibleJoinedBots"
            :key="bot.key"
            class="bt-row-wrap"
            :class="{ 'is-menu-open': sideMenuKey === bot.key }"
          >
          <div v-if="sideRenamingKey === bot.key" class="bt-side-rename">
            <input
              :ref="(el) => { sideRenameInputEl = (el as HTMLInputElement | null) }"
              v-model="sideRenameDraft"
              type="text"
              class="bt-panel-rename-input"
              maxlength="128"
              :disabled="sideRenameBusy"
              :placeholder="bot.originalTitle || '输入 Bot 名称'"
              aria-label="Bot 名称"
              @keydown.enter.prevent="submitSideRename(bot, false)"
              @keydown.esc.prevent="cancelSideRename"
            />
            <div class="bt-panel-rename-actions">
              <button type="button" class="bt-panel-rename-btn is-primary" :disabled="sideRenameBusy" @click="submitSideRename(bot, false)">{{ sideRenameBusy ? '保存中…' : '保存' }}</button>
              <button v-if="bot.alias" type="button" class="bt-panel-rename-btn" :disabled="sideRenameBusy" @click="submitSideRename(bot, true)">恢复原名</button>
              <button type="button" class="bt-panel-rename-btn" :disabled="sideRenameBusy" @click="cancelSideRename">取消</button>
            </div>
            <div v-if="sideRenameError" class="bt-panel-rename-error">{{ sideRenameError }}</div>
          </div>
          <template v-else>
          <button
            type="button"
            class="bt-row"
            :aria-current="selectedBotKey === bot.key && !activeGroupId ? 'page' : undefined"
            @click="selectBot(bot.key)"
          >
            <span
              class="bt-ava"
              :style="nodeAvatarBoxStyle(effectiveBotColor(bot.botColor, bot.online))"
            >
              <BotIcon
                :size="22"
                :status="bot.online ? bot.statusCategory : 'idle'"
                :shape="bot.botShape"
                :color="effectiveBotColor(bot.botColor, bot.online)"
              />
              <span
                v-if="!bot.online || bot.statusCategory !== 'idle'"
                class="bt-ava-dot"
                :class="`is-${!bot.online ? 'offline' : bot.statusCategory}`"
                :style="bot.online && bot.statusCategory === 'running' ? botStatusDotStyle(bot.botColor) : undefined"
              />
            </span>
            <span class="bt-row-body">
              <span class="bt-row-name">
                <span class="bt-row-title">{{ bot.displayName }}</span>
                <span v-if="!bot.canSend" class="bt-tag">只读</span>
                <span v-else-if="!bot.online" class="bt-tag">离线</span>
              </span>
            </span>
          </button>
          <div
            data-side-row-menu
            class="bt-row-menu"
            @keydown.esc.stop="closeSideMenu"
          >
            <button
              type="button"
              class="bt-row-more"
              aria-label="更多操作"
              title="更多操作"
              :aria-expanded="sideMenuKey === bot.key"
              @click.stop="toggleSideMenu(bot.key, $event)"
            >
              <span aria-hidden="true" class="material-symbols-outlined">more_horiz</span>
            </button>
          </div>
          </template>
          </div>
        </template>

        <button
          v-if="joinedBots.length > COLLAPSED_BOT_COUNT"
          type="button"
          data-bots-expand-toggle
          class="mx-3 my-1 flex items-center justify-start gap-1 rounded-lg px-3 py-1.5 pl-4 text-xs text-studio-muted hover:bg-studio-panel/60 hover:text-studio-ink"
          :aria-expanded="botsExpanded"
          @click="botsExpanded = !botsExpanded"
        >
          <span aria-hidden="true" class="material-symbols-outlined text-sm">{{ botsExpanded ? 'expand_less' : 'expand_more' }}</span>
          <span>{{ botsExpanded ? '收起' : '展开' }}</span>
        </button>

        <!-- Group chats section pinned to bottom with divider (pinned first, lastActivityAt desc) -->
        <div v-if="canUseGroupChat" class="bt-group-section mt-2 border-t border-studio-border pt-1 pb-1" data-group-section>
          <div class="flex items-center justify-between px-3 pb-3 pt-2 text-[11px] text-studio-muted">
            <span>群聊</span>
            <button type="button" class="rounded p-0.5 hover:text-studio-ink" aria-label="新建群聊" title="新建群聊" @click="openGroupCreateModal">
              <span class="material-symbols-outlined text-base">add</span>
            </button>
          </div>
          <div v-if="store.groupChat.groupsLoading && !store.groupChat.groups.length" class="px-4 py-1 text-xs text-studio-muted">正在加载群聊…</div>
          <div v-for="group in store.groupChat.groups" :key="group.groupId" class="bt-row-wrap" :class="{ 'is-menu-open': groupMenuId === group.groupId }">
            <div v-if="groupRenamingId === group.groupId" class="bt-side-rename">
              <input
                v-model="groupRenameDraft"
                type="text"
                class="bt-panel-rename-input"
                maxlength="60"
                aria-label="群名称"
                :disabled="groupRenameBusy"
                @keydown.enter.prevent="submitGroupRename(group.groupId)"
                @keydown.esc.prevent="groupRenamingId = undefined"
              />
              <div class="bt-panel-rename-actions">
                <button type="button" class="bt-panel-rename-btn is-primary" :disabled="groupRenameBusy" @click="submitGroupRename(group.groupId)">保存</button>
                <button type="button" class="bt-panel-rename-btn" @click="groupRenamingId = undefined">取消</button>
              </div>
              <div v-if="groupRenameError" class="bt-panel-rename-error">{{ groupRenameError }}</div>
            </div>
            <template v-else>
              <button
                type="button"
                class="bt-row"
                :aria-current="activeGroupId === group.groupId ? 'page' : undefined"
                @click="selectGroup(group.groupId)"
              >
                <span class="bt-ava flex items-center justify-center bg-studio-panel text-studio-accent">
                  <span aria-hidden="true" class="material-symbols-outlined text-xl">forum</span>
                </span>
                <span class="bt-row-body">
                  <span class="bt-row-name">
                    <span class="bt-row-title">{{ group.name }}</span>
                    <span v-if="group.pinned" class="bt-tag">置顶</span>
                  </span>
                  <span class="text-[11px] text-studio-muted">
                    {{ group.activeRound && group.activeRound.total > 0 ? `已回复 ${group.activeRound.replied}/${group.activeRound.total}` : `${group.members.length} 位成员` }}
                  </span>
                </span>
              </button>
              <div data-group-row-menu class="bt-row-menu" @keydown.esc.stop="closeGroupMenu">
                <button
                  type="button"
                  class="bt-row-more"
                  aria-label="群聊更多操作"
                  title="更多操作"
                  :aria-expanded="groupMenuId === group.groupId"
                  @click.stop="toggleGroupMenu(group.groupId, $event)"
                >
                  <span aria-hidden="true" class="material-symbols-outlined">more_horiz</span>
                </button>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- DS Bot .dsb-side-foot -->
      <div class="dsb-side-foot">
        <button type="button" class="dsb-foot-pill" @click="emit('openWorkspace')">
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">tune</span>
          <span>邀请更多Bot</span>
          <span class="dsb-foot-count">{{ isJoinedBotsLoading ? '…' : allJoinedBotsCount }}</span>
        </button>
      </div>
    </aside>

    <!-- Center DS Bot Conversation Canvas (.dsb-main) -->
    <div class="dsb-main dot-canvas" :style="mainThemeStyle" :inert="isMobileViewport && rosterOpenMobile">
      <!-- Unified cc-sandbox Mobile Top Bar (md:hidden, 52px + safe-area-top) -->
      <header v-if="!activeGroupId" class="mobile-topbar mobile-topbar--overlay md:hidden">
        <div class="mobile-topbar__side">
          <button
            type="button"
            class="mobile-header-disc"
            aria-label="展开 Bot 列表"
            @click="rosterOpenMobile = true"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              <path d="M3.5 6.5H14.5M3.5 11.5H10.5" />
            </svg>
          </button>
        </div>

        <button
          type="button"
          class="mobile-topbar__center"
          :aria-expanded="detailsOpen"
          @click="detailsOpen = !detailsOpen"
        >
          <span class="mobile-topbar__title">{{ currentBotName }}</span>
          <span class="mobile-topbar__sub">
            <template v-if="selectedBotKey === 'main'">总管 · {{ store.onlineNodesCount }}/{{ store.nodes.length }} 在线</template>
            <template v-else-if="activeJoinedBot">
              {{ activeJoinedBot.serverName }} · {{ activeJoinedBot.online ? statusText(activeJoinedSession?.statusCategory ?? activeJoinedBot.statusCategory) : '离线' }}
            </template>
          </span>
        </button>

        <div class="mobile-topbar__side mobile-topbar__side--right">
          <div v-if="selectedBotKey !== 'main'" class="mobile-header-capsule">
            <button
              type="button"
              class="mobile-header-disc"
              aria-label="返回主 Bot"
              title="返回主 Bot"
              @click="selectBot('main')"
            >
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_back</span>
            </button>
            <button
              type="button"
              class="mobile-header-disc"
              aria-label="Bot 详情与模型"
              :aria-expanded="detailsOpen"
              @click="detailsOpen = !detailsOpen"
            >
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">more_horiz</span>
            </button>
          </div>
          <button
            v-else
            type="button"
            class="mobile-header-disc"
            aria-label="Bot 详情与模型"
            :aria-expanded="detailsOpen"
            @click="detailsOpen = !detailsOpen"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">more_horiz</span>
          </button>
        </div>
      </header>

      <!-- Desktop Bot Header merged into TopHeader (#top-header-bot-slot) -->
      <Teleport defer to="#top-header-bot-slot">
        <div
          v-if="!activeGroupId"
          class="dsb-top-bot-header hidden md:flex items-center gap-2 min-w-0"
          :style="selectedBotKey !== 'main' ? mainThemeStyle : undefined"
        >
          <button
            v-if="selectedBotKey !== 'main'"
            type="button"
            class="dsb-top-back"
            aria-label="返回主 Bot"
            title="返回主 Bot"
            @click="selectBot('main')"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_back</span>
          </button>

          <button
            type="button"
            class="dsb-top-pill"
            :aria-expanded="detailsOpen"
            @click="detailsOpen = !detailsOpen"
          >
            <span class="dsb-top-pill-ava">
              <PersonalAgentAvatar
                v-if="selectedBotKey === 'main'"
                :mood="mainBotMood"
                :size="22"
                :interactive="false"
              />
              <span
                v-else
                class="dsb-top-pill-bot"
                :style="nodeAvatarBoxStyle(effectiveBotColor(activeJoinedBot?.botColor, activeJoinedBot?.online ?? true))"
              >
                <BotIcon
                  :size="15"
                  :status="activeJoinedBot?.online === false ? 'idle' : (activeJoinedSession?.statusCategory ?? activeJoinedBot?.statusCategory)"
                  :shape="activeJoinedBot?.botShape"
                  :color="effectiveBotColor(activeJoinedBot?.botColor, activeJoinedBot?.online ?? true)"
                />
              </span>
            </span>
            <span class="dsb-top-pill-name">{{ currentBotName }}</span>
            <span class="dsb-top-pill-go" aria-hidden="true">
              <svg width="14" height="14" viewBox="-12 -12 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M-7 0H7M2 -5L7 0L2 5" />
              </svg>
            </span>
          </button>
        </div>
      </Teleport>

      <GroupChatView
        v-if="activeGroupId"
        :key="activeGroupId"
        :group-id="activeGroupId"
        @open-raw-session="(serverId, sessionId) => emit('openRawSession', serverId, sessionId)"
        @open-roster="rosterOpenMobile = true"
        @back-to-main="selectBot('main')"
      />
      <template v-else>
      <MaisNativeChatEntry v-if="selectedBotKey === 'main' && !mainChatAvailable"
        :state="store.maisNativeWeb" @retry="store.refreshMaisNativeWeb()" />

      <!-- Both native and legacy main Bot use the same transcript and composer. -->
      <div v-else class="dsb-chat">
        <button
          v-if="isMobileViewport && showScrollToBottom"
          type="button"
          class="dsb-scroll-bottom"
          aria-label="滚动到底部"
          title="滚动到底部"
          @click="scrollToBottom('smooth')"
        >
          <span aria-hidden="true" class="material-symbols-outlined">keyboard_arrow_down</span>
        </button>
        <div ref="scrollContainerEl" class="dsb-scroll mobile-scroll-hidden" @scroll="updateScrollState">
          <div class="dsb-column">
            <div class="dsb-flow">
              <div v-if="openingTimeLabel" class="bt-time-sep">{{ openingTimeLabel }}</div>

              <!-- MAIN BOT -->
              <template v-if="selectedBotKey === 'main'">
                <button v-if="nativeMainChat && store.nativeChat.hasMore" type="button" class="mobile-tap self-center rounded-md px-3 py-1 text-xs text-studio-accent" :disabled="store.nativeChat.loadingOlder" @click="loadMainHistory">{{ store.nativeChat.loadingOlder ? '正在读取…' : '加载更早记录' }}</button>
                <p v-if="nativeMainChat && !store.nativeChat.loaded && !store.nativeChat.syncNotice" role="status" class="text-sm text-studio-muted">正在读取主 Bot 会话…</p>
                <div v-if="legacyMainChat && store.mainChatMessages.length === 0" class="dsb-welcome">
                  <div class="bt-bubble dsb-welcome-bubble">
                    <div class="bt-md">
                      <p>你好！我是 <strong>Mais Bot</strong>，你的团队总管。有需要派活、统筹或直接对话的事，找我就行。</p>
                      <p>也可以在左侧点选通过「加入到 Mais Bot」纳入的成员，展开纯粹一对一对话。</p>
                    </div>
                  </div>
                  <div class="dsb-quick-row">
                    <button
                      v-for="item in mainQuickStarts"
                      :key="item"
                      type="button"
                      class="bt-soft bt-soft-sm"
                      @click="draftText = item; composerEl?.focus()"
                    >
                      {{ item }}
                    </button>
                  </div>
                </div>

                <template v-for="m in store.mainChatMessages" :key="m.id">
                  <div v-if="m.role === 'user'" class="bt-urow">
                    <div v-if="editingUserMessageId === m.id" class="bt-uedit">
                      <textarea
                        v-model="editingUserText"
                        data-user-edit-input
                        rows="3"
                        aria-label="编辑并重发消息"
                        class="bt-uedit-input"
                        @keydown="handleEditUserKeydown"
                      />
                      <div class="bt-uedit-foot">
                        <button type="button" class="bt-uedit-cancel" @click="cancelEditUserMessage">取消</button>
                        <button
                          type="button"
                          class="bt-uedit-send"
                          :disabled="!editingUserText.trim() || !canSendToCurrent"
                          @click="submitEditUserMessage"
                        >
                          发送
                        </button>
                      </div>
                    </div>
                    <template v-else>
                      <div class="bt-ubwrap">
                        <span
                          v-if="m.steerError"
                          role="img"
                          :aria-label="`引导失败：${m.steerError}`"
                          :title="m.steerError"
                          class="material-symbols-outlined bt-steer-error text-rose-500"
                        >error</span>
                        <span
                          v-if="m.steerPending && !m.steerError"
                          role="img"
                          aria-label="正在插队等待响应"
                          title="正在插队等待响应"
                          class="material-symbols-outlined bt-steer-loading text-studio-accent motion-safe:animate-spin"
                        >progress_activity</span>
                        <div class="bt-ubody">
                        <span v-if="m.mentions?.length" class="dsb-mention-tags">
                          <span
                            v-for="mention in m.mentions"
                            :key="mention"
                            class="dsb-mention-tag"
                            :style="nodeAvatarBoxStyle(mentionAppearance(mention, m.sessionTarget).botColor)"
                          >
                            <BotIcon
                              :size="14"
                              :shape="mentionAppearance(mention, m.sessionTarget).botShape"
                              :color="mentionAppearance(mention, m.sessionTarget).botColor"
                              :class="!mentionAppearance(mention, m.sessionTarget).botColor ? 'text-studio-accent' : undefined"
                            />
                            <span :style="botTextColorStyle(mentionAppearance(mention, m.sessionTarget).botColor)">{{ mention }}</span>
                          </span>
                        </span>
                        <ChatImageGallery
                          v-if="m.attachments?.some(a => a.kind === 'image')"
                          :images="m.attachments!"
                        />
                        <div v-if="m.attachments?.some(a => a.kind !== 'image')" class="dsb-uatt-row">
                          <span
                            v-for="(att, idx) in m.attachments!.filter(a => a.kind !== 'image')"
                            :key="`${m.id}-file-${idx}`"
                            class="dsb-ufile-pill"
                          >
                            {{ att.name }}
                          </span>
                        </div>
                        <span v-if="m.text"><span v-if="m.isSteer" role="img" aria-label="引导" title="引导" class="material-symbols-outlined bt-steer-badge">subdirectory_arrow_right</span>{{ m.text }}</span>
                        </div>
                      </div>
                      <div v-if="m.text.trim() || formatMessageTime(m.time)" class="bt-urow-actions">
                        <span v-if="formatMessageTime(m.time)" class="bt-msg-time">{{ formatMessageTime(m.time) }}</span>
                        <template v-if="m.text.trim()">
                          <button
                            type="button"
                            class="bt-msg-action"
                            :aria-label="copiedMessageKey === m.id ? '已复制' : '复制消息'"
                            :title="copiedMessageKey === m.id ? '已复制' : '复制'"
                            @click="copyMessageText(m.id, m.text)"
                          >
                            <span aria-hidden="true" class="material-symbols-outlined">
                              {{ copiedMessageKey === m.id ? 'check' : 'content_copy' }}
                            </span>
                          </button>
                          <button
                            type="button"
                            class="bt-msg-action"
                            aria-label="编辑重发"
                            title="编辑重发"
                            :disabled="!canSendToCurrent"
                            @click="startEditUserMessage(m.id, m.text)"
                          >
                            <span aria-hidden="true" class="material-symbols-outlined">edit</span>
                          </button>
                        </template>
                      </div>
                    </template>
                  </div>

                  <div v-else-if="m.text.trim() || m.badge || m.thinkingAgent || (m.attachments?.length ?? 0) > 0" class="bt-astack">
                    <div
                      v-if="m.thinkingAgent || m.badge"
                      class="bt-claim flex flex-wrap items-center gap-1.5 min-w-0"
                    >
                      <BotIcon
                        :class="!m.thinkingAgent || !m.sessionTarget || !store.nodeAppearance(m.sessionTarget.serverId).botColor ? 'text-studio-accent' : undefined"
                        :size="19"
                        :shape="m.thinkingAgent && m.sessionTarget ? store.nodeAppearance(m.sessionTarget.serverId).botShape : undefined"
                        :color="m.thinkingAgent && m.sessionTarget ? store.nodeAppearance(m.sessionTarget.serverId).botColor : undefined"
                      />
                      <span
                        class="min-w-0 truncate font-semibold"
                        :style="botTextColorStyle(m.thinkingAgent && m.sessionTarget ? store.nodeAppearance(m.sessionTarget.serverId).botColor : undefined)"
                      >{{ m.thinkingAgent || m.badge }}</span>
                      <button
                        v-if="m.sessionTarget"
                        type="button"
                        class="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-studio-muted hover:text-studio-ink hover:bg-studio-panel transition-colors"
                        @click="emit('openRawSession', m.sessionTarget.serverId, m.sessionTarget.sessionId)"
                      >
                        <span>查看原会话</span>
                        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_forward</span>
                      </button>
                    </div>
                    <div v-if="m.thinkingAgent && (m.mentionState ?? 'thinking') === 'thinking'" class="dsb-thinking-row">
                      <span
                        v-if="isOfflineQueuedMessage(m)"
                        class="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200"
                      >
                        {{ m.text }}
                      </span>
                      <MaisBotThinkingPill v-else :label="`${m.thinkingAgent} 正在思考…`" />
                    </div>
                    <div v-else-if="m.text.trim() || (m.attachments?.length ?? 0) > 0" class="bt-msg">
                      <div class="bt-msg-line">
                        <div class="bt-bubble flex flex-col gap-2">
                          <div
                            v-if="m.text.trim()"
                            class="bt-md"
                            v-html="renderSafeMarkdown(m.text, { imageContext: mainBubbleImageContext(m) })"
                            @click="onBotMarkdownClick"
                          />
                          <ChatImageGallery
                            v-if="m.attachments?.some(a => a.kind === 'image')"
                            :images="m.attachments!"
                          />
                        </div>
                      </div>
                      <div v-if="!mainThinkingActive || m.id !== store.mainChatMessages.at(-1)?.id" class="bt-msg-actions">
                        <span v-if="formatMessageTime(m.time)" class="bt-msg-time">{{ formatMessageTime(m.time) }}</span>
                        <button
                          v-if="m.text.trim()"
                          type="button"
                          class="bt-msg-action"
                          :aria-label="copiedMessageKey === m.id ? '已复制' : '复制回复'"
                          :title="copiedMessageKey === m.id ? '已复制' : '复制'"
                          @click="copyMessageText(m.id, m.text)"
                        >
                          <span aria-hidden="true" class="material-symbols-outlined">
                            {{ copiedMessageKey === m.id ? 'check' : 'content_copy' }}
                          </span>
                        </button>
                        <MessageTtsButton
                          v-if="m.text.trim()"
                          :message-key="`main-tts:${m.id}`"
                          :text="m.text"
                        />
                      </div>
                    </div>
                  </div>
                </template>

                <div v-if="mainThinkingActive && !(nativeMainChat && (store.nativeChat.pendingApproval || store.nativeChat.pendingQuestion))" class="dsb-thinking-row">
                  <MaisBotThinkingPill :label="mainThinkingLabel" />
                </div>
              </template>

              <!-- JOINED BOT -->
              <template v-else-if="activeJoinedBot">
                <div
                  v-if="isActiveJoinedHistoryLoading"
                  class="dsb-status-center"
                >
                  <div class="bt-bubble">正在读取 {{ activeJoinedBot.displayName }} 的对话记录…</div>
                </div>

                <div
                  v-else-if="activeJoinedSession?.historyError && !activeJoinedSession?.historyLoaded"
                  class="dsb-slot-error"
                >
                  <span class="dsb-card-error-text">读取对话失败：{{ activeJoinedSession.historyError }}</span>
                  <button
                    type="button"
                    class="bt-soft bt-soft-sm"
                    @click="store.openSession(activeJoinedBot.serverId, activeJoinedBot.sessionId)"
                  >
                    重试
                  </button>
                </div>

                <template v-else>
                  <div v-if="activeJoinedSession?.hasMoreHistory" class="bt-time-sep">
                    <button
                      type="button"
                      class="bt-soft bt-soft-sm"
                      :disabled="activeJoinedSession.historyLoading"
                      @click="store.loadOlderHistory()"
                    >
                      {{ activeJoinedSession.historyLoading ? '正在加载…' : '更早消息' }}
                    </button>
                  </div>

                  <template v-for="m in joinedDisplayMessages" :key="m.id">
                    <div v-if="m.role === 'user'" class="bt-urow">
                      <div v-if="editingUserMessageId === m.id" class="bt-uedit">
                        <textarea
                          v-model="editingUserText"
                          data-user-edit-input
                          rows="3"
                          aria-label="编辑并重发消息"
                          class="bt-uedit-input"
                          @keydown="handleEditUserKeydown"
                        />
                        <div class="bt-uedit-foot">
                          <button type="button" class="bt-uedit-cancel" @click="cancelEditUserMessage">取消</button>
                          <button
                            type="button"
                            class="bt-uedit-send"
                            :disabled="!editingUserText.trim() || !canSendToCurrent"
                            @click="submitEditUserMessage"
                          >
                            发送
                          </button>
                        </div>
                      </div>
                      <template v-else>
                        <div class="bt-ubwrap">
                          <span
                            v-if="m.steerError"
                            role="img"
                            :aria-label="`引导失败：${m.steerError}`"
                            :title="m.steerError"
                            class="material-symbols-outlined bt-steer-error text-rose-500"
                          >error</span>
                          <span
                            v-if="m.steerPending && !m.steerError"
                            role="img"
                            aria-label="正在插队等待响应"
                            title="正在插队等待响应"
                            class="material-symbols-outlined bt-steer-loading text-studio-accent motion-safe:animate-spin"
                          >progress_activity</span>
                          <div class="bt-ubody">
                          <ChatImageGallery
                            v-if="m.attachments?.some(a => a.kind === 'image')"
                            :images="m.attachments!"
                          />
                          <div v-if="m.attachments?.some(a => a.kind !== 'image')" class="dsb-uatt-row">
                            <span
                              v-for="(att, idx) in m.attachments!.filter(a => a.kind !== 'image')"
                              :key="`${m.id}-file-${idx}`"
                              class="dsb-ufile-pill"
                            >
                              {{ att.name }}
                            </span>
                          </div>
                          <span v-if="m.text"><span v-if="m.isSteer" role="img" aria-label="引导" title="引导" class="material-symbols-outlined bt-steer-badge">subdirectory_arrow_right</span>{{ m.text }}</span>
                          </div>
                        </div>
                        <div v-if="m.text.trim() || formatMessageTime(m.time)" class="bt-urow-actions">
                          <span v-if="formatMessageTime(m.time)" class="bt-msg-time">{{ formatMessageTime(m.time) }}</span>
                          <template v-if="m.text.trim()">
                            <button
                              type="button"
                              class="bt-msg-action"
                              :aria-label="copiedMessageKey === m.id ? '已复制' : '复制消息'"
                              :title="copiedMessageKey === m.id ? '已复制' : '复制'"
                              @click="copyMessageText(m.id, m.text)"
                            >
                              <span aria-hidden="true" class="material-symbols-outlined">
                                {{ copiedMessageKey === m.id ? 'check' : 'content_copy' }}
                              </span>
                            </button>
                            <button
                              type="button"
                              class="bt-msg-action"
                              aria-label="编辑重发"
                              title="编辑重发"
                              :disabled="!canSendToCurrent"
                              @click="startEditUserMessage(m.id, m.text)"
                            >
                              <span aria-hidden="true" class="material-symbols-outlined">edit</span>
                            </button>
                          </template>
                        </div>
                      </template>
                    </div>

                    <div v-else-if="m.role === 'system-notice'" class="dsb-compaction">
                      <div class="dsb-compaction-bar">
                        <span class="dsb-compaction-pill" data-static>{{ m.text }}</span>
                      </div>
                    </div>

                    <div v-else-if="m.role === 'assistant' && (m.reasoning || m.toolCalls.length > 0 || m.attachments.length > 0 || m.text.trim())" class="bt-astack">
                      <!-- Unified quiet DS-Bot style Thought + Tools fold -->
                      <div v-if="m.reasoning || (m.toolCalls && m.toolCalls.length > 0)" class="dsb-thought-block">
                        <button
                          type="button"
                          class="dsb-thought-toggle"
                          :aria-expanded="Boolean(expandedReasoning[m.id])"
                          @click="expandedReasoning[m.id] = !expandedReasoning[m.id]"
                        >
                          <span
                            class="dsb-thought-label"
                            :class="{ 'is-shimmer': isThoughtActive(m) }"
                          >
                            <span>思考过程</span>
                            <span v-if="m.toolCalls?.length" class="dsb-thought-meta">
                              · {{ m.toolCalls.length }} 个操作
                            </span>
                          </span>
                          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">
                            {{ expandedReasoning[m.id] ? 'expand_less' : 'expand_more' }}
                          </span>
                        </button>

                        <div v-if="expandedReasoning[m.id]" class="dsb-thought-body">
                          <div v-if="m.reasoning" class="dsb-thought-text">{{ m.reasoning }}</div>
                          <div v-if="m.toolCalls?.length" class="dsb-tool-stack">
                            <div
                              v-for="tc in m.toolCalls"
                              :key="tc.callId"
                              class="dsb-tool"
                              :data-phase="toolStatus(tc, m.id) === 'running' ? 'start' : undefined"
                              :data-error="toolStatus(tc, m.id) === 'failed' ? 'true' : undefined"
                              :data-open="expandedTools[tc.callId] ? 'true' : undefined"
                            >
                              <button
                                type="button"
                                class="dsb-tool-head"
                                @click="expandedTools[tc.callId] = !expandedTools[tc.callId]"
                              >
                                <span class="dsb-tool-dot" />
                                <span class="dsb-tool-name">{{ tc.name }}</span>
                                <span class="dsb-tool-state">{{ toolStatusLabels[toolStatus(tc, m.id)] }}</span>
                                <span class="dsb-tool-chev" aria-hidden="true">›</span>
                              </button>
                              <div v-if="expandedTools[tc.callId]" class="dsb-tool-body">
                                <pre class="dsb-tool-pre">{{ tc.argumentsRaw }}</pre>
                                <pre v-if="tc.output" class="dsb-tool-pre">{{ tc.output }}</pre>
                                <ChatImageGallery
                                  v-if="tc.attachments?.length"
                                  :images="tc.attachments"
                                  compact
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div
                        v-for="(part, partIdx) in (m.textParts.length ? m.textParts : (m.attachments.length ? [''] : []))"
                        :key="`${m.id}-txt-${partIdx}`"
                        class="bt-msg"
                      >
                        <div class="bt-msg-line">
                          <div class="bt-bubble flex flex-col gap-2">
                            <div
                              v-if="part.trim()"
                              class="bt-md"
                              v-html="renderSafeMarkdown(part, { imageContext: joinedMarkdownImageCtx })"
                              @click="onBotMarkdownClick"
                            />
                            <ChatImageGallery
                              v-if="partIdx === (m.textParts.length || 1) - 1 && m.attachments.length > 0"
                              :images="m.attachments"
                            />
                          </div>
                        </div>
                        <div
                          v-if="partIdx === (m.textParts.length || 1) - 1 && !m.isStreaming"
                          class="bt-msg-actions"
                        >
                          <span v-if="formatMessageTime(m.time)" class="bt-msg-time">{{ formatMessageTime(m.time) }}</span>
                          <button
                            v-if="m.textParts.length > 0"
                            type="button"
                            class="bt-msg-action"
                            :aria-label="copiedMessageKey === m.id ? '已复制' : '复制回复'"
                            :title="copiedMessageKey === m.id ? '已复制' : '复制'"
                            @click="copyMessageText(m.id, m.textParts.join('\n\n'))"
                          >
                            <span aria-hidden="true" class="material-symbols-outlined">
                              {{ copiedMessageKey === m.id ? 'check' : 'content_copy' }}
                            </span>
                          </button>
                          <MessageTtsButton
                            v-if="m.textParts.length > 0"
                            :message-key="`joined-tts:${m.id}`"
                            :text="m.textParts.join('\n\n')"
                          />
                        </div>
                      </div>
                    </div>
                  </template>

                  <div v-if="showJoinedPendingThought" class="bt-astack" data-joined-pending-thought>
                    <div class="dsb-thought-block">
                      <div class="dsb-thought-toggle dsb-thought-toggle--static" role="status" aria-live="polite">
                        <span class="dsb-thought-label is-shimmer">
                          <span>思考过程</span>
                        </span>
                      </div>
                    </div>
                  </div>
                </template>
              </template>
            </div>
          </div>
        </div>

        <!-- Bottom DS-Bot Capsule Composer (.dsb-composer-root) -->
        <div class="dsb-composer-root">
          <div class="dsb-composer-wrap">
            <MaisInteractionCards
              v-if="selectedBotKey === 'main' && nativeMainChat && (store.nativeChat.pendingApproval || store.nativeChat.pendingQuestion)"
              bot-name="Mais Bot"
              :pending-approval="store.nativeChat.pendingApproval"
              :pending-question="store.nativeChat.pendingQuestion"
              :busy="store.nativeChat.responding"
              allow-cancel-question
              @respond-approval="store.nativeChat.respondApproval"
              @respond-question="store.nativeChat.respondQuestion"
              @cancel-question="store.nativeChat.respondQuestion({ cancelled: true })"
            />
            <MaisInteractionCards
              v-else-if="activeJoinedBot && (activeJoinedSession?.pendingApproval || activeJoinedSession?.pendingQuestion)"
              :bot-name="activeJoinedBot.displayName"
              :pending-approval="activeJoinedSession.pendingApproval"
              :pending-question="activeJoinedSession.pendingQuestion"
              :accent-color="activeJoinedBot.botColor"
              allow-cancel-question
              @respond-approval="store.respondApproval"
              @respond-question="submitJoinedQuestionAnswers"
              @cancel-question="cancelJoinedQuestion"
            />
            <div
              v-if="activeJoinedBot && !activeJoinedBot.online"
              :class="activeJoinedBot.canSendOffline
                ? 'rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200'
                : 'dsb-slot-error'"
              style="margin-bottom: 8px;"
            >
              <span :class="activeJoinedBot.canSendOffline ? undefined : 'dsb-card-error-text'">
                {{ activeJoinedBot.canSendOffline
                  ? `${activeJoinedBot.displayName} 所在节点（${activeJoinedBot.serverName}）当前离线，消息会排队，节点上线后处理`
                  : `${activeJoinedBot.displayName} 所在节点（${activeJoinedBot.serverName}）当前离线` }}
              </span>
            </div>

            <div v-else-if="activeJoinedBot && !activeJoinedBot.canSend" class="dsb-slot-error" style="margin-bottom: 8px;">
              <span class="dsb-card-error-text">当前会话无法发送消息</span>
            </div>

            <p v-if="selectedBotKey === 'main' && nativeMainChat && (store.nativeChat.syncNotice || store.nativeChat.actionNotice)" role="status" class="mb-1.5 text-xs text-amber-300">
              {{ store.nativeChat.actionNotice || store.nativeChat.syncNotice }}
              <button v-if="store.nativeChat.syncNotice" type="button" class="mobile-tap px-2 text-studio-accent" @click="store.nativeChat.retryConnection()">重新连接</button>
            </p>
            <p v-if="removeError || attachmentError || modelError || voiceError || (selectedBotKey === 'main' && legacyMainChat && store.maisBotModelError)" class="dsb-composer-error">
              {{ removeError || attachmentError || modelError || voiceError || (selectedBotKey === 'main' && legacyMainChat ? store.maisBotModelError : '') }}
              <button v-if="voiceError" type="button" class="ml-2 underline" @click="voiceError = ''">关闭</button>
            </p>

            <MaisGoalBar
              v-if="currentGoal"
              :goal="currentGoal"
              :busy="currentGoalBusy"
              @edit="objective => void mutateCurrentGoal({ kind: 'edit', objective })"
              @pause="void mutateCurrentGoal({ kind: 'pause' })"
              @resume="void mutateCurrentGoal({ kind: 'resume' })"
              @clear="void mutateCurrentGoal({ kind: 'clear' })"
            />

            <MaisQueueDock
              v-if="hasVisibleQueue"
              :items="currentQueue"
              :busy-item-id="currentQueueBusyId"
              :running="isCurrentRunning"
              attached
              @edit="handleQueueEdit"
              @steer="handleQueueSteer"
              @remove="handleQueueRemove"
            />

            <div
              class="dsb-composer dsb-composer-shell"
              :data-multiline="isMultiline || attachments.length > 0 ? 'true' : undefined"
              :data-docked="hasVisibleQueue ? 'true' : undefined"
            >
              <div v-if="attachments.length > 0" class="dsb-attach-rail">
                <div v-for="att in attachments" :key="att.id" class="dsb-attach-chip">
                  <span class="dsb-attach-icon" aria-hidden="true">
                    <span class="material-symbols-outlined ui-icon-sm">{{ att.kind === 'image' ? 'image' : 'description' }}</span>
                  </span>
                  <span class="dsb-attach-text">
                    <span class="dsb-attach-name">{{ att.name }}</span>
                  </span>
                  <button type="button" class="dsb-attach-x" aria-label="移除附件" @click="removeAttachment(att.id)">
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
                  </button>
                </div>
              </div>

              <div class="dsb-composer-row">
                <div data-bot-plus-menu class="dsb-composer-tools relative hidden md:flex">
                  <button
                    type="button"
                    class="dsb-plus-btn"
                    :aria-label="selectedBotKey === 'main' ? '添加附件或提及 Bot' : '添加附件'"
                    :disabled="!canSendToCurrent"
                    @click="plusMenuOpen = !plusMenuOpen"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">add</span>
                  </button>
                  <div v-if="plusMenuOpen && !isMobileViewport" class="dsb-cmenu">
                    <template v-if="selectedBotKey === 'main'">
                      <button
                        type="button"
                        class="dsb-cmenu-row dsb-cmenu-parent"
                        :class="{ 'dsb-cmenu-active': plusSubMenu === 'bots' }"
                        aria-haspopup="menu"
                        :aria-expanded="plusSubMenu === 'bots'"
                        @mouseenter="plusSubMenu = 'bots'"
                        @click="plusSubMenu = plusSubMenu === 'bots' ? null : 'bots'"
                      >
                        <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">alternate_email</span>
                        <span class="dsb-cmenu-text flex-1"><span class="dsb-cmenu-title">Bot 机器人</span></span>
                        <span aria-hidden="true" class="dsb-cmenu-caret material-symbols-outlined ui-icon-sm">chevron_right</span>
                      </button>
                      <button
                        type="button"
                        class="dsb-cmenu-row dsb-cmenu-parent"
                        :class="{ 'dsb-cmenu-active': plusSubMenu === 'quick' }"
                        aria-haspopup="menu"
                        :aria-expanded="plusSubMenu === 'quick'"
                        @mouseenter="plusSubMenu = 'quick'"
                        @click="plusSubMenu = plusSubMenu === 'quick' ? null : 'quick'"
                      >
                        <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">bolt</span>
                        <span class="dsb-cmenu-text flex-1"><span class="dsb-cmenu-title">快速指令</span></span>
                        <span aria-hidden="true" class="dsb-cmenu-caret material-symbols-outlined ui-icon-sm">chevron_right</span>
                      </button>
                      <template v-if="nativeMainChat">
                        <div class="dsb-cmenu-sep" role="separator"></div>
                        <button type="button" class="dsb-cmenu-row" @mouseenter="plusSubMenu = null" @click="openGroupCreateFromPlus">
                          <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">forum</span>
                          <span class="dsb-cmenu-text"><span class="dsb-cmenu-title">新建群聊</span></span>
                        </button>
                        <button type="button" class="dsb-cmenu-row" @mouseenter="plusSubMenu = null" @click="plusMenuOpen = false; imageInputEl?.click()">
                          <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">image</span>
                          <span class="dsb-cmenu-text"><span class="dsb-cmenu-title">上传图片</span></span>
                        </button>
                        <button type="button" class="dsb-cmenu-row" @mouseenter="plusSubMenu = null" @click="plusMenuOpen = false; fileInputEl?.click()">
                          <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">attach_file</span>
                          <span class="dsb-cmenu-text"><span class="dsb-cmenu-title">上传文件</span></span>
                        </button>
                      </template>
                      <div
                        v-if="plusSubMenu"
                        class="dsb-cmenu dsb-cmenu-flyout"
                        role="menu"
                        :aria-label="plusSubMenu === 'bots' ? 'Bot 列表' : '快速指令列表'"
                      >
                        <template v-if="plusSubMenu === 'bots'">
                          <div v-if="joinedBots.length === 0" class="px-2 py-1.5 text-xs text-studio-muted">暂无可提及的 Bot</div>
                          <button
                            v-for="bot in joinedBots"
                            :key="`desk-mention-${bot.key}`"
                            type="button"
                            class="dsb-cmenu-row"
                            @click="insertCoordinatorMention(bot)"
                          >
                            <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">alternate_email</span>
                            <span class="dsb-cmenu-text"><span class="dsb-cmenu-title">{{ bot.displayName }}</span></span>
                          </button>
                        </template>
                        <template v-else>
                          <button
                            v-for="item in mainQuickStarts"
                            :key="`desk-qs-${item}`"
                            type="button"
                            class="dsb-cmenu-row"
                            @click="insertQuickStartPrompt(item)"
                          >
                            <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">bolt</span>
                            <span class="dsb-cmenu-text"><span class="dsb-cmenu-title">{{ item }}</span></span>
                          </button>
                        </template>
                      </div>
                    </template>
                    <template v-else>
                      <button type="button" class="dsb-cmenu-row" @click="plusMenuOpen = false; imageInputEl?.click()">
                        <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">image</span>
                        <span class="dsb-cmenu-text"><span class="dsb-cmenu-title">上传图片</span></span>
                      </button>
                      <button type="button" class="dsb-cmenu-row" @click="plusMenuOpen = false; fileInputEl?.click()">
                        <span class="dsb-cmenu-lead material-symbols-outlined ui-icon-sm">attach_file</span>
                        <span class="dsb-cmenu-text"><span class="dsb-cmenu-title">上传文件</span></span>
                      </button>
                    </template>
                  </div>
                  <input ref="imageInputEl" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple class="hidden" @change="handlePickedFiles(($event.target as HTMLInputElement).files); ($event.target as HTMLInputElement).value = ''" />
                  <input ref="fileInputEl" type="file" multiple class="hidden" @change="handlePickedFiles(($event.target as HTMLInputElement).files); ($event.target as HTMLInputElement).value = ''" />
                </div>

                <div class="dsb-composer-models-left hidden md:flex items-end gap-1.5 shrink-0">
                  <StudioSelect
                    v-if="selectedBotKey === 'main' && legacyMainChat && (store.currentUser || store.maisBotModelConfig)"
                    key="desktop-main-model"
                    aria-label="Mais Bot 模型选择"
                    variant="icon"
                    icon="auto_awesome"
                    placement="top"
                    align="left"
                    menu-min-width-class="min-w-[17rem] max-w-[20rem]"
                    trigger-class="dsb-model-btn"
                    :title="mainModelButtonTitle"
                    :model-value="mainModelSelector.selected"
                    :options="mainModelSelector.options"
                    :options-disabled="mainModelDisabled"
                    :active-indicator="Boolean(mainModelSelector.selected)"
                    @update:model-value="changeMainModel"
                  >
                    <template #slider="{ openModels, selectedLabel }">
                      <ReasoningEffortSlider
                        :model-value="mainReasoningEffort"
                        :model-label="selectedLabel"
                        interactive-model
                        :disabled="mainModelDisabled"
                        @open-models="openModels"
                        @update:model-value="changeMainReasoningEffort"
                      />
                    </template>
                    <template #menu-actions>
                      <button
                        v-if="!store.maisBotModelLoading && !store.maisBotModelSaving"
                        type="button"
                        aria-label="刷新 Mais Bot 模型"
                        title="刷新 Mais Bot 模型"
                        class="mobile-tap inline-flex size-6 shrink-0 items-center justify-center rounded-md text-studio-muted hover:bg-studio-bg/60 hover:text-studio-ink"
                        @mousedown.prevent
                        @click.stop="store.refreshMaisBotModelConfig()"
                      >
                        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
                      </button>
                    </template>
                    <template #menu-header>
                      <p v-if="mainModelStatus" role="status" class="px-2 pb-1 text-[11px] text-studio-muted">
                        {{ mainModelStatus }}
                      </p>
                    </template>
                  </StudioSelect>
                  <StudioSelect
                    v-else-if="selectedBotKey === 'main' && nativeMainChat && mainDefaultModelEndpoint"
                    key="desktop-native-main-model"
                    aria-label="Mais Bot 模型选择"
                    variant="icon"
                    icon="auto_awesome"
                    placement="top"
                    align="left"
                    menu-min-width-class="min-w-[17rem] max-w-[20rem]"
                    trigger-class="dsb-model-btn"
                    :model-value="nativeMainCurrentModelValue"
                    :options="nativeMainModelDisplayOptions"
                    :options-disabled="nativeMainModelOptions.length === 0 || store.nativeChat.modelPending"
                    :slider-available="nativeMainEffortControls.sliderAvailable"
                    :active-indicator="Boolean(nativeMainCurrentModelValue)"
                    @click="ensureNativeMainModels"
                    @update:model-value="changeNativeMainModel"
                  >
                    <template #slider="{ openModels, selectedLabel }">
                      <ReasoningEffortSlider
                        :model-value="nativeMainEffortControls.value"
                        :efforts="nativeMainEffortControls.efforts"
                        :model-label="selectedLabel"
                        interactive-model
                        :disabled="nativeMainModelOptions.length === 0 || store.nativeChat.modelPending"
                        @open-models="openModels"
                        @update:model-value="changeNativeMainReasoningEffort"
                      />
                      <p v-if="nativeMainModelError" class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ nativeMainModelError }}
                      </p>
                    </template>
                    <template #menu-actions>
                      <button
                        v-if="!store.nativeChat.modelPending"
                        type="button"
                        aria-label="刷新 Mais Bot 模型"
                        title="刷新 Mais Bot 模型"
                        class="mobile-tap inline-flex size-6 shrink-0 items-center justify-center rounded-md text-studio-muted hover:bg-studio-bg/60 hover:text-studio-ink"
                        @mousedown.prevent
                        @click.stop="store.nativeChat.loadModels()"
                      >
                        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
                      </button>
                    </template>
                    <template v-if="nativeMainModelError" #menu-header>
                      <p class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ nativeMainModelError }}
                      </p>
                    </template>
                  </StudioSelect>
                  <StudioSelect
                    v-else-if="activeJoinedBot"
                    key="desktop-joined-model"
                    aria-label="Bot 模型选择"
                    variant="icon"
                    icon="auto_awesome"
                    placement="top"
                    align="left"
                    menu-min-width-class="min-w-[17rem] max-w-[20rem]"
                    trigger-class="dsb-model-btn"
                    :accent-color="activeJoinedBot.botColor"
                    :model-value="joinedBotCurrentModelValue"
                    :options="joinedBotModelDisplayOptions"
                    :options-disabled="joinedBotModelOptions.length === 0"
                    :slider-available="joinedBotEffortControls.sliderAvailable"
                    :active-indicator="Boolean(joinedBotCurrentModelValue)"
                    @click="ensureJoinedBotModels"
                    @update:model-value="changeJoinedBotModel"
                  >
                    <template #slider="{ openModels, selectedLabel }">
                      <ReasoningEffortSlider
                        :model-value="joinedBotReasoningEffort"
                        :efforts="joinedBotEffortControls.efforts"
                        :model-label="selectedLabel"
                        interactive-model
                        :disabled="joinedBotModelOptions.length === 0"
                        :accent-color="activeJoinedBot.botColor"
                        @open-models="openModels"
                        @update:model-value="changeJoinedBotReasoningEffort"
                      />
                      <p v-if="modelError" class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ modelError }}
                      </p>
                    </template>
                    <template v-if="modelError" #menu-header>
                      <p class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ modelError }}
                      </p>
                    </template>
                  </StudioSelect>
                </div>

                <div class="dsb-composer-input">
                  <textarea
                    ref="composerEl"
                    v-model="draftText"
                    rows="1"
                    :disabled="!canSendToCurrent"
                    :placeholder="!canSendToCurrent
                      ? '当前不可发送'
                      : selectedBotKey === 'main' && isCurrentRunning
                        ? '输入消息，默认插话发送（⌘/Ctrl+Enter 排队发送）…'
                        : supportsQueueWhileRunning
                          ? '输入消息，将默认排队发送（在上方点击“引导”可插话）…'
                          : `给 ${currentBotName} 发消息`"
                    @keydown="handleComposerKeydown"
                  />
                </div>

                <div class="dsb-composer-trailing hidden md:flex">
                  <button
                    type="button"
                    class="dsb-voice-btn"
                    :class="{ 'dsb-voice-btn--recording': voiceState === 'recording' }"
                    :aria-label="voiceButtonLabel"
                    :title="voiceButtonLabel"
                    :disabled="voiceState === 'starting' || voiceState === 'transcribing'"
                    data-voice-input-btn
                    @click="toggleVoiceInput"
                  >
                    <span v-if="voiceState === 'recording'" aria-hidden="true" class="dsb-voice-wave"><i></i><i></i><i></i><i></i></span>
                    <span v-else aria-hidden="true" class="material-symbols-outlined ui-icon-sm" :class="{ 'motion-safe:animate-spin': voiceState === 'starting' || voiceState === 'transcribing' }">{{ voiceButtonIcon }}</span>
                  </button>
                  <button
                    v-if="isCurrentRunning && !draftText.trim() && attachments.length === 0"
                    type="button"
                    class="dsb-stop"
                    aria-label="停止响应"
                    :disabled="selectedBotKey === 'main' && nativeMainChat && (store.nativeChat.cancelling || store.nativeChat.cancelRequested)"
                    @click="submitMessage()"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">stop</span>
                  </button>
                  <button
                    v-else
                    type="button"
                    class="dsb-send"
                    :aria-label="sendButtonLabel"
                    :title="sendButtonLabel"
                    :disabled="!canSendToCurrent || (!draftText.trim() && attachments.length === 0)"
                    @click="submitMessage()"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_upward</span>
                  </button>
                </div>
              </div>

              <!-- Mobile 2-tier composer bottom toolbar (+ on left, icon model picker + send on right) -->
              <div class="dsb-composer-mobile-bar flex md:hidden items-center justify-between gap-2">
                <div class="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    class="dsb-plus-btn dsb-plus-btn--mobile"
                    :aria-label="selectedBotKey === 'main' ? '添加附件或提及 Bot' : '添加附件'"
                    :disabled="!canSendToCurrent"
                    tabindex="-1"
                    @mousedown.prevent
                    @touchstart.prevent="openMobilePlusMenu"
                    @click="openMobilePlusMenu"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">add</span>
                  </button>
                  <StudioSelect
                    v-if="selectedBotKey === 'main' && legacyMainChat && (store.currentUser || store.maisBotModelConfig)"
                    key="mobile-main-model"
                    aria-label="Mais Bot 模型选择"
                    variant="icon"
                    icon="auto_awesome"
                    trigger-class="dsb-model-btn dsb-model-btn--mobile"
                    :title="mainModelButtonTitle"
                    :model-value="mainModelSelector.selected"
                    :options="mainModelSelector.options"
                    :options-disabled="mainModelDisabled"
                    :active-indicator="Boolean(mainModelSelector.selected)"
                    @update:model-value="changeMainModel"
                  >
                    <template #slider="{ openModels, selectedLabel }">
                      <ReasoningEffortSlider
                        :model-value="mainReasoningEffort"
                        :model-label="selectedLabel"
                        interactive-model
                        :disabled="mainModelDisabled"
                        @open-models="openModels"
                        @update:model-value="changeMainReasoningEffort"
                      />
                    </template>
                    <template #menu-actions>
                      <button
                        v-if="!store.maisBotModelLoading && !store.maisBotModelSaving"
                        type="button"
                        aria-label="刷新 Mais Bot 模型"
                        class="mobile-header-disc"
                        @click.stop="store.refreshMaisBotModelConfig()"
                      >
                        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
                      </button>
                    </template>
                    <template #menu-header>
                      <p v-if="mainModelStatus" role="status" class="px-2 pb-1.5 text-xs text-studio-muted">
                        {{ mainModelStatus }}
                      </p>
                    </template>
                  </StudioSelect>
                  <StudioSelect
                    v-else-if="selectedBotKey === 'main' && nativeMainChat && mainDefaultModelEndpoint"
                    key="mobile-native-main-model"
                    aria-label="Mais Bot 模型选择"
                    variant="icon"
                    icon="auto_awesome"
                    trigger-class="dsb-model-btn dsb-model-btn--mobile"
                    :model-value="nativeMainCurrentModelValue"
                    :options="nativeMainModelDisplayOptions"
                    :options-disabled="nativeMainModelOptions.length === 0 || store.nativeChat.modelPending"
                    :slider-available="nativeMainEffortControls.sliderAvailable"
                    :active-indicator="Boolean(nativeMainCurrentModelValue)"
                    @click="ensureNativeMainModels"
                    @update:model-value="changeNativeMainModel"
                  >
                    <template #slider="{ openModels, selectedLabel }">
                      <ReasoningEffortSlider
                        :model-value="nativeMainEffortControls.value"
                        :efforts="nativeMainEffortControls.efforts"
                        :model-label="selectedLabel"
                        interactive-model
                        :disabled="nativeMainModelOptions.length === 0 || store.nativeChat.modelPending"
                        @open-models="openModels"
                        @update:model-value="changeNativeMainReasoningEffort"
                      />
                      <p v-if="nativeMainModelError" class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ nativeMainModelError }}
                      </p>
                    </template>
                    <template #menu-actions>
                      <button
                        v-if="!store.nativeChat.modelPending"
                        type="button"
                        aria-label="刷新 Mais Bot 模型"
                        class="mobile-header-disc"
                        @click.stop="store.nativeChat.loadModels()"
                      >
                        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
                      </button>
                    </template>
                    <template v-if="nativeMainModelError" #menu-header>
                      <p class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ nativeMainModelError }}
                      </p>
                    </template>
                  </StudioSelect>
                  <StudioSelect
                    v-else-if="activeJoinedBot"
                    key="mobile-joined-model"
                    aria-label="Bot 模型选择"
                    variant="icon"
                    icon="auto_awesome"
                    trigger-class="dsb-model-btn dsb-model-btn--mobile"
                    :accent-color="activeJoinedBot.botColor"
                    :model-value="joinedBotCurrentModelValue"
                    :options="joinedBotModelDisplayOptions"
                    :options-disabled="joinedBotModelOptions.length === 0"
                    :slider-available="joinedBotEffortControls.sliderAvailable"
                    :active-indicator="Boolean(joinedBotCurrentModelValue)"
                    @click="ensureJoinedBotModels"
                    @update:model-value="changeJoinedBotModel"
                  >
                    <template #slider="{ openModels, selectedLabel }">
                      <ReasoningEffortSlider
                        :model-value="joinedBotReasoningEffort"
                        :efforts="joinedBotEffortControls.efforts"
                        :model-label="selectedLabel"
                        interactive-model
                        :disabled="joinedBotModelOptions.length === 0"
                        :accent-color="activeJoinedBot.botColor"
                        @open-models="openModels"
                        @update:model-value="changeJoinedBotReasoningEffort"
                      />
                      <p v-if="modelError" class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ modelError }}
                      </p>
                    </template>
                    <template v-if="modelError" #menu-header>
                      <p class="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200">
                        {{ modelError }}
                      </p>
                    </template>
                  </StudioSelect>
                </div>

                <div class="ml-auto flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    class="dsb-voice-btn dsb-voice-btn--mobile"
                    :class="{ 'dsb-voice-btn--recording': voiceState === 'recording' }"
                    :aria-label="voiceButtonLabel"
                    :title="voiceButtonLabel"
                    :disabled="voiceState === 'starting' || voiceState === 'transcribing'"
                    data-voice-input-btn
                    @mousedown.prevent
                    @click="toggleVoiceInput"
                  >
                    <span v-if="voiceState === 'recording'" aria-hidden="true" class="dsb-voice-wave"><i></i><i></i><i></i><i></i></span>
                    <span v-else aria-hidden="true" class="material-symbols-outlined ui-icon-sm" :class="{ 'motion-safe:animate-spin': voiceState === 'starting' || voiceState === 'transcribing' }">{{ voiceButtonIcon }}</span>
                  </button>
                  <button
                    v-if="isCurrentRunning && !draftText.trim() && attachments.length === 0"
                    type="button"
                    class="dsb-stop dsb-send--mobile"
                    aria-label="停止响应"
                    @click="submitMessage()"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">stop</span>
                  </button>
                  <button
                    v-else
                    type="button"
                    class="dsb-send dsb-send--mobile"
                    :aria-label="sendButtonLabel"
                    :disabled="!canSendToCurrent || (!draftText.trim() && attachments.length === 0)"
                    @click="submitMessage()"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_upward</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      </template>
    </div>

    <!-- Mobile Plus Bottom Sheet (Main Bot: two-level @Bot / quick starts / uploads; Sub Bot: image/file upload) -->
    <Teleport to="body">
      <div
        v-if="plusMenuOpen && isMobileViewport"
        class="mobile-sheet-scrim"
        @click.self="closeMobilePlusMenu"
      >
        <div role="dialog" aria-modal="true" :aria-label="selectedBotKey === 'main' ? '快速操作' : '添加附件'" class="mobile-bottom-sheet">
          <div class="mobile-sheet-handle" aria-hidden="true" />
          <div class="flex items-center justify-between px-4 py-2">
            <div class="flex items-center gap-2">
              <button
                v-if="selectedBotKey === 'main' && plusSubMenu"
                type="button"
                aria-label="返回上一级"
                class="mobile-header-disc"
                tabindex="-1"
                @mousedown.prevent
                @click="plusSubMenu = null"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_back</span>
              </button>
              <span class="text-sm font-semibold text-studio-ink">{{ selectedBotKey === 'main' ? (plusSubMenu === 'bots' ? 'Bot 机器人' : plusSubMenu === 'quick' ? '快速指令' : '添加内容') : '添加内容' }}</span>
            </div>
            <button type="button" aria-label="关闭添加菜单" class="mobile-header-disc" tabindex="-1" @mousedown.prevent @click="closeMobilePlusMenu">
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
            </button>
          </div>
          <div v-if="selectedBotKey === 'main'" class="mobile-scroll-hidden max-h-[60dvh] overflow-y-auto px-4 pb-4 pt-1 flex flex-col gap-2">
            <template v-if="plusSubMenu === null">
              <button
                type="button"
                class="flex min-h-[46px] items-center justify-between gap-3 rounded-xl border border-studio-border/60 bg-studio-bg/50 px-3 py-2 text-left text-sm text-studio-ink active:opacity-80"
                @click="plusSubMenu = 'bots'"
              >
                <span class="flex items-center gap-2.5">
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-accent">alternate_email</span>
                  <span class="font-medium">Bot 机器人</span>
                </span>
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-muted">chevron_right</span>
              </button>
              <button
                type="button"
                class="flex min-h-[46px] items-center justify-between gap-3 rounded-xl border border-studio-border/60 bg-studio-bg/50 px-3 py-2 text-left text-sm text-studio-ink active:opacity-80"
                @click="plusSubMenu = 'quick'"
              >
                <span class="flex items-center gap-2.5">
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-accent">bolt</span>
                  <span class="font-medium">快速指令</span>
                </span>
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-muted">chevron_right</span>
              </button>
              <template v-if="nativeMainChat">
                <button
                  type="button"
                  class="flex min-h-[46px] items-center gap-2.5 rounded-xl border border-studio-border/60 bg-studio-bg/50 px-3 py-2 text-left text-sm text-studio-ink active:opacity-80"
                  @mousedown.prevent
                  @click="openGroupCreateFromPlus"
                >
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-accent">forum</span>
                  <span class="font-medium">新建群聊</span>
                </button>
                <button
                  type="button"
                  class="flex min-h-[46px] items-center gap-2.5 rounded-xl border border-studio-border/60 bg-studio-bg/50 px-3 py-2 text-left text-sm text-studio-ink active:opacity-80"
                  @mousedown.prevent
                  @click="closeMobilePlusMenu(); imageInputEl?.click()"
                >
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-accent">image</span>
                  <span class="font-medium">上传图片</span>
                </button>
                <button
                  type="button"
                  class="flex min-h-[46px] items-center gap-2.5 rounded-xl border border-studio-border/60 bg-studio-bg/50 px-3 py-2 text-left text-sm text-studio-ink active:opacity-80"
                  @mousedown.prevent
                  @click="closeMobilePlusMenu(); fileInputEl?.click()"
                >
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-accent">attach_file</span>
                  <span class="font-medium">上传文件</span>
                </button>
              </template>
            </template>
            <template v-else-if="plusSubMenu === 'bots'">
              <div v-if="joinedBots.length === 0" class="px-1 py-2 text-xs text-studio-muted">暂无可提及的 Bot</div>
              <button
                v-for="bot in joinedBots"
                :key="`mob-mention-${bot.key}`"
                type="button"
                class="flex min-h-[46px] items-center justify-between gap-3 rounded-xl border border-studio-border/60 bg-studio-bg/50 px-3 py-2 text-left text-sm text-studio-ink active:opacity-80"
                @click="insertCoordinatorMention(bot)"
              >
                <span class="flex min-w-0 items-center gap-2.5">
                  <BotIcon
                    :size="20"
                    :status="bot.online ? bot.statusCategory : 'idle'"
                    :shape="bot.botShape"
                    :color="effectiveBotColor(bot.botColor, bot.online)"
                  />
                  <span class="truncate font-medium">@{{ bot.displayName }}</span>
                </span>
                <span class="shrink-0 text-xs text-studio-muted">{{ bot.serverName }}</span>
              </button>
            </template>
            <template v-else>
              <button
                v-for="item in mainQuickStarts"
                :key="`mob-qs-${item}`"
                type="button"
                class="flex min-h-[46px] items-center gap-2.5 rounded-xl border border-studio-border/60 bg-studio-bg/50 px-3 py-2 text-left text-sm text-studio-ink active:opacity-80"
                @click="insertQuickStartPrompt(item)"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-accent">bolt</span>
                <span class="min-w-0 flex-1 truncate">{{ item }}</span>
              </button>
            </template>
          </div>
          <div v-else class="grid grid-cols-2 gap-3 px-4 pb-4 pt-1">
            <button
              type="button"
              class="flex min-h-[84px] flex-col items-center justify-center gap-2 rounded-2xl border border-studio-border/80 bg-studio-bg/60 p-3 text-xs font-medium text-studio-ink active:opacity-80"
              @click="plusMenuOpen = false; imageInputEl?.click()"
            >
              <span aria-hidden="true" class="material-symbols-outlined text-2xl text-studio-accent">image</span>
              <span>上传图片</span>
            </button>
            <button
              type="button"
              class="flex min-h-[84px] flex-col items-center justify-center gap-2 rounded-2xl border border-studio-border/80 bg-studio-bg/60 p-3 text-xs font-medium text-studio-ink active:opacity-80"
              @click="plusMenuOpen = false; fileInputEl?.click()"
            >
              <span aria-hidden="true" class="material-symbols-outlined text-2xl text-studio-accent">attach_file</span>
              <span>添加文件</span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Mobile details backdrop scrim -->
    <ImageLightbox
      v-if="previewImage"
      :src="previewImage.src"
      :alt="previewImage.alt"
      @close="previewImage = null"
    />
    <div
      v-if="detailsOpen"
      class="dsb-details-scrim md:hidden"
      aria-hidden="true"
      @click="detailsOpen = false"
    />

    <!-- DS Bot Right Details Drawer (desktop) / Bottom Sheet (mobile) -->
    <aside v-if="detailsOpen" aria-label="Bot 详情" class="bt-panel" :style="mainThemeStyle">
      <div class="mobile-sheet-handle md:hidden" aria-hidden="true" />
      <div class="bt-panel-top">
        <button
          v-if="activeJoinedBot"
          type="button"
          class="bt-round"
          aria-label="在工作台查看原会话"
          title="在工作台查看原会话"
          @click="emit('openRawSession', activeJoinedBot.serverId, activeJoinedBot.sessionId)"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">open_in_new</span>
        </button>
        <button
          type="button"
          class="bt-round"
          aria-label="关闭 Bot 详情"
          @click="detailsOpen = false"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
        </button>
      </div>

      <div class="bt-panel-hero">
        <PersonalAgentAvatar
          v-if="selectedBotKey === 'main'"
          :mood="mainBotMood"
          :size="60"
          :interactive="false"
        />
        <span
          v-else-if="activeJoinedBot"
          class="bt-ava bt-ava-lg"
          :style="nodeAvatarBoxStyle(effectiveBotColor(activeJoinedBot.botColor, activeJoinedBot.online))"
        >
          <BotIcon
            :size="34"
            :status="activeJoinedBot.online ? (activeJoinedSession?.statusCategory ?? activeJoinedBot.statusCategory) : 'idle'"
            :shape="activeJoinedBot.botShape"
            :color="effectiveBotColor(activeJoinedBot.botColor, activeJoinedBot.online)"
          />
        </span>
        <div v-if="renamingBot && activeJoinedBot?.source === 'web'" class="bt-panel-rename-form">
          <div class="bt-panel-rename-row">
            <input
              ref="renameInputEl"
              v-model="renameDraft"
              type="text"
              class="bt-panel-rename-input"
              maxlength="128"
              :disabled="renameBusy"
              :placeholder="activeJoinedBot.originalTitle || '输入 Bot 名称'"
              aria-label="Bot 名称"
              @keydown.enter.prevent="submitRenameBot(false)"
              @keydown.esc.prevent="cancelRenameBot"
            />
          </div>
          <div class="bt-panel-rename-actions">
            <button
              type="button"
              class="bt-panel-rename-btn is-primary"
              :disabled="renameBusy"
              @click="submitRenameBot(false)"
            >{{ renameBusy ? '保存中…' : '保存' }}</button>
            <button
              v-if="activeJoinedBot.alias"
              type="button"
              class="bt-panel-rename-btn"
              :disabled="renameBusy"
              @click="submitRenameBot(true)"
            >恢复原名</button>
            <button
              type="button"
              class="bt-panel-rename-btn"
              :disabled="renameBusy"
              @click="cancelRenameBot"
            >取消</button>
          </div>
          <div class="bt-panel-rename-hint">仅保存在服务端用于 Mais 显示，不修改远端 Agent 原名</div>
          <div v-if="renameError" class="bt-panel-rename-error">{{ renameError }}</div>
        </div>
        <template v-else>
          <div class="bt-panel-name-row">
            <div class="bt-panel-name">{{ currentBotName }}</div>
            <button
              v-if="activeJoinedBot?.source === 'web'"
              type="button"
              class="bt-panel-edit-btn"
              aria-label="重命名 Bot"
              title="重命名 Bot"
              @click="startRenameBot"
            >
              <span aria-hidden="true" class="material-symbols-outlined">edit</span>
            </button>
          </div>
          <div v-if="activeJoinedBot?.alias && activeJoinedBot.originalTitle && activeJoinedBot.originalTitle !== activeJoinedBot.displayName" class="bt-panel-sub">
            原名：{{ activeJoinedBot.originalTitle }}
          </div>
        </template>
        <div class="bt-panel-sub">
          {{ selectedBotKey === 'main' ? '总管' : (activeJoinedBot?.serverName ?? '') }}
        </div>
        <div class="bt-ptabs">
          <span class="bt-ptab is-active">详情</span>
        </div>
      </div>

      <div class="bt-panel-body">
        <template v-if="selectedBotKey === 'main'">
          <MaisBotDefaultModelCard v-if="mainDefaultModelEndpoint" :endpoint="mainDefaultModelEndpoint" :external-config="store.nativeChat.modelDetails" @updated="store.nativeChat.setModelDetails($event)" />
          <div v-else-if="legacyMainChat && (store.currentUser || store.maisBotModelConfig)" class="bt-panel-sec">
            <div class="bt-panel-label flex items-center justify-between">
              模型
              <button type="button" class="mobile-tap" aria-label="刷新 Mais Bot 模型"
                :disabled="store.maisBotModelLoading || store.maisBotModelSaving" @click="store.refreshMaisBotModelConfig()">
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
              </button>
            </div>
            <div class="bt-panel-card">
              <StudioSelect
                aria-label="Mais Bot 详情模型选择"
                :model-value="mainModelSelector.selected"
                :options="mainModelSelector.options"
                :disabled="store.maisBotModelSaving || store.maisBotModelLoading || isCurrentRunning || mainModelSelector.disabled"
                @update:model-value="changeMainModel"
              />
              <div class="mt-3 border-t border-studio-border/60 pt-2.5">
                <ReasoningEffortSlider
                  :model-value="mainReasoningEffort"
                  :disabled="mainModelDisabled"
                  compact
                  @update:model-value="changeMainReasoningEffort"
                />
              </div>
              <div v-if="maisBotSelectedModelProvider" class="bt-panel-card-sub">
                {{ maisBotSelectedModelProvider }}
              </div>
              <p v-if="mainModelSelector.pending" class="bt-panel-card-sub" role="status">原会话将在下次对话时恢复</p>
              <p v-if="modelError || store.maisBotModelError" class="dsb-composer-error" style="margin: 6px 0 0;">{{ modelError || store.maisBotModelError }}</p>
            </div>
          </div>

          <div class="bt-panel-sec">
            <div class="bt-panel-label">团队概览</div>
            <div class="bt-panel-card bt-kv-list">
              <div class="bt-kv-row">
                <span class="bt-kv-k">已加入 Bot</span>
                <span class="bt-kv-v">{{ allJoinedBotsCount }}</span>
              </div>
              <div class="bt-kv-row">
                <span class="bt-kv-k">在线节点</span>
                <span class="bt-kv-v">{{ store.onlineNodesCount }} / {{ store.nodes.length }}</span>
              </div>
              <div class="bt-kv-row">
                <span class="bt-kv-k">任务板</span>
                <span class="bt-kv-v">{{ store.coordinatorTasks.length }}</span>
              </div>
            </div>
          </div>
        </template>

        <template v-else-if="activeJoinedBot">
          <div v-if="joinedBotModelOptions.length > 0" class="bt-panel-sec">
            <div class="bt-panel-label">模型</div>
            <div class="bt-panel-card">
              <StudioSelect
                aria-label="Bot 详情模型选择"
                :accent-color="activeJoinedBot.botColor"
                :model-value="joinedBotCurrentModelValue"
                :options="joinedBotModelOptions"
                @update:model-value="changeJoinedBotModel"
              />
              <div v-if="joinedBotEffortControls.sliderAvailable !== false" class="mt-3 border-t border-studio-border/60 pt-2.5">
                <ReasoningEffortSlider
                  :model-value="joinedBotReasoningEffort"
                  :efforts="joinedBotEffortControls.efforts"
                  :accent-color="activeJoinedBot.botColor"
                  :disabled="joinedBotModelOptions.length === 0"
                  compact
                  @update:model-value="changeJoinedBotReasoningEffort"
                />
              </div>
              <p v-if="modelError" class="dsb-composer-error" style="margin: 6px 0 0;">{{ modelError }}</p>
            </div>
          </div>

          <div class="bt-panel-sec">
            <div class="bt-panel-label">状态与权限</div>
            <div class="bt-panel-card bt-kv-list">
              <div class="bt-kv-row">
                <span class="bt-kv-k">连接</span>
                <span class="bt-kv-v">{{ activeJoinedBot.online ? '在线' : '离线' }}</span>
              </div>
              <div class="bt-kv-row">
                <span class="bt-kv-k">状态</span>
                <span class="bt-kv-v">{{ statusText(activeJoinedSession?.statusCategory ?? activeJoinedBot.statusCategory) }}</span>
              </div>
              <div class="bt-kv-row">
                <span class="bt-kv-k">对话权限</span>
                <span class="bt-kv-v">{{ activeJoinedBot.canSend ? '可发送' : '仅只读' }}</span>
              </div>
              <div class="bt-kv-row">
                <span class="bt-kv-k">来源</span>
                <span class="bt-kv-v">{{ activeJoinedBot.source === 'config' ? '配置管理' : '卡片菜单加入' }}</span>
              </div>
            </div>
          </div>

          <div v-if="activeJoinedBot.source === 'web'" class="bt-panel-actions">
            <button
              type="button"
              class="bt-soft bt-soft-full bt-soft-danger"
              :disabled="removeBusy"
              @click="removeJoinedBot(activeJoinedBot)"
            >
              从 Mais Bot 移除
            </button>
          </div>
        </template>
      </div>
    </aside>

    <!-- Floating Sidebar Row Menu (rendered directly under .dsb-replica to escape .bt-row-menu transform stacking & .bt-list overflow clipping) -->
    <div
      v-if="activeSideMenuBot && sideMenuPos"
      data-side-row-menu
      role="menu"
      class="studio-dropdown-panel bt-row-dropdown bt-row-dropdown--fixed"
      :style="sideMenuPos"
      @keydown.esc.stop="closeSideMenu"
    >
      <button
        type="button"
        role="menuitem"
        class="bt-row-dropdown-item"
        @click="copySideBotName(activeSideMenuBot)"
      >
        <span aria-hidden="true" class="material-symbols-outlined">content_copy</span>
        <span>复制 Bot 名称</span>
      </button>
      <span v-if="sideCopyFailed" role="status" class="bt-panel-rename-error">未能复制，请检查剪贴板权限。</span>
      <button
        type="button"
        role="menuitem"
        class="bt-row-dropdown-item"
        v-if="activeSideMenuBot.source === 'web'"
        :disabled="sideRenameBusy"
        @click="startSideRename(activeSideMenuBot)"
      >
        <span aria-hidden="true" class="material-symbols-outlined">edit</span>
        <span>重命名 Bot</span>
      </button>
      <button
        type="button"
        role="menuitem"
        class="bt-row-dropdown-item is-danger"
        v-if="activeSideMenuBot.source === 'web'"
        :disabled="removeBusy"
        @click="removeFromSideMenu(activeSideMenuBot)"
      >
        <span aria-hidden="true" class="material-symbols-outlined">logout</span>
        <span>{{ removeBusy ? '处理中…' : '从 Mais Bot 移除' }}</span>
      </button>
    </div>

    <div
      v-if="activeSideMenuGroup && groupMenuPos"
      data-group-row-menu
      role="menu"
      class="studio-dropdown-panel bt-row-dropdown bt-row-dropdown--fixed"
      :style="groupMenuPos"
      @keydown.esc.stop="closeGroupMenu"
    >
      <button type="button" role="menuitem" class="bt-row-dropdown-item" @click="toggleGroupPinFromMenu">
        <span aria-hidden="true" class="material-symbols-outlined">push_pin</span>
        <span>{{ activeSideMenuGroup.pinned ? '取消置顶' : '置顶群聊' }}</span>
      </button>
      <button type="button" role="menuitem" class="bt-row-dropdown-item" @click="startGroupRename(activeSideMenuGroup.groupId, activeSideMenuGroup.name)">
        <span aria-hidden="true" class="material-symbols-outlined">edit</span>
        <span>修改群名</span>
      </button>
    </div>

    <GroupCreateModal
      :open="groupCreateOpen"
      @close="groupCreateOpen = false"
      @created="onGroupCreated"
    />
  </section>
</template>

<style scoped>
/* Authentic DS-Bot DeepSeek palette & chrome (--bt-* tokens, adapting to Mais light/dark mode) */
.dsb-replica {
  --bt-main: #141414;
  --bt-sidebar: #1b1b1b;
  --bt-bubble: #262626;
  --bt-card: #1f1f1f;
  --bt-ink: rgb(249, 250, 251);
  --bt-ink-2: rgb(207, 211, 214);
  --bt-ink-3: rgb(151, 157, 166);
  --bt-user: rgb(44, 44, 46);
  --bt-user-border: rgba(255, 255, 255, 0.14);
  --bt-user-ink: rgb(249, 250, 251);
  --bt-code-bg: rgb(27, 27, 28);
  --bt-code-banner: rgb(44, 44, 46);
  --bt-inline-code-bg: rgb(44, 44, 46);
  --bt-quote-border: rgb(129, 133, 140);
  --bt-link: rgb(103, 158, 254);
  --bt-accent: var(--color-studio-accent, #6567ce);
  --bt-accent-ink: #ffffff;
  --bt-line: rgba(255, 255, 255, 0.08);
  --bt-line-2: rgba(255, 255, 255, 0.12);
  --bt-line-3: rgba(255, 255, 255, 0.16);
  --bt-hover: rgba(255, 255, 255, 0.08);
  --bt-active: rgba(255, 255, 255, 0.12);
  --bt-tag-bg: rgba(255, 255, 255, 0.07);
  --bt-tag-ink: rgb(207, 211, 214);
  --bt-glass-bg: rgba(31, 31, 31, 0.84);
  --bt-glass-rim: rgba(255, 255, 255, 0.14);
  --bt-glass-shadow: 0 2px 10px rgba(0, 0, 0, 0.28);
  --bt-green: #22c55e;
  --bt-warn: #f59e0b;
  --bt-danger: #f87171;
  --bt-danger-soft: rgba(248, 113, 113, 0.14);

  position: relative;
  display: flex;
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
  background: transparent;
  color: var(--bt-ink);
}

:global(:root[data-theme="light"]) .dsb-replica {
  --bt-main: #fcfcfc;
  --bt-sidebar: #f7f7f7;
  --bt-bubble: #eeeeee;
  --bt-card: #ffffff;
  --bt-ink: rgb(15, 17, 21);
  --bt-ink-2: rgb(97, 102, 107);
  --bt-ink-3: rgb(129, 133, 140);
  --bt-user: rgb(237, 243, 254);
  --bt-user-border: rgba(65, 118, 230, 0.14);
  --bt-user-ink: rgb(15, 17, 21);
  --bt-code-bg: rgb(249, 250, 251);
  --bt-code-banner: rgb(245, 246, 247);
  --bt-inline-code-bg: rgb(235, 238, 242);
  --bt-quote-border: rgb(173, 178, 184);
  --bt-link: rgb(65, 118, 230);
  --bt-accent: var(--color-studio-accent, #6567ce);
  --bt-accent-ink: #ffffff;
  --bt-line: rgba(20, 20, 20, 0.08);
  --bt-line-2: rgba(20, 20, 20, 0.10);
  --bt-line-3: rgba(20, 20, 20, 0.14);
  --bt-hover: rgba(20, 20, 20, 0.05);
  --bt-active: rgba(20, 20, 20, 0.08);
  --bt-tag-bg: rgba(20, 20, 20, 0.06);
  --bt-tag-ink: rgb(97, 102, 107);
  --bt-glass-bg: rgba(255, 255, 255, 0.86);
  --bt-glass-rim: rgba(20, 20, 20, 0.10);
  --bt-glass-shadow: 0 2px 10px -1px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.04);
  --bt-green: #16a34a;
  --bt-warn: #d97706;
  --bt-danger: #dc2626;
  --bt-danger-soft: rgba(220, 38, 38, 0.10);
}

.dsb-scrim {
  position: fixed;
  inset: 0;
  z-index: 24;
  background: rgba(0, 0, 0, 0.46);
}

/* Left Sidebar */
.dsb-side {
  position: fixed;
  inset: 0 auto 0 0;
  z-index: 25;
  width: 280px;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  padding: 0 12px 10px;
  background: var(--bt-sidebar);
  border-right: 1px solid var(--bt-line);
  box-sizing: border-box;
  transform: translateX(-100%);
  transition: transform 0.2s cubic-bezier(0.2, 0, 0, 1);
}

.dsb-side.is-open {
  transform: translateX(0);
}

@media (min-width: 768px) {
  .dsb-side {
    position: relative;
    transform: none;
    flex: none;
    width: clamp(220px, var(--dsb-side-width, 280px), 50%);
    min-width: 220px;
    max-width: 50%;
    background: color-mix(in srgb, var(--bt-sidebar) 84%, transparent);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
  }

  .dsb-side.is-desktop-hidden {
    display: none;
  }
}

.bt-side-top {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  height: 46px;
  flex: none;
  padding: 0 0 0 4px;
}

.bt-round {
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: 0;
  background: transparent;
  color: var(--bt-ink-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background-color 0.12s ease, color 0.12s ease;
}

.bt-round:hover:not(:disabled) {
  background: var(--bt-hover);
  color: var(--bt-ink);
}

.bt-round:disabled {
  opacity: 0.4;
  cursor: default;
}

.dsb-side-search {
  padding: 0 0 8px;
}

.dsb-search-input {
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: 9px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
  color: var(--bt-ink);
  font: inherit;
  font-size: 12.5px;
  outline: none;
  box-sizing: border-box;
}

.dsb-search-input:focus {
  border-color: var(--bt-accent);
}

.bt-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  overflow-y: auto;
  overflow-x: hidden;
  min-height: 0;
  flex: 1 1 auto;
}

/* Main Bot Spotlight Tile */
.bt-tile-wrap {
  display: flex;
  justify-content: center;
  padding: 10px 0 14px;
}

.bt-tile {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  width: 112px;
  padding: 10px 8px 7px;
  border-radius: 16px;
  border: 0;
  background: transparent;
  color: var(--bt-ink);
  cursor: pointer;
  font: inherit;
  transition: background-color 0.12s ease;
}

.bt-tile:hover {
  background: var(--bt-hover);
}

.bt-tile[aria-current="page"] {
  background: var(--bt-active);
}

.bt-tile-ava {
  position: relative;
  display: inline-flex;
}

.bt-tile-title {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  max-width: 100%;
}

.bt-tile-star {
  flex: none;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: #f59e0b;
  color: #ffffff;
  font-size: 9px;
  line-height: 15px;
  text-align: center;
}

.bt-tile-name {
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  max-width: 90px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bt-chip {
  font-size: 11px;
  line-height: 16px;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bt-tag-bg);
  border: 0.5px solid var(--bt-line);
  color: var(--bt-ink-2);
}

/* Desktop sidebar top ··· menu: floats top-right so the Mais Bot tile sits level with it */
@media (min-width: 768px) {
  .bt-side-top {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 5;
    height: 36px;
    padding: 0;
  }

  .dsb-side-search {
    padding-top: 8px;
    padding-right: 44px;
  }
}

.bt-side-top-menu {
  position: relative;
  margin-left: auto;
}

.bt-side-top-menu > .bt-round {
  width: 36px;
  height: 36px;
}

.bt-side-top-menu > .bt-round .material-symbols-outlined {
  font-size: 22px;
}

/* Roster Rows */
.bt-row-wrap {
  position: relative;
}

.bt-row-wrap.is-menu-open {
  z-index: 10;
}

.bt-row-wrap .bt-row {
  padding-right: 36px;
}

.bt-row-menu {
  position: absolute;
  top: 50%;
  right: 6px;
  transform: translateY(-50%);
}

.bt-row-more {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--bt-ink-2);
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s ease, background-color 0.12s ease;
}

.bt-row-more .material-symbols-outlined {
  font-size: 18px;
}

.bt-row-wrap:hover .bt-row-more,
.bt-row-wrap.is-menu-open .bt-row-more,
.bt-row-more:focus-visible {
  opacity: 1;
}

.bt-row-more:hover {
  background: var(--bt-hover);
  color: var(--bt-ink);
}

@media (hover: none) {
  .bt-row-more { opacity: 1; }
}

.bt-row-dropdown {
  position: absolute;
  right: 0;
  top: 100%;
  z-index: 30;
  margin-top: 4px;
  min-width: 168px;
  padding: 4px;
}

.bt-row-dropdown--fixed {
  position: fixed;
  top: auto;
  right: auto;
  margin-top: 0;
  z-index: 60;
}

.bt-row-dropdown-item {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
  border: 0;
  border-radius: 8px;
  padding: 8px 12px;
  background: transparent;
  color: var(--bt-ink);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.bt-row-dropdown-item .material-symbols-outlined {
  font-size: 16px;
  color: var(--bt-accent);
}

.bt-row-dropdown-item.is-danger .material-symbols-outlined {
  color: var(--bt-danger);
}

.bt-row-dropdown-item:hover:not(:disabled) {
  background: var(--bt-hover);
}

.bt-row-dropdown-item:disabled {
  opacity: 0.5;
  cursor: default;
}

.bt-side-rename {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: 12px;
  background: var(--bt-active);
}

.bt-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 8px;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: var(--bt-ink);
  text-align: left;
  cursor: pointer;
  width: 100%;
  box-sizing: border-box;
  font: inherit;
  transition: background-color 0.12s ease;
}

.bt-row:hover {
  background: var(--bt-hover);
}

.bt-row[aria-current="page"] {
  background: var(--bt-active);
}

.bt-ava {
  position: relative;
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: 12px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
  color: var(--bt-accent);
  display: inline-grid;
  place-items: center;
}

.bt-ava-lg {
  width: 60px;
  height: 60px;
  border-radius: 18px;
}

.bt-ava-dot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid var(--bt-sidebar);
  background: var(--bt-accent);
}

.bt-ava-dot.is-pending {
  background: var(--bt-warn);
}

.bt-ava-dot.is-error,
.bt-ava-dot.is-offline {
  background: var(--bt-danger);
}

.bt-row-body {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1 1 auto;
}

.bt-row-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 400;
}

.bt-row[aria-current="page"] .bt-row-name {
  font-weight: 500;
}

.bt-row-title {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bt-tag {
  flex: none;
  font-size: 11px;
  line-height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--bt-tag-bg);
  color: var(--bt-tag-ink);
}

.dsb-side-empty {
  padding: 16px 8px;
  text-align: center;
  font-size: 12.5px;
  color: var(--bt-ink-3);
}

.dsb-side-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.dsb-side-loading-panel {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 0;
}

.dsb-side-loading-head {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 6px 8px 10px;
  font-size: 12px;
  color: var(--bt-ink-3);
}

.dsb-side-spinner {
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--bt-accent) 26%, transparent);
  border-top-color: var(--bt-accent);
  animation: bt-spin 0.8s linear infinite;
}

.bt-row-skeleton {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 8px;
  border-radius: 12px;
}

.bt-ava-skeleton {
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: 12px;
  border: 1px solid var(--bt-line);
  background: linear-gradient(
    90deg,
    var(--bt-hover) 25%,
    color-mix(in srgb, var(--bt-ink) 9%, var(--bt-hover)) 50%,
    var(--bt-hover) 75%
  );
  background-size: 200% 100%;
  animation: bt-skeleton-shimmer 1.4s ease-in-out infinite;
}

.bt-title-skeleton {
  height: 13px;
  border-radius: 6px;
  background: linear-gradient(
    90deg,
    var(--bt-hover) 25%,
    color-mix(in srgb, var(--bt-ink) 9%, var(--bt-hover)) 50%,
    var(--bt-hover) 75%
  );
  background-size: 200% 100%;
  animation: bt-skeleton-shimmer 1.4s ease-in-out infinite;
}

@keyframes bt-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes bt-skeleton-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsb-side-spinner,
  .bt-ava-skeleton,
  .bt-title-skeleton {
    animation: none;
  }
}

.dsb-side-empty-box {
  margin: 6px 2px;
  padding: 14px 12px;
  border-radius: 12px;
  border: 1px dashed var(--bt-line-2);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
}

.dsb-side-empty-box p {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--bt-ink-2);
  white-space: pre-line;
}

.dsb-side-foot {
  padding-top: 8px;
  flex: none;
}

.dsb-foot-pill {
  width: 100%;
  height: 36px;
  padding: 0 12px;
  border-radius: 999px;
  border: 0.5px solid var(--bt-line-2);
  background: var(--bt-card);
  color: var(--bt-ink);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  cursor: pointer;
  transition: background-color 0.12s ease;
}

.dsb-foot-pill:hover {
  background: var(--bt-hover);
}

.dsb-foot-count {
  padding: 0 6px;
  height: 18px;
  line-height: 18px;
  border-radius: 999px;
  background: var(--bt-accent);
  color: var(--bt-accent-ink);
  font-size: 11px;
  font-weight: 600;
}

/* Main Conversation Area */
.dsb-main {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
}

.dsb-top-back {
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: 999px;
  border: 1px solid var(--color-studio-border, #282831);
  background: color-mix(in srgb, var(--color-studio-panel, #191A1F) 88%, transparent);
  color: var(--color-studio-ink, #EFF1F2);
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}

.dsb-top-back:hover {
  background: var(--color-studio-panel, #191A1F);
  border-color: color-mix(in srgb, var(--color-studio-accent, #6567CE) 50%, transparent);
}

.dsb-top-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 320px;
  height: 36px;
  padding: 4px 12px 4px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-studio-panel, #191A1F) 82%, transparent);
  border: 1px solid var(--color-studio-border, #282831);
  color: var(--color-studio-ink, #EFF1F2);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  cursor: pointer;
  box-sizing: border-box;
  transition: background-color 0.12s ease, border-color 0.14s ease, transform 0.14s ease;
}

.dsb-top-pill:hover,
.dsb-top-pill[aria-expanded="true"] {
  background: var(--color-studio-panel, #191A1F);
  border-color: color-mix(in srgb, var(--color-studio-accent, #6567CE) 55%, transparent);
}

.dsb-top-pill:active {
  transform: scale(0.97);
}

.dsb-top-pill-ava {
  flex: none;
  display: inline-flex;
}

.dsb-top-pill-bot {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid var(--color-studio-border, #282831);
  background: var(--color-studio-accent-soft, rgba(101, 103, 206, 0.16));
  color: var(--color-studio-accent, #6567CE);
  display: inline-grid;
  place-items: center;
}

.dsb-top-pill-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
}

.dsb-top-pill-go {
  flex: none;
  display: inline-flex;
  align-items: center;
  width: 0;
  margin-left: -8px;
  overflow: hidden;
  opacity: 0;
  color: var(--color-studio-muted, #9A9B9C);
  transition: width 0.18s ease, margin-left 0.18s ease, opacity 0.16s ease;
}

.dsb-top-pill-go svg {
  transition: transform 0.18s ease;
}

.dsb-top-pill:hover .dsb-top-pill-go,
.dsb-top-pill:focus-visible .dsb-top-pill-go,
.dsb-top-pill[aria-expanded="true"] .dsb-top-pill-go {
  width: 16px;
  margin-left: 0;
  opacity: 1;
}

.dsb-top-pill[aria-expanded="true"] .dsb-top-pill-go svg {
  transform: rotate(180deg);
}

.dsb-chat {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.dsb-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  padding: 20px 16px 20px;
}

.dsb-column {
  max-width: min(748px, 100%);
  min-width: 0;
  margin: 0 auto;
}

.dsb-flow {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.dsb-thinking-row {
  display: flex;
  align-items: center;
  padding: 4px 0;
}

.bt-time-sep {
  text-align: center;
  margin: 10px 0 6px;
  font-size: 12px;
  line-height: 16px;
  color: var(--bt-ink-3);
}

/* Welcome Block */
.dsb-welcome {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
  margin-top: 12px;
}

.dsb-welcome-bot {
  width: 52px;
  height: 52px;
  border-radius: 16px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
  color: var(--bt-accent);
  display: inline-grid;
  place-items: center;
}

.dsb-welcome-bubble {
  max-width: 560px;
}

.dsb-quick-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

/* DSH Native User Bubble */
.bt-urow {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  margin-top: 8px;
}

.bt-urow-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.bt-uedit {
  width: min(525px, 100%);
  box-sizing: border-box;
  border-radius: 16px;
  background: var(--bt-card);
  border: 1px solid var(--bt-accent);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bt-uedit-input {
  width: 100%;
  resize: vertical;
  min-height: 54px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--bt-ink);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
}

.bt-uedit-foot {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

.bt-uedit-cancel,
.bt-uedit-send {
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.bt-uedit-cancel {
  background: var(--bt-hover);
  color: var(--bt-ink-2);
}

.bt-uedit-send {
  background: var(--color-studio-ink, #EFF1F2);
  color: var(--color-studio-bg, #0F0F0F);
}

.bt-uedit-send:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.bt-ubwrap {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  max-width: min(525px, 82%);
  min-width: 0;
}

.bt-ubwrap > .bt-ubody {
  min-width: 0;
}

.bt-steer-badge {
  font-size: 16px;
  vertical-align: -3px;
  margin-right: 4px;
  opacity: 0.85;
}

.bt-steer-error {
  flex-shrink: 0;
  font-size: 20px;
  color: #f43f5e;
}

.bt-steer-loading {
  flex-shrink: 0;
  font-size: 20px;
}

.bt-ubody {
  max-width: 100%;
  width: fit-content;
  box-sizing: border-box;
  background: var(--bt-user);
  color: var(--bt-user-ink);
  border: 0.5px solid var(--bt-user-border);
  border-radius: 20px;
  padding: 10px 16px;
  font-size: 14px;
  line-height: 22px;
  white-space: pre-wrap;
  word-break: normal;
  overflow-wrap: break-word;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dsb-mention-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.dsb-mention-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--bt-hover);
  border: 0.5px solid var(--bt-line);
  font-size: 12px;
  font-weight: 500;
}

.dsb-uatt-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsb-uimg {
  max-width: 220px;
  max-height: 200px;
  border-radius: 10px;
  object-fit: cover;
}

.dsb-ufile-pill {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--bt-hover);
  border: 0.5px solid var(--bt-line);
  font-size: 12px;
}

/* DSH Native Unboxed Assistant Flow */
.dsb-flow > .bt-urow + .bt-astack {
  margin-top: 14px;
}

.dsb-flow > .bt-astack + .bt-urow {
  margin-top: 22px;
}

.bt-astack {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
  margin-top: 4px;
}

.bt-claim {
  font-size: 12px;
  line-height: 18px;
  color: var(--bt-ink-3);
}

.bt-claim:has(+ .bt-msg) {
  width: 100%;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--bt-line);
}

.bt-msg {
  width: 100%;
}

.bt-msg-line {
  display: flex;
  align-items: flex-start;
}

.bt-bubble {
  max-width: min(82%, calc(100% - 48px));
  background: var(--bt-bubble);
  color: var(--bt-ink);
  border: 0.5px solid var(--bt-line);
  border-radius: 16px;
  padding: 10px 16px;
  font-size: 14px;
  line-height: 24px;
  box-sizing: border-box;
  overflow-wrap: anywhere;
}

.bt-astack .bt-bubble {
  width: 100%;
  max-width: 100%;
  background: transparent;
  border: 0;
  border-radius: 0;
  padding: 0;
}

.bt-msg-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-top: 10px;
}

.bt-msg-time {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--bt-ink-3);
  margin-right: 4px;
  user-select: none;
}

.bt-msg-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--bt-ink-3);
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}

.bt-msg-action .material-symbols-outlined {
  font-size: 16px;
}

.bt-msg-action:hover:not(:disabled) {
  background: var(--bt-hover);
  color: var(--bt-ink-2);
}

.bt-msg-action:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

/* Quiet DSH Thought & Tools Fold */
.dsb-thought-block {
  width: 100%;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dsb-thought-block:has(+ .bt-msg) {
  padding-bottom: 10px;
  border-bottom: 1px solid var(--bt-line);
}

.dsb-thought-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  margin-left: -6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--bt-ink-3);
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
  cursor: pointer;
  align-self: flex-start;
  transition: color 0.12s ease, background-color 0.12s ease;
}

.dsb-thought-toggle:hover {
  color: var(--bt-ink-2);
  background: var(--bt-hover);
}

.dsb-thought-toggle--static {
  cursor: default;
}

.dsb-thought-toggle--static:hover {
  color: var(--bt-ink-3);
  background: transparent;
}

.dsb-thought-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dsb-thought-label.is-shimmer {
  color: transparent;
  background: linear-gradient(
    100deg,
    var(--bt-ink-3) 0%,
    var(--bt-ink-3) 34%,
    var(--bt-ink) 50%,
    var(--bt-ink-3) 66%,
    var(--bt-ink-3) 100%
  );
  background-size: 240% 100%;
  background-position: 100% 0;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: dsb-text-shimmer 1.8s linear infinite;
}

@keyframes dsb-text-shimmer {
  from {
    background-position: 100% 0;
  }
  to {
    background-position: -100% 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsb-thought-label.is-shimmer {
    animation: none;
    background: none;
    color: inherit;
    -webkit-text-fill-color: currentColor;
  }
}

.dsb-thought-meta {
  font-size: 11.5px;
}

.dsb-thought-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-left: 10px;
  border-left: 1.5px solid var(--bt-line-2);
}

.dsb-thought-text {
  font-size: 12.5px;
  line-height: 19px;
  color: var(--bt-ink-2);
  white-space: pre-wrap;
}

.dsb-tool-stack {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsb-tool {
  border-radius: 10px;
  background: var(--bt-card);
  box-shadow: inset 0 0 0 1px var(--bt-line);
  overflow: hidden;
}

.dsb-tool-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 5px 10px;
  border: 0;
  background: none;
  color: var(--bt-ink);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
}

.dsb-tool-head:hover {
  background: var(--bt-hover);
}

.dsb-tool-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--bt-green);
  flex: none;
}

.dsb-tool[data-phase="start"] .dsb-tool-dot {
  background: var(--bt-accent);
  animation: dsb-pulse 1.3s ease-in-out infinite;
}

.dsb-tool[data-error] .dsb-tool-dot {
  background: var(--bt-danger);
}

@keyframes dsb-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

.dsb-tool-name {
  font-weight: 500;
}

.dsb-tool-state {
  margin-left: auto;
  font-size: 11px;
  color: var(--bt-ink-3);
}

.dsb-tool-chev {
  color: var(--bt-ink-3);
  transition: transform 0.14s ease;
}

.dsb-tool[data-open] .dsb-tool-chev {
  transform: rotate(90deg);
}

.dsb-tool-body {
  padding: 6px 10px 8px;
  border-top: 1px solid var(--bt-line);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dsb-tool-pre {
  margin: 0;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(128, 128, 128, 0.09);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 17px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 220px;
  overflow: auto;
}

.dsb-compaction {
  margin: 6px 0;
}

.dsb-compaction-bar {
  display: flex;
  align-items: center;
  gap: 10px;
}

.dsb-compaction-bar::before,
.dsb-compaction-bar::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--bt-line);
}

.dsb-compaction-pill {
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--bt-hover);
  color: var(--bt-ink-2);
  font-size: 12px;
}

.dsb-status-center {
  display: flex;
  justify-content: center;
  padding: 40px 0;
}

.dsb-slot-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 12px;
  background: var(--bt-card);
  box-shadow: inset 0 0 0 1px var(--bt-line);
  font-size: 13px;
}

.dsb-card-error-text {
  color: var(--bt-ink-2);
}

/* Composer Capsule */
.dsb-composer-root {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 16px 14px;
}

.dsb-composer-wrap {
  width: 100%;
  max-width: min(748px, 100%);
  --qdock-border-width: 1px;
  --qdock-border-color: var(--bt-line-2);
}

.dsb-composer-wrap:has(.dsb-composer-shell:focus-within) {
  --qdock-border-color: var(--bt-accent);
}

.dsb-composer-error {
  margin: 0 0 6px 6px;
  font-size: 12px;
  color: var(--bt-danger);
}

.dsb-composer-shell {
  position: relative;
  border-radius: 24px;
  background: var(--bt-card);
  border: 1px solid var(--bt-line-2);
  box-shadow: 0 2px 10px -2px rgba(0, 0, 0, 0.08);
  padding: 8px;
  transition: border-color 0.14s ease, border-radius 0.12s ease;
}

.dsb-composer-shell:focus-within {
  border-color: var(--bt-accent);
}

.dsb-composer-shell[data-multiline="true"] {
  border-radius: 18px;
}

.dsb-composer-shell[data-docked="true"] {
  border-radius: 16px 16px 22px 22px;
}

.dsb-attach-rail {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 2px 4px 8px;
}

.dsb-attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px 4px 8px;
  border-radius: 10px;
  border: 1px solid var(--bt-line);
  background: var(--bt-hover);
}

.dsb-attach-icon {
  display: inline-flex;
  color: var(--bt-ink-2);
}

.dsb-attach-name {
  font-size: 12px;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsb-attach-x {
  border: 0;
  background: none;
  color: var(--bt-ink-2);
  cursor: pointer;
  padding: 2px;
  display: inline-flex;
}

.dsb-composer-row {
  display: flex;
  align-items: flex-end;
  gap: 6px;
}

.dsb-composer-tools {
  display: flex;
  flex: none;
  align-self: flex-end;
}

.dsb-plus-btn {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: 0;
  background: var(--bt-hover);
  color: var(--bt-ink-2);
  display: inline-grid;
  place-items: center;
  cursor: pointer;
}

.dsb-plus-btn:hover:not(:disabled) {
  background: var(--bt-active);
  color: var(--bt-ink);
}

.dsb-plus-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.dsb-voice-btn {
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 50%;
  background: var(--bt-hover);
  color: var(--bt-ink-2);
  display: inline-grid;
  place-items: center;
  cursor: pointer;
}

.dsb-voice-btn:hover:not(:disabled) {
  background: var(--bt-active);
  color: var(--bt-ink);
}

.dsb-voice-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.dsb-voice-btn--recording {
  background: rgba(244, 63, 94, 0.16);
  color: #f43f5e;
  animation: voice-pulse 1.4s ease-in-out infinite;
}

@keyframes voice-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(244, 63, 94, 0.35); }
  50% { box-shadow: 0 0 0 5px rgba(244, 63, 94, 0); }
}

.dsb-voice-wave {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2.5px;
  width: 20px;
  height: 18px;
}

.dsb-voice-wave > i {
  display: block;
  width: 2.5px;
  height: 14px;
  border-radius: 999px;
  background: currentColor;
  transform-origin: center;
  animation: dsb-voice-wave 0.9s ease-in-out infinite;
}

.dsb-voice-wave > i:nth-child(1) { animation-delay: -0.45s; }
.dsb-voice-wave > i:nth-child(2) { animation-delay: -0.15s; }
.dsb-voice-wave > i:nth-child(3) { animation-delay: -0.6s; }
.dsb-voice-wave > i:nth-child(4) { animation-delay: -0.3s; }

@keyframes dsb-voice-wave {
  0%, 100% { transform: scaleY(0.3); }
  50% { transform: scaleY(1); }
}

@media (prefers-reduced-motion: reduce) {
  .dsb-voice-wave > i,
  .dsb-voice-btn--recording {
    animation: none;
  }
}

.dsb-cmenu {
  position: absolute;
  left: 0;
  bottom: calc(100% + 8px);
  z-index: 30;
  min-width: 150px;
  padding: 6px;
  border-radius: 12px;
  background: var(--bt-card);
  box-shadow: inset 0 0 0 1px var(--bt-line-2), 0 12px 30px rgba(0, 0, 0, 0.25);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dsb-cmenu-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--bt-ink);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  text-align: left;
}

.dsb-cmenu-row:hover {
  background: var(--bt-hover);
}

.dsb-cmenu-lead {
  color: var(--bt-ink-2);
}

.dsb-cmenu-parent {
  width: 100%;
}

.dsb-cmenu-active {
  background: var(--bt-hover);
}

.dsb-cmenu-caret {
  color: var(--bt-ink-2);
  font-size: 16px;
}

.dsb-cmenu-sep {
  height: 1px;
  margin: 3px 4px;
  background: var(--bt-line-2);
}

.dsb-cmenu-flyout {
  left: calc(100% + 6px);
  bottom: -6px;
  min-width: 210px;
  max-width: 320px;
  max-height: 320px;
  overflow-y: auto;
}

.dsb-composer-input {
  display: flex;
  align-items: center;
  flex: 1 1 0;
  min-width: 0;
  min-height: 30px;
  padding: 0 8px;
}

.dsb-composer-input:first-child {
  padding-left: 10px;
}

.dsb-composer-input textarea {
  display: block;
  width: 100%;
  min-height: 24px;
  max-height: 168px;
  margin: 0;
  padding: 3px 0;
  border: 0;
  outline: 0;
  resize: none;
  background: none;
  color: var(--bt-ink);
  font: inherit;
  font-size: 14px;
  line-height: 24px;
  box-sizing: border-box;
}

.dsb-composer-input textarea::placeholder {
  color: var(--bt-ink-3);
}

.dsb-composer-trailing {
  display: flex;
  flex: none;
  align-items: center;
  align-self: flex-end;
  gap: 6px;
}

:deep(.dsb-model-btn) {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: 0;
  background: var(--bt-hover);
  color: var(--bt-ink-2);
  cursor: pointer;
}

:deep(.dsb-model-btn:hover:not(:disabled)) {
  background: var(--bt-active);
  color: var(--bt-ink);
}

:deep(.dsb-model-btn[aria-expanded="true"]) {
  background: var(--bt-active);
  color: var(--bt-accent);
}

.dsb-send,
.dsb-stop {
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 50%;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  transition: opacity 0.14s ease, background-color 0.14s ease;
}

.dsb-send {
  background: var(--color-studio-ink, #EFF1F2);
  color: var(--color-studio-bg, #0F0F0F);
}

.dsb-send:disabled {
  opacity: 0.35;
  cursor: default;
}

.dsb-stop {
  background: var(--bt-ink);
  color: var(--bt-main);
}

/* Right Details Drawer (details.zh.png) */
.bt-panel {
  position: fixed;
  inset: 0 0 0 auto;
  z-index: 26;
  width: 300px;
  background: var(--bt-sidebar);
  border-left: 1px solid var(--bt-line);
  display: flex;
  flex-direction: column;
  min-height: 0;
  box-sizing: border-box;
}

@media (min-width: 768px) {
  .bt-panel {
    position: static;
    flex: none;
  }
}

.bt-panel-top {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  height: 48px;
  padding: 0 12px;
  flex: none;
}

.bt-panel-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 6px 16px 14px;
  border-bottom: 1px solid var(--bt-line);
  text-align: center;
}

.bt-panel-name-row {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  max-width: 100%;
  margin-top: 4px;
}

.bt-panel-name {
  font-size: 16px;
  font-weight: 600;
  word-break: break-word;
}

.bt-panel-edit-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--bt-ink-3);
  cursor: pointer;
}

.bt-panel-edit-btn:hover {
  color: var(--bt-ink-1);
  border-color: var(--bt-border);
  background: var(--bt-bg-2);
}

.bt-panel-edit-btn .material-symbols-outlined {
  font-size: 15px;
}

.bt-panel-rename-form {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
  text-align: left;
}

.bt-panel-rename-row {
  display: flex;
  width: 100%;
}

.bt-panel-rename-input {
  width: 100%;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--bt-border);
  background: var(--bt-bg-1);
  color: var(--bt-ink-1);
  font-size: 13px;
  outline: none;
}

.bt-panel-rename-input:focus {
  border-color: var(--bt-accent);
}

.bt-panel-rename-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.bt-panel-rename-btn {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--bt-border);
  background: var(--bt-bg-2);
  color: var(--bt-ink-2);
  font-size: 12px;
  cursor: pointer;
}

.bt-panel-rename-btn:hover:not(:disabled) {
  color: var(--bt-ink-1);
}

.bt-panel-rename-btn.is-primary {
  border-color: var(--bt-accent);
  background: var(--bt-accent);
  color: #fff;
}

.bt-panel-rename-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.bt-panel-rename-hint {
  font-size: 11px;
  color: var(--bt-ink-3);
  line-height: 1.4;
}

.bt-panel-rename-error {
  font-size: 11px;
  color: var(--bt-danger, #ef4444);
}

.bt-panel-sub {
  font-size: 12px;
  color: var(--bt-ink-3);
}

.bt-ptabs {
  display: inline-flex;
  gap: 4px;
  margin-top: 8px;
}

.bt-ptab {
  padding: 4px 12px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--bt-ink-2);
}

.bt-ptab.is-active {
  background: var(--bt-active);
  color: var(--bt-ink);
}

.bt-panel-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 14px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.bt-panel-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bt-panel-label {
  font-size: 12px;
  color: var(--bt-ink-3);
  padding: 0 4px;
}

.bt-panel-card {
  border-radius: 12px;
  background: var(--bt-card);
  border: 0.5px solid var(--bt-line);
  padding: 10px 12px;
}

.bt-panel-card-sub {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--bt-ink-3);
}

.bt-kv-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bt-kv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
}

.bt-kv-k {
  color: var(--bt-ink-2);
}

.bt-kv-v {
  font-weight: 500;
  color: var(--bt-ink);
}

.bt-panel-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bt-soft {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0.5px solid var(--bt-line-2);
  border-radius: 999px;
  background: var(--bt-card);
  color: var(--bt-ink);
  font: inherit;
  cursor: pointer;
  transition: background-color 0.12s ease;
}

.bt-soft:hover:not(:disabled) {
  background: var(--bt-hover);
}

.bt-soft:disabled {
  opacity: 0.45;
  cursor: default;
}

.bt-soft-sm {
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  font-weight: 500;
}

.bt-soft-full {
  width: 100%;
  height: 34px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 500;
}

.bt-soft-danger {
  color: var(--bt-danger);
  border-color: color-mix(in srgb, var(--bt-danger) 32%, transparent);
}

/* Mobile-only overrides matching cc-sandbox WorkBuddy Mobile (MOBILE-01 ~ MOBILE-04) */
.dsb-side-mobile-head {
  display: none;
}

@media (max-width: 767px) {
  .bt-side-top,
  .dsb-composer-tools,
  .dsb-composer-trailing {
    display: none;
  }

  .dsb-side {
    width: 100%;
    max-width: 100vw;
    padding: env(safe-area-inset-top, 0px) 12px max(12px, env(safe-area-inset-bottom, 0px));
    border-right: 0;
    background: color-mix(in srgb, var(--bt-sidebar) 94%, transparent);
    -webkit-backdrop-filter: blur(14px);
    backdrop-filter: blur(14px);
    box-shadow: none;
  }

  .dsb-side-mobile-head {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 8px;
    height: 52px;
    flex: none;
  }

  .dsb-search-input {
    height: 40px;
    font-size: 16px;
    border-radius: 12px;
    padding: 0 12px;
  }

  .bt-row {
    min-height: 48px;
    padding: 8px 10px;
  }

  .dsb-foot-pill {
    min-height: 44px;
    border-radius: 999px;
  }

  .dsb-scroll {
    padding: calc(62px + env(safe-area-inset-top, 0px)) 14px 16px;
  }

  .dsb-scroll-bottom {
    position: absolute;
    top: calc(58px + env(safe-area-inset-top, 0px));
    left: 50%;
    z-index: 12;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border: 1px solid var(--bt-line-2);
    border-radius: 999px;
    background: color-mix(in srgb, var(--bt-card) 92%, transparent);
    box-shadow: 0 5px 18px rgba(0, 0, 0, 0.28);
    color: var(--bt-ink-2);
    transform: translateX(-50%);
    -webkit-backdrop-filter: blur(12px);
    backdrop-filter: blur(12px);
    cursor: pointer;
    transition: color 120ms ease, border-color 120ms ease, transform 120ms ease;
  }

  .dsb-scroll-bottom:hover,
  .dsb-scroll-bottom:focus-visible {
    border-color: color-mix(in srgb, var(--bt-accent) 55%, transparent);
    color: var(--bt-accent);
    transform: translateX(-50%) scale(1.04);
  }

  .dsb-scroll-bottom:active {
    transform: translateX(-50%) scale(0.96);
  }

  .dsb-composer-root {
    padding: 4px 12px 10px;
  }

  .dsb-composer-shell {
    border-radius: 22px;
    padding: 10px 10px 8px 12px;
  }

  .dsb-composer-input {
    padding: 0 2px;
  }

  .dsb-composer-input:first-child {
    padding-left: 2px;
  }

  .dsb-composer-input textarea {
    font-size: 16px;
    line-height: 22px;
    min-height: 24px;
    max-height: 132px;
    padding: 2px 0;
  }

  .dsb-plus-btn--mobile,
  .dsb-send--mobile,
  .dsb-voice-btn--mobile,
  :deep(.dsb-model-btn--mobile) {
    width: 36px;
    height: 36px;
  }

  .dsb-composer-mobile-bar {
    margin-top: 6px;
  }

  .dsb-details-scrim {
    position: fixed;
    inset: 0;
    z-index: 48;
    background: rgba(0, 0, 0, 0.56);
    backdrop-filter: blur(2px);
    -webkit-backdrop-filter: blur(2px);
  }

  .bt-panel {
    inset: auto 0 0 0;
    z-index: 50;
    width: 100%;
    max-height: 82dvh;
    border-left: 0;
    border-top: 1px solid var(--bt-line-2);
    border-radius: 20px 20px 0 0;
    padding-bottom: max(12px, env(safe-area-inset-bottom, 0px));
    box-shadow: 0 -16px 40px rgba(0, 0, 0, 0.42);
  }

  .bt-panel-top {
    height: 40px;
  }

  .bt-round,
  .bt-soft-full {
    min-height: 40px;
  }
}
</style>
