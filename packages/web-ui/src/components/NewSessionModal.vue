<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import type { AgentPresetItem, DirectoryListing } from '../types.js'
import StudioSelect, { type StudioSelectOption } from './StudioSelect.vue'

const props = defineProps<{ open: boolean; initialServerId?: string }>()
const emit = defineEmits<{ close: []; created: [] }>()

const store = useHubStore()
const selectedServerId = ref('')
const cwd = ref('/srv')
const selectedPreset = ref('standard')
const presets = ref<AgentPresetItem[]>([])
const dirSupported = ref(true)
const presetsSupported = ref(true)
const listing = ref<DirectoryListing | null>(null)
const loadingDir = ref(false)
const creating = ref(false)
const errorMsg = ref('')
const mkdirOpen = ref(false)
const mkdirName = ref('')
const mkdirBusy = ref(false)
const mkdirError = ref('')
const mkdirInputEl = ref<HTMLInputElement | null>(null)

const onlineNodes = computed(() => store.nodes.filter(n => n.status === 'online'))

const selectedNode = computed(() =>
  onlineNodes.value.find(n => n.serverId === selectedServerId.value),
)

const serverOptions = computed<StudioSelectOption[]>(() =>
  onlineNodes.value.map(n => ({ value: n.serverId, label: n.displayName })),
)

const presetOptions = computed<StudioSelectOption[]>(() =>
  presets.value.length > 0
    ? presets.value.map(p => ({ value: p.id, label: p.name || p.id }))
    : [{ value: 'standard', label: 'standard' }],
)

function onServerSelect(nextServerId: string): void {
  selectedServerId.value = nextServerId
  void onServerChange()
}

function cancelMkdirForm(): void {
  mkdirOpen.value = false
  mkdirName.value = ''
  mkdirError.value = ''
}

function toggleMkdirForm(): void {
  if (mkdirBusy.value) return
  if (mkdirOpen.value) {
    cancelMkdirForm()
    return
  }
  mkdirOpen.value = true
  mkdirName.value = ''
  mkdirError.value = ''
  void nextTick(() => mkdirInputEl.value?.focus())
}

async function submitCreateDirectory(): Promise<void> {
  if (mkdirBusy.value) return
  const name = mkdirName.value.trim()
  const parent = cwd.value.trim() || listing.value?.path || ''
  if (!selectedServerId.value || !parent) {
    mkdirError.value = '请先选择父目录。'
    return
  }
  if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) {
    mkdirError.value = '请输入单层目录名（不能包含 / 或 \\，也不能是 . 或 ..）。'
    return
  }
  mkdirBusy.value = true
  mkdirError.value = ''
  try {
    const res = await store.createRemoteDirectory(selectedServerId.value, parent, name)
    const createdPath = res?.path?.trim() || `${parent.replace(/\/+$/, '')}/${name}`
    cancelMkdirForm()
    await loadDirectory(createdPath)
  } catch (err) {
    mkdirError.value = err instanceof Error ? err.message : '新建目录失败'
  } finally {
    mkdirBusy.value = false
  }
}

async function loadDirectory(path?: string): Promise<void> {
  if (!selectedServerId.value) return
  if (!mkdirBusy.value) cancelMkdirForm()
  if (selectedNode.value && !selectedNode.value.dshCapabilities) {
    dirSupported.value = false
    listing.value = null
    if (!path) cwd.value = '/'
    return
  }
  loadingDir.value = true
  errorMsg.value = ''
  try {
    const res = await store.listRemoteDirectory(selectedServerId.value, path)
    listing.value = res
    cwd.value = res.path
  } catch {
    // Pure ACP nodes have no host.listDirectory: keep cwd textbox, hide browser.
    dirSupported.value = false
    listing.value = null
  } finally {
    loadingDir.value = false
  }
}

async function onServerChange(): Promise<void> {
  if (!selectedServerId.value) return
  cancelMkdirForm()
  dirSupported.value = Boolean(selectedNode.value?.dshCapabilities ?? true)
  presetsSupported.value = Boolean(selectedNode.value?.dshCapabilities ?? true)
  await Promise.all([
    loadDirectory(),
    store.fetchServerPresets(selectedServerId.value).then((list) => {
      presets.value = list
      presetsSupported.value = list.length > 0
      const def = list.find(p => p.isDefault) ?? list[0]
      if (def) selectedPreset.value = def.id
    }).catch(() => { presets.value = []; presetsSupported.value = false }),
  ])
}

watch(() => props.open, (isOpen) => {
  if (!isOpen) return
  errorMsg.value = ''
  cancelMkdirForm()
  const firstOnline = onlineNodes.value[0]?.serverId ?? ''
  const preferred = props.initialServerId && onlineNodes.value.some(n => n.serverId === props.initialServerId)
    ? props.initialServerId
    : undefined
  selectedServerId.value = preferred ?? (store.serverFilter !== 'all' ? store.serverFilter : firstOnline)
  if (selectedServerId.value) {
    void onServerChange()
  }
})

async function submit(): Promise<void> {
  if (!selectedServerId.value || !cwd.value.trim()) return
  creating.value = true
  errorMsg.value = ''
  try {
    await store.createNewSession({
      serverId: selectedServerId.value,
      cwd: cwd.value.trim(),
      agentPreset: presetsSupported.value ? selectedPreset.value || undefined : undefined,
    })
    emit('created')
    emit('close')
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    creating.value = false
  }
}
</script>

