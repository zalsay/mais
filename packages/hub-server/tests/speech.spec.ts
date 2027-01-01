import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveHubConfig } from '../src/config.js'
import { registerSpeechRoutes } from '../src/speech.js'

const cleanups: Array<() => Promise<unknown> | void> = []
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

async function startMockMagpie(opts?: { ttsFail?: boolean; slowTts?: boolean }) {
  const seen: Array<{ url: string; auth?: string; body?: string; contentType?: string }> = []
  let closedEarly = false
  let intervalActive = false
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      seen.push({ url: req.url ?? '', auth: req.headers.authorization, body: raw, contentType: req.headers['content-type'] })
      if (req.url?.startsWith('/v1/models')) {
        const kind = new URL(req.url, 'http://localhost').searchParams.get('kind')
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          data: kind === 'transcription'
            ? [{ id: 'openvino-asr/sensevoice-small-transcribe', kind: 'transcription' }]
            : [{ id: 'neutts/neutts-mini-1', kind: 'speech' }],
        }))
        return
      }
      if (req.url === '/v1/audio/transcriptions') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ text: '你好世界' }))
        return
      }
      if (req.url === '/v1/audio/speech') {
        if (opts?.ttsFail) {
          res.statusCode = 503
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ error: { message: 'Speech engine busy' } }))
          return
        }
        res.setHeader('content-type', 'text/event-stream')
        const pcm = Buffer.from([1, 0, 2, 0, 3, 0])
        res.write(`event: speech.audio.delta\ndata: ${JSON.stringify({ type: 'speech.audio.delta', audio: pcm.toString('base64') })}\n\n`)
        if (opts?.slowTts) {
          intervalActive = true
          const timer = setInterval(() => {
            if (res.destroyed) { clearInterval(timer); intervalActive = false; return }
            res.write(`event: speech.audio.delta\ndata: ${JSON.stringify({ type: 'speech.audio.delta', audio: pcm.toString('base64') })}\n\n`)
          }, 100)
          res.on('close', () => {
            clearInterval(timer)
            intervalActive = false
            closedEarly = true
          })
          return
        }
        res.end(`event: speech.audio.done\ndata: {"type":"speech.audio.done"}\n\n`)
        return
      }
      res.statusCode = 404
      res.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  cleanups.push(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, seen, isClosedEarly: () => closedEarly, hasActiveInterval: () => intervalActive }
}

