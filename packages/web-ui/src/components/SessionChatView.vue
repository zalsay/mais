<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import type { HubSessionView, SessionStatusCategory } from '../types.js'
import { renderSafeMarkdown } from '../utils/markdown.js'
import StatusDot from './StatusDot.vue'

const store = useHubStore()
const session = computed<HubSessionView>(() => store.activeSession!)

const scrollContainerEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLInputElement | null>(null)
const switcherButton = ref<HTMLButtonElement | null>(null)
const closeSwitcherButton = ref<HTMLButtonElement | null>(null)
const promptText = ref('')
const sendMode = ref<'queue' | 'steer'>('queue')
const editingTitle = ref(false)
const titleDraft = ref('')

// Track collapsed state for reasoning & tool call panels
const expandedReasoning = ref<Record<string, boolean>>({})
const expandedTools = ref<Record<string, boolean>>({})

// AskUserQuestion local answer draft
const questionAnswers = ref<Record<string, { selected: string[]; custom: string }>>({})

// Queue edit state
const editingQueueId = ref<string | null>(null)
const editingQueueText = ref('')

watch(
  () => session.value?.pendingQuestion?.rpcId,
  () => {
    const next: Record<string, { selected: string[]; custom: string }> = {}
    for (const q of session.value?.pendingQuestion?.questions ?? []) {
      next[q.id] = { selected: [], custom: '' }
    }
    questionAnswers.value = next
  },
  { immediate: true },
)

watch(
  () => session.value?.messages.length,
  () => {
    void nextTick(() => {
      if (scrollContainerEl.value) {
        scrollContainerEl.value.scrollTop = scrollContainerEl.value.scrollHeight
      }
    })
  },
)

watch(
  () => session.value?.running,
  (isRunning) => {
    if (!isRunning) sendMode.value = 'queue'
  },
)

watch(() => store.isDrawerOpen, (open) => {
  void nextTick(() => (open ? closeSwitcherButton.value : switcherButton.value)?.focus())
})

function badgeClass(status: SessionStatusCategory): string {
  switch (status) {
    case 'running': return 'bg-studio-accent-soft text-studio-accent border border-studio-accent/30'
    case 'pending': return 'bg-amber-500/15 text-amber-300 border border-amber-500/25'
    case 'error': return 'bg-rose-500/15 text-rose-300 border border-rose-500/25'
    default: return 'bg-studio-panel/70 text-studio-muted border border-studio-border'
  }
}

function statusText(status: SessionStatusCategory): string {
  switch (status) {
    case 'running': return '运行中'
    case 'pending': return '待确认'
    case 'error': return '需处理'
    default: return '空闲'
  }
}

const quickPrompts = computed(() => {
  if (session.value.statusCategory === 'running') {
    return ['查看当前变更详情', '输出阶段性总结', '/compact']
  }
  if (session.value.statusCategory === 'pending') {
    return ['先说明修改影响范围', '延后执行该操作']
  }
  return ['展开执行细节', '运行项目测试', '总结本次变更']
})

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

async function handleSubmitPrompt(): Promise<void> {
  const val = promptText.value.trim()
  if (!val) return
  const mode = session.value.running ? sendMode.value : 'queue'
  promptText.value = ''
  try {
    await store.sendPrompt(val, mode)
  } catch {
    // Error notice is appended to the session timeline by store.sendPrompt
  }
}

function startRename(): void {
  titleDraft.value = session.value.title || ''
  editingTitle.value = true
}

async function commitRename(): Promise<void> {
  editingTitle.value = false
  if (titleDraft.value.trim()) {
    await store.renameActiveSession(titleDraft.value)
  }
}

function onModelSelectChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  const sep = value.indexOf('::')
  if (sep <= 0) return
  void store.selectModel(value.slice(0, sep), value.slice(sep + 2))
}

function onPresetSelectChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  if (value) void store.selectPreset(value)
}

function toggleQuestionOption(questionId: string, label: string, multiSelect?: boolean): void {
  const cur = questionAnswers.value[questionId] ?? { selected: [], custom: '' }
  if (multiSelect) {
    const exists = cur.selected.includes(label)
    cur.selected = exists ? cur.selected.filter(x => x !== label) : [...cur.selected, label]
  } else {
    cur.selected = cur.selected.includes(label) ? [] : [label]
  }
  questionAnswers.value[questionId] = { ...cur }
}

