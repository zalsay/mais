import { ref } from 'vue'
import { consumeSpeechSynthesisStream, startSpeechSynthesisStream } from '../api/speech.js'
import { splitSpeechChunks, StreamingPcmPlayer, textForSpeech } from './speechAudio.js'

const activeKey = ref<string | null>(null)
const errorKey = ref<string | null>(null)
const busy = ref(false)
const playing = ref(false)
const errorText = ref('')

let controller: AbortController | null = null
let player: StreamingPcmPlayer | null = null
let runId = 0
let errorTimer: ReturnType<typeof setTimeout> | undefined

export function useTtsPlayback() {
  return { activeKey, errorKey, busy, playing, errorText }
}

export function stopTtsPlayback(): void {
  runId += 1
  controller?.abort()
  controller = null
  player?.stop()
  player = null
  activeKey.value = null
  busy.value = false
  playing.value = false
}

export function clearTtsError(): void {
  if (errorTimer !== undefined) { clearTimeout(errorTimer); errorTimer = undefined }
  errorText.value = ''
  errorKey.value = null
}

function fail(key: string, message: string): void {
  stopTtsPlayback()
  errorKey.value = key
  errorText.value = message
  if (errorTimer !== undefined) clearTimeout(errorTimer)
  errorTimer = setTimeout(() => { clearTtsError() }, 8000)
}

export async function toggleTtsPlayback(key: string, markdown: string, baseUrl: string, token: string): Promise<void> {
  if (activeKey.value === key && (busy.value || playing.value)) {
    stopTtsPlayback()
    return
  }
  stopTtsPlayback()
  clearTtsError()
  if (typeof window === 'undefined') return

  const plain = textForSpeech(markdown)
  if (!plain) {
    fail(key, '这条消息没有可朗读的文字内容。')
    return
  }
  const chunks = splitSpeechChunks(plain, 420)
  const ctrl = new AbortController()
  let pcmPlayer: StreamingPcmPlayer
  try {
    pcmPlayer = new StreamingPcmPlayer()
    pcmPlayer.resume()
  } catch (error) {
    fail(key, error instanceof Error ? error.message : '当前浏览器不支持语音播放。')
    return
  }

  const run = ++runId
  controller = ctrl
  player = pcmPlayer
  activeKey.value = key
  busy.value = true

  const pushChunk = (samples: Float32Array) => {
    if (run !== runId || ctrl.signal.aborted) return
    pcmPlayer.push(samples)
    if (busy.value) {
      busy.value = false
      playing.value = true
    }
  }

  const isCurrent = () => run === runId && !ctrl.signal.aborted
  let current: Promise<Response | Error> = startSpeechSynthesisStream(baseUrl, token, { text: chunks[0]! }, ctrl.signal).catch(e => (e instanceof Error ? e : new Error(String(e))))
  try {
    for (let i = 0; i < chunks.length; i++) {
      const next = i + 1 < chunks.length
        ? startSpeechSynthesisStream(baseUrl, token, { text: chunks[i + 1]! }, ctrl.signal).catch(e => (e instanceof Error ? e : new Error(String(e))))
        : null
      const res = await current
      if (res instanceof Error) {
        if (!isCurrent()) return
        throw res
      }
      if (!isCurrent()) return
      await consumeSpeechSynthesisStream(res, ctrl.signal, pushChunk)
      if (!isCurrent()) return
      current = next ?? Promise.resolve(null as unknown as Response)
    }
    if (!isCurrent()) return
    busy.value = false
    playing.value = true
    await pcmPlayer.endStream()
    if (isCurrent()) {
      pcmPlayer.stop()
      controller = null
      player = null
      activeKey.value = null
      playing.value = false
    }
  } catch (error) {
    if (!isCurrent()) return
    pcmPlayer.stop()
    controller = null
    player = null
    fail(key, error instanceof Error ? error.message : '语音合成播放失败。')
  }
}