async function startHub(configOverrides: Record<string, unknown>, opts?: { allow?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'mais-speech-'))
  const settingsFile = join(dir, 'speech-settings.json')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const app = Fastify()
  cleanups.push(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  registerSpeechRoutes(app, {
    config: resolveHubConfig({ usersFile: join(dir, 'users.yaml'), ...configOverrides }),
    settingsFile,
    authorize: (_req, reply) => {
      if (opts?.allow === false) {
        void reply.code(401).send({ error: 'unauthorized' })
        return false
      }
      return true
    },
    env: {},
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const addr = app.server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, settingsFile, app }
}

describe('speech proxy routes', () => {
  it('rejects unauthorized callers and cross-site requests', async () => {
    const { baseUrl } = await startHub({}, { allow: false })
    expect((await fetch(`${baseUrl}/api/speech/config`)).status).toBe(401)

    const allowed = await startHub({})
    const cross = await fetch(`${allowed.baseUrl}/api/speech/config`, { headers: { 'sec-fetch-site': 'cross-site' } })
    expect(cross.status).toBe(403)
  })

  it('persists settings to disk and never exposes the API key', async () => {
    const magpie = await startMockMagpie()
    const { baseUrl, settingsFile } = await startHub({ magpie: { baseUrl: magpie.baseUrl } })
    const put = await fetch(`${baseUrl}/api/speech/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-secret-key', asrModel: 'openvino-asr/qwen3-asr-1.7b-transcribe', ttsVoice: 'wei', ttsLanguage: '' }),
    })
    expect(put.status).toBe(200)
    const body = await put.json() as Record<string, unknown>
    expect(body).toMatchObject({ asrModel: 'openvino-asr/qwen3-asr-1.7b-transcribe', ttsVoice: 'wei', ttsLanguage: '', hasApiKey: true, apiKeyStored: true })
    expect(JSON.stringify(body)).not.toContain('sk-secret-key')
    expect(JSON.parse(readFileSync(settingsFile, 'utf8')).apiKey).toBe('sk-secret-key')

    const get = await (await fetch(`${baseUrl}/api/speech/config`)).json() as Record<string, unknown>
    expect(JSON.stringify(get)).not.toContain('sk-secret-key')
  })

  it('lists models from Magpie and forwards ASR multipart requests', async () => {
    const magpie = await startMockMagpie()
    const { baseUrl } = await startHub({ magpie: { baseUrl: magpie.baseUrl, apiKey: 'sk-test' } })
    const models = await (await fetch(`${baseUrl}/api/speech/models?kind=transcription`)).json() as { models: Array<{ id: string }> }
    expect(models.models.map(m => m.id)).toEqual(['openvino-asr/sensevoice-small-transcribe'])
    expect(magpie.seen[0]?.auth).toBe('Bearer sk-test')

    const wav = Buffer.from('RIFF....WAVEfmt ')
    const asrRes = await fetch(`${baseUrl}/api/speech/asr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audioBase64: wav.toString('base64') }),
    })
    expect(asrRes.status).toBe(200)
    expect(await asrRes.json()).toEqual({ text: '你好世界' })
    const last = magpie.seen.at(-1)!
    expect(last.url).toBe('/v1/audio/transcriptions')
    expect(last.contentType).toContain('multipart/form-data')
    expect(last.body).toContain('openvino-asr/sensevoice-small-transcribe')
    expect(last.body).toContain('filename="audio.wav"')
  })

  it('streams TTS SSE from Magpie and cancels upstream when the client disconnects', async () => {
    const magpie = await startMockMagpie()
    const { baseUrl } = await startHub({ magpie: { baseUrl: magpie.baseUrl, apiKey: 'sk-test' } })
    const ttsRes = await fetch(`${baseUrl}/api/speech/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '第一句测试。第二句测试。' }),
    })
    expect(ttsRes.status).toBe(200)
    expect(ttsRes.headers.get('content-type')).toContain('text/event-stream')
    const text = await ttsRes.text()
    expect(text).toContain('event: speech.audio.done')
    const sent = JSON.parse(magpie.seen.at(-1)!.body!) as Record<string, unknown>
    expect(sent).toMatchObject({ model: 'neutts/neutts-mini-1', voice: 'lin', language: 'zh', response_format: 'pcm', stream_format: 'sse' })
  })

  it('reports upstream TTS failures with clear status and message', async () => {
    const magpie = await startMockMagpie({ ttsFail: true })
    const { baseUrl } = await startHub({ magpie: { baseUrl: magpie.baseUrl, apiKey: 'sk-test' } })
    const ttsRes = await fetch(`${baseUrl}/api/speech/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '测试' }),
    })
    expect(ttsRes.status).toBe(503)
    expect(((await ttsRes.json()) as { message: string }).message).toContain('Speech engine busy')
  })

  it('aborts upstream TTS when the browser aborts playback', async () => {
    const magpie = await startMockMagpie({ slowTts: true })
    const { baseUrl } = await startHub({ magpie: { baseUrl: magpie.baseUrl } })
    const ctrl = new AbortController()
    const ttsRes = await fetch(`${baseUrl}/api/speech/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '长语音测试' }),
      signal: ctrl.signal,
    })
    const reader = ttsRes.body!.getReader()
    await reader.read()
    expect(magpie.hasActiveInterval()).toBe(true)
    await reader.cancel()
    ctrl.abort()
    await vi.waitFor(() => expect(magpie.isClosedEarly()).toBe(true))
    expect(magpie.hasActiveInterval()).toBe(false)
  })
})
