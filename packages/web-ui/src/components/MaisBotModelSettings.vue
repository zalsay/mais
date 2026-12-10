<script setup lang="ts">
import { computed, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'

const store = useHubStore()
const config = computed(() => store.maisBotModelConfig)

const native = computed(() => store.maisNativeWeb.kind === 'native' ? store.maisNativeWeb : undefined)
const legacy = computed(() => store.maisNativeWeb.kind === 'legacy')
const settingsUrl = computed(() => native.value?.url ?? (legacy.value ? config.value?.nativeSettingsUrl : null))
watch(legacy, enabled => { if (enabled) void store.refreshMaisBotModelConfig() }, { immediate: true })
</script>

<template>
  <section class="mx-auto flex max-w-3xl flex-col gap-5" aria-label="Mais Bot 模型配置">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="text-base font-semibold text-studio-ink">Mais Bot 模型</h2>
        <p class="mt-1 text-xs leading-relaxed text-studio-muted">
          使用 DSH 原生配置页面管理 Provider、模型、API Base URL 和凭据。Mais Bot 不再维护第二套模型配置。
        </p>
      </div>
      <span class="material-symbols-outlined text-studio-accent">settings_suggest</span>
    </div>

    <div class="rounded-2xl border border-studio-border bg-studio-panel p-5">
      <div class="flex items-start gap-3">
        <span class="material-symbols-outlined shrink-0 text-studio-accent">open_in_new</span>
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-semibold text-studio-ink">DSH 原生模型配置</h3>
          <p class="mt-1 text-xs leading-relaxed text-studio-muted">
            配置会直接写入 Mais Bot 专用 DSH 的 settings 和 credentials。不会修改远程 Agent，也不会复用其他 DSH 实例。
          </p>
          <a
            v-if="settingsUrl"
            :href="settingsUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="mobile-tap mt-4 inline-flex items-center gap-2 rounded-lg bg-studio-accent px-4 py-2 text-xs font-semibold text-studio-on-accent"
          >
            打开 DSH 原生配置页面
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">open_in_new</span>
          </a>
          <p v-else class="mt-4 rounded-xl border border-amber-400/30 bg-amber-400/10 p-3 text-xs leading-relaxed text-amber-200">
            Mais Bot 专用 DSH 原生配置服务尚未接入。接入后这里会直接打开 DSH 原生模型页面。
          </p>
        </div>
      </div>
    </div>

    <div v-if="store.maisNativeWeb.kind === 'pending' || (legacy && store.maisBotModelLoading)" role="status" class="text-sm text-studio-muted">正在读取 Mais Bot 状态…</div>
    <div v-else-if="legacy && store.maisBotModelError" role="alert" class="rounded-xl border border-studio-border p-4 text-sm text-studio-muted">{{ store.maisBotModelError }}</div>
    <div v-else-if="legacy && config" class="rounded-2xl border border-studio-border bg-studio-panel p-4 text-xs text-studio-muted">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span>{{ config.currentModel ? '当前主会话模型' : (config.selectedModel && !config.sessionConnected ? '已保存的模型' : '默认模型') }}</span>
        <strong class="font-mono text-studio-ink">{{ config.currentModel ?? (!config.sessionConnected ? config.selectedModel : null) ?? config.defaultModel ?? config.serverDefaultModel ?? '由 DSH 原生配置决定' }}</strong>
      </div>
      <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span>ACP / DSH 可选模型</span>
        <span class="text-studio-ink">{{ config.models.length }} 个</span>
      </div>
    </div>
  </section>
</template>