<template>
  <div v-if="open" class="workspace-dialog fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
    <div role="dialog" aria-modal="true" aria-label="新建会话" class="workspace-dialog-panel agent-liquid-glass-static rounded-2xl w-full max-w-xl p-6 flex flex-col gap-4">
      <div class="flex items-center justify-between">
        <h3 class="text-base font-semibold text-studio-ink">新建会话</h3>
        <button type="button" aria-label="关闭新建会话" class="mobile-tap rounded-lg text-studio-muted hover:text-studio-ink" @click="emit('close')">
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label class="flex flex-col gap-1 text-xs text-studio-muted">
          <span>目标服务器</span>
          <StudioSelect
            :model-value="selectedServerId"
            :options="serverOptions"
            aria-label="目标服务器"
            placeholder="选择服务器"
            @update:model-value="onServerSelect"
          />
        </label>

        <label v-if="presetsSupported" class="flex flex-col gap-1 text-xs text-studio-muted">
          <span>预设角色</span>
          <StudioSelect
            v-model="selectedPreset"
            :options="presetOptions"
            aria-label="预设角色"
          />
        </label>
      </div>

      <!-- Remote Directory Browser -->
      <div class="flex flex-col gap-2">
        <label class="text-xs text-studio-muted">工作目录</label>
        <div class="flex gap-2">
          <input
            v-model="cwd"
            type="text"
            class="min-w-0 flex-1 rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          />
          <button
            v-if="dirSupported"
            type="button"
            class="px-3 py-2 rounded-lg border border-studio-border bg-studio-panel text-xs text-studio-ink hover:border-studio-accent/50"
            @click="loadDirectory(cwd)"
          >
            浏览
          </button>
          <button
            v-if="dirSupported"
            type="button"
            class="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-studio-border bg-studio-panel text-xs text-studio-ink hover:border-studio-accent/50 disabled:opacity-60 shrink-0"
            :class="{ 'border-studio-accent/70 text-studio-accent': mkdirOpen }"
            :disabled="mkdirBusy"
            :aria-expanded="mkdirOpen"
            aria-label="新建目录"
            data-mkdir-toggle
            @click="toggleMkdirForm"
          >
            <span aria-hidden="true" class="material-symbols-outlined text-sm">create_new_folder</span>
            <span>新建目录</span>
          </button>
        </div>

        <div v-if="dirSupported && mkdirOpen" class="rounded-xl border border-studio-border/80 bg-studio-panel/60 p-2.5 flex flex-col gap-2" data-mkdir-form>
          <div class="text-[11px] text-studio-muted font-mono break-all">父目录：{{ cwd || listing?.path }}</div>
          <div class="flex items-center gap-2">
            <input
              ref="mkdirInputEl"
              v-model="mkdirName"
              type="text"
              maxlength="120"
              placeholder="新目录名称（如 project-a）"
              aria-label="新目录名称"
              class="min-w-0 flex-1 rounded-lg border border-studio-border aurora-surface px-2.5 py-1.5 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
              :disabled="mkdirBusy"
              @input="mkdirError = ''"
              @keydown.enter.prevent="submitCreateDirectory"
              @keydown.esc.prevent="cancelMkdirForm"
            />
            <button
              type="button"
              class="px-3 py-1.5 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90 disabled:opacity-50 shrink-0"
              :disabled="mkdirBusy || !mkdirName.trim()"
              @click="submitCreateDirectory"
            >
              {{ mkdirBusy ? '创建中…' : '创建' }}
            </button>
            <button
              type="button"
              class="px-2.5 py-1.5 rounded-lg border border-studio-border text-xs text-studio-muted hover:text-studio-ink shrink-0"
              :disabled="mkdirBusy"
              @click="cancelMkdirForm"
            >
              取消
            </button>
          </div>
          <p v-if="mkdirError" role="alert" class="text-xs text-rose-300 break-words">{{ mkdirError }}</p>
        </div>

        <div v-if="dirSupported && listing" class="rounded-xl border border-studio-border bg-studio-bg/70 p-2.5 max-h-44 overflow-y-auto flex flex-col gap-1">
          <div class="flex flex-wrap items-center gap-1 text-[11px] font-mono text-studio-muted pb-1 border-b border-studio-border/60">
            <button
              v-for="anc in listing.ancestors"
              :key="anc"
              type="button"
              class="hover:text-studio-accent"
              @click="loadDirectory(anc)"
            >
              {{ anc }} /
            </button>
            <span class="text-studio-ink break-all">{{ listing.path }}</span>
          </div>
          <div v-if="loadingDir" class="text-xs text-studio-muted py-2">加载目录中...</div>
          <button
            v-for="entry in listing.entries"
            :key="entry.path"
            type="button"
            class="w-full text-left px-2 py-1.5 rounded-lg hover:bg-studio-panel flex items-center gap-2 text-xs text-studio-ink"
            @click="loadDirectory(entry.path)"
          >
            <span class="material-symbols-outlined text-studio-accent">folder</span>
            <span class="font-mono truncate">{{ entry.name }}</span>
          </button>
        </div>
      </div>

      <p v-if="errorMsg" class="text-xs text-rose-300">{{ errorMsg }}</p>

      <div class="flex justify-end gap-2 pt-2">
        <button
          type="button"
          class="px-4 py-2 rounded-lg border border-studio-border text-xs text-studio-ink hover:bg-studio-panel"
          @click="emit('close')"
        >
          取消
        </button>
        <button
          type="button"
          :disabled="creating || !selectedServerId"
          class="px-4 py-2 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90 disabled:opacity-50"
          @click="submit"
        >
          {{ creating ? '创建中...' : '创建并进入会话' }}
        </button>
      </div>
    </div>
  </div>
</template>
