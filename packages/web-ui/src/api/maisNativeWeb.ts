import { resolveEffectiveBaseUrl } from './hubClient.js'

export type MaisNativeWebState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'legacy' }
  | { readonly kind: 'native'; readonly url: string }
  | { readonly kind: 'error' }
  | { readonly kind: 'unavailable'; readonly reason: 'signin' | 'cross-origin' | 'account-changed' }

/** Native navigation relies on the current browser's Mais login cookie. */
export function maisNativeWebEndpoint(baseUrl: string): URL | undefined {
  if (typeof location === 'undefined') return undefined
  try {
    const url = new URL(`${resolveEffectiveBaseUrl(baseUrl)}/api/mais-bot/native-web`, location.href)
    if (url.origin === location.origin && (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username && !url.password && !url.search && !url.hash) return url
  } catch { /* Invalid or unsupported Hub URL. */ }
}

export function parseMaisNativeWebPath(input: unknown): string | undefined {
  // Require the literal relative path, not a URL which merely normalizes to it.
  if (typeof input === 'string' && /^\/mais-dsh\/[A-Za-z0-9_-]{8,80}\/(?![\s\S])/.test(input)) return input
}

export async function fetchMaisNativeWeb(endpoint: URL, signal: AbortSignal): Promise<MaisNativeWebState> {
  const response = await fetch(endpoint, {
    signal,
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  })
  if (response.status === 404) return { kind: 'legacy' }
  if (!response.ok) return { kind: 'error' }
  const data: unknown = await response.json()
  if (typeof data !== 'object' || data === null || !('url' in data)) return { kind: 'error' }
  if (data.url === null) return { kind: 'legacy' }
  const url = parseMaisNativeWebPath(data.url)
  return url ? { kind: 'native', url } : { kind: 'error' }
}
