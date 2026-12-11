<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { requestNativeModel, type NativeDefaultModelDetails, type NativeDefaultModelUpdate, type NativeModelSelection, type NativeModelTarget } from '../api/maisNativeChat.js'
import { formatReasoningEffortLabel, isReasoningEffort } from '../utils/reasoningEffort.js'
import ReasoningEffortSlider from './ReasoningEffortSlider.vue'
import StudioSelect from './StudioSelect.vue'

const props = defineProps<{
  endpoint: string
  externalConfig?: NativeDefaultModelDetails
}>()
const emit = defineEmits<{ updated: [config: NativeDefaultModelDetails] }>()
const config = ref<NativeDefaultModelDetails>()
const pending = ref(false)
const notice = ref('')
const error = ref('')
let request: AbortController | undefined

const modelKey = (selection: NativeModelSelection) => JSON.stringify([selection.provider, selection.model])
const options = computed(() => config.value?.models.map(model => ({ value: modelKey(model), label: model.label })) ?? [])

function modelRow(target: NativeModelTarget, label: string, selection?: NativeModelSelection | null) {
  const key = selection ? modelKey(selection) : ''
  const entry = config.value?.models.find(model => modelKey(model) === key)
  const reasoning = entry?.reasoning
  const efforts: { id: string | null; name: string }[] = reasoning?.efforts.map(({ id, name }) => ({
    id, name: id === 'off' ? '关闭' : id === 'max' ? '最高' : isReasoningEffort(id) ? formatReasoningEffortLabel(id) : name,
  })) ?? []
  if (efforts.length && !reasoning?.defaultEffort) efforts.unshift({ id: null, name: '跟随模型默认' })
  const placeholder = selection ? entry?.label ?? `${selection.provider} / ${selection.model}`
    : pending.value ? '正在读取…'
    : target === 'default-model' ? '暂无默认模型' : selection === null ? '跟随默认模型' : '未确认'
  return {
    target, label, selection, key, placeholder, efforts,
    effort: selection?.reasoningEffort ?? reasoning?.defaultEffort ?? null,
    effortLabel: target === 'session-model' ? '当前会话思考深度' : '默认思考深度',
  }
}

const rows = computed(() => [
  modelRow('session-model', '当前会话模型', config.value?.current),
  modelRow('default-model', '默认模型', config.value?.default),
])

async function load(update?: { target: NativeModelTarget; selection: NativeDefaultModelUpdate }) {
  if (pending.value) return
  const ctrl = request = new AbortController()
  pending.value = true
  notice.value = ''
  error.value = ''
  try {
    const result = await requestNativeModel(props.endpoint, ctrl.signal, update)
    if (!ctrl.signal.aborted) {
      config.value = result
      emit('updated', result)
      if (update) notice.value = update.target === 'session-model'
        ? '当前会话已切换，下次回复生效。'
        : update.selection.reasoningEffort === undefined ? '默认模型已保存' : '默认思考深度已保存'
    }
  } catch (err) {
    if (!ctrl.signal.aborted) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (request === ctrl) {
      request = undefined
      pending.value = false
    }
  }
}

function select(target: NativeModelTarget, value: string) {
  const model = config.value?.models.find(item => modelKey(item) === value)
  const row = rows.value.find(item => item.target === target)
  if (model && value !== row?.key) void load({ target, selection: { provider: model.provider, model: model.model } })
}

function selectEffort(row: ReturnType<typeof modelRow>, reasoningEffort: string | null) {
  const selection = row.selection
  if (selection && reasoningEffort !== row.effort) {
    void load({ target: row.target, selection: { provider: selection.provider, model: selection.model, reasoningEffort } })
  }
}

watch(() => props.externalConfig, (next) => {
  if (next && next !== config.value) config.value = next
}, { immediate: true })

watch(() => props.endpoint, () => {
  request?.abort()
  pending.value = false
  config.value = undefined
  void load()
}, { immediate: true })
onBeforeUnmount(() => request?.abort())
</script>

<template>
  <section class="mais-bot-default-model-card">
    <header class="model-card-heading">
      <h2>模型设置</h2>
      <button
        type="button"
        class="model-card-refresh"
        aria-label="刷新主 Bot 模型"
        title="刷新模型列表"
        :disabled="pending"
        @click="load()"
      >
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 5v5h-5M19.7 10a8 8 0 1 0-.9 7" />
        </svg>
      </button>
    </header>
    <div v-for="row in rows" :key="row.target" class="model-card-row">
      <h3>{{ row.label }}</h3>
      <StudioSelect
        :aria-label="`Mais Bot ${row.label}选择`"
        :model-value="row.key"
        :options="options"
        :placeholder="row.placeholder"
        :disabled="pending || !options.length"
        :slider-available="row.efforts.length > 1"
        :models-title="`选择${row.label}`"
        @update:model-value="select(row.target, $event)"
      >
        <template #slider="{ openModels, selectedLabel }">
          <div class="mb-1 text-center text-xs text-studio-muted">{{ row.effortLabel }}</div>
          <ReasoningEffortSlider
            :model-value="row.effort"
            :efforts="row.efforts"
            :model-label="selectedLabel"
            interactive-model
            :label="row.effortLabel"
            @open-models="openModels"
            @update:model-value="selectEffort(row, $event)"
          />
        </template>
      </StudioSelect>
    </div>
    <p v-if="config" class="model-card-hint">切换当前会话模型后，DSH 会在后台更新默认模型。</p>
    <p v-if="notice" class="model-card-feedback" role="status">{{ notice }}</p>
    <p v-if="error" class="model-card-feedback model-card-feedback--error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.mais-bot-default-model-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--bt-line);
  border-radius: 12px;
  background: var(--bt-card);
}

.model-card-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.model-card-heading h2 {
  font-size: 13px;
  font-weight: 600;
  color: var(--bt-ink);
}

.model-card-refresh {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  color: var(--bt-ink-3);
}

.model-card-refresh:hover:not(:disabled) {
  background: var(--bt-line);
  color: var(--bt-ink);
}

.model-card-refresh:disabled { opacity: .45; }

.model-card-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
}

.model-card-row h3, .model-card-hint {
  color: var(--bt-ink-3);
  font-size: 12px;
}

.model-card-feedback {
  color: var(--bt-ink-2);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.model-card-feedback--error { color: var(--bt-danger); }

@media (pointer: coarse) {
  .model-card-refresh { width: 44px; height: 44px; }
}
</style>
