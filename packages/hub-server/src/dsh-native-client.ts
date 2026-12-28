import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'

export interface DshNativeClientConfig {
  readonly baseUrl: string
  readonly token?: string
  readonly loginAuthority?: string
  readonly maxBodyBytes?: number
}

export interface DshNativeModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshNativeModel extends DshNativeModelSelection {
  readonly name?: string
  readonly description?: string
}

interface DshNativeModelReasoning {
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
  readonly defaultEffort?: string
}

export interface DshNativeModelCatalog {
  readonly default?: DshNativeModelSelection
  readonly current?: DshNativeModel
  readonly groups: readonly { readonly id: string; readonly name: string; readonly models: readonly { readonly id: string; readonly name: string; readonly description?: string; readonly reasoning?: DshNativeModelReasoning }[] }[]
}

export async function readDshNativeModelCatalog(client: DshNativeClient, signal: AbortSignal): Promise<DshNativeModelCatalog> {
  try {
    return await client.call<DshNativeModelCatalog>('models/catalog', undefined, signal)
  } catch (error) {
    try {
      return await client.call<DshNativeModelCatalog>('session/modelCatalog', undefined, signal)
    } catch {
      throw error
    }
  }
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
  private readonly loginAuthority?: string
  private readonly maxBodyBytes: number
  private cookie?: string
  private cookieRefreshAt = 0
  private cookiePromise?: Promise<void>

  constructor(config: DshNativeClientConfig) {
    const base = new URL(config.baseUrl)
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('Mais DSH 原生服务地址无效。')
    }
    this.baseUrl = base.href.replace(/\/$/, '')
    this.token = config.token
    this.loginAuthority = config.loginAuthority
    this.maxBodyBytes = config.maxBodyBytes ?? 512_000
  }

  private async login(signal: AbortSignal): Promise<{ status: number; cookies: string[] }> {
    const url = new URL(`${this.baseUrl}/?token=${encodeURIComponent(this.token!)}`)
    // fetch may replace Host with the URL authority. DSH names its browser
    // cookie after Host, which must instead match the trusted public origin.
    if (this.loginAuthority) {
      return new Promise((resolve, reject) => {
        const req = httpRequest(url, { headers: { host: this.loginAuthority }, signal }, res => {
          res.on('error', reject)
          res.resume()
          resolve({ status: res.statusCode ?? 502, cookies: res.headers['set-cookie'] ?? [] })
        })
        req.once('error', reject)
        req.end()
      })
    }
    const response = await fetch(url, { redirect: 'manual', signal })
    const headers = response.headers as Headers & { getSetCookie?: () => string[] }
    const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') ?? '']
    return { status: response.status, cookies }
  }

  private async ensureCookie(signal: AbortSignal): Promise<void> {
    if (!this.token || (this.cookie && Date.now() < this.cookieRefreshAt)) return
    if (!this.cookiePromise) {
      this.cookiePromise = (async () => {
        const { status, cookies } = await this.login(signal)
        const value = cookies.find(item => item.includes('='))?.split(';', 1)[0]
        if (!value || status < 200 || status >= 400) {
          throw new Error(`DSH 原生服务登录失败（HTTP ${status}）。`)
        }
        this.cookie = value
        this.cookieRefreshAt = this.loginAuthority ? Date.now() + 30_000 : Infinity
      })().finally(() => { this.cookiePromise = undefined })
    }
    await this.cookiePromise
  }

  async proxyCookie(signal: AbortSignal): Promise<string | undefined> {
    await this.ensureCookie(signal)
    return this.cookie
  }

  private async rpc<T>(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    await this.ensureCookie(signal)
    const rpcId = randomUUID()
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

  async call<T>(method: string, request: Record<string, unknown> | undefined, signal: AbortSignal): Promise<T> {
    return this.rpc<T>(method, request === undefined ? {} : { request }, signal)
  }

  async callDirect<T>(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    return this.rpc<T>(method, args, signal)
  }

  close(): void {
    // Native main currently uses the cold-safe session/wait API instead of a
    // separate event socket, so closing a client only invalidates its cookie.
    this.cookie = undefined
    this.cookieRefreshAt = 0
  }
}
