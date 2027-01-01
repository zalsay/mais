<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import {
  consumeSpeechSynthesisStream,
  fetchSpeechConfig,
  fetchSpeechModels,
  saveSpeechConfig,
  startSpeechSynthesisStream,
  type SpeechConfig,
  type SpeechConfigUpdate,
} from '../api/speech.js'
import { StreamingPcmPlayer } from '../utils/speechAudio.js'

const store = useHubStore()
const loading = ref(true)
const saving = ref(false)
const savedNotice = ref('')
const errorNotice = ref('')
const remoteConfig = ref<SpeechConfig>()
const clearKeyRequested = ref(false)

const form = reactive({
  baseUrl: '',
  apiKey: '',
  asrModel: '',
  ttsModel: '',
  ttsVoice: '',
  ttsLanguage: 'zh',
})

const asrModels = ref<Array<{ id: string; label: string }>>([])
const ttsModels = ref<Array<{ id: string; label: string }>>([])
const loadingAsrModels = ref(false)
const loadingTtsModels = ref(false)
const modelListNotice = ref('')

const voiceOptions = [
  { id: 'lin', label: '中文女声 (zh)' },
  { id: 'wei', label: '中文 (zh)' },
  { id: 'jun', label: '中文 (zh)' },
  { id: 'arthur', label: '英语男声 (en)' },
  { id: 'nora', label: '英语女声 (en)' },
  { id: 'haruka', label: '日语女声 (ja)' },
  { id: 'ren', label: '日语 (ja)' },
  { id: 'minji', label: '韩语 (ko)' },
]

const testingTts = ref(false)
const testError = ref('')
const testingTtsLabel = computed(() => testingTts.value ? '停止试听' : '试听语音')
const clearKeyButtonLabel = computed(() => clearKeyRequested.value ? '取消清除密钥' : '清除已保存密钥')
const sectionSummary = computed(() => {
  const c = remoteConfig.value
  return c ? `当前：${c.asrModel} · ${c.ttsModel}` : ''
})

function applyConfig(c: SpeechConfig): void {
  remoteConfig.value = c
  form.baseUrl = c.baseUrl
  form.apiKey = ''
  form.asrModel = c.asrModel
  form.ttsModel = c.ttsModel
  form.ttsVoice = c.ttsVoice
  form.ttsLanguage = c.ttsLanguage
  clearKeyRequested.value = false
}

async function load(): Promise<void> {
  loading.value = true
  errorNotice.value = ''
  try {
    applyConfig(await fetchSpeechConfig(store.hubBaseUrl, store.webToken))
  } catch (error) {
    errorNotice.value = error instanceof Error ? error.message : '读取语音配置失败'
  } finally {
    loading.value = false
  }
}

async function save(partial: boolean): Promise<boolean> {
  saving.value = true
  errorNotice.value = ''
  savedNotice.value = ''
  try {
    const payload: SpeechConfigUpdate = partial
      ? {
          baseUrl: form.baseUrl.trim() || remoteConfig.value?.defaults.baseUrl || '',
          apiKey: form.apiKey,
          clearApiKey: clearKeyRequested.value,
        }
      : {
          baseUrl: form.baseUrl.trim(),
          apiKey: form.apiKey,
          clearApiKey: clearKeyRequested.value,
          asrModel: form.asrModel.trim(),
          ttsModel: form.ttsModel.trim(),
          ttsVoice: form.ttsVoice.trim(),
          ttsLanguage: form.ttsLanguage.trim(),
        }
    applyConfig(await saveSpeechConfig(store.hubBaseUrl, store.webToken, payload))
    savedNotice.value = '语音配置已保存。'
    return true
  } catch (error) {
    errorNotice.value = error instanceof Error ? error.message : '保存失败'
    return false
  } finally {
    saving.value = false
  }
}

