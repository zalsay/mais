import { randomUUID } from 'node:crypto'

export interface DshNativeClientConfig {
  readonly baseUrl: string
  readonly token?: string
  readonly maxBodyBytes?: number
}

export interface DshNativeModel {
  readonly provider: string
  readonly model: string
  readonly name?: string
  readonly description?: string
}

export interface DshNativeModelCatalog {
  readonly default?: { readonly provider: string; readonly model: string }
  readonly current?: DshNativeModel
  readonly groups: readonly { readonly id: string; readonly name: string; readonly models: readonly { readonly id: string; readonly name: string; readonly description?: string }[] }[]
}

interface RpcEnvelope<T> {
  readonly rpcId: string
  readonly result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code?: string; readonly message?: string } }
}

/**
 * Client for DSH's native Typert HTTP Host API.
 * Direct methods use `payload.args`; methods with one request parameter use
 * `payload.args.request`, matching the native Web client wire contract.
 */
export class DshNativeClient {
  readonly baseUrl: string
  private readonly token?: string
  private readonly maxBodyBytes: number
  private cookie?: string
  private cookiePromise?: Promise<void>

  constructor(config: DshNativeClientConfig) {
    const base = new URL(config.baseUrl)
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('Mais DSH 原生服务地址无效。')
    }
    this.baseUrl = base.href.replace(/\/$/, '')
    this.token = config.token
    this.maxBodyBytes = config.maxBodyBytes ?? 512_000
  }

  private async ensureCookie(signal: AbortSignal): Promise<void> {
    if (!this.token || this.cookie) return
    if (!this.cookiePromise) {
      this.cookiePromise = (async () => {
        const response = await fetch(`${this.baseUrl}/?token=${encodeURIComponent(this.token!)}`, { redirect: 'manual', signal })
        const headers = response.headers as Headers & { getSetCookie?: () => string[] }
        const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') ?? '']
        const value = cookies.find(item => item.includes('='))?.split(';', 1)[0]
        if (!value) throw new Error(`DSH 原生服务登录失败（HTTP ${response.status}）。`)
        this.cookie = value
      })().finally(() => { this.cookiePromise = undefined })
    }
    await this.cookiePromise
  }

  async call<T>(method: string, request: Record<string, unknown> | undefined, signal: AbortSignal): Promise<T> {
    await this.ensureCookie(signal)
    const rpcId = randomUUID()
    const args = request === undefined ? {} : { request }
    const response = await fetch(`${this.baseUrl}/api/${method}`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
    })
    if (!response.ok) throw new Error(`DSH 原生 API ${method} 返回 HTTP ${response.status}。`)
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (contentLength > this.maxBodyBytes) throw new Error('DSH 原生 API 响应超过限制。')
    const text = await response.text()
    if (Buffer.byteLength(text) > this.maxBodyBytes) throw new Error('DSH 原生 API 响应超过限制。')
    const envelope = JSON.parse(text) as RpcEnvelope<T>
    if (envelope.rpcId !== rpcId) throw new Error(`DSH 原生 API ${method} 返回了错误的 rpcId。`)
    if (!envelope.result.ok) throw new Error(envelope.result.error.message ?? `DSH 原生 API ${method} 调用失败。`)
    return envelope.result.value
  }

  close(): void {
    // Native main currently uses the cold-safe session/wait API instead of a
    // separate event socket, so closing a client only invalidates its cookie.
    this.cookie = undefined
  }
}
