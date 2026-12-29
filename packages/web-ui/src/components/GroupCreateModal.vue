<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import type { GroupContextMode, GroupInfo } from '../api/groupChat.js'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{
  close: []
  created: [groupId: string]
}>()

const store = useHubStore()
const groupName = ref('')
const selectedShareIds = ref<string[]>([])
const dedicatedShareIds = ref<string[]>([])
const submitting = ref(false)
const errorText = ref('')

const candidates = computed(() => store.maisBotSessions.map(bot => ({
  bot,
  nodeName: store.nodes.find(n => n.serverId === bot.serverId)?.displayName || bot.serverId,
  displayName: bot.alias || bot.label || bot.sessionId,
  roleLabel: bot.role || '已加入 Bot',
})))

watch(() => props.open, (open) => {
  if (!open) return
  groupName.value = ''
  selectedShareIds.value = []
  dedicatedShareIds.value = []
  submitting.value = false
  errorText.value = ''
  void store.refreshMaisBotSessions()
})

function isChecked(shareId: string): boolean {
  return selectedShareIds.value.includes(shareId)
}

function toggleMember(shareId: string, canSend: boolean): void {
  if (!canSend || submitting.value) return
  if (isChecked(shareId)) {
    selectedShareIds.value = selectedShareIds.value.filter(id => id !== shareId)
    dedicatedShareIds.value = dedicatedShareIds.value.filter(id => id !== shareId)
  } else {
    if (selectedShareIds.value.length >= 20) return
    selectedShareIds.value = [...selectedShareIds.value, shareId]
  }
}

function isDedicated(shareId: string): boolean {
  return dedicatedShareIds.value.includes(shareId)
}

function toggleDedicated(shareId: string): void {
  if (submitting.value) return
  dedicatedShareIds.value = isDedicated(shareId)
    ? dedicatedShareIds.value.filter(id => id !== shareId)
    : [...dedicatedShareIds.value, shareId]
}

const canSubmit = computed(() => {
  const name = groupName.value.trim()
  return Boolean(name && name.length <= 60 && selectedShareIds.value.length >= 1 && selectedShareIds.value.length <= 20 && !submitting.value)
})

