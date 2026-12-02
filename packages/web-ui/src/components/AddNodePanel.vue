<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { resolveEffectiveBaseUrl } from '../api/hubClient.js'
import { useHubStore } from '../stores/hubStore.js'

const emit = defineEmits<{
  connected: []
}>()

const store = useHubStore()
const tab = ref<'reverse' | 'forward'>('reverse')

const newNodeName = ref('')
const newNodeTags = ref('')
const issuedResult = ref<{ apiKey: string; nodeId: string; name: string } | null>(null)
const copiedField = ref<'apiKey' | 'hubUrl' | null>(null)
const keyBusy = ref(false)
const keyError = ref('')

const serverId = ref('')
const displayName = ref('')
const url = ref('wss://')
const token = ref('')
const tagsRaw = ref('')
const errorMsg = ref('')

const trustedNodes = computed(() => store.nodes.filter(n => n.trust?.trusted))

const resolvedHubUrl = computed(() => {
  if (store.hubBaseUrl) return store.hubBaseUrl
  if (typeof window !== 'undefined') {
    return `${window.location.origin}${resolveEffectiveBaseUrl('')}`
  }
  return ''
})

onMounted(() => {
  keyError.value = ''
  void store.fetchApiKeys().catch((err) => {
    keyError.value = err instanceof Error ? err.message : String(err)
  })
})

async function handleCreateApiKey(): Promise<void> {
  const name = newNodeName.value.trim()
  if (!name) return
  keyError.value = ''
  keyBusy.value = true
  try {
    const tags = newNodeTags.value.split(',').map(s => s.trim()).filter(Boolean)
    const res = await store.createApiKey({
      name,
      displayName: name,
      tags: tags.length > 0 ? tags : undefined,
    })
    issuedResult.value = {
      apiKey: res.apiKey,
      nodeId: res.info.nodeId,
      name: res.info.name,
    }
    copiedField.value = null
    newNodeName.value = ''
    newNodeTags.value = ''
  } catch (err) {
    keyError.value = err instanceof Error ? err.message : String(err)
  } finally {
    keyBusy.value = false
  }
}

async function handleDeleteApiKey(id: string): Promise<void> {
  keyError.value = ''
  try {
    await store.deleteApiKey(id)
  } catch (err) {
    keyError.value = err instanceof Error ? err.message : String(err)
  }
}

async function handleRemoveNode(id: string): Promise<void> {
  keyError.value = ''
  try {
    await store.removeServer(id)
  } catch (err) {
    keyError.value = err instanceof Error ? err.message : String(err)
  }
}

async function copyText(value: string, field: 'apiKey' | 'hubUrl'): Promise<void> {
  if (!value) return
  try {
    await navigator.clipboard.writeText(value)
    copiedField.value = field
  } catch {
    copiedField.value = null
  }
}

async function submitForward(): Promise<void> {
  if (!serverId.value.trim() || !url.value.trim()) return
  errorMsg.value = ''
  try {
    await store.addForwardServer({
      serverId: serverId.value.trim(),
      displayName: displayName.value.trim() || undefined,
      url: url.value.trim(),
      token: token.value.trim(),
      tags: tagsRaw.value.split(',').map(s => s.trim()).filter(Boolean),
    })
    serverId.value = ''
    displayName.value = ''
    url.value = 'wss://'
    token.value = ''
    tagsRaw.value = ''
    emit('connected')
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err)
  }
}
</script>

