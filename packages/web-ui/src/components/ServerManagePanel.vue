<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import {
  BOT_COLOR_PRESETS,
  BOT_SHAPES,
  isHexColor,
  nodeAvatarBoxStyle,
  nodeSwatchCss,
  resolveBotColor,
  resolveBotShape,
} from '../utils/botCatalog.js'
import BotIcon from './BotIcon.vue'

const emit = defineEmits<{
  openAddNode: []
}>()

const store = useHubStore()

const editingId = ref<string | null>(null)
const draftName = ref('')
const customizingId = ref<string | null>(null)
const confirmRemoveId = ref<string | null>(null)
const busyId = ref<string | null>(null)
const errorMsg = ref('')
const updateNotice = ref('')
const updateBusy = ref(false)

const onlineCount = computed(() => store.nodes.filter(n => n.status === 'online').length)

onMounted(() => {
  editingId.value = null
  customizingId.value = null
  confirmRemoveId.value = null
  errorMsg.value = ''
  if (!store.nodesLoading) {
    void store.refreshNodes().catch(error => {
      errorMsg.value = error instanceof Error ? error.message : String(error)
    })
  }
})

function toggleCustomize(serverId: string): void {
  confirmRemoveId.value = null
  editingId.value = null
  errorMsg.value = ''
  customizingId.value = customizingId.value === serverId ? null : serverId
}

async function applyAppearance(
  serverId: string,
  patch: { readonly botShape?: string | null; readonly botColor?: string | null },
): Promise<void> {
  busyId.value = serverId
  errorMsg.value = ''
  try {
    await store.updateServerAppearance(serverId, patch)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    busyId.value = null
  }
}

function isColorActive(nodeColor: string | undefined, presetId: string): boolean {
  const current = nodeColor?.trim() ?? ''
  if (!presetId) return !current
  return current.toLowerCase() === presetId.toLowerCase()
}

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

