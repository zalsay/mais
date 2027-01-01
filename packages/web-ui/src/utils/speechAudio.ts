export const ASR_TARGET_RATE = 16000
export const TTS_SAMPLE_RATE = 24000
const MAX_RECORD_SECONDS = 110

function toBase64(bytes: Uint8Array): string {
  const g = globalThis as { btoa?: (s: string) => string; Buffer?: { from: (b: Uint8Array) => { toString: (enc: string) => string } } }
  if (typeof g.btoa === 'function') {
    let bin = ''
    const step = 0x8000
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step))
    }
    return g.btoa(bin)
  }
  return g.Buffer!.from(bytes).toString('base64')
}

export function mergeChunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Float32Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

export function resampleLinear(input: Float32Array, sourceRate: number, targetRate: number): Float32Array {
  if (sourceRate === targetRate || input.length === 0) return input.slice()
  const outLength = Math.max(1, Math.floor(input.length * targetRate / sourceRate))
  const out = new Float32Array(outLength)
  const ratio = sourceRate / targetRate
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = input[idx] ?? 0
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a
    out[i] = a + (b - a) * frac
  }
  return out
}

export function encodeWavMonoBase64(samples: Float32Array, sourceRate: number, targetRate = ASR_TARGET_RATE): string {
  const pcm = resampleLinear(samples, sourceRate, targetRate)
  const dataBytes = pcm.length * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, targetRate, true)
  view.setUint32(28, targetRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < pcm.length; i++) {
    const clamped = Math.max(-1, Math.min(1, pcm[i] ?? 0))
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true)
  }
  return toBase64(new Uint8Array(buffer))
}

