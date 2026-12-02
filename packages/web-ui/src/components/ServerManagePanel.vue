<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useHubStore } from '../stores/hubStore.js'

const emit = defineEmits<{
  openAddNode: []
}>()

const store = useHubStore()

const editingId = ref<string | null>(null)
const draftName = ref('')
const confirmRemoveId = ref<string | null>(null)
const busyId = ref<string | null>(null)
const errorMsg = ref('')

const onlineCount = computed(() => store.nodes.filter(n => n.status === 'online').length)

onMounted(() => {
  editingId.value = null
  confirmRemoveId.value = null
  errorMsg.value = ''
  void store.refreshAll()
})

function startRename(serverId: string, currentName: string): void {
  confirmRemoveId.value = null
  editingId.value = serverId
  draftName.value = currentName
  errorMsg.value = ''
}

function cancelRename(): void {
  editingId.value = null
  draftName.value = ''
}

async function submitRename(serverId: string): Promise<void> {
  const next = draftName.value.trim()
  if (!next) return
  busyId.value = serverId
  errorMsg.value = ''
  try {
    await store.renameServer(serverId, next)
    editingId.value = null
    draftName.value = ''
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    busyId.value = null
  }
}

async function confirmRemove(serverId: string): Promise<void> {
  busyId.value = serverId
  errorMsg.value = ''
  try {
    await store.removeServer(serverId)
    confirmRemoveId.value = null
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    busyId.value = null
  }
}
</script>

<template>
  <div class="max-w-3xl mx-auto flex flex-col gap-5">
    <div class="flex items-center justify-between gap-3">
      <p class="text-xs text-studio-muted">
        已接入 {{ store.nodes.length }} 台 · 在线 {{ onlineCount }} 台
      </p>
      <button
        type="button"
        class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-studio-border bg-studio-panel text-xs text-studio-ink hover:border-studio-accent/50 transition-colors"
        @click="emit('openAddNode')"
      >
        <span class="material-symbols-outlined text-[15px]">add</span>
        <span>接入服务器</span>
      </button>
    </div>

    <p v-if="errorMsg" class="text-xs text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2">
      {{ errorMsg }}
    </p>

    <div v-if="store.nodes.length === 0" class="rounded-2xl border border-studio-border bg-studio-panel py-12 text-center flex flex-col items-center gap-3 text-studio-muted">
      <span class="material-symbols-outlined text-[32px] text-studio-accent">dns</span>
      <p class="text-xs">暂无已接入的服务器</p>
      <button
        type="button"
        class="px-3.5 py-1.5 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90"
        @click="emit('openAddNode')"
      >
        立即接入
      </button>
    </div>

    <div v-else class="flex flex-col gap-3">
      <div
        v-for="node in store.nodes"
        :key="node.serverId"
        class="rounded-2xl border border-studio-border bg-studio-panel p-4 flex flex-col gap-2.5"
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="flex-1 min-w-0">
            <form
              v-if="editingId === node.serverId"
              class="flex items-center gap-2"
              @submit.prevent="submitRename(node.serverId)"
            >
              <input
                v-model="draftName"
                type="text"
                maxlength="100"
                autofocus
                placeholder="输入新的显示名称"
                class="flex-1 min-w-0 rounded-lg border border-studio-accent/60 aurora-surface px-2.5 py-1 text-xs text-studio-ink focus:outline-none"
                @keydown.esc.prevent="cancelRename"
              />
              <button
                type="submit"
                :disabled="busyId === node.serverId || !draftName.trim()"
                class="px-2.5 py-1 rounded-lg bg-studio-accent text-studio-on-accent text-[11px] font-semibold disabled:opacity-50 shrink-0"
              >
                保存
              </button>
              <button
                type="button"
                class="px-2.5 py-1 rounded-lg border border-studio-border text-[11px] text-studio-muted hover:text-studio-ink shrink-0"
                @click="cancelRename"
              >
                取消
              </button>
            </form>

            <div v-else class="flex items-center gap-2 flex-wrap">
              <span
                class="w-2 h-2 rounded-full shrink-0"
                :class="node.status === 'online'
                  ? 'bg-studio-accent'
                  : node.status === 'connecting'
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-rose-400'"
              />
              <span class="text-sm font-medium text-studio-ink truncate">{{ node.displayName }}</span>
              <span
                class="text-[10px] px-1.5 py-0.5 rounded border shrink-0"
                :class="node.status === 'online'
                  ? 'bg-studio-accent-soft text-studio-accent border-studio-accent/35'
                  : node.status === 'connecting'
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    : 'bg-rose-500/15 text-rose-300 border-rose-500/30'"
              >
                {{ node.status === 'online' ? '已连接' : node.status === 'connecting' ? '连接中' : '已离线' }}
              </span>
              <span class="font-mono text-[10px] px-1.5 py-0.5 rounded bg-studio-bg border border-studio-border/60 text-studio-muted">
                {{ node.serverId }}
              </span>
            </div>

            <div class="mt-1.5 flex items-center gap-3 text-[11px] text-studio-muted flex-wrap">
              <span>{{ node.transport === 'reverse' ? '反向隧道' : '地址直连' }}</span>
              <span v-if="node.rttMs !== undefined" class="font-mono">{{ node.rttMs }}ms</span>
              <span v-if="node.lastSeenAt">最近活跃：{{ new Date(node.lastSeenAt).toLocaleString() }}</span>
            </div>
            <p v-if="node.lastError" class="mt-1 text-[11px] text-rose-300 break-all">
              {{ node.lastError }}
            </p>
          </div>

          <div v-if="editingId !== node.serverId" class="flex items-center gap-2 shrink-0">
            <button
              type="button"
              class="px-2.5 py-1 rounded-lg border border-studio-border text-[11px] text-studio-ink hover:border-studio-accent/50 transition-colors"
              :disabled="busyId === node.serverId"
              @click="startRename(node.serverId, node.displayName)"
            >
              修改名称
            </button>

            <template v-if="confirmRemoveId === node.serverId">
              <button
                type="button"
                class="px-2.5 py-1 rounded-lg bg-rose-500/20 border border-rose-500/50 text-[11px] text-rose-200 hover:bg-rose-500/30"
                :disabled="busyId === node.serverId"
                @click="confirmRemove(node.serverId)"
              >
                确认移除
              </button>
              <button
                type="button"
                class="px-2 py-1 rounded-lg border border-studio-border text-[11px] text-studio-muted hover:text-studio-ink"
                :disabled="busyId === node.serverId"
                @click="confirmRemoveId = null"
              >
                取消
              </button>
            </template>
            <button
              v-else
              type="button"
              class="px-2.5 py-1 rounded-lg border border-rose-500/35 text-[11px] text-rose-300 hover:bg-rose-500/15 transition-colors"
              :disabled="busyId === node.serverId"
              @click="confirmRemoveId = node.serverId"
            >
              移除连接
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
