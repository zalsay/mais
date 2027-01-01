import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { HubServerConfig } from './config.js'

const DEFAULT_MAGPIE_BASE_URL = 'http://127.0.0.1:3425/v1'
const DEFAULT_ASR_MODEL = 'openvino-asr/sensevoice-small-transcribe'
const DEFAULT_TTS_MODEL = 'neutts/neutts-mini-1'
const DEFAULT_TTS_VOICE = 'lin'
const DEFAULT_TTS_LANGUAGE = 'zh'
const MAX_AUDIO_BYTES = 25 * 1024 * 1024

interface StoredSpeechSettings {
  baseUrl?: string
  apiKey?: string
  asrModel?: string
  ttsModel?: string
  ttsVoice?: string
  ttsLanguage?: string
}

export interface SpeechRouteOptions {
  readonly config: HubServerConfig
  readonly authorize: (request: FastifyRequest, reply: FastifyReply) => boolean
  readonly settingsFile?: string
  readonly env?: NodeJS.ProcessEnv
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

function sameOriginRequest(request: FastifyRequest): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

function readStoredSettings(file: string | undefined): StoredSpeechSettings {
  if (!file) return {}
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return raw as StoredSpeechSettings
  } catch {
    return {}
  }
}

function writeStoredSettings(file: string, data: StoredSpeechSettings): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

function errorMessageFromBody(raw: string, fallback: string): string {
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message
    if (typeof parsed.detail === 'string' && parsed.detail) return parsed.detail
    if (parsed.error && typeof parsed.error === 'object') {
      const msg = (parsed.error as Record<string, unknown>).message
      if (typeof msg === 'string' && msg) return msg
    }
  } catch {
    // plain text error body
  }
  return raw.slice(0, 300)
}