export function textForSpeech(markdown: string): string {
  let text = markdown
  text = text.replace(/```[\s\S]*?```/g, '。')
  text = text.replace(/`([^`\n]+)`/g, '$1')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/<[^>\n]+>/g, ' ')
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, '')
  text = text.replace(/^\s*>\s?/gm, '')
  text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, ' ')
  text = text.replace(/[*_~]{1,3}/g, '')
  text = text.replace(/\|/g, '，')
  text = text.replace(/https?:\/\/\S+/g, ' ')
  text = text.replace(/[ \t]+/g, ' ')
  text = text.replace(/\n{2,}/g, '。').replace(/\n/g, ' ')
  text = text.replace(/(。){2,}/g, '。')
  return text.trim().slice(0, 16_000)
}

export function splitSpeechChunks(text: string, maxLength = 420): string[] {
  const limit = Math.max(40, Math.floor(maxLength))
  const clean = text.trim()
  if (!clean) return []
  if (clean.length <= limit) return [clean]

  const pieces: string[] = []
  const boundaryRe = /[^。！？!?；;\n]+[。！？!?；;\n]*/g
  for (const match of clean.match(boundaryRe) ?? [clean]) {
    const piece = match.trim()
    if (piece) pieces.push(piece)
  }

  const chunks: string[] = []
  let current = ''
  const flush = () => {
    if (current.trim()) chunks.push(current.trim())
    current = ''
  }
  for (const piece of pieces) {
    if (piece.length > limit) {
      flush()
      for (let i = 0; i < piece.length; i += limit) {
        chunks.push(piece.slice(i, i + limit))
      }
      continue
    }
    if (!current) current = piece
    else if (`${current} ${piece}`.length <= limit) current = `${current} ${piece}`
    else {
      flush()
      current = piece
    }
  }
  flush()
  return chunks
}

type AudioContextCtor = typeof AudioContext

function audioContextCtor(): AudioContextCtor {
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor }
  const Ctor = w.AudioContext ?? w.webkitAudioContext
  if (!Ctor) throw new Error('当前浏览器不支持 Web Audio 音频处理。')
  return Ctor
}

export class VoicePcmRecorder {
  private ctx: AudioContext | null = null
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private processor: ScriptProcessorNode | null = null
  private muteGain: GainNode | null = null
  private chunks: Float32Array[] = []
  private sourceRate = ASR_TARGET_RATE
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false

  constructor(private readonly callbacks?: { onAutoStop?: () => void; onStreamEnd?: () => void }) {}

  async start(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持麦克风访问：请通过 HTTPS 或 localhost 打开页面。')
    }
    const Ctor = audioContextCtor()
    const ctx = new Ctor()
    this.ctx = ctx
    this.sourceRate = ctx.sampleRate
    void ctx.resume().catch(() => undefined)
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (error) {
      await ctx.close().catch(() => undefined)
      this.ctx = null
      const name = (error as DOMException | undefined)?.name
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw new Error('麦克风权限被拒绝，请在浏览器地址栏允许麦克风权限后重试。')
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error('未检测到可用的麦克风设备。')
      }
      throw new Error(`无法开启麦克风：${error instanceof Error ? error.message : '设备不可用'}`)
    }
    if (this.stopped) {
      stream.getTracks().forEach(t => t.stop())
      await ctx.close().catch(() => undefined)
      return
    }
    this.stream = stream
    this.source = ctx.createMediaStreamSource(stream)
    this.processor = ctx.createScriptProcessor(4096, 1, 1)
    this.muteGain = ctx.createGain()
    this.muteGain.gain.value = 0
    this.processor.onaudioprocess = (event) => {
      if (!this.stopped) this.chunks.push(event.inputBuffer.getChannelData(0).slice())
    }
    this.source.connect(this.processor)
    this.processor.connect(this.muteGain)
    this.muteGain.connect(ctx.destination)
    const firstTrack = stream.getAudioTracks()[0]
    if (firstTrack) {
      firstTrack.onended = () => {
        if (!this.stopped) {
          this.callbacks?.onStreamEnd?.()
          this.cleanupGraph()
        }
      }
    }
    this.timer = setTimeout(() => {
      if (!this.stopped) this.callbacks?.onAutoStop?.()
    }, MAX_RECORD_SECONDS * 1000)
  }

  private cleanupGraph(): void {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    if (this.processor) { this.processor.disconnect(); this.processor.onaudioprocess = null; this.processor = null }
    if (this.muteGain) { this.muteGain.disconnect(); this.muteGain = null }
    if (this.source) { this.source.disconnect(); this.source = null }
    if (this.stream) { this.stream.getTracks().forEach(t => t.stop()); this.stream = null }
    const ctx = this.ctx
    this.ctx = null
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => undefined)
  }

  stop(): { audioBase64: string; mimeType: 'audio/wav'; durationMs: number } {
    if (this.stopped) return { audioBase64: '', mimeType: 'audio/wav', durationMs: 0 }
    this.stopped = true
    const merged = mergeChunks(this.chunks)
    this.chunks = []
    this.cleanupGraph()
    return {
      audioBase64: encodeWavMonoBase64(merged, this.sourceRate, ASR_TARGET_RATE),
      mimeType: 'audio/wav',
      durationMs: Math.round(merged.length * 1000 / this.sourceRate),
    }
  }

  cancel(): void {
    this.stopped = true
    this.chunks = []
    this.cleanupGraph()
  }
}

export class StreamingPcmPlayer {
  private readonly ctx: AudioContext
  private readonly sources = new Set<AudioBufferSourceNode>()
  private nextStart = 0
  private streamEnded = false
  private stopped = false
  private drainResolve: (() => void) | undefined
  private drainPromise: Promise<void> | null = null

  constructor(private readonly sampleRate = TTS_SAMPLE_RATE) {
    const Ctor = audioContextCtor()
    this.ctx = new Ctor()
    void this.ctx.resume().catch(() => undefined)
  }

  resume(): void {
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined)
  }

  push(samples: Float32Array): void {
    if (this.stopped || samples.length === 0) return
    const buffer = this.ctx.createBuffer(1, samples.length, this.sampleRate)
    buffer.getChannelData(0).set(samples)
    const source = this.ctx.createBufferSource()
    source.buffer = buffer
    source.connect(this.ctx.destination)
    const startAt = Math.max(this.ctx.currentTime + 0.02, this.nextStart)
    this.nextStart = startAt + buffer.duration
    this.sources.add(source)
    source.onended = () => {
      this.sources.delete(source)
      if (this.streamEnded && this.sources.size === 0) {
        this.drainResolve?.()
        this.drainResolve = undefined
      }
    }
    source.start(startAt)
  }

  endStream(): Promise<void> {
    this.streamEnded = true
    if (this.sources.size === 0) return Promise.resolve()
    if (!this.drainPromise) {
      this.drainPromise = new Promise<void>(resolve => { this.drainResolve = resolve })
    }
    return this.drainPromise
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    for (const source of this.sources) {
      source.onended = null
      try { source.stop() } catch { /* already stopped */ }
      try { source.disconnect() } catch { /* noop */ }
    }
    this.sources.clear()
    this.drainResolve?.()
    this.drainResolve = undefined
    void this.ctx.close().catch(() => undefined)
  }
}
