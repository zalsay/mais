import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { consumeSpeechSynthesisStream, startSpeechSynthesisStream } from '../src/api/speech.js'
import { encodeWavMonoBase64, resampleLinear, splitSpeechChunks, textForSpeech } from '../src/utils/speechAudio.js'

const readSource = (rel: string) => readFile(resolve('/root/mais', rel), 'utf8')

afterEach(() => vi.unstubAllGlobals())

describe('speech audio helpers', () => {
  it('encodes resampled mono audio into a valid 16 kHz WAV buffer', () => {
    const input = new Float32Array(4800)
    for (let i = 0; i < input.length; i++) input[i] = Math.sin((i / 480) * Math.PI) * 0.5
    const b64 = encodeWavMonoBase64(input, 48000, 16000)
    const buf = Buffer.from(b64, 'base64')
    expect(buf.toString('ascii', 0, 4)).toBe('RIFF')
    expect(buf.toString('ascii', 8, 12)).toBe('WAVE')
    expect(buf.readUInt16LE(20)).toBe(1)
    expect(buf.readUInt16LE(22)).toBe(1)
    expect(buf.readUInt32LE(24)).toBe(16000)
    expect(buf.readUInt16LE(34)).toBe(16)
    expect(buf.readUInt32LE(40)).toBe(buf.length - 44)
    expect(buf.length - 44).toBe(1600 * 2)
    expect(resampleLinear(new Float32Array([0, 1, 0]), 2, 4).length).toBe(6)
  })

  it('strips markdown formatting for speech and splits long replies into bounded chunks', () => {
    const md = '## 标题\n这里是 **重点** 和 `code`，参考 [链接](https://example.com)。\n```ts\nconsole.log(1)\n```\n- 第一条\n- 第二条'
    const plain = textForSpeech(md)
    expect(plain).not.toContain('**')
    expect(plain).not.toContain('```')
    expect(plain).not.toContain('example.com')
    expect(plain).not.toContain('##')
    expect(plain).toContain('重点')
    expect(plain).toContain('链接')

    const longText = '这是一句测试文本，长度不会太长。'.repeat(120)
    const chunks = splitSpeechChunks(longText, 120)
    expect(chunks.length).toBeGreaterThan(3)
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(120)
    expect(chunks.join('')).toContain('测试文本')
  })

  it('parses SSE audio deltas split across byte boundaries and requires done event', async () => {
    const pcm = new Int16Array([0, 16384, -32768])
    const b64 = Buffer.from(pcm.buffer).toString('base64')
    const sseText = `event: speech.audio.delta\ndata: ${JSON.stringify({ type: 'speech.audio.delta', audio: b64 })}\n\nevent: speech.audio.done\ndata: {"type":"speech.audio.done"}\n\n`
    const bytes = new TextEncoder().encode(sseText)

    const makeRes = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.slice(i, i + 17))
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })

    vi.stubGlobal('fetch', vi.fn(async () => makeRes()))
    const res = await startSpeechSynthesisStream('https://hub.test', 'tok', { text: '你好' }, new AbortController().signal)
    const out: Float32Array[] = []
    await consumeSpeechSynthesisStream(res, new AbortController().signal, c => out.push(c))
    expect(out).toHaveLength(1)
    expect(Array.from(out[0]!).map(v => Math.round(v * 100))).toEqual([0, 50, -100])
    const calledInit = (vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(calledInit.headers).toMatchObject({ authorization: 'Bearer tok' })

    // Missing done event should reject
    const brokenRes = new Response(sseText.split('event: speech.audio.done')[0], { status: 200, headers: { 'content-type': 'text/event-stream' } })
    await expect(consumeSpeechSynthesisStream(brokenRes, new AbortController().signal, () => undefined)).rejects.toThrow()
  })

  it('places model selectors next to plus, voice input at old selector spot, TTS next to copy, and speech settings page', async () => {
    const bvw = await readSource('packages/web-ui/src/components/BotWorkspaceView.vue')
    const leftStart = bvw.indexOf('dsb-composer-models-left')
    const trailingStart = bvw.indexOf('<div class="dsb-composer-trailing hidden md:flex">')
    expect(leftStart).toBeGreaterThan(bvw.indexOf('data-bot-plus-menu'))
    expect(leftStart).toBeLessThan(trailingStart)
    const leftBlock = bvw.slice(leftStart, trailingStart)
    expect(leftBlock).toContain('key="desktop-main-model"')
    expect(leftBlock).toContain('key="desktop-native-main-model"')
    expect(leftBlock).toContain('key="desktop-joined-model"')
    expect(leftBlock).toContain('align="left"')
    const trailingBlock = bvw.slice(trailingStart, bvw.indexOf('<!-- Mobile 2-tier composer'))
    expect(trailingBlock).not.toContain('<StudioSelect')
    expect(trailingBlock).toContain('data-voice-input-btn')
    expect(trailingBlock).toContain('voiceState')
    // Mobile composer has only one send/stop pair on the right cluster, and no left-side duplicate
    expect(bvw.match(/class="dsb-send dsb-send--mobile"/g)).toHaveLength(1)
    expect(bvw.match(/class="dsb-stop dsb-send--mobile"/g)).toHaveLength(1)
    const mobileBarStart = bvw.indexOf('dsb-composer-mobile-bar')
    const mobileRightStart = bvw.indexOf('ml-auto flex shrink-0 items-center gap-2', mobileBarStart)
    expect(mobileRightStart).toBeGreaterThan(mobileBarStart)
    expect(bvw.slice(mobileBarStart, mobileRightStart)).not.toContain('dsb-send--mobile')
    // Recording shows animated waveform icon instead of text banner above composer
    expect(bvw).not.toContain('正在录音（完成后通过 Magpie ASR 识别）')
    expect(bvw.match(/class="dsb-voice-wave"/g)).toHaveLength(2)
    expect(bvw).toContain('@keyframes dsb-voice-wave')
    expect(bvw).toContain('MessageTtsButton')
    expect(bvw).toContain('VoicePcmRecorder')

    const scv = await readSource('packages/web-ui/src/components/SessionChatView.vue')
    expect(scv).toContain('MessageTtsButton')

    const pc = await readSource('packages/web-ui/src/components/PersonalCenterPage.vue')
    expect(pc).toContain('MaisSpeechSettings')
    expect(pc).toContain("{ id: 'speech', label: '语音模型 (ASR/TTS)', icon: 'record_voice_over' }")

    const settings = await readSource('packages/web-ui/src/components/MaisSpeechSettings.vue')
    expect(settings).toContain('form.asrModel')
    expect(settings).toContain('form.ttsModel')
    expect(settings).toContain('form.ttsVoice')
    expect(settings).toContain('fetchSpeechModels')
    expect(settings).toContain('previewTts')
  })
})