async function submitQuestionAnswers(): Promise<void> {
  const payload: Record<string, { selected?: string[]; custom?: string }> = {}
  for (const [id, ans] of Object.entries(questionAnswers.value)) {
    const entry: { selected?: string[]; custom?: string } = {}
    if (ans.selected.length > 0) entry.selected = ans.selected
    if (ans.custom.trim()) entry.custom = ans.custom.trim()
    payload[id] = entry
  }
  await store.respondQuestion(payload)
}

function startEditQueue(id: string, text: string): void {
  editingQueueId.value = id
  editingQueueText.value = text
}

async function saveEditQueue(id: string): Promise<void> {
  if (editingQueueText.value.trim()) {
    await store.updateQueueItem(id, { kind: 'edit', text: editingQueueText.value.trim() })
  }
  editingQueueId.value = null
}
</script>

<template>
  <section class="relative flex-1 flex flex-col min-h-0 overflow-hidden">
    <!-- Session context and actions -->
    <header :inert="store.isDrawerOpen" class="flex min-w-0 shrink-0 flex-col gap-2 border-b border-studio-border bg-studio-header/85 px-3 py-2 backdrop-blur-xl transition-colors md:px-5 md:py-3 xl:flex-row xl:items-center xl:justify-between xl:gap-4">
      <div class="flex min-w-0 items-center gap-2 md:gap-3">
        <button
          type="button"
          aria-label="返回卡片"
          class="studio-header-btn mobile-tap bg-studio-panel border border-studio-border font-medium text-studio-ink hover:border-studio-accent/60 transition-colors shrink-0"
          @click="store.closeActiveSession()"
        >
          <svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 5-7 7 7 7M5 12h14" /></svg>
          <span class="hidden md:inline">返回卡片</span>
          <span class="hidden md:inline font-mono text-[10px] leading-none text-studio-muted px-1 py-px rounded bg-studio-bg border border-studio-border">Esc</span>
        </button>

        <div class="hidden w-px h-5 bg-studio-border shrink-0 md:block" />

        <div class="w-8 h-8 rounded-xl bg-studio-accent-soft border border-studio-accent/25 text-studio-accent flex items-center justify-center shrink-0">
          <span class="material-symbols-outlined text-[18px]">{{ session.icon }}</span>
        </div>

        <div class="min-w-0">
          <div class="flex items-center gap-2">
            <input
              v-if="editingTitle"
              v-model="titleDraft"
              type="text"
              class="min-w-0 w-full rounded aurora-surface border border-studio-accent px-2 py-0.5 text-base md:text-sm font-semibold text-studio-ink focus:outline-none"
              @keyup.enter="commitRename"
              @blur="commitRename"
            />
            <h2
              v-else
              class="text-sm font-semibold text-studio-ink truncate cursor-pointer hover:text-studio-accent"
              title="点击重命名会话"
              @click="startRename"
            >
              {{ session.title || `Session ${session.sessionId.slice(0, 8)}` }}
            </h2>
            <span
              class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0"
              :class="badgeClass(session.statusCategory)"
            >
              <StatusDot :status="session.statusCategory" />
              <span>{{ statusText(session.statusCategory) }}</span>
            </span>
          </div>
          <p class="text-[11px] text-studio-muted truncate font-mono">
            {{ session.serverName }}
            <template v-if="session.cwd"> · {{ session.cwd }}</template>
          </p>
        </div>
      </div>

      <!-- Right Action Controls: Model, Preset, Fork, Export, Switcher -->
      <div class="flex min-w-0 items-center gap-2 overflow-x-auto overscroll-x-contain rounded-sm xl:shrink-0" role="group" aria-label="会话操作">
        <select
          v-if="session.models"
          :value="`${session.models.current.provider}::${session.models.current.model}`"
          class="mobile-tap max-w-40 shrink-0 rounded-lg border border-studio-border aurora-surface px-2.5 md:h-[2.125rem] md:py-0 text-base md:hidden md:text-xs xl:block text-studio-ink focus:border-studio-accent focus:outline-none"
          title="切换模型"
          @change="onModelSelectChange"
        >
          <optgroup v-for="group in session.models.groups" :key="group.id" :label="group.name">
            <option v-for="m in group.models" :key="m.id" :value="`${group.id}::${m.id}`">
              {{ m.name }}
            </option>
          </optgroup>
        </select>

        <select
          v-if="session.presets && session.presets.length > 0"
          :value="session.agentPreset || 'standard'"
          class="mobile-tap max-w-36 shrink-0 rounded-lg border border-studio-border aurora-surface px-2.5 md:h-[2.125rem] md:py-0 text-base md:hidden md:text-xs lg:block text-studio-ink focus:border-studio-accent focus:outline-none"
          title="切换预设角色"
          @change="onPresetSelectChange"
        >
          <option v-for="p in session.presets" :key="p.id" :value="p.id">
            {{ p.name || p.id }}
          </option>
        </select>

        <button
          type="button"
          class="studio-header-btn mobile-tap shrink-0 border border-studio-border bg-studio-panel font-medium text-studio-ink hover:border-studio-accent/60"
          title="从此处创建分支会话"
          aria-label="创建分支会话"
          @click="store.forkActiveSession()"
        >
          <span class="material-symbols-outlined text-base">call_split</span>
          <span>分支</span>
        </button>

        <button
          type="button"
          class="studio-header-btn mobile-tap shrink-0 border border-studio-border bg-studio-panel font-medium text-studio-ink hover:border-studio-accent/60"
          title="导出会话日志"
          aria-label="导出会话日志"
          @click="store.exportActiveSession()"
        >
          <span class="material-symbols-outlined text-base">download</span>
          <span>导出</span>
        </button>

        <button
          ref="switcherButton"
          type="button"
          class="studio-header-btn mobile-tap order-first shrink-0 border border-studio-border bg-studio-panel font-medium text-studio-ink hover:border-studio-accent/60 md:order-none"
          aria-controls="session-switcher"
          :aria-expanded="store.isDrawerOpen"
          @click="store.isDrawerOpen = true"
        >
          <span class="material-symbols-outlined text-base text-studio-accent">dock_to_right</span>
          <span>切换会话</span>
        </button>
      </div>
    </header>

    <!-- Scrollable Message Stream & Live Status Panel -->
    <div ref="scrollContainerEl" :inert="store.isDrawerOpen" class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 py-4 md:px-6 md:py-5 [overflow-wrap:anywhere]">
      <div class="max-w-3xl w-full mx-auto flex flex-col gap-5">
        <!-- Live Status / Action Card -->
        <div>
          <!-- Running -->
          <div v-if="session.statusCategory === 'running'" class="thinking-glass rounded-2xl p-4 flex flex-col gap-3">
            <div class="relative z-10 flex items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <span class="material-symbols-outlined text-[16px] text-studio-accent animate-spin">progress_activity</span>
                <span class="text-xs font-semibold text-studio-ink">实时执行状态</span>
              </div>
              <div class="flex items-center gap-2">
                <span class="font-mono text-[11px] text-studio-accent">{{ session.stepLabel }}</span>
                <button
                  type="button"
                  class="px-2.5 py-1 rounded-md border border-rose-500/40 bg-rose-500/15 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25"
                  @click="store.cancelActiveSession()"
                >
                  中断轮次
                </button>
              </div>
            </div>
            <p class="relative z-10 text-xs text-studio-muted leading-relaxed">{{ session.summaryText }}</p>
            <div v-if="session.jobs.length > 0" class="relative z-10 flex flex-wrap gap-1.5">
              <span
                v-for="job in session.jobs"
                :key="job.id"
                class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-studio-bg/80 border border-studio-border font-mono text-[10px] text-studio-ink"
              >
                <span class="w-1.5 h-1.5 rounded-full bg-studio-accent" />
                {{ job.command || job.id }}
              </span>
            </div>
          </div>

          <!-- Pending Approval -->
          <div
            v-else-if="session.pendingApproval"
            class="agent-liquid-glass-static rounded-2xl p-4 border-amber-500/40 flex flex-col gap-3"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 text-amber-300">
                <span class="material-symbols-outlined text-[16px]">pending_actions</span>
                <span class="text-xs font-semibold">需要权限确认 · {{ session.pendingApproval.toolName }}</span>
              </div>
              <span class="font-mono text-[11px] text-studio-muted">{{ session.stepLabel }}</span>
            </div>
            <p class="text-xs text-studio-ink/90 leading-relaxed font-mono bg-studio-bg/70 px-3 py-2 rounded-lg border border-studio-border">
              {{ session.pendingApproval.reason || `请求执行工具 ${session.pendingApproval.toolName}` }}
            </p>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90"
                @click="store.respondApproval('allowed-once')"
              >
                <span class="material-symbols-outlined text-[15px]">check</span>
                <span>允许一次</span>
              </button>
              <button
                type="button"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 text-xs font-medium text-rose-200 hover:bg-rose-500/25"
                @click="store.respondApproval('rejected')"
              >
                <span>拒绝</span>
              </button>
            </div>
          </div>

          <!-- Pending AskUserQuestion -->
          <div
            v-else-if="session.pendingQuestion"
            class="agent-liquid-glass-static rounded-2xl p-4 border-amber-500/40 flex flex-col gap-3"
          >
            <div class="flex items-center gap-2 text-amber-300">
              <span class="material-symbols-outlined text-[16px]">quiz</span>
              <span class="text-xs font-semibold">Agent 需要你回答以下问题</span>
            </div>

            <div
              v-for="q in session.pendingQuestion.questions"
              :key="q.id"
              class="flex flex-col gap-2 bg-studio-bg/60 p-3 rounded-xl border border-studio-border"
            >
              <div class="text-xs font-semibold text-studio-ink">{{ q.question }}</div>
              <div v-if="q.options" class="flex flex-wrap gap-2">
                <button
                  v-for="opt in q.options"
                  :key="opt.label"
                  type="button"
                  class="px-3 py-1.5 rounded-lg border text-xs transition-colors text-left"
                  :class="questionAnswers[q.id]?.selected.includes(opt.label)
                    ? 'border-studio-accent bg-studio-accent-soft text-studio-ink'
                    : 'border-studio-border bg-studio-panel text-studio-muted hover:text-studio-ink'"
                  @click="toggleQuestionOption(q.id, opt.label, q.multiSelect)"
                >
                  <div class="font-medium">{{ opt.label }}</div>
                  <div v-if="opt.description" class="text-[10px] opacity-80">{{ opt.description }}</div>
                </button>
              </div>
              <input
                v-model="questionAnswers[q.id]!.custom"
                type="text"
                placeholder="或输入自定义补充说明..."
                class="rounded-lg border border-studio-border aurora-surface px-3 py-1.5 text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
              />
            </div>

            <div class="flex justify-end">
              <button
                type="button"
                class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold"
                @click="submitQuestionAnswers"
              >
                提交回答
              </button>
            </div>
          </div>

          <!-- Error -->
          <div
            v-else-if="session.statusCategory === 'error'"
            class="agent-liquid-glass-static rounded-2xl p-4 border-rose-500/35 flex flex-col gap-3"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 text-rose-300">
                <span class="material-symbols-outlined text-[16px]">warning</span>
                <span class="text-xs font-semibold">任务异常中断</span>
              </div>
              <span class="font-mono text-[11px] text-studio-muted">{{ session.stepLabel }}</span>
            </div>
            <p class="text-xs text-studio-ink/90 leading-relaxed">{{ session.lastError || session.summaryText }}</p>
            <div>
              <button
                type="button"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-400 text-slate-950 text-xs font-semibold hover:opacity-90"
                @click="store.retryErroredSession()"
              >
                <span class="material-symbols-outlined text-[15px]">refresh</span>
                <span>重试执行</span>
              </button>
            </div>
          </div>

          <!-- Idle Summary -->
          <div v-else class="agent-liquid-glass-static rounded-2xl px-4 py-3 flex items-center justify-between gap-3">
            <div class="flex items-center gap-2 min-w-0">
              <span class="material-symbols-outlined text-[16px] text-studio-accent">task_alt</span>
              <span class="text-xs text-studio-muted truncate">{{ session.summaryText }}</span>
            </div>
            <span class="font-mono text-[11px] text-studio-muted shrink-0">{{ formatTime(session.updatedAt) }}</span>
          </div>
        </div>

        <!-- Todo / Plan Progress Strip -->
        <div v-if="session.todos.length > 0" class="rounded-xl border border-studio-border bg-studio-panel/65 px-4 py-2.5 flex flex-col gap-1.5">
          <div class="text-[11px] font-semibold text-studio-muted flex items-center gap-1.5">
            <span class="material-symbols-outlined text-[14px] text-studio-accent">checklist</span>
            <span>执行计划 ({{ session.todos.filter(t => t.status === 'completed').length }}/{{ session.todos.length }})</span>
          </div>
          <div class="flex flex-wrap gap-2">
            <span
              v-for="(todo, i) in session.todos"
              :key="i"
              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px]"
              :class="todo.status === 'completed'
                ? 'border-studio-accent/35 bg-studio-accent-soft text-studio-accent'
                : todo.status === 'in_progress'
                  ? 'border-studio-accent/50 bg-studio-accent-soft text-studio-ink'
                  : 'border-studio-border bg-studio-bg/60 text-studio-muted'"
            >
              <span class="material-symbols-outlined text-[13px]">
                {{ todo.status === 'completed' ? 'check_circle' : todo.status === 'in_progress' ? 'pending' : 'radio_button_unchecked' }}
              </span>
              <span>{{ todo.content }}</span>
            </span>
          </div>
        </div>

        <!-- Initial History Loading State -->
        <div
          v-if="session.historyLoading && !session.historyLoaded"
          class="py-16 flex flex-col items-center justify-center gap-3 text-studio-muted"
        >
          <div class="agent-liquid-glass-static rounded-2xl px-6 py-4 flex items-center gap-3">
            <span class="material-symbols-outlined text-[20px] text-studio-accent animate-spin">progress_activity</span>
            <span class="text-sm text-studio-ink">正在读取历史会话…</span>
          </div>
        </div>

        <!-- History Load Error -->
        <div
          v-else-if="session.historyError && !session.historyLoaded"
          class="py-12 flex flex-col items-center justify-center gap-3"
        >
          <div class="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center gap-3">
            <span>读取历史会话失败：{{ session.historyError }}</span>
            <button
              type="button"
              class="px-2.5 py-1 rounded-lg border border-rose-400/40 text-rose-100 hover:bg-rose-500/20 shrink-0"
              @click="store.openSession(session.serverId, session.sessionId)"
            >
              重试
            </button>
          </div>
        </div>

        <!-- Load Older History Button -->
        <div v-if="session.hasMoreHistory" class="flex justify-center">
          <button
            type="button"
            :disabled="session.historyLoading"
            class="px-3 py-1 rounded-full border border-studio-border bg-studio-panel text-xs text-studio-muted hover:text-studio-ink disabled:opacity-60 inline-flex items-center gap-1.5"
            @click="store.loadOlderHistory()"
          >
            <span
              v-if="session.historyLoading"
              class="material-symbols-outlined text-[14px] text-studio-accent animate-spin"
            >
              progress_activity
            </span>
            <span>{{ session.historyLoading ? '正在读取更早历史…' : '加载更早历史消息' }}</span>
          </button>
        </div>

        <!-- Chat Messages -->
        <div class="flex flex-col gap-4">
          <template v-for="m in session.messages" :key="m.id">
            <!-- User Bubble -->
            <div v-if="m.role === 'user'" class="self-end max-w-[80%] flex flex-col items-end gap-1">
              <div class="bg-studio-accent text-studio-on-accent font-medium rounded-2xl rounded-tr-sm px-4 py-2.5 text-sm leading-relaxed">
                <span v-if="m.isSteer" class="inline-block mr-1.5 px-1.5 py-0.5 rounded bg-slate-950/20 text-[10px] font-mono">STEER</span>
                {{ m.text }}
              </div>
              <span class="font-mono text-[10px] text-studio-muted px-1">你 · {{ formatTime(m.time) }}</span>
            </div>

            <!-- System Notice -->
            <div
              v-else-if="m.role === 'system-notice'"
              class="self-center max-w-[90%] rounded-xl px-3.5 py-2 text-xs border"
              :class="m.noticeKind === 'error'
                ? 'bg-rose-500/10 border-rose-500/35 text-rose-200'
                : 'bg-amber-500/10 border-amber-500/35 text-amber-200'"
            >
              {{ m.text }}
            </div>

            <!-- Assistant Bubble -->
            <div v-else class="self-start max-w-[88%] flex flex-col items-start gap-1.5">
              <div class="agent-liquid-glass-static rounded-2xl rounded-tl-sm px-4 py-3 text-sm text-studio-ink leading-relaxed flex flex-col gap-2.5 w-full">
                <!-- Collapsible Reasoning -->
                <div v-if="m.reasoning" class="rounded-xl border border-studio-border/80 bg-studio-bg/55 overflow-hidden">
                  <button
                    type="button"
                    class="w-full px-3 py-1.5 flex items-center justify-between text-[11px] text-studio-muted hover:text-studio-ink"
                    @click="expandedReasoning[m.id] = !expandedReasoning[m.id]"
                  >
                    <span class="inline-flex items-center gap-1.5">
                      <span class="material-symbols-outlined text-[14px] text-studio-accent">psychology</span>
                      <span>思考过程 (Reasoning)</span>
                    </span>
                    <span class="material-symbols-outlined text-[15px]">
                      {{ expandedReasoning[m.id] ? 'expand_less' : 'expand_more' }}
                    </span>
                  </button>
                  <div v-if="expandedReasoning[m.id]" class="px-3 pb-2.5 text-xs text-studio-muted whitespace-pre-wrap border-t border-studio-border/50 pt-2">
                    {{ m.reasoning }}
                  </div>
                </div>

                <!-- Tool Calls -->
                <div v-if="m.toolCalls && m.toolCalls.length > 0" class="flex flex-col gap-1.5">
                  <div
                    v-for="tc in m.toolCalls"
                    :key="tc.callId"
                    class="rounded-xl border border-studio-border/80 bg-studio-bg/65 overflow-hidden"
                  >
                    <button
                      type="button"
                      class="w-full px-3 py-1.5 flex items-center justify-between text-xs"
                      @click="expandedTools[tc.callId] = !expandedTools[tc.callId]"
                    >
                      <span class="inline-flex items-center gap-2 font-mono text-[11px]">
                        <span
                          class="w-1.5 h-1.5 rounded-full"
                          :class="tc.status === 'running' ? 'bg-studio-accent animate-ping' : tc.status === 'failed' ? 'bg-rose-400' : 'bg-studio-accent'"
                        />
                        <span class="text-studio-ink">{{ tc.name }}</span>
                        <span class="text-studio-muted">{{ tc.status }}</span>
                      </span>
                      <span class="material-symbols-outlined text-[15px] text-studio-muted">
                        {{ expandedTools[tc.callId] ? 'expand_less' : 'expand_more' }}
                      </span>
                    </button>
                    <div v-if="expandedTools[tc.callId]" class="px-3 pb-2.5 pt-2 border-t border-studio-border/50 flex flex-col gap-1.5 font-mono text-[11px]">
                      <div class="text-studio-muted">Args: {{ tc.argumentsRaw }}</div>
                      <div v-if="tc.output" :class="tc.isError ? 'text-rose-300' : 'text-studio-ink'" class="whitespace-pre-wrap break-all">
                        {{ tc.output }}
                      </div>
                    </div>
                  </div>
                </div>

                <!-- Rendered Assistant Markdown -->
                <div
                  v-if="m.text"
                  class="dsh-markdown text-sm text-studio-ink"
                  v-html="renderSafeMarkdown(m.text)"
                />
              </div>
              <span class="font-mono text-[10px] text-studio-muted px-1">
                {{ session.serverName }} · {{ formatTime(m.time) }}
              </span>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- Bottom Composer + QueueDock -->
    <form :inert="store.isDrawerOpen" class="mobile-safe-bottom shrink-0 border-t border-studio-border bg-studio-panel/80 p-3 backdrop-blur-md md:p-4" @submit.prevent="handleSubmitPrompt">
      <div class="max-w-3xl mx-auto flex flex-col gap-2.5">
        <!-- QueueDock -->
        <div v-if="session.queue.length > 0" class="max-md:max-h-[min(8rem,24dvh)] max-md:overflow-y-auto max-md:overscroll-contain rounded-xl border border-studio-border bg-studio-bg/85 p-2.5 flex flex-col gap-1.5">
          <div class="text-[11px] font-semibold text-studio-muted flex items-center justify-between">
            <span>排队消息 ({{ session.queue.length }})</span>
          </div>
          <div
            v-for="item in session.queue"
            :key="item.id"
            class="flex items-center justify-between gap-2 text-xs bg-studio-panel px-2.5 py-1.5 rounded-lg border border-studio-border/70"
          >
            <input
              v-if="editingQueueId === item.id"
              v-model="editingQueueText"
              class="min-w-0 flex-1 aurora-surface border border-studio-accent rounded px-2 py-0.5 text-base md:text-xs text-studio-ink focus:outline-none"
              @keyup.enter="saveEditQueue(item.id)"
            />
            <span v-else class="min-w-0 truncate text-studio-ink">{{ item.text }}</span>

            <div class="flex items-center gap-1.5 shrink-0">
              <button
                v-if="editingQueueId === item.id"
                type="button"
                class="max-md:min-h-9 text-[11px] text-studio-accent hover:underline"
                @click="saveEditQueue(item.id)"
              >
                保存
              </button>
              <button
                v-else
                type="button"
                class="max-md:min-h-9 text-[11px] text-studio-muted hover:text-studio-ink"
                @click="startEditQueue(item.id, item.text)"
              >
                编辑
              </button>
              <button
                type="button"
                class="max-md:min-h-9 text-[11px] text-studio-accent hover:underline"
                @click="store.updateQueueItem(item.id, { kind: 'steer' })"
              >
                Steer
              </button>
              <button
                type="button"
                class="max-md:min-h-9 text-[11px] text-rose-300 hover:underline"
                @click="store.updateQueueItem(item.id, { kind: 'remove' })"
              >
                删除
              </button>
            </div>
          </div>
        </div>

        <!-- Quick Prompts -->
        <div class="flex items-center gap-1.5 overflow-x-auto overscroll-x-contain md:flex-wrap">
          <button
            v-for="p in quickPrompts"
            :key="p"
            type="button"
            class="shrink-0 px-2.5 py-1 max-md:min-h-8 rounded-full border border-studio-border bg-studio-panel/70 text-[11px] text-studio-muted hover:text-studio-ink hover:border-studio-accent/50 transition-colors"
            @click="promptText = p; inputEl?.focus()"
          >
            {{ p }}
          </button>
        </div>

        <!-- Input Bar -->
        <div class="rounded-xl border border-studio-border aurora-surface p-2 flex items-center gap-2 focus-within:border-studio-accent transition-colors">
          <button
            v-if="session.running"
            type="button"
            class="mobile-tap px-2 py-1 rounded-lg border text-[11px] shrink-0 transition-colors"
            :class="sendMode === 'steer'
              ? 'border-studio-accent bg-studio-accent-soft text-studio-accent'
              : 'border-studio-border text-studio-muted hover:text-studio-ink'"
            title="切换排队发送或中途插话"
            @click="sendMode = sendMode === 'queue' ? 'steer' : 'queue'"
          >
            {{ sendMode === 'steer' ? '中途插话' : '排队发送' }}
          </button>

          <input
            ref="inputEl"
            v-model="promptText"
            type="text"
            enterkeyhint="send"
            aria-label="发送消息"
            :placeholder="session.running ? '发送排队消息或切换插话…' : '输入消息或 /指令…'"
            class="min-w-0 flex-1 border-0 bg-transparent text-base md:text-sm text-studio-ink placeholder:text-studio-muted focus:ring-0 focus:outline-none px-1"
          />

          <button
            type="submit"
            class="mobile-tap inline-flex items-center gap-1 px-2.5 py-1.5 md:px-3.5 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90 shrink-0"
          >
            <span class="material-symbols-outlined text-[15px]">arrow_upward</span>
            <span>{{ session.running && sendMode === 'steer' ? '插话' : '发送' }}</span>
          </button>
        </div>
      </div>
    </form>

    <!-- Session switcher: bottom sheet on mobile, right drawer on desktop. -->
    <div
      v-if="store.isDrawerOpen"
      class="absolute inset-0 bg-black/45 backdrop-blur-[2px] z-20 transition-opacity"
      @click="store.isDrawerOpen = false"
    />
    <Transition name="session-switcher">
      <aside
        v-if="store.isDrawerOpen"
        id="session-switcher"
        role="dialog"
        aria-label="跨服务器会话切换"
        class="mobile-safe-bottom absolute inset-x-0 bottom-0 z-30 flex h-[min(85%,40rem)] min-h-0 flex-col rounded-t-2xl border-t border-studio-border bg-studio-panel/95 shadow-2xl backdrop-blur-2xl md:inset-x-auto md:inset-y-0 md:right-0 md:h-auto md:w-80 md:max-w-[85%] md:rounded-none md:border-t-0 md:border-l"
      >
        <div class="px-4 py-3.5 border-b border-studio-border flex items-center justify-between gap-2 shrink-0">
          <div class="flex items-center gap-2">
            <span class="material-symbols-outlined text-[18px] text-studio-accent">hub</span>
            <span class="text-xs font-semibold text-studio-ink">跨服务器会话切换</span>
            <span class="font-mono text-[10px] text-studio-muted px-1.5 py-0.5 rounded-full bg-studio-bg border border-studio-border">
              {{ store.sessions.length }}
            </span>
          </div>
          <button
            ref="closeSwitcherButton"
            type="button"
            aria-label="关闭会话切换抽屉"
            class="mobile-tap size-7 rounded-lg text-studio-muted hover:text-studio-ink hover:bg-studio-bg flex items-center justify-center transition-colors"
            @click="store.isDrawerOpen = false"
          >
            <svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </div>

        <div class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain p-3">
          <button
            v-for="item in store.sessions"
            :key="item.key"
            type="button"
            class="w-full text-left rounded-xl p-3 border transition-all flex flex-col gap-2"
            :class="item.key === session.key
              ? 'bg-studio-accent-soft border-studio-accent/60 shadow-sm'
              : 'agent-liquid-glass border-studio-border/80 hover:border-studio-accent/45'"
            @click="store.openSession(item.serverId, item.sessionId); store.isDrawerOpen = false"
          >
            <div class="flex items-start justify-between gap-2">
              <div class="flex items-center gap-2.5 min-w-0">
                <div
                  class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                  :class="item.key === session.key ? 'bg-studio-accent text-studio-on-accent' : 'bg-studio-accent-soft text-studio-accent'"
                >
                  <span class="material-symbols-outlined text-[16px]">{{ item.icon }}</span>
                </div>
                <div class="min-w-0">
                  <div class="text-xs font-semibold text-studio-ink truncate">
                    {{ item.title || `Session ${item.sessionId.slice(0, 8)}` }}
                  </div>
                  <div class="text-[10px] text-studio-muted truncate">
                    {{ item.serverName }} · {{ item.modelLabel }}
                  </div>
                </div>
              </div>
              <span
                class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                :class="badgeClass(item.statusCategory)"
              >
                <StatusDot :status="item.statusCategory" />
                <span>{{ statusText(item.statusCategory) }}</span>
              </span>
            </div>
            <p class="text-[11px] text-studio-muted line-clamp-2 leading-relaxed">{{ item.summaryText }}</p>
          </button>
        </div>
      </aside>
    </Transition>
  </section>
</template>


<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .session-switcher-enter-active,
  .session-switcher-leave-active { transition: transform 200ms ease-out; }
  .session-switcher-enter-from,
  .session-switcher-leave-to { transform: translateY(100%); }

  @media (width >= 48rem) {
    .session-switcher-enter-from,
    .session-switcher-leave-to { transform: translateX(100%); }
  }
}
</style>
