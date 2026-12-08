<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { requestNativeDefaultModel, type NativeDefaultModelDetails, type NativeModelSelection } from '../api/maisNativeChat.js'
import StudioSelect from './StudioSelect.vue'

const props = defineProps<{ endpoint: string }>()
const config = ref<NativeDefaultModelDetails>()
const pending = ref(false)
const notice = ref('')
const error = ref('')
let request: AbortController | undefined

const modelKey = (selection: NativeModelSelection) => JSON.stringify([selection.provider, selection.model])
const selected = computed(() => config.value?.default ? modelKey(config.value.default) : '')
const options = computed(() => config.value?.models.map(model => ({ value: modelKey(model), label: model.label })) ?? [])
function labelFor(selection: NativeModelSelection) {
  return options.value.find(option => option.value === modelKey(selection))?.label ?? `${selection.provider} / ${selection.model}`
}

async function load(selection?: NativeModelSelection) {
  if (pending.value) return
  const ctrl = request = new AbortController()
  pending.value = true
  notice.value = ''
  error.value = ''
  try {
    const result = await requestNativeDefaultModel(props.endpoint, ctrl.signal, selection)
    if (!ctrl.signal.aborted) {
      config.value = result
      if (selection) notice.value = '默认模型已保存'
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

function select(value: string) {
  const model = config.value?.models.find(item => modelKey(item) === value)
  if (model && value !== selected.value) void load({ provider: model.provider, model: model.model })
}

watch(() => props.endpoint, () => {
  request?.abort()
  pending.value = false
  config.value = undefined
  void load()
}, { immediate: true })
onBeforeUnmount(() => request?.abort())
</script>

<template>
  <div class="bt-panel-sec mais-bot-default-model-card">
    <div class="bt-panel-label flex items-center justify-between">
      默认模型
      <button type="button" class="mobile-tap" aria-label="刷新主 Bot 默认模型" :disabled="pending" @click="load()">
        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
      </button>
    </div>
    <div class="bt-panel-card">
      <StudioSelect
        aria-label="Mais Bot 默认模型选择"
        :model-value="selected"
        :options="options"
        :placeholder="config?.default ? labelFor(config.default) : pending ? '正在读取…' : '暂无默认模型'"
        :disabled="pending || !options.length"
        @update:model-value="select"
      />
      <p v-if="config" class="bt-panel-card-sub">
        当前会话：{{ config.current ? labelFor(config.current) : config.current === null ? '跟随默认模型' : '未确认' }}
      </p>
      <p v-if="config" class="bt-panel-card-sub">已单独选过模型的会话不受影响。</p>
      <p v-if="notice" class="bt-panel-card-sub" role="status">{{ notice }}</p>
      <p v-if="error" class="dsb-composer-error" role="alert">{{ error }}</p>
    </div>
  </div>
</template>
