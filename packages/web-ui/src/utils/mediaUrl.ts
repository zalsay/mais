import { resolveEffectiveBaseUrl } from '../api/hubClient.js'
import type { ChatImageAttachmentRef } from '../types.js'

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.svg',
  '.ico',
])

const SAFE_RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/i
const SAFE_HTTP_RE = /^https?:\/\//i
const DSH_RESOURCE_FILE_PREFIX = 'dsh-resource://file/'

export type MarkdownImageContext =
  | {
      readonly kind: 'node'
      readonly baseUrl?: string
      readonly token?: string
      readonly serverId: string
      readonly sessionId: string
      readonly cwd?: string
    }
  | {
      readonly kind: 'native'
      readonly baseUrl?: string
      readonly sessionId?: string
      readonly cwd?: string
    }

function normalizedBasePrefix(baseUrl?: string): string {
  const resolved = resolveEffectiveBaseUrl(baseUrl?.trim() ?? '')
  return resolved ? resolved.replace(/\/+$/, '') : ''
}

function stripQueryAndHash(rawPath: string): string {
  return rawPath.split(/[?#]/, 1)[0] ?? ''
}

export function isImageFilePath(rawPath: string): boolean {
  const clean = stripQueryAndHash(rawPath).trim()
  if (!clean || clean.includes('\0')) return false
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const file = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = file.lastIndexOf('.')
  if (dot <= 0) return false
  return IMAGE_EXTENSIONS.has(file.slice(dot).toLowerCase())
}

export function basenameOfPath(rawPath: string): string {
  const clean = stripQueryAndHash(rawPath).trim().replace(/[/\\]+$/, '')
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return (slash >= 0 ? clean.slice(slash + 1) : clean) || '图片'
}

export function buildNodeMediaUrl(params: {
  readonly baseUrl?: string
  readonly token?: string
  readonly serverId: string
  readonly sessionId: string
  readonly attachment?: ChatImageAttachmentRef
  readonly path?: string
}): string {
  const qs = new URLSearchParams({ sessionId: params.sessionId })
  if (params.attachment) {
    qs.set('attachmentId', params.attachment.attachmentId)
    qs.set('mediaType', params.attachment.mediaType)
    qs.set('bytes', String(params.attachment.bytes))
    qs.set('width', String(params.attachment.width))
    qs.set('height', String(params.attachment.height))
    if (params.attachment.name) qs.set('name', params.attachment.name)
  } else if (params.path) {
    qs.set('path', params.path)
  }
  if (params.token) {
    qs.set('token', params.token)
  }
  const prefix = normalizedBasePrefix(params.baseUrl)
  return `${prefix}/api/nodes/${encodeURIComponent(params.serverId)}/media?${qs.toString()}`
}

export function buildNativeMediaUrl(params: {
  readonly baseUrl?: string
  readonly sessionId?: string
  readonly attachment?: ChatImageAttachmentRef
  readonly path?: string
}): string {
  const qs = new URLSearchParams()
  if (params.attachment) {
    qs.set('attachmentId', params.attachment.attachmentId)
    qs.set('mediaType', params.attachment.mediaType)
    qs.set('bytes', String(params.attachment.bytes))
    qs.set('width', String(params.attachment.width))
    qs.set('height', String(params.attachment.height))
    if (params.attachment.name) qs.set('name', params.attachment.name)
  } else if (params.path) {
    qs.set('path', params.path)
  }
  if (params.sessionId) qs.set('sessionId', params.sessionId)
  const prefix = normalizedBasePrefix(params.baseUrl)
  return `${prefix}/api/mais-bot/chat/media?${qs.toString()}`
}

function buildContextPathMediaUrl(filePath: string, ctx: MarkdownImageContext, sessionIdOverride?: string): string {
  if (ctx.kind === 'node') {
    return buildNodeMediaUrl({
      baseUrl: ctx.baseUrl,
      token: ctx.token,
      serverId: ctx.serverId,
      sessionId: sessionIdOverride ?? ctx.sessionId,
      path: filePath,
    })
  }
  return buildNativeMediaUrl({
    baseUrl: ctx.baseUrl,
    path: filePath,
    sessionId: sessionIdOverride ?? ctx.sessionId,
  })
}

function decodeDshResource(uri: string): { path: string; sessionId?: string } | undefined {
  if (!uri.startsWith(DSH_RESOURCE_FILE_PREFIX)) return undefined
  try {
    const clean = stripQueryAndHash(uri)
    const rest = clean.slice(DSH_RESOURCE_FILE_PREFIX.length).split('/')
    const scope = rest[0]
    if (scope === 'session') {
      const [, id, ...segments] = rest
      if (!id || segments.length === 0) return undefined
      const path = segments.map(decodeURIComponent).join('/')
      return { path, ...(path ? { sessionId: decodeURIComponent(id) } : {}) }
    }
    if (scope === 'absolute') {
      const segments = rest.slice(1)
      if (segments.length === 0) return undefined
      const unc = segments[0] === '' && segments.length > 1
      const decoded = (unc ? segments.slice(1) : segments).map(decodeURIComponent)
      if (decoded.length === 0 || !decoded[0]) return undefined
      if (unc) return { path: `//${decoded.join('/')}` }
      return { path: /^[A-Za-z]:$/.test(decoded[0]) ? decoded.join('/') : `/${decoded.join('/')}` }
    }
    return undefined
  } catch {
    return undefined
  }
}

function extractApiFilePath(href: string): string | undefined {
  const clean = href.replace(/^\.\//, '')
  if (!clean.startsWith('/api/file?') && !clean.startsWith('api/file?')) return undefined
  try {
    const q = clean.slice(clean.indexOf('?') + 1)
    const path = new URLSearchParams(q).get('path')
    return path?.trim() ? path.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve Markdown image `src` values safely across DSH URL formats:
 * - remote `https://` / `http://`
 * - raster `data:image/...;base64,...`
 * - `dsh-resource://file/...`, `/api/file?path=...`, `api/file?path=...`
 * - `file:///...`
 * - local absolute or relative image file paths (proxied through Hub media APIs)
 */
export function resolveMarkdownImageSrc(
  rawHref: string | null | undefined,
  ctx?: MarkdownImageContext,
): string | undefined {
  if (!rawHref) return undefined
  const trimmed = rawHref.trim()
  if (!trimmed) return undefined

  if (SAFE_HTTP_RE.test(trimmed)) return trimmed
  if (SAFE_RASTER_DATA_URI_RE.test(trimmed)) return trimmed.replace(/\s+/g, '')
  if (/^(?:data:|javascript:|vbscript:)/i.test(trimmed)) return undefined

  if (trimmed.startsWith('/api/nodes/') || trimmed.startsWith('/api/mais-bot/')) {
    const prefix = normalizedBasePrefix(ctx?.baseUrl)
    return `${prefix}${trimmed}`
  }

  const dshFile = decodeDshResource(trimmed)
  if (dshFile) {
    if (!isImageFilePath(dshFile.path)) return undefined
    return ctx ? buildContextPathMediaUrl(dshFile.path, ctx, dshFile.sessionId) : undefined
  }

  const apiFilePath = extractApiFilePath(trimmed)
  if (apiFilePath) {
    if (!isImageFilePath(apiFilePath)) return undefined
    return ctx ? buildContextPathMediaUrl(apiFilePath, ctx) : undefined
  }

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      let filePath = decodeURIComponent(parsed.pathname)
      if (/^\/[A-Za-z]:[/\\]/.test(filePath)) filePath = filePath.slice(1)
      if (!isImageFilePath(filePath)) return undefined
      return ctx ? buildContextPathMediaUrl(filePath, ctx) : undefined
    } catch {
      return undefined
    }
  }

  // Scheme check for anything else (reject mailto:, tel:, custom unknown schemes, or protocol-relative //)
  if (trimmed.startsWith('//') || (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[A-Za-z]:[/\\]/.test(trimmed))) {
    return undefined
  }

  let decodedPath = stripQueryAndHash(trimmed)
  try {
    decodedPath = decodeURIComponent(decodedPath)
  } catch {
    return undefined
  }
  if (!decodedPath) return undefined

  if (ctx) {
    if (!isImageFilePath(decodedPath)) return undefined
    return buildContextPathMediaUrl(decodedPath, ctx)
  }

  // Fallback without session context: keep legacy safe absolute path behaviour
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed
  return undefined
}