<template>
  <div class="max-w-2xl mx-auto flex flex-col gap-4">
    <div class="flex gap-2">
      <button
        type="button"
        class="flex-1 py-2 rounded-lg text-xs font-medium border transition-colors"
        :class="tab === 'reverse' ? 'border-studio-accent bg-studio-accent-soft text-studio-ink' : 'border-studio-border bg-studio-panel text-studio-muted'"
        @click="tab = 'reverse'"
      >
        签发凭证接入
      </button>
      <button
        type="button"
        class="flex-1 py-2 rounded-lg text-xs font-medium border transition-colors"
        :class="tab === 'forward' ? 'border-studio-accent bg-studio-accent-soft text-studio-ink' : 'border-studio-border bg-studio-panel text-studio-muted'"
        @click="tab = 'forward'"
      >
        地址直连
      </button>
    </div>

    <div v-if="tab === 'reverse'" class="flex flex-col gap-4 text-xs text-studio-muted leading-relaxed">
      <!-- Add Node & Issue nodeId + API Key -->
      <div class="rounded-2xl border border-studio-border bg-studio-panel p-4 flex flex-col gap-3">
        <span class="text-xs font-semibold text-studio-ink">新建节点凭证</span>
        <form class="flex flex-wrap gap-2" @submit.prevent="handleCreateApiKey">
          <input
            v-model="newNodeName"
            placeholder="服务器名称"
            class="flex-1 min-w-[180px] rounded-lg border border-studio-border aurora-surface px-3 py-1.5 text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          />
          <input
            v-model="newNodeTags"
            placeholder="标签（可选）"
            class="w-40 rounded-lg border border-studio-border aurora-surface px-3 py-1.5 text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          />
          <button
            type="submit"
            :disabled="keyBusy || !newNodeName.trim()"
            class="px-3.5 py-1.5 rounded-lg bg-studio-accent text-studio-on-accent font-semibold hover:opacity-90 disabled:opacity-50"
          >
            {{ keyBusy ? '签发中...' : '添加并签发' }}
          </button>
        </form>

        <div
          v-if="issuedResult"
          class="rounded-lg border border-studio-accent/40 bg-studio-accent-soft p-3 flex flex-col gap-1.5"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] text-studio-accent font-medium">
              {{ issuedResult.name }}（请妥善保存密钥）
            </span>
            <span class="font-mono text-[11px] px-2 py-0.5 rounded bg-studio-accent/20 text-studio-ink">
              {{ issuedResult.nodeId }}
            </span>
          </div>
          <div class="flex items-center justify-between gap-2">
            <div class="font-mono text-[11px] text-studio-ink break-all">{{ issuedResult.apiKey }}</div>
            <button
              type="button"
              class="px-2.5 py-1 rounded border border-studio-accent/40 text-studio-accent hover:bg-studio-accent/20 shrink-0"
              @click="copyText(issuedResult.apiKey, 'apiKey')"
            >
              {{ copiedField === 'apiKey' ? '已复制' : '复制' }}
            </button>
          </div>
        </div>

        <p v-if="keyError" class="text-[11px] text-rose-300">{{ keyError }}</p>

        <div v-if="store.apiKeys.length > 0" class="flex flex-col gap-1.5 pt-1">
          <div class="text-[10px] uppercase tracking-wider text-studio-muted">已签发凭证</div>
          <div
            v-for="k in store.apiKeys"
            :key="k.id"
            class="flex items-center justify-between gap-2 rounded-lg border border-studio-border/70 bg-studio-bg/80 px-2.5 py-1.5"
          >
            <div class="min-w-0">
              <span class="text-studio-ink font-medium">{{ k.displayName || k.name }}</span>
              <span class="ml-2 font-mono text-[10px] px-1.5 py-0.5 rounded bg-studio-accent-soft text-studio-accent">{{ k.nodeId }}</span>
              <span class="ml-2 font-mono text-[10px] text-studio-muted">{{ k.prefix }}</span>
              <span v-if="k.lastUsedAt" class="ml-2 text-[10px] text-studio-accent/80">
                {{ new Date(k.lastUsedAt).toLocaleString() }}
              </span>
            </div>
            <button
              type="button"
              class="text-[11px] text-rose-300 hover:underline shrink-0"
              @click="handleDeleteApiKey(k.id)"
            >
              撤销
            </button>
          </div>
        </div>
      </div>

      <!-- Connection Parameters -->
      <div class="rounded-2xl border border-studio-border bg-studio-panel p-4 flex flex-col gap-2.5">
        <span class="text-xs font-semibold text-studio-ink">插件配置参数</span>
        <div class="grid grid-cols-1 gap-2 rounded-lg border border-studio-border/70 bg-studio-bg/90 p-2.5 font-mono text-[11px]">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <span class="text-studio-muted">hubUrl: </span>
              <span class="text-studio-ink break-all">{{ resolvedHubUrl }}</span>
            </div>
            <button
              type="button"
              class="px-2 py-0.5 rounded border border-studio-border text-[10px] text-studio-accent hover:bg-studio-accent-soft shrink-0"
              @click="copyText(resolvedHubUrl, 'hubUrl')"
            >
              {{ copiedField === 'hubUrl' ? '已复制' : '复制' }}
            </button>
          </div>
          <div class="min-w-0">
            <span class="text-studio-muted">apiKey: </span>
            <span class="text-studio-accent break-all">{{ issuedResult?.apiKey || '请在上方签发' }}</span>
          </div>
        </div>
      </div>

      <!-- Connected Trusted Nodes -->
      <div v-if="trustedNodes.length > 0" class="rounded-2xl border border-studio-border bg-studio-panel p-4 flex flex-col gap-2.5">
        <span class="text-xs font-semibold text-studio-ink">已接入节点 ({{ trustedNodes.length }})</span>
        <div
          v-for="node in trustedNodes"
          :key="node.serverId"
          class="flex items-center justify-between gap-2 rounded-lg border border-studio-border/70 bg-studio-bg/80 px-2.5 py-1.5"
        >
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span
                class="w-1.5 h-1.5 rounded-full"
                :class="node.status === 'online' ? 'bg-studio-accent' : 'bg-rose-400'"
              />
              <span class="text-studio-ink font-medium truncate">{{ node.displayName }}</span>
              <span class="text-[10px] px-1.5 py-0.5 rounded bg-studio-accent-soft text-studio-accent border border-studio-accent/30">
                {{ node.status === 'online' ? '已连接' : node.status === 'connecting' ? '连接中' : '已离线' }}
              </span>
              <span class="font-mono text-[10px] text-studio-muted">{{ node.serverId }}</span>
            </div>
          </div>
          <button
            type="button"
            class="text-[11px] text-rose-300 hover:underline shrink-0"
            @click="handleRemoveNode(node.serverId)"
          >
            移除连接
          </button>
        </div>
      </div>
    </div>

    <form v-else class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex flex-col gap-3" @submit.prevent="submitForward">
      <input v-model="serverId" placeholder="节点 ID" class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
      <input v-model="displayName" placeholder="显示名称（可选）" class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
      <input v-model="url" placeholder="wss://..." class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
      <input v-model="token" type="password" placeholder="访问令牌" class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
      <input v-model="tagsRaw" placeholder="标签（逗号分隔，可选）" class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
      <p v-if="errorMsg" class="text-xs text-rose-300">{{ errorMsg }}</p>
      <div class="flex justify-end pt-2">
        <button type="submit" class="px-4 py-2 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold">添加并连接</button>
      </div>
    </form>
  </div>
</template>
