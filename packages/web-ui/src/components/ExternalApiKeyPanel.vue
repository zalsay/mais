<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useHubStore } from '../stores/hubStore.js'

const props = withDefaults(defineProps<{
  initialGroupId?: string
  compact?: boolean
}>(), {
  initialGroupId: undefined,
  compact: false,
})

const store = useHubStore()
const nameInput = ref('')
const creating = ref(false)
const error = ref('')
const createdSecret = ref('')
const confirmDeleteId = ref('')
const deletingId = ref('')
const copied = ref('')
const useCreatedInExample = ref(false)

const exampleGroupId = ref(props.initialGroupId ?? '')
const exampleScope = ref<'host' | 'auto'>('host')
const exampleText = ref('请介绍一下当前群里的进展')

const groups = computed(() => store.groupChat.groups)

function defaultExternalBaseUrl(): string {
  const configured = store.hubBaseUrl.trim()
  if (configured) return configured.replace(/\/+$/, '')
  if (typeof window === 'undefined') return ''
  const path = window.location.pathname
  if (path === '/mais-api' || path.startsWith('/mais-api/') || path === '/mais' || path.startsWith('/mais/')) {
    return `${window.location.origin}/mais-api`
  }
  return window.location.origin
}

const baseUrlInput = ref(defaultExternalBaseUrl())
const apiBaseUrl = computed(() => baseUrlInput.value.trim().replace(/\/+$/, ''))

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

const exampleGroupLabel = computed(() =>
  groups.value.find(g => g.groupId === exampleGroupId.value)?.name || exampleGroupId.value || '群ID',
)

const curlExample = computed(() => {
  const gid = exampleGroupId.value || '<群 groupId>'
  const token = useCreatedInExample.value && createdSecret.value ? createdSecret.value : '<你的 API Key>'
  const prettyJson = JSON.stringify({
    text: exampleText.value.trim() || '请介绍一下当前群里的进展',
    scopeKind: exampleScope.value,
    waitMs: 60000,
  }, null, 2).split('\n').map((line, i) => (i === 0 ? line : `    ${line}`)).join('\n')
  return [
    'curl -sS -X POST \\',
    `  ${shellQuote(`${apiBaseUrl.value}/api/mais-bot/groups/${gid}/chat`)} \\`,
    `  -H ${shellQuote(`Authorization: Bearer ${token}`)} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d ${shellQuote(prettyJson)}`,
  ].join('\n')
})

function formatTime(iso?: string): string {
  if (!iso) return '从未使用'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

async function copyText(text: string, tag: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = tag
    setTimeout(() => { if (copied.value === tag) copied.value = '' }, 2000)
  } catch {
    error.value = '复制失败，请手动选中复制。'
  }
}

async function submitCreate(): Promise<void> {
  const name = nameInput.value.trim()
  if (!name || creating.value) return
  creating.value = true
  error.value = ''
  try {
    const res = await store.createExternalApiKey(name)
    createdSecret.value = res.apiKey
    useCreatedInExample.value = true
    nameInput.value = ''
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建外部 API Key 失败'
  } finally {
    creating.value = false
  }
}

async function removeKey(id: string): Promise<void> {
  if (deletingId.value) return
  deletingId.value = id
  error.value = ''
  try {
    await store.deleteExternalApiKey(id)
    confirmDeleteId.value = ''
  } catch (err) {
    error.value = err instanceof Error ? err.message : '删除失败'
  } finally {
    deletingId.value = ''
  }
}

onMounted(() => {
  void store.fetchExternalApiKeys().catch(err => {
    error.value = err instanceof Error ? err.message : '加载外部 API Key 失败'
  })
  void store.groupChat.refreshGroups()
    .then(() => {
      if (!exampleGroupId.value && groups.value[0]) exampleGroupId.value = groups.value[0].groupId
    })
    .catch(() => undefined)
})
</script>

