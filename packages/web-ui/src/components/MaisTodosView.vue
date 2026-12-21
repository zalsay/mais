<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  fetchNativeChat,
  maisNativeChatEndpoint,
  NativeChatError,
  readNativeChatEvents,
  type NativePendingQuestion,
  type NativeQuestionAnswerEntry,
} from '../api/maisNativeChat.js'
import {
  fetchMaisTodos,
  MaisTodoError,
  maisTodosEndpoint,
  postTodoPrompt,
  postTodoRespond,
  type MaisTodoItem,
} from '../api/maisTodos.js'
import { useHubStore } from '../stores/hubStore.js'
import MaisInteractionCards from './MaisInteractionCards.vue'

const props = defineProps<{
  active: boolean
}>()

const emit = defineEmits<{
  'update:count': [count: number]
}>()

const store = useHubStore()

const todosEndpoint = computed(() => maisTodosEndpoint(store.hubBaseUrl))
const chatEndpoint = computed(() => maisNativeChatEndpoint(store.hubBaseUrl))
const canUseTodos = computed(() =>
  Boolean(todosEndpoint.value && chatEndpoint.value && !store.authRequiresLogin && store.currentUser),
)
const unavailableReason = computed<'signin' | 'cross-origin'>(() =>
  !store.currentUser || store.authRequiresLogin ? 'signin' : 'cross-origin',
)

const tasks = ref<MaisTodoItem[]>([])
const loaded = ref(false)
const refreshing = ref(false)
const unauthorized = ref(false)
const error = ref<string | null>(null)
const selected = ref<MaisTodoItem | null>(null)
const submitted = ref<Record<string, number>>({})

const replyText = ref('')
const question = ref<NativePendingQuestion>()
const loadingChoices = ref(false)
const sending = ref(false)
const requestedChoices = ref(false)
const drawerError = ref<string | null>(null)

let listAbort: AbortController | undefined
let pollTimer: ReturnType<typeof setInterval> | undefined
let streamAbort: AbortController | undefined
let choiceTimeout: ReturnType<typeof setTimeout> | undefined
let actionAbort: AbortController | undefined

const isSelectedSubmitted = computed(() => {
  const item = selected.value
  return Boolean(item && submitted.value[item.taskId] === item.updatedAt)
})

const skipDisabled = computed(() => {
  const card = question.value
  if (!card || sending.value) return true
  return card.state === 'open' && card.eventId === card.callId
})

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError'
}

function stopChoiceStream(): void {
  if (choiceTimeout !== undefined) {
    clearTimeout(choiceTimeout)
    choiceTimeout = undefined
  }
  streamAbort?.abort()
  streamAbort = undefined
}

function stopPolling(): void {
  if (pollTimer !== undefined) {
    clearInterval(pollTimer)
    pollTimer = undefined
  }
  listAbort?.abort()
  listAbort = undefined
}

function handleUnauthorized(status: number | undefined): boolean {
  if (status !== 401) return false
  unauthorized.value = true
  refreshing.value = false
  stopPolling()
  return true
}

function matchesTaskQuestion(card: NativePendingQuestion | undefined, taskId: string): card is NativePendingQuestion {
  return Boolean(card && card.questions.length === 1 && card.questions[0]?.id === taskId)
}

function reportDrawerError(err: unknown): void {
  if (isAbortError(err)) return
  if (err instanceof MaisTodoError) {
    if (handleUnauthorized(err.status)) {
      drawerError.value = err.message
      return
    }
    if (err.code === 'pending_interaction_not_found') {
      question.value = undefined
    }
    drawerError.value = err.message
    return
  }
  if (err instanceof NativeChatError) {
    if (handleUnauthorized(err.status)) {
      drawerError.value = '登录已失效，请重新登录。'
      return
    }
    drawerError.value = err.message
    return
  }
  drawerError.value = err instanceof Error ? err.message : '操作失败，请重试。'
}

