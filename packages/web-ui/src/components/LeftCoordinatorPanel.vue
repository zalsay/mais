<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import type { HubSessionView } from '../types.js'

defineProps<{ mobileOpen: boolean }>()
const emit = defineEmits<{ close: []; openSession: [] }>()

const store = useHubStore()
const inputText = ref('')
const anchorEl = ref<HTMLElement | null>(null)
const threadEl = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const composer = ref<HTMLInputElement | null>(null)

function openSession(session: HubSessionView): void {
  emit('openSession')
  void store.openSession(session.serverId, session.sessionId)
}

const runningWorkCards = computed(() =>
  store.sessions.filter(
    s => s.statusCategory === 'running' && store.coordinatorDispatchedKeys.has(s.key),
  ),
)

function agentLabel(s: HubSessionView): string {
  return s.agentPreset ? `${s.serverName} / ${s.agentPreset}` : s.serverName
}

function submitDispatch(): void {
  const val = inputText.value.trim()
  if (!val || store.coordinatorBusy) return
  inputText.value = ''
  void store.sendCoordinatorDispatch(val)
}

watch(() => [store.coordinatorMessages.length, store.coordinatorMessages.at(-1)?.text], () => {
  if (threadEl.value) threadEl.value.scrollTop = threadEl.value.scrollHeight
}, { flush: 'post' })

defineExpose({
  anchorEl,
  focusCloseButton: () => closeButton.value?.focus(),
  focusComposer: () => composer.value?.focus(),
})
</script>

<template>
  <aside
    id="coordinator-panel"
    :role="mobileOpen ? 'dialog' : undefined"
    :aria-modal="mobileOpen || undefined"
    aria-label="Agent 协调"
    class="min-h-0 shrink-0 flex-col border-studio-border card-surface md:static md:z-10 md:flex md:h-auto md:max-h-none md:w-80 md:rounded-none md:border-0 md:border-r md:shadow-none lg:w-96"
    :class="mobileOpen ? 'absolute inset-x-0 bottom-0 z-40 flex h-[min(78%,40rem)] rounded-t-2xl border-t shadow-xl' : 'hidden'"
  >
    <div class="flex shrink-0 items-center justify-between border-b border-studio-border px-4 py-1 md:hidden">
      <h2 class="text-sm font-semibold">Agent 协调</h2>
      <button ref="closeButton" type="button" aria-label="关闭协调面板" class="mobile-tap grid place-items-center rounded-lg text-studio-muted hover:text-studio-ink" @click="emit('close')">
        <svg aria-hidden="true" class="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>
    </div>
    <!-- Coordinator Chat Thread -->
    <div ref="threadEl" class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]">
      <template v-for="msg in store.coordinatorMessages" :key="msg.id">
        <div
          v-if="msg.role === 'user'"
          class="self-end max-w-[85%] bg-studio-bg border border-studio-border rounded-xl px-3.5 py-2.5 text-sm text-studio-ink"
        >
          {{ msg.text }}
        </div>
        <div v-else class="flex flex-col gap-2 text-sm text-studio-ink leading-relaxed">
          <div v-if="msg.badge" class="flex items-center gap-1.5 text-xs text-studio-muted">
            <span class="material-symbols-outlined text-[15px] text-studio-accent">auto_awesome</span>
            <span>{{ msg.badge }}</span>
          </div>
          <p class="whitespace-pre-wrap">
            {{ msg.text }}
            <span
              v-for="mention in msg.mentions ?? []"
              :key="mention"
              class="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded bg-studio-accent-soft text-studio-accent text-xs font-medium"
            >
              {{ mention }}
            </span>
          </p>
        </div>
      </template>

      <!-- Running Agent Status Cards (shown after composer dispatch while agent is running) -->
      <div v-if="runningWorkCards.length > 0" ref="anchorEl" class="flex flex-col gap-2">
        <button
          v-for="s in runningWorkCards"
          :key="s.key"
          type="button"
          class="thinking-glass rounded-xl p-3 flex flex-col gap-1 text-left w-full"
          @click="openSession(s)"
        >
          <div class="relative z-10 flex items-center gap-2">
            <span class="w-2 h-2 rounded-full bg-studio-accent animate-pulse shrink-0" />
            <span class="text-xs font-semibold text-studio-ink truncate">Agent 正在工作</span>
          </div>
          <div class="relative z-10 text-xs text-studio-muted truncate pl-4">
            {{ agentLabel(s) }} · {{ s.title || `Session ${s.sessionId.slice(0, 8)}` }}
          </div>
        </button>
      </div>
    </div>

    <!-- Bottom Dispatch Composer -->
    <form class="mobile-safe-bottom shrink-0 border-t border-studio-border bg-transparent p-3" @submit.prevent="submitDispatch">
      <div class="rounded-xl border border-studio-border aurora-surface p-2.5 flex items-center gap-2 focus-within:border-studio-accent transition-colors">
        <input
          ref="composer"
          v-model="inputText"
          type="text"
          :placeholder="store.coordinatorBusy ? '主 Agent 正在处理…' : '向主 Agent 发送消息…'"
          aria-label="向 Agent 发送指令"
          class="min-w-0 flex-1 border-0 bg-transparent text-base md:text-sm text-studio-ink placeholder:text-studio-muted focus:ring-0 focus:outline-none p-0"
        />
        <button
          type="submit"
          aria-label="发送"
          :disabled="store.coordinatorBusy"
          class="mobile-tap size-7 rounded-lg bg-studio-accent text-studio-on-accent flex items-center justify-center hover:opacity-90 disabled:opacity-40 shrink-0"
        >
          <span class="material-symbols-outlined text-[16px]">arrow_upward</span>
        </button>
      </div>
    </form>
  </aside>
</template>
