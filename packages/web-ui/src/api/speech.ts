import { resolveEffectiveBaseUrl } from './hubClient.js'

export interface SpeechConfig {
  readonly baseUrl: string
  readonly hasApiKey: boolean
  readonly apiKeyStored: boolean
  readonly asrModel: string
  readonly ttsModel: string
  readonly ttsVoice: string
  readonly ttsLanguage: string
  readonly defaults: {
    readonly baseUrl: string
    readonly asrModel: string
    readonly ttsModel: string
    readonly ttsVoice: string
    readonly ttsLanguage: string
  }
}

export interface SpeechConfigUpdate {
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly clearApiKey?: boolean
  readonly asrModel?: string
  readonly ttsModel?: string
  readonly ttsVoice?: string
  readonly ttsLanguage?: string
}

export interface SpeechModelInfo {
  readonly id: string
  readonly label: string
}

function endpoint(baseUrl: string, suffix: string): string {
  return `${resolveEffectiveBaseUrl(baseUrl)}/api/speech${suffix}`
}

function headers(token: string, json = false): Record<string, string> {
  return {
    accept: 'application/json',
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
}

async function ensureOk(res: Response, fallback: string): Promise<void> {
  if (res.ok) return
  const body = await res.json().catch(() => undefined) as { message?: string; error?: string } | undefined
  throw new Error(body?.message || body?.error || `${fallback}（HTTP ${res.status}）`)
}

export async function fetchSpeechConfig(baseUrl: string, token: string, signal?: AbortSignal): Promise<SpeechConfig> {
  const res = await fetch(endpoint(baseUrl, '/config'), {
    credentials: 'include',
    cache: 'no-store',
    headers: headers(token),
    signal,
  })
  await ensureOk(res, '读取语音配置失败')
  return res.json() as Promise<SpeechConfig>
}

export async function saveSpeechConfig(
  baseUrl: string,
  token: string,
  update: SpeechConfigUpdate,
  signal?: AbortSignal,
): Promise<SpeechConfig> {
  const res = await fetch(endpoint(baseUrl, '/config'), {
    method: 'PUT',
    credentials: 'include',
    headers: headers(token, true),
    body: JSON.stringify(update),
    signal,
  })
  await ensureOk(res, '保存语音配置失败')
  return res.json() as Promise<SpeechConfig>
}

export async function fetchSpeechModels(
  baseUrl: string,
  token: string,
  kind: 'transcription' | 'speech',
  signal?: AbortSignal,
): Promise<SpeechModelInfo[]> {
  const res = await fetch(endpoint(baseUrl, `/models?kind=${kind}`), {
    credentials: 'include',
    headers: headers(token),
    signal,
  })
  await ensureOk(res, '获取 Magpie 模型列表失败')
  const data = await res.json() as { models?: SpeechModelInfo[] }
  return Array.isArray(data.models) ? data.models : []
}

export async function transcribeAudio(
  baseUrl: string,
  token: string,
  input: { audioBase64: string; mimeType?: string; model?: string },
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(endpoint(baseUrl, '/asr'), {
    method: 'POST',
    credentials: 'include',
    headers: headers(token, true),
    body: JSON.stringify(input),
    signal,
  })
  await ensureOk(res, '语音识别失败')
  const data = await res.json() as { text?: unknown }
  return typeof data.text === 'string' ? data.text : ''
}

function base64ToPcmFloat32(b64: string): Float32Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const view = new DataView(bytes.buffer)
  const count = bytes.byteLength >> 1
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true) / 32768
  return out
}

export async function startSpeechSynthesisStream(
  baseUrl: string,
  token: string,
  input: { text: string; model?: string; voice?: string; language?: string },
  signal: AbortSignal,
): Promise<Response> {
  const res = await fetch(endpoint(baseUrl, '/tts'), {
    method: 'POST',
    credentials: 'include',
    headers: { ...headers(token, true), accept: 'text/event-stream' },
    body: JSON.stringify(input),
    signal,
  })
  if (!res.ok) await ensureOk(res, '语音合成失败')
  if (!res.body || !res.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error('语音合成服务未返回事件流。')
  }
  return res
}

export async function consumeSpeechSynthesisStream(
  res: Response,
  signal: AbortSignal,
  onChunk: (samples: Float32Array) => void,
): Promise<void> {
  if (!res.body) throw new Error('语音合成流为空。')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let doneReceived = false

  const handleEvent = (rawEvent: string): void => {
    if (!rawEvent.trim()) return
    let eventName = 'message'
    const dataLines: string[] = []
    for (const line of rawEvent.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }
    const data = dataLines.join('\n')
    if (!data) return
    let parsed: { type?: string; audio?: unknown; message?: string; error?: unknown } | undefined
    try { parsed = JSON.parse(data) as typeof parsed } catch { parsed = undefined }
    const type = eventName !== 'message' ? eventName : (parsed?.type ?? '')
    if (type === 'speech.audio.delta') {
      if (typeof parsed?.audio === 'string' && parsed.audio) onChunk(base64ToPcmFloat32(parsed.audio))
    } else if (type === 'speech.audio.done') {
      doneReceived = true
    } else if (type === 'error') {
      throw new Error(parsed?.message || '语音合成流返回错误。')
    }
  }

  try {
    while (!doneReceived) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split(/\r?\n\r?\n/)
      buffer = parts.pop() ?? ''
      for (const part of parts) handleEvent(part)
      if (buffer.length > 4_000_000) throw new Error('语音合成事件过大。')
      if (doneReceived) break
    }
    if (!doneReceived && buffer.trim()) {
      for (const part of buffer.split(/\r?\n\r?\n/)) handleEvent(part)
    }
  } finally {
    await Promise.resolve(reader.cancel()).catch(() => undefined)
    try { reader.releaseLock() } catch { /* already released */ }
  }
  if (!doneReceived && !signal.aborted) {
    throw new Error('语音合成流在完成前中断。')
  }
}