async function loadTodos(manual = false): Promise<void> {
  const url = todosEndpoint.value
  if (!url || !canUseTodos.value) return
  listAbort?.abort()
  const controller = listAbort = new AbortController()
  if (manual) {
    unauthorized.value = false
    refreshing.value = true
  }
  try {
    const list = await fetchMaisTodos(url, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]))
    if (listAbort !== controller) return
    unauthorized.value = false
    tasks.value = list
    emit('update:count', list.length)
    const nextSubmitted: Record<string, number> = {}
    for (const item of list) {
      if (submitted.value[item.taskId] === item.updatedAt) {
        nextSubmitted[item.taskId] = item.updatedAt
      }
    }
    submitted.value = nextSubmitted
    if (selected.value && !list.some(item => item.taskId === selected.value?.taskId)) {
      closeDrawer(false)
    }
    loaded.value = true
    error.value = null
  } catch (err) {
    if (listAbort !== controller || isAbortError(err)) return
    if (err instanceof MaisTodoError) {
      handleUnauthorized(err.status)
      error.value = err.message
    } else {
      error.value = err instanceof Error ? err.message : '无法加载待办事项。'
    }
    loaded.value = true
  } finally {
    if (listAbort === controller) {
      listAbort = undefined
      refreshing.value = false
    }
  }
}

function resetDrawerState(): void {
  stopChoiceStream()
  actionAbort?.abort()
  actionAbort = undefined
  replyText.value = ''
  question.value = undefined
  loadingChoices.value = false
  sending.value = false
  requestedChoices.value = false
  drawerError.value = null
}

function openTask(task: MaisTodoItem): void {
  resetDrawerState()
  selected.value = task
  if (task.confirmation === 'ask_user' && submitted.value[task.taskId] !== task.updatedAt) {
    void loadChoices(task)
  }
}

function closeDrawer(reload = true): void {
  resetDrawerState()
  selected.value = null
  if (reload && props.active && canUseTodos.value) {
    void loadTodos()
  }
}

function handleScrimClick(): void {
  if (!sending.value) closeDrawer()
}

function handleGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && selected.value && !sending.value) {
    event.preventDefault()
    event.stopPropagation()
    closeDrawer()
  }
}

async function loadChoices(task: MaisTodoItem): Promise<void> {
  const chatUrl = chatEndpoint.value
  if (!chatUrl || loadingChoices.value) return
  stopChoiceStream()
  const controller = streamAbort = new AbortController()
  const isCurrent = () => streamAbort === controller && selected.value?.taskId === task.taskId
  loadingChoices.value = true
  drawerError.value = null
  question.value = undefined

  try {
    const page = await fetchNativeChat(chatUrl, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]))
    if (!isCurrent()) return
    if (page.pendingQuestion) {
      if (!matchesTaskQuestion(page.pendingQuestion, task.taskId)) {
        drawerError.value = 'Mais Bot 有另一条问题等待回答，请先处理后再回来。'
        return
      }
      question.value = page.pendingQuestion
      loadingChoices.value = false
    } else if (!requestedChoices.value) {
      if (page.running) {
        drawerError.value = 'Mais Bot 正在处理其他事项，请稍后再试。'
        return
      }
      await postTodoPrompt(
        chatUrl,
        { requestId: crypto.randomUUID(), taskId: task.taskId },
        AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      )
      if (!isCurrent()) return
      requestedChoices.value = true
    }

    choiceTimeout = setTimeout(() => {
      if (isCurrent() && !question.value) {
        stopChoiceStream()
        loadingChoices.value = false
        drawerError.value = '选项还未准备好，可以稍后重新读取。'
      }
    }, 45_000)

    await readNativeChatEvents(chatUrl, controller.signal, (event) => {
      if (!isCurrent()) return
      if (event.type === 'snapshot') {
        if (matchesTaskQuestion(event.pendingQuestion, task.taskId)) {
          question.value = event.pendingQuestion
          loadingChoices.value = false
          if (choiceTimeout !== undefined) {
            clearTimeout(choiceTimeout)
            choiceTimeout = undefined
          }
        } else {
          question.value = undefined
        }
      } else if (event.type === 'question/requested') {
        if (matchesTaskQuestion(event.question, task.taskId)) {
          question.value = event.question
          loadingChoices.value = false
          if (choiceTimeout !== undefined) {
            clearTimeout(choiceTimeout)
            choiceTimeout = undefined
          }
        }
      } else if (event.type === 'question/resolved') {
        const card = question.value
        if (card && (event.eventId === card.eventId || event.eventId === card.callId)) {
          question.value = undefined
          stopChoiceStream()
          closeDrawer(true)
        }
      } else if (event.type === 'state' && event.running === false) {
        question.value = undefined
        requestedChoices.value = false
        drawerError.value = event.error || 'Mais Bot 结束了这次处理，但未返回这条待办的选项。'
        stopChoiceStream()
      }
    })

    if (isCurrent()) {
      drawerError.value = '选项连接已断开，请重新读取。'
    }
  } catch (err) {
    if (isCurrent()) reportDrawerError(err)
  } finally {
    if (streamAbort === controller) {
      if (choiceTimeout !== undefined) {
        clearTimeout(choiceTimeout)
        choiceTimeout = undefined
      }
      streamAbort = undefined
      loadingChoices.value = false
    }
  }
}