async function refreshModels(kind: 'transcription' | 'speech'): Promise<void> {
  modelListNotice.value = ''
  errorNotice.value = ''
  const flag = kind === 'transcription' ? loadingAsrModels : loadingTtsModels
  flag.value = true
  try {
    if (!await save(true)) return
    savedNotice.value = ''
    const models = await fetchSpeechModels(store.hubBaseUrl, store.webToken, kind)
    if (kind === 'transcription') asrModels.value = models
    else ttsModels.value = models
    modelListNotice.value = models.length
      ? `已从 Magpie 获取 ${models.length} 个${kind === 'transcription' ? '语音识别' : '语音合成'}模型。`
      : 'Magpie 返回了 0 个模型，请确认当前密钥拥有该类型模型的调用权限。'
  } catch (error) {
    errorNotice.value = error instanceof Error ? error.message : '拉取模型列表失败'
  } finally {
    flag.value = false
  }
}

let testCtrl: AbortController | undefined
let testPlayer: StreamingPcmPlayer | undefined

function stopTest(): void {
  testCtrl?.abort()
  testCtrl = undefined
  testPlayer?.stop()
  testPlayer = undefined
  testingTts.value = false
}

async function previewTts(): Promise<void> {
  if (testingTts.value) { stopTest(); return }
  stopTest()
  testError.value = ''
  testingTts.value = true
  const ctrl = new AbortController()
  testCtrl = ctrl
  try {
    const player = new StreamingPcmPlayer()
    testPlayer = player
    const res = await startSpeechSynthesisStream(store.hubBaseUrl, store.webToken, {
      text: '你好，这是 Mais 的语音合成试听，正在使用 Magpie 语音服务。',
      model: form.ttsModel.trim() || undefined,
      voice: form.ttsVoice.trim() || undefined,
      language: form.ttsLanguage.trim(),
    }, ctrl.signal)
    await consumeSpeechSynthesisStream(res, ctrl.signal, samples => player.push(samples))
    if (!ctrl.signal.aborted) {
      await player.endStream()
      player.stop()
      if (!ctrl.signal.aborted) testingTts.value = false
    }
  } catch (error) {
    if (!ctrl.signal.aborted) {
      testError.value = error instanceof Error ? error.message : '试听失败'
    }
  } finally {
    if (!ctrl.signal.aborted) stopTest()
  }
}

onMounted(() => { void load() })
onBeforeUnmount(() => { stopTest() })
</script>