async function setSubBots(serverId: string, enabled: boolean): Promise<void> {
  busyId.value = serverId
  errorMsg.value = ''
  try {
    await store.setServerSubBots(serverId, enabled)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    busyId.value = null
  }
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

async function notifyAcpPluginUpdate(): Promise<void> {
  updateBusy.value = true
  updateNotice.value = ''
  errorMsg.value = ''
  try {
    const result = await store.notifyAcpPluginUpdate()
    const failures = result.failed.length
    updateNotice.value = `目标版本 ${result.targetVersion}：已为 ${result.notified.length} 台旧版节点创建更新会话，${result.upToDate} 台已是当前版本，${failures} 台未能启动。`
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error)
  } finally {
    updateBusy.value = false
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
        <span class="material-symbols-outlined">add</span>
        <span>接入服务器</span>
      </button>
      <button
        v-if="store.currentUser?.role === 'admin'"
        type="button"
        class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-studio-accent/40 bg-studio-accent-soft text-xs text-studio-accent hover:border-studio-accent transition-colors disabled:opacity-50"
        :disabled="updateBusy"
        @click="notifyAcpPluginUpdate"
      >
        <span class="material-symbols-outlined" :class="updateBusy ? 'motion-safe:animate-spin' : undefined">{{ updateBusy ? 'progress_activity' : 'system_update_alt' }}</span>
        <span>{{ updateBusy ? '正在创建更新会话…' : '通知 ACP 插件更新' }}</span>
      </button>
    </div>

    <p v-if="updateNotice" role="status" class="text-xs text-studio-accent bg-studio-accent-soft border border-studio-accent/30 rounded-lg px-3 py-2">
      {{ updateNotice }}
    </p>
    <p v-if="errorMsg" class="text-xs text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2">
      {{ errorMsg }}
    </p>

    <p v-if="store.nodesLoading" role="status" class="flex items-center justify-center gap-2 py-12 text-xs text-studio-muted">
      <span aria-hidden="true" class="material-symbols-outlined motion-safe:animate-spin">progress_activity</span>
      正在加载服务器…
    </p>
    <p v-else-if="store.nodes.length === 0 && store.connectionError" role="alert" class="text-xs text-rose-300">{{ store.connectionError }}</p>
    <div v-else-if="store.nodes.length === 0 && !errorMsg" class="rounded-2xl border border-studio-border bg-studio-panel py-12 text-center flex flex-col items-center gap-3 text-studio-muted">
      <span class="material-symbols-outlined ui-icon-lg text-studio-accent">dns</span>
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
        <div class="server-node-header flex flex-wrap items-start justify-between gap-3">
          <div class="server-node-info flex items-start gap-3 flex-1 min-w-0">
            <div
              class="w-11 h-11 rounded-xl border flex items-center justify-center shrink-0 transition-colors"
              :class="!node.botColor ? 'bg-studio-accent-soft text-studio-accent border-studio-accent/25' : undefined"
              :style="nodeAvatarBoxStyle(node.botColor)"
            >
              <BotIcon :size="28" :shape="node.botShape" :color="node.botColor" />
            </div>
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
                <span>形象：{{ resolveBotShape(node.botShape).label }} · {{ resolveBotColor(node.botColor).label }}</span>
              </div>
              <p v-if="node.lastError" class="mt-1 text-[11px] text-rose-300 break-all">
                {{ node.lastError }}
              </p>
            </div>
          </div>

          <div v-if="editingId !== node.serverId" class="server-node-actions flex items-center gap-2 flex-wrap shrink-0">
            <button
              v-if="store.currentUser?.role === 'admin'"
              type="button"
              role="switch"
              :aria-checked="node.allowSubBots === true"
              :disabled="busyId !== null"
              title="允许主 Bot 在这台服务器创建团队子 Bot 并派发任务"
              class="px-2.5 py-1 rounded-lg border border-studio-border text-[11px] text-studio-ink disabled:opacity-50"
              @click="setSubBots(node.serverId, node.allowSubBots !== true)"
            >
              子 Bot {{ node.allowSubBots ? '已开启' : '已关闭' }}
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded-lg border text-[11px] transition-colors"
              :class="customizingId === node.serverId
                ? 'border-studio-accent bg-studio-accent-soft text-studio-accent font-medium'
                : 'border-studio-border text-studio-ink hover:border-studio-accent/50'"
              :disabled="busyId === node.serverId"
              @click="toggleCustomize(node.serverId)"
            >
              配色与形象
            </button>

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

        <!-- Inline Server Color & DS-Bot Appearance Customizer -->
        <div
          v-if="customizingId === node.serverId"
          class="mt-2 pt-3.5 border-t border-studio-border/70 flex flex-col gap-4"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium text-studio-ink">服务器专属配色与 Bot 形象（同步应用到卡片与对话顶栏）</span>
            <button
              v-if="node.botShape || node.botColor"
              type="button"
              class="text-[11px] text-studio-muted hover:text-studio-ink px-2 py-0.5 rounded-md border border-studio-border/70 transition-colors"
              :disabled="busyId === node.serverId"
              @click="applyAppearance(node.serverId, { botShape: null, botColor: null })"
            >
              恢复默认
            </button>
          </div>

          <div class="flex flex-col gap-2">
            <span class="text-[11px] text-studio-muted">服务器配色</span>
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-for="preset in BOT_COLOR_PRESETS"
                :key="preset.id || '__default__'"
                type="button"
                :title="preset.label"
                :aria-label="`配色：${preset.label}`"
                :aria-pressed="isColorActive(node.botColor, preset.id)"
                class="group/swatch inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-all"
                :class="isColorActive(node.botColor, preset.id)
                  ? 'border-studio-accent bg-studio-accent-soft text-studio-ink font-medium shadow-sm'
                  : 'border-studio-border bg-studio-bg/60 text-studio-muted hover:border-studio-accent/50 hover:text-studio-ink'"
                @click="applyAppearance(node.serverId, { botColor: preset.id || null })"
              >
                <span
                  class="w-3.5 h-3.5 rounded-full border border-white/20 shrink-0"
                  :style="{ background: nodeSwatchCss(preset) }"
                />
                <span>{{ preset.label }}</span>
              </button>

              <label
                class="relative inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] cursor-pointer transition-colors"
                :class="isHexColor(node.botColor)
                  ? 'border-studio-accent bg-studio-accent-soft text-studio-ink font-medium'
                  : 'border-studio-border bg-studio-bg/60 text-studio-muted hover:border-studio-accent/50 hover:text-studio-ink'"
                title="自定义色值"
              >
                <span
                  class="w-3.5 h-3.5 rounded-full border border-white/20 shrink-0"
                  :style="{ backgroundColor: isHexColor(node.botColor) ? node.botColor : '#6567CE' }"
                />
                <span>{{ isHexColor(node.botColor) ? node.botColor : '自定义' }}</span>
                <input
                  type="color"
                  :value="isHexColor(node.botColor) ? node.botColor : '#6567CE'"
                  aria-label="自定义服务器颜色"
                  class="sr-only"
                  @change="applyAppearance(node.serverId, { botColor: ($event.target as HTMLInputElement).value })"
                />
              </label>
            </div>
          </div>

          <div class="flex flex-col gap-2">
            <span class="text-[11px] text-studio-muted">Bot 形象（来自 DS-Bot 角色库）</span>
            <div class="grid grid-cols-4 sm:grid-cols-7 gap-2">
              <button
                v-for="shape in BOT_SHAPES"
                :key="shape.id"
                type="button"
                :aria-label="`形象：${shape.label}`"
                :aria-pressed="(node.botShape || 'bot') === shape.id"
                class="flex flex-col items-center justify-center gap-1.5 rounded-xl border px-2 py-2.5 text-[11px] transition-all"
                :class="(node.botShape || 'bot') === shape.id
                  ? 'border-studio-accent bg-studio-accent-soft text-studio-ink font-medium shadow-sm'
                  : 'border-studio-border/80 bg-studio-bg/55 text-studio-muted hover:border-studio-accent/50 hover:text-studio-ink'"
                @click="applyAppearance(node.serverId, { botShape: shape.id === 'bot' ? null : shape.id })"
              >
                <span
                  class="w-8 h-8 rounded-lg flex items-center justify-center"
                  :class="!node.botColor ? 'text-studio-accent' : undefined"
                  :style="nodeAvatarBoxStyle(node.botColor)"
                >
                  <BotIcon :size="24" :shape="shape.id" :color="node.botColor" />
                </span>
                <span class="truncate max-w-full">{{ shape.label }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
@media (max-width: 767px) {
  .server-node-header {
    flex-direction: column;
  }

  .server-node-info,
  .server-node-actions {
    width: 100%;
  }

  .server-node-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem;
  }

  .server-node-actions > button {
    min-width: 0;
    min-height: 2.5rem;
    white-space: normal;
  }
}
</style>