<template>
  <div :class="compact ? 'flex flex-col gap-4' : 'max-w-5xl mx-auto flex flex-col gap-5'" data-external-api-panel>
    <div class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex flex-col gap-3">
      <div class="flex items-start gap-3">
        <span aria-hidden="true" class="material-symbols-outlined text-studio-accent text-xl">key</span>
        <div>
          <h3 class="text-sm font-semibold text-studio-ink">外部 API Key（调用主 Bot 群聊会话）</h3>
          <p class="mt-1 text-xs text-studio-muted leading-relaxed">
            外部脚本 / 应用通过 HTTP 携带 <code class="font-mono text-studio-ink">Authorization: Bearer msk_...</code> 或 <code class="font-mono text-studio-ink">x-api-key</code>，
            即可让主 Bot 在你名下的群聊中对话并返回答复。Key 仅作用于群聊接口，不能登录后台、管理服务器或再创建新 Key。
          </p>
        </div>
      </div>

      <form v-if="store.externalApiKeysAvailable" class="flex flex-col sm:flex-row gap-2 pt-1" @submit.prevent="submitCreate">
        <input
          v-model="nameInput"
          type="text"
          maxlength="60"
          aria-label="API Key 名称"
          placeholder="给 Key 起个名字，如：外部脚本 / CI 机器人"
          class="min-w-0 flex-1 rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          :disabled="creating"
        />
        <button
          type="submit"
          data-create-external-key
          class="px-4 py-2 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90 disabled:opacity-50 shrink-0"
          :disabled="creating || !nameInput.trim()"
        >
          {{ creating ? '创建中…' : '新建外部 API Key' }}
        </button>
      </form>
      <p v-else class="text-xs text-studio-muted">外部 API Key 存储未启用（需要 usersFile 持久化）。</p>

      <div v-if="createdSecret" class="rounded-xl border border-studio-accent/50 bg-studio-accent-soft p-3 flex flex-col gap-2" data-created-external-secret>
        <div class="flex items-center justify-between gap-2 text-xs font-semibold text-studio-accent">
          <span>新 Key 已生成（完整 Key 只显示这一次，请立即保存）</span>
          <button type="button" class="text-xs underline" @click="createdSecret = ''; useCreatedInExample = false">隐藏</button>
        </div>
        <div class="flex items-center gap-2">
          <code class="min-w-0 flex-1 font-mono text-xs text-studio-ink break-all select-all bg-studio-bg/60 rounded-lg px-2.5 py-2">{{ createdSecret }}</code>
          <button
            type="button"
            class="px-3 py-2 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold shrink-0"
            @click="copyText(createdSecret, 'secret')"
          >
            {{ copied === 'secret' ? '已复制' : '复制 Key' }}
          </button>
        </div>
      </div>

      <p v-if="error" role="alert" class="text-xs text-rose-300">{{ error }}</p>

      <div v-if="store.externalApiKeys.length" class="flex flex-col gap-2 pt-1">
        <div
          v-for="k in store.externalApiKeys"
          :key="k.id"
          :data-external-key-id="k.id"
          class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-studio-border/70 bg-studio-bg/50 px-3 py-2.5"
        >
          <div class="min-w-0 flex flex-col gap-0.5">
            <div class="flex items-center gap-2">
              <span class="text-xs font-medium text-studio-ink truncate">{{ k.name }}</span>
              <code class="font-mono text-[11px] text-studio-muted">{{ k.prefix }}</code>
            </div>
            <div class="text-[11px] text-studio-muted">创建 {{ formatTime(k.createdAt) }} · 最近使用 {{ formatTime(k.lastUsedAt) }}</div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0 text-xs">
            <template v-if="confirmDeleteId === k.id">
              <button
                type="button"
                class="px-2.5 py-1 rounded-lg bg-rose-500/80 text-white font-semibold disabled:opacity-50"
                :disabled="deletingId === k.id"
                @click="removeKey(k.id)"
              >
                {{ deletingId === k.id ? '删除中…' : '确认删除' }}
              </button>
              <button type="button" class="px-2 py-1 text-studio-muted hover:text-studio-ink" @click="confirmDeleteId = ''">取消</button>
            </template>
            <button
              v-else
              type="button"
              data-delete-external-key
              class="px-2.5 py-1 rounded-lg border border-studio-border text-studio-muted hover:text-rose-300 hover:border-rose-500/40"
              @click="confirmDeleteId = k.id"
            >
              删除
            </button>
          </div>
        </div>
      </div>
      <p v-else-if="store.externalApiKeysAvailable" class="text-xs text-studio-muted">还没有外部 API Key。</p>
    </div>

    <div class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex flex-col gap-3">
      <h4 class="text-xs font-semibold text-studio-ink">调用示例（同步让主 Bot 在群里回答）</h4>
      <label class="flex flex-col gap-1 text-xs text-studio-muted">
        <span>接口 Base 地址（拼在 /api/... 之前；经群晖公网访问请用「域名:端口/mais-api」，免门户 SSO）</span>
        <input
          v-model="baseUrlInput"
          type="text"
          aria-label="示例接口 Base 地址"
          placeholder="如 https://i.meetlife.com.cn:3000/mais-api 或 http://10.0.0.20:4080"
          class="rounded-lg border border-studio-border bg-studio-bg px-2.5 py-1.5 font-mono text-studio-ink"
        />
      </label>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
        <label class="flex flex-col gap-1 text-studio-muted">
          <span>目标群聊</span>
          <select
            v-model="exampleGroupId"
            aria-label="示例目标群聊"
            class="rounded-lg border border-studio-border bg-studio-bg px-2 py-1.5 text-studio-ink"
          >
            <option v-if="!groups.length" :value="exampleGroupId">{{ exampleGroupLabel }}</option>
            <option v-for="g in groups" :key="g.groupId" :value="g.groupId">{{ g.name }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-studio-muted">
          <span>对话范围 scopeKind</span>
          <select v-model="exampleScope" aria-label="示例 scopeKind" class="rounded-lg border border-studio-border bg-studio-bg px-2 py-1.5 text-studio-ink">
            <option value="host">host：只让主 Bot 回答（最快）</option>
            <option value="auto">auto：主 Bot 主持群聊（可分工点名成员）</option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-studio-muted">
          <span>提问内容 text</span>
          <input v-model="exampleText" type="text" class="rounded-lg border border-studio-border bg-studio-bg px-2 py-1.5 text-studio-ink" />
        </label>
      </div>

      <div class="rounded-xl bg-studio-bg/80 border border-studio-border/80 p-4 flex flex-col gap-3">
        <div class="flex items-center justify-between gap-3 text-xs text-studio-muted">
          <span>响应 JSON 的 <code class="font-mono text-studio-ink">reply</code> 即主 Bot 答复正文；<code class="font-mono text-studio-ink">done</code> 表示本轮是否已结束（超时可用同一 <code class="font-mono text-studio-ink">clientMessageId</code> 或轮次接口继续查）</span>
          <button type="button" class="text-studio-accent shrink-0" @click="copyText(curlExample, 'curl')">
            {{ copied === 'curl' ? '已复制' : '复制示例' }}
          </button>
        </div>
        <pre data-curl-example class="min-h-48 rounded-lg border border-studio-border/60 bg-studio-bg p-4 font-mono text-xs sm:text-sm text-studio-ink leading-6 whitespace-pre-wrap break-all overflow-x-auto">{{ curlExample }}</pre>
      </div>

      <div class="text-[11px] text-studio-muted leading-relaxed flex flex-col gap-1">
        <div>鉴权方式二选一：<code class="font-mono text-studio-ink">Authorization: Bearer &lt;Key&gt;</code> 或请求头 <code class="font-mono text-studio-ink">x-api-key: &lt;Key&gt;</code>。也可用同样的 Key 调用：</div>
        <ul class="list-disc pl-4 flex flex-col gap-0.5 font-mono">
          <li>GET /api/mais-bot/groups — 列出我可访问的群聊</li>
          <li>GET /api/mais-bot/groups/:groupId — 群详情快照（成员、最近轮次、消息）</li>
          <li>GET /api/mais-bot/groups/:groupId/messages?limit=50 — 分页拉取群历史消息</li>
          <li>POST /api/mais-bot/groups/:groupId/chat — 发一句话并等主 Bot 回答（body: text, scopeKind?, memberIds?, waitMs? 0–180000，0 表示不等待）</li>
          <li>GET /api/mais-bot/groups/:groupId/rounds/:roundId — 查询指定轮次答复与状态</li>
          <li>GET /api/mais-bot/groups/:groupId/events?after= — NDJSON 实时事件流</li>
        </ul>
      </div>
    </div>
  </div>
</template>