async function sendTextReply(): Promise<void> {
  const item = selected.value
  const chatUrl = chatEndpoint.value
  const text = replyText.value.trim()
  if (!item || !chatUrl || !text || sending.value) return
  actionAbort?.abort()
  const controller = actionAbort = new AbortController()
  sending.value = true
  drawerError.value = null
  try {
    await postTodoPrompt(
      chatUrl,
      { requestId: crypto.randomUUID(), taskId: item.taskId, text },
      AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    )
    if (actionAbort !== controller || selected.value?.taskId !== item.taskId) return
    submitted.value = { ...submitted.value, [item.taskId]: item.updatedAt }
    closeDrawer(true)
  } catch (err) {
    if (actionAbort === controller) reportDrawerError(err)
  } finally {
    if (actionAbort === controller) {
      actionAbort = undefined
      sending.value = false
    }
  }
}

async function respondAskUser(
  card: NativePendingQuestion,
  answers: readonly NativeQuestionAnswerEntry[] | undefined,
): Promise<void> {
  const item = selected.value
  const chatUrl = chatEndpoint.value
  if (!item || !chatUrl || sending.value || !card.eventId) return
  actionAbort?.abort()
  const controller = actionAbort = new AbortController()
  sending.value = true
  drawerError.value = null
  try {
    await postTodoRespond(
      chatUrl,
      {
        kind: 'question',
        eventId: card.eventId,
        taskId: item.taskId,
        ...(card.callId ? { callId: card.callId } : {}),
        ...(answers ? { answers } : { cancelled: true }),
      },
      AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    )
    if (actionAbort !== controller || selected.value?.taskId !== item.taskId) return
    if (answers) {
      submitted.value = { ...submitted.value, [item.taskId]: item.updatedAt }
    }
    closeDrawer(true)
  } catch (err) {
    if (actionAbort === controller) reportDrawerError(err)
  } finally {
    if (actionAbort === controller) {
      actionAbort = undefined
      sending.value = false
    }
  }
}

function submitAskUserAnswers(answers: readonly NativeQuestionAnswerEntry[]): void {
  const card = question.value
  if (!card) return
  void respondAskUser(card, answers)
}

function handleSkipClick(): void {
  const card = question.value
  if (!card || skipDisabled.value) return
  if (card.state === 'continued') {
    closeDrawer(true)
    return
  }
  void respondAskUser(card, undefined)
}

function handleReplyKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
    event.preventDefault()
    void sendTextReply()
  }
}

function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible' && props.active && canUseTodos.value) {
    void loadTodos()
  }
}

watch(
  [() => props.active, todosEndpoint, () => store.currentUser?.username, () => store.authRequiresLogin],
  () => {
    stopPolling()
    unauthorized.value = false
    if (!props.active || !canUseTodos.value) {
      if (!canUseTodos.value) {
        tasks.value = []
        loaded.value = false
        error.value = null
        emit('update:count', 0)
        closeDrawer(false)
      }
      return
    }
    void loadTodos()
    pollTimer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void loadTodos()
      }
    }, 10_000)
  },
  { immediate: true },
)

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown)
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onBeforeUnmount(() => {
  stopPolling()
  resetDrawerState()
  window.removeEventListener('keydown', handleGlobalKeydown)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})
</script>