<template>
  <section class="mx-auto flex max-w-3xl flex-col gap-5" aria-label="语音模型配置">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="text-base font-semibold text-studio-ink">语音模型（ASR / TTS）</h2>
        <p class="mt-1 text-xs leading-relaxed text-studio-muted">
          录音识别（ASR）与气泡流式朗读（TTS）均通过 Hub 代理调用 Magpie 语音服务。API Key 只保存在服务端，不会下发到浏览器。
        </p>
        <p v-if="sectionSummary" class="mt-1 font-mono text-[11px] text-studio-muted">{{ sectionSummary }}</p>
      </div>
      <span class="material-symbols-outlined text-studio-accent">record_voice_over</span>
    </div>

    <div v-if="loading" role="status" class="text-sm text-studio-muted">正在读取语音配置…</div>

    <template v-else>
      <div class="flex flex-col gap-4 rounded-2xl border border-studio-border bg-studio-panel p-5">
        <h3 class="text-sm font-semibold text-studio-ink">Magpie 服务连接</h3>
        <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
          <span>Magpie Base URL</span>
          <input
            v-model="form.baseUrl"
            placeholder="http://127.0.0.1:3425/v1"
            class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          />
        </label>
        <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
          <span>Magpie API Key</span>
          <input
            v-model="form.apiKey"
            type="password"
            autocomplete="off"
            :placeholder="remoteConfig?.hasApiKey ? '已配置密钥（留空保持不变）' : '输入具备 ASR 与 TTS 模型权限的 API Key'"
            class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          />
        </label>
        <p class="text-xs text-studio-muted">
          当前状态：
          <span :class="remoteConfig?.hasApiKey ? 'text-studio-accent' : 'text-amber-300'">
            {{ remoteConfig?.hasApiKey ? (remoteConfig.apiKeyStored ? '已保存专用密钥' : '使用配置/环境变量中的密钥') : '未配置密钥' }}
          </span>
          <button
            v-if="remoteConfig?.apiKeyStored"
            type="button"
            class="ml-3 text-xs text-rose-300 hover:underline"
            @click="clearKeyRequested = !clearKeyRequested"
          >
            {{ clearKeyButtonLabel }}
          </button>
        </p>
      </div>

      <div class="flex flex-col gap-4 rounded-2xl border border-studio-border bg-studio-panel p-5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-studio-ink">语音识别（ASR）</h3>
          <button
            type="button"
            class="rounded-lg border border-studio-border px-3 py-1.5 text-xs text-studio-ink hover:border-studio-accent disabled:opacity-50"
            :disabled="loadingAsrModels || saving"
            @click="refreshModels('transcription')"
          >
            {{ loadingAsrModels ? '拉取中…' : '保存连接并获取 ASR 模型' }}
          </button>
        </div>
        <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
          <span>ASR 模型 ID</span>
          <input
            v-model="form.asrModel"
            list="speech-asr-model-list"
            placeholder="openvino-asr/sensevoice-small-transcribe"
            class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          />
          <datalist id="speech-asr-model-list">
            <option v-for="m in asrModels" :key="m.id" :value="m.id">{{ m.label }}</option>
            <option value="openvino-asr/sensevoice-small-transcribe">SenseVoice Small（快）</option>
            <option value="openvino-asr/qwen3-asr-1.7b-transcribe">Qwen3 ASR 1.7B</option>
          </datalist>
        </label>
        <p class="text-[11px] text-studio-muted">可直接输入模型 ID，或点击右上角按钮从 Magpie（kind=transcription）拉取可用模型。录音在浏览器转为 16 kHz 单声道 WAV 后上传。</p>
      </div>

      <div class="flex flex-col gap-4 rounded-2xl border border-studio-border bg-studio-panel p-5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-studio-ink">语音合成（TTS）</h3>
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="rounded-lg border border-studio-border px-3 py-1.5 text-xs text-studio-ink hover:border-studio-accent disabled:opacity-50"
              :disabled="loadingTtsModels || saving"
              @click="refreshModels('speech')"
            >
              {{ loadingTtsModels ? '拉取中…' : '获取 TTS 模型' }}
            </button>
            <button
              type="button"
              class="rounded-lg border border-studio-border px-3 py-1.5 text-xs text-studio-accent hover:bg-studio-bg"
              @click="previewTts"
            >
              {{ testingTtsLabel }}
            </button>
          </div>
        </div>
        <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
          <span>TTS 模型 ID</span>
          <input
            v-model="form.ttsModel"
            list="speech-tts-model-list"
            placeholder="neutts/neutts-mini-1"
            class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
          />
          <datalist id="speech-tts-model-list">
            <option v-for="m in ttsModels" :key="m.id" :value="m.id">{{ m.label }}</option>
            <option value="neutts/neutts-mini-1">NeuTTS Mini 1</option>
          </datalist>
        </label>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
            <span>音色（Voice）</span>
            <input
              v-model="form.ttsVoice"
              list="speech-tts-voice-list"
              placeholder="lin"
              class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
            />
            <datalist id="speech-tts-voice-list">
              <option v-for="v in voiceOptions" :key="v.id" :value="v.id">{{ v.label }}</option>
            </datalist>
          </label>
          <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
            <span>语言（留空则跟随音色语言）</span>
            <input
              v-model="form.ttsLanguage"
              placeholder="zh"
              class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
            />
          </label>
        </div>
        <p v-if="testError" role="alert" class="rounded-xl border border-amber-400/30 bg-amber-400/10 p-3 text-xs text-amber-200">{{ testError }}</p>
      </div>

      <p v-if="modelListNotice" class="text-xs text-studio-muted">{{ modelListNotice }}</p>
      <p v-if="errorNotice" role="alert" class="text-xs text-rose-300">{{ errorNotice }}</p>
      <p v-if="savedNotice" role="status" class="text-xs text-studio-accent">{{ savedNotice }}</p>

      <div class="flex justify-end">
        <button
          type="button"
          class="rounded-lg bg-studio-accent px-4 py-2 text-xs font-semibold text-studio-on-accent hover:opacity-90 disabled:opacity-50"
          :disabled="saving"
          @click="save(false)"
        >
          {{ saving ? '保存中…' : '保存语音配置' }}
        </button>
      </div>
    </template>
  </section>
</template>