export function registerSpeechRoutes(app: FastifyInstance, options: SpeechRouteOptions): void {
  const { config } = options
  const env = options.env ?? process.env
  const settingsFile = options.settingsFile === undefined ? config.speechSettingsFile : (options.settingsFile || undefined)
  const stored = readStoredSettings(settingsFile)
  const activeTts = new Set<() => void>()

  app.addHook('preClose', async () => {
    for (const close of activeTts) close()
    activeTts.clear()
  })

  const defaultBaseUrl = normalizeBaseUrl(config.magpie?.baseUrl || env['MAIS_MAGPIE_BASE_URL'] || DEFAULT_MAGPIE_BASE_URL)
  const currentBaseUrl = (): string => stored.baseUrl || defaultBaseUrl
  const currentApiKey = (): string => (
    stored.apiKey
    || config.magpie?.apiKey
    || (config.magpie?.apiKeyEnv ? env[config.magpie.apiKeyEnv] : '')
    || env['MAIS_MAGPIE_API_KEY']
    || ''
  )
  const currentAsrModel = (): string => stored.asrModel || DEFAULT_ASR_MODEL
  const currentTtsModel = (): string => stored.ttsModel || DEFAULT_TTS_MODEL
  const currentTtsVoice = (): string => stored.ttsVoice || DEFAULT_TTS_VOICE
  const currentTtsLanguage = (): string => stored.ttsLanguage !== undefined ? stored.ttsLanguage : DEFAULT_TTS_LANGUAGE

  function publicSettings() {
    return {
      baseUrl: currentBaseUrl(),
      hasApiKey: Boolean(currentApiKey()),
      apiKeyStored: Boolean(stored.apiKey),
      asrModel: currentAsrModel(),
      ttsModel: currentTtsModel(),
      ttsVoice: currentTtsVoice(),
      ttsLanguage: currentTtsLanguage(),
      defaults: {
        baseUrl: defaultBaseUrl,
        asrModel: DEFAULT_ASR_MODEL,
        ttsModel: DEFAULT_TTS_MODEL,
        ttsVoice: DEFAULT_TTS_VOICE,
        ttsLanguage: DEFAULT_TTS_LANGUAGE,
      },
    }
  }

  function guard(request: FastifyRequest, reply: FastifyReply): boolean {
    void reply.header('cache-control', 'no-store')
    if (!sameOriginRequest(request)) {
      void reply.code(403).send({ error: 'invalid_origin' })
      return false
    }
    return options.authorize(request, reply)
  }

  function persist(reply: FastifyReply): boolean {
    if (!settingsFile) return true
    try {
      writeStoredSettings(settingsFile, stored)
      return true
    } catch {
      void reply.code(500).send({ error: 'speech_settings_save_failed', message: '语音配置保存失败，请检查服务端目录权限。' })
      return false
    }
  }

  const configUpdateSchema = z.strictObject({
    baseUrl: z.string().trim().min(1).max(512).refine(isHttpUrl, '请输入有效的 HTTP/HTTPS 服务地址').optional(),
    apiKey: z.string().max(512).optional(),
    clearApiKey: z.boolean().optional(),
    asrModel: z.string().trim().min(1).max(200).optional(),
    ttsModel: z.string().trim().min(1).max(200).optional(),
    ttsVoice: z.string().trim().max(80).optional(),
    ttsLanguage: z.string().trim().max(32).optional(),
  })

  app.get('/api/speech/config', async (request, reply) => {
    if (!guard(request, reply)) return
    return publicSettings()
  })

  app.put('/api/speech/config', { bodyLimit: 32_768 }, async (request, reply) => {
    if (!guard(request, reply)) return
    const parsed = configUpdateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_speech_config', message: '语音模型配置格式无效，请检查服务地址与模型名称。' })
    const next: StoredSpeechSettings = { ...stored }
    if (parsed.data.baseUrl !== undefined) next.baseUrl = normalizeBaseUrl(parsed.data.baseUrl)
    if (parsed.data.clearApiKey) delete next.apiKey
    else if (parsed.data.apiKey?.trim()) next.apiKey = parsed.data.apiKey.trim()
    if (parsed.data.asrModel !== undefined) next.asrModel = parsed.data.asrModel
    if (parsed.data.ttsModel !== undefined) next.ttsModel = parsed.data.ttsModel
    if (parsed.data.ttsVoice !== undefined) next.ttsVoice = parsed.data.ttsVoice
    if (parsed.data.ttsLanguage !== undefined) next.ttsLanguage = parsed.data.ttsLanguage

    const prev = { ...stored }
    for (const key of Object.keys(stored) as Array<keyof StoredSpeechSettings>) delete stored[key]
    Object.assign(stored, next)
    if (!persist(reply)) {
      for (const key of Object.keys(stored) as Array<keyof StoredSpeechSettings>) delete stored[key]
      Object.assign(stored, prev)
      return reply
    }
    return publicSettings()
  })

  app.get('/api/speech/models', async (request, reply) => {
    if (!guard(request, reply)) return
    const query = z.strictObject({ kind: z.enum(['transcription', 'speech']) }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid_kind', message: '模型类型需为 transcription 或 speech。' })
    const apiKey = currentApiKey()
    try {
      const res = await fetch(`${currentBaseUrl()}/models?kind=${query.data.kind}`, {
        headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      })
      const raw = await res.text()
      if (!res.ok) {
        return reply.code(res.status >= 400 && res.status < 600 ? res.status : 502).send({
          error: 'magpie_models_error',
          message: `Magpie 模型列表获取失败（HTTP ${res.status}）：${errorMessageFromBody(raw, '请检查服务地址和 API Key')}`,
        })
      }
      const data = JSON.parse(raw) as { data?: Array<{ id?: unknown; display_name?: unknown }> }
      const models = Array.isArray(data.data)
        ? data.data
            .filter(m => m && typeof m.id === 'string' && m.id.length > 0)
            .map(m => ({ id: m.id as string, label: typeof m.display_name === 'string' && m.display_name ? m.display_name : (m.id as string) }))
        : []
      return { models }
    } catch (error) {
      return reply.code(502).send({
        error: 'magpie_unreachable',
        message: `无法连接 Magpie 服务：${error instanceof Error ? error.message : '网络错误'}`,
      })
    }
  })

  const asrSchema = z.strictObject({
    audioBase64: z.string().min(1).max(44_000_000),
    mimeType: z.string().max(100).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    language: z.string().trim().min(1).max(32).optional(),
  })

  app.post('/api/speech/asr', { bodyLimit: 60 * 1024 * 1024 }, async (request, reply) => {
    if (!guard(request, reply)) return
    const parsed = asrSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_audio', message: '音频数据无效。' })
    const bytes = Buffer.from(parsed.data.audioBase64, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
      return reply.code(400).send({ error: 'invalid_audio_size', message: '录音为空或超过 25 MB 限制。' })
    }
    const form = new FormData()
    form.append('model', parsed.data.model || currentAsrModel())
    form.append('response_format', 'json')
    if (parsed.data.language) form.append('language', parsed.data.language)
    form.append('file', new File([new Uint8Array(bytes)], 'audio.wav', { type: parsed.data.mimeType || 'audio/wav' }))

    const apiKey = currentApiKey()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120_000)
    const onClose = () => { if (!reply.raw.writableEnded) controller.abort() }
    reply.raw.on('close', onClose)
    try {
      const res = await fetch(`${currentBaseUrl()}/audio/transcriptions`, {
        method: 'POST',
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        body: form,
        signal: controller.signal,
      })
      const raw = await res.text()
      if (!res.ok) {
        return reply.code(res.status >= 400 && res.status < 600 ? res.status : 502).send({
          error: 'magpie_asr_error',
          message: `语音识别失败（HTTP ${res.status}）：${errorMessageFromBody(raw, '识别服务返回错误')}`,
        })
      }
      const data = JSON.parse(raw) as { text?: unknown }
      if (typeof data.text !== 'string') return reply.code(502).send({ error: 'invalid_asr_reply', message: '识别服务未返回文本。' })
      return { text: data.text.trim() }
    } catch (error) {
      return reply.code(502).send({
        error: 'magpie_asr_failed',
        message: controller.signal.aborted ? '语音识别已取消或超时。' : `语音识别请求失败：${error instanceof Error ? error.message : '网络错误'}`,
      })
    } finally {
      clearTimeout(timer)
      reply.raw.off('close', onClose)
    }
  })

  const ttsSchema = z.strictObject({
    text: z.string().trim().min(1).max(1900),
    model: z.string().trim().min(1).max(200).optional(),
    voice: z.string().trim().max(80).optional(),
    language: z.string().trim().max(32).optional(),
  })

  app.post('/api/speech/tts', { bodyLimit: 32_768 }, async (request, reply) => {
    if (!guard(request, reply)) return
    const parsed = ttsSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_tts_text', message: '请提供 1–1900 字符的朗读文本。' })
    const voice = parsed.data.voice || currentTtsVoice()
    const language = parsed.data.language !== undefined ? parsed.data.language : currentTtsLanguage()

    const controller = new AbortController()
    let teardown = () => { controller.abort() }
    const onReplyClose = () => { if (!reply.raw.writableEnded) teardown() }
    reply.raw.on('close', onReplyClose)

    let upstream: Response
    try {
      const apiKey = currentApiKey()
      upstream = await fetch(`${currentBaseUrl()}/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({
          model: parsed.data.model || currentTtsModel(),
          input: parsed.data.text,
          ...(voice ? { voice } : {}),
          ...(language ? { language } : {}),
          response_format: 'pcm',
          stream_format: 'sse',
        }),
        signal: controller.signal,
      })
    } catch (error) {
      reply.raw.off('close', onReplyClose)
      return reply.code(502).send({
        error: 'magpie_tts_failed',
        message: controller.signal.aborted ? '语音合成已取消。' : `无法连接语音合成服务：${error instanceof Error ? error.message : '网络错误'}`,
      })
    }

    if (!upstream.ok || !upstream.body) {
      reply.raw.off('close', onReplyClose)
      const raw = await upstream.text().catch(() => '')
      return reply.code(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).send({
        error: 'magpie_tts_error',
        message: `语音合成失败（HTTP ${upstream.status}）：${errorMessageFromBody(raw, '合成服务返回错误')}`,
      })
    }

    const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
    const out = new PassThrough()
    let tornDown = false
    teardown = () => {
      if (tornDown) return
      tornDown = true
      activeTts.delete(teardown)
      reply.raw.off('close', onReplyClose)
      controller.abort()
      if (!source.destroyed) source.destroy()
      if (!out.destroyed) out.destroy()
    }
    activeTts.add(teardown)
    source.on('error', teardown)
    source.on('end', () => { if (!out.writableEnded) out.end() })
    source.on('close', () => {
      if (!source.readableEnded) teardown()
      else activeTts.delete(teardown)
    })
    out.on('close', teardown)
    source.pipe(out)
    return reply
      .header('cache-control', 'no-cache, no-transform')
      .header('x-accel-buffering', 'no')
      .type('text/event-stream; charset=utf-8')
      .send(out)
  })
}