async function submit(): Promise<void> {
  if (!canSubmit.value) return
  submitting.value = true
  errorText.value = ''
  try {
    const members = selectedShareIds.value.map(shareId => ({
      shareId,
      contextMode: (isDedicated(shareId) ? 'dedicated' : 'original') as GroupContextMode,
    }))
    const group: GroupInfo = await store.groupChat.createGroup({ name: groupName.value.trim(), members })
    emit('created', group.groupId)
    emit('close')
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : '创建群聊失败'
    submitting.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="group-create-dialog fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4"
      @click.self="!submitting && emit('close')"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="新建群聊"
        class="w-full sm:max-w-lg max-h-[92dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-studio-border bg-studio-bg text-studio-ink shadow-2xl"
      >
        <div class="flex items-center justify-between border-b border-studio-border/70 px-4 py-3">
          <h3 class="text-base font-semibold">新建群聊</h3>
          <button type="button" aria-label="关闭新建群聊" class="mobile-tap rounded-lg text-studio-muted hover:text-studio-ink" :disabled="submitting" @click="emit('close')">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>

        <div class="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-4">
          <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
            <span>群名</span>
            <input
              v-model="groupName"
              type="text"
              maxlength="60"
              class="rounded-xl border border-studio-border bg-studio-panel/60 px-3 py-2 text-sm text-studio-ink outline-none focus:border-studio-accent"
              placeholder="例如：0.0.5 发布评估"
              :disabled="submitting"
            />
          </label>

          <div class="flex items-center gap-3 rounded-xl border border-studio-border/70 bg-studio-panel/40 px-3 py-2.5">
            <span class="material-symbols-outlined text-studio-accent">support_agent</span>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium">主 Bot</div>
              <div class="text-xs text-studio-muted">固定主持人 · 负责分工、追问与总结</div>
            </div>
            <span class="rounded-full bg-studio-accent/15 px-2 py-0.5 text-[11px] text-studio-accent">主持</span>
          </div>

          <div class="flex flex-col gap-2">
            <div class="flex items-center justify-between text-xs text-studio-muted">
              <span>选择团队 Bot（{{ selectedShareIds.length }}/20）</span>
              <button type="button" class="text-studio-accent" :disabled="submitting" @click="store.refreshMaisBotSessions()">刷新名单</button>
            </div>
            <p v-if="!candidates.length" class="rounded-xl border border-dashed border-studio-border p-3 text-xs text-studio-muted">
              暂无已加入的团队 Bot。请先在「邀请更多 Bot」中加入会话。
            </p>
            <div
              v-for="item in candidates"
              :key="item.bot.shareId"
              class="rounded-xl border border-studio-border/70 bg-studio-panel/40 px-3 py-2.5 flex flex-col gap-2"
              :class="{ 'opacity-60': !item.bot.canSend }"
            >
              <label class="flex items-center gap-3 cursor-pointer" :class="{ 'cursor-not-allowed': !item.bot.canSend }">
                <input
                  type="checkbox"
                  :checked="isChecked(item.bot.shareId)"
                  :disabled="!item.bot.canSend || submitting"
                  :aria-label="`选择 ${item.displayName}`"
                  @change="toggleMember(item.bot.shareId, item.bot.canSend)"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="truncate text-sm font-medium">{{ item.displayName }}</span>
                    <span class="rounded-md bg-studio-border/40 px-1.5 py-0.5 text-[11px] text-studio-muted">{{ item.roleLabel }}</span>
                  </div>
                  <div class="mt-0.5 text-xs text-studio-muted">{{ item.nodeName }} · {{ item.bot.sessionId }}</div>
                </div>
                <div class="flex shrink-0 flex-col items-end gap-1 text-[11px]">
                  <span :class="item.bot.online ? 'text-emerald-500' : 'text-studio-muted'">{{ item.bot.online ? '在线' : '离线' }}</span>
                  <span :class="item.bot.canSend ? 'text-studio-muted' : 'text-amber-500'">{{ item.bot.canSend ? '可发送' : '不可发送' }}</span>
                </div>
              </label>
              <label v-if="isChecked(item.bot.shareId)" class="ml-7 flex items-center gap-2 text-xs text-studio-muted cursor-pointer">
                <input
                  type="checkbox"
                  :checked="isDedicated(item.bot.shareId)"
                  :disabled="submitting"
                  @change="toggleDedicated(item.bot.shareId)"
                />
                <span>专为本群新建上下文（不复用原会话历史）</span>
              </label>
            </div>
          </div>

          <div class="rounded-xl border border-studio-border/70 bg-studio-panel/50 p-3 text-xs leading-relaxed text-studio-muted space-y-2">
            <p>发送群消息即允许主 Bot 在本群内按需点名，可用 @ 限定范围。</p>
            <p>点名问题会写入该 Bot 原会话（含群名与议题文字），相关回复会展示在群里；原会话的既有读者可见，原会话此前的上下文也可能影响答复。勾选「专为本群新建上下文」的成员则使用独立会话。</p>
          </div>

          <p v-if="errorText" role="alert" class="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">{{ errorText }}</p>
        </div>

        <div class="flex items-center justify-end gap-2 border-t border-studio-border/70 px-4 py-3">
          <button type="button" class="rounded-xl px-3 py-2 text-sm text-studio-muted hover:text-studio-ink" :disabled="submitting" @click="emit('close')">取消</button>
          <button
            type="button"
            class="rounded-xl bg-studio-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            :disabled="!canSubmit"
            @click="submit"
          >
            {{ submitting ? '创建中…' : '创建群聊' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