<template>
  <section
    aria-label="待办任务"
    class="relative flex min-h-0 flex-1 flex-col overflow-hidden dot-canvas"
    data-mais-todos-view
  >
    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 md:px-6 md:py-7">
      <div class="mx-auto flex w-full max-w-[600px] flex-col gap-4">
        <div class="flex items-end justify-between gap-3 pb-1">
          <div class="flex items-baseline gap-2.5 min-w-0">
            <h1 class="text-2xl font-bold tracking-tight text-studio-ink md:text-3xl">待办</h1>
            <span
              v-if="tasks.length > 0"
              class="inline-flex shrink-0 items-center rounded-full border border-cyan-400/25 bg-cyan-400/12 px-2.5 py-0.5 text-[11px] font-medium text-cyan-300"
            >
              {{ tasks.length }} 项待确认
            </span>
          </div>
          <button
            v-if="canUseTodos"
            type="button"
            aria-label="刷新待办"
            title="刷新待办"
            class="mobile-tap inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-studio-border bg-studio-panel/70 text-studio-muted transition-colors hover:border-studio-accent/50 hover:text-studio-ink disabled:opacity-50"
            :disabled="refreshing"
            @click="loadTodos(true)"
          >
            <span
              aria-hidden="true"
              class="material-symbols-outlined ui-icon-sm"
              :class="{ 'animate-spin': refreshing }"
            >refresh</span>
          </button>
        </div>

        <div
          v-if="!canUseTodos"
          class="rounded-2xl border border-studio-border bg-studio-panel/70 p-5 text-sm leading-relaxed text-studio-muted"
        >
          {{ unavailableReason === 'signin'
            ? '请使用个人账户登录 Mais，再查看待办任务。'
            : '请从 Hub 的同源 Mais 页面打开待办任务。' }}
        </div>

        <div
          v-else-if="error"
          role="alert"
          class="flex flex-col items-start gap-2.5 rounded-2xl border border-studio-border bg-studio-panel/75 p-4 text-sm text-studio-muted"
        >
          <p>{{ error }}</p>
          <div class="flex items-center gap-2">
            <button
              v-if="unauthorized"
              type="button"
              class="mobile-tap rounded-lg bg-studio-accent px-3 py-1.5 text-xs font-medium text-studio-on-accent transition-opacity hover:opacity-95"
              @click="void store.logoutUser()"
            >
              重新登录
            </button>
            <button
              type="button"
              class="mobile-tap rounded-lg border border-studio-border bg-studio-bg/60 px-3 py-1.5 text-xs font-medium text-studio-ink transition-colors hover:border-studio-accent/60 hover:text-studio-accent"
              @click="loadTodos(true)"
            >
              重试
            </button>
          </div>
        </div>

        <div
          v-else-if="tasks.length === 0"
          class="flex flex-col items-center justify-center gap-3 py-14 text-center"
        >
          <template v-if="loaded">
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-lg text-studio-accent/80">check_circle</span>
            <p class="text-sm text-studio-muted">暂无待确认事项</p>
          </template>
          <span
            v-else
            role="status"
            aria-label="正在加载待办"
            class="inline-block size-6 animate-spin rounded-full border-2 border-studio-border border-t-studio-accent"
          />
        </div>

        <div v-else class="flex flex-col gap-3">
          <button
            v-for="task in tasks"
            :key="task.taskId"
            type="button"
            class="agent-liquid-glass flex w-full flex-col gap-3 rounded-2xl p-4 text-left"
            @click="openTask(task)"
          >
            <div class="flex items-center gap-2.5">
              <span
                class="grid size-9 shrink-0 place-items-center rounded-[10px] bg-studio-accent-soft text-studio-accent"
                aria-hidden="true"
              >
                <span class="material-symbols-outlined text-[19px]">
                  {{ task.confirmation === 'ask_user' ? 'checklist' : 'chat_bubble_outline' }}
                </span>
              </span>
              <span
                class="inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                :class="submitted[task.taskId] === task.updatedAt
                  ? 'bg-cyan-400/12 text-cyan-300'
                  : 'bg-studio-accent-soft text-studio-accent'"
              >
                {{ submitted[task.taskId] === task.updatedAt
                  ? '等待 Bot 更新'
                  : (task.confirmation === 'ask_user' ? '选择选项' : '文字确认') }}
              </span>
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm ml-auto text-studio-muted">
                chevron_right
              </span>
            </div>
            <div class="min-w-0">
              <h2 class="text-[15px] font-semibold leading-snug text-studio-ink">{{ task.title }}</h2>
              <p v-if="task.details" class="mt-1 line-clamp-3 text-xs leading-relaxed text-studio-muted">
                {{ task.details }}
              </p>
            </div>
          </button>
        </div>
      </div>
    </div>

    <!-- Todo Detail Drawer (mobile bottom sheet / desktop modal) -->
    <div
      v-if="selected"
      class="mobile-sheet-scrim fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-[2px] md:items-center md:p-6"
      role="dialog"
      aria-modal="true"
      :aria-label="selected.title"
      data-mais-todo-drawer
      @click.self="handleScrimClick"
    >
      <div class="mobile-bottom-sheet flex max-h-[86dvh] w-full flex-col overflow-hidden rounded-t-[20px] border-t border-studio-border bg-studio-panel text-studio-ink shadow-2xl md:max-h-[82vh] md:max-w-lg md:rounded-2xl md:border">
        <div class="mobile-sheet-handle md:hidden" aria-hidden="true" />
        <div class="flex shrink-0 items-center justify-between gap-2 px-5 pt-3 pb-2 md:pt-5">
          <span class="inline-flex items-center rounded-full bg-studio-accent-soft px-2.5 py-0.5 text-[11px] font-medium text-studio-accent">
            {{ selected.confirmation === 'ask_user' ? '选择选项' : '文字确认' }}
          </span>
          <button
            type="button"
            aria-label="关闭待办"
            title="关闭待办"
            class="mobile-tap inline-flex size-9 items-center justify-center rounded-full bg-studio-bg/60 text-studio-muted transition-colors hover:bg-studio-bg hover:text-studio-ink disabled:opacity-40"
            :disabled="sending"
            @click="closeDrawer()"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
          </button>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-6 pt-1">
          <h2 class="text-lg font-bold leading-snug text-studio-ink">{{ selected.title }}</h2>
          <p v-if="selected.details" class="mt-2 whitespace-pre-wrap select-text text-sm leading-relaxed text-studio-muted">
            {{ selected.details }}
          </p>

          <p
            v-if="drawerError"
            role="alert"
            class="mt-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-300"
          >
            {{ drawerError }}
          </p>

          <div class="mt-4">
            <span
              v-if="isSelectedSubmitted"
              class="inline-flex items-center rounded-full border border-cyan-400/25 bg-cyan-400/12 px-3 py-1 text-xs font-medium text-cyan-300"
            >
              回复已送出，等待 Mais Bot 更新
            </span>

            <template v-else-if="selected.confirmation === 'ask_user'">
              <template v-if="question">
                <MaisInteractionCards
                  :key="question.id"
                  bot-name="Mais Bot"
                  :pending-question="question"
                  :busy="sending"
                  hide-skip-button
                  hide-header-close
                  @respond-question="submitAskUserAnswers"
                />
                <button
                  type="button"
                  class="mobile-tap mt-2.5 flex w-full items-center justify-center rounded-xl border border-studio-border bg-studio-bg/50 px-4 py-2.5 text-sm font-medium text-studio-ink transition-colors hover:border-studio-accent/50 disabled:opacity-45"
                  :disabled="skipDisabled"
                  @click="handleSkipClick"
                >
                  跳过
                </button>
                <p v-if="question.state === 'continued'" class="mt-2 text-xs leading-relaxed text-studio-muted">
                  Bot 已结束等待。你可以补答，也可以稍后处理这条待办。
                </p>
              </template>
              <div v-else-if="loadingChoices" role="status" class="flex flex-col items-center gap-2.5 py-6 text-xs text-studio-muted">
                <span class="inline-block size-5 animate-spin rounded-full border-2 border-studio-border border-t-studio-accent" />
                <span>正在准备选项…</span>
              </div>
              <button
                v-else
                type="button"
                class="mobile-tap flex w-full items-center justify-center rounded-xl border border-studio-border bg-studio-bg/50 px-4 py-2.5 text-sm font-medium text-studio-ink transition-colors hover:border-studio-accent/50"
                @click="loadChoices(selected)"
              >
                重新读取选项
              </button>
            </template>

            <form v-else class="flex flex-col gap-3" @submit.prevent="sendTextReply">
              <textarea
                v-model="replyText"
                rows="4"
                placeholder="输入你的回复"
                aria-label="输入你的回复"
                :disabled="sending"
                class="w-full resize-y rounded-xl border border-studio-border bg-studio-bg/70 px-3.5 py-2.5 text-base text-studio-ink placeholder:text-studio-muted focus:border-studio-accent focus:outline-none md:text-sm"
                @keydown="handleReplyKeydown"
              />
              <button
                type="submit"
                class="mobile-tap flex w-full items-center justify-center rounded-xl bg-studio-accent px-4 py-3 text-sm font-semibold text-studio-on-accent transition-opacity hover:opacity-95 disabled:opacity-45"
                :disabled="sending || !replyText.trim()"
              >
                {{ sending ? '正在发送…' : '发送回复' }}
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
