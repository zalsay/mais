import { extname } from 'node:path'

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024

export const MEDIA_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "sandbox; default-src 'none'",
}

const IMAGE_EXTENSION_MIMES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const ALLOWED_IMAGE_MIMES = new Set<string>(Object.values(IMAGE_EXTENSION_MIMES))
ALLOWED_IMAGE_MIMES.add('image/jpg')

export interface ValidatedAttachmentQuery {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

/** Resolve an image MIME type from a workspace/local file path by extension, stripping query/hash. */
export function imageMimeForPath(rawPath: string): string | undefined {
  const clean = rawPath.split(/[?#]/, 1)[0]?.trim() ?? ''
  if (!clean || clean.includes('\0')) return undefined
  const ext = extname(clean).toLowerCase()
  return ext ? IMAGE_EXTENSION_MIMES[ext] : undefined
}

/** Normalize and verify that a declared MIME type is an allowed image type. */
export function isAllowedImageMime(rawMime: string | undefined): string | undefined {
  if (!rawMime) return undefined
  const normalized = rawMime.trim().toLowerCase().split(';', 1)[0]?.trim() ?? ''
  if (!normalized || !ALLOWED_IMAGE_MIMES.has(normalized)) return undefined
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized
}

/**
 * Decode binary bytes returned across Typert RPC JSON boundaries:
 * supports Buffer, Uint8Array, base64 strings, `{ $base64 }`, `{ type: 'Buffer', data }`,
 * numeric byte arrays, and legacy `JSON.stringify(Uint8Array)` objects `{ "0": 137, "1": 80, ... }`.
 */
export function decodeTypertBytes(raw: unknown): Buffer | undefined {
  if (raw === undefined || raw === null) return undefined
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return Buffer.alloc(0)
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(trimmed)) return undefined
    return Buffer.from(trimmed, 'base64')
  }
  if (Array.isArray(raw)) {
    const out = Buffer.allocUnsafe(raw.length)
    for (let i = 0; i < raw.length; i++) {
      const n = raw[i]
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 255) return undefined
      out[i] = n
    }
    return out
  }
  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    if (typeof record.$base64 === 'string') {
      return decodeTypertBytes(record.$base64)
    }
    if (record.type === 'Buffer' && Array.isArray(record.data)) {
      return decodeTypertBytes(record.data)
    }
    const keys = Object.keys(record)
    if (keys.length === 0) return undefined
    const out = Buffer.allocUnsafe(keys.length)
    for (let i = 0; i < keys.length; i++) {
      if (!(String(i) in record)) return undefined
      const v = record[String(i)]
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 255) return undefined
      out[i] = v
    }
    return out
  }
  return undefined
}

function parsePositiveSafeInt(raw: unknown): number | undefined {
  const num = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN)
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

/** Parse and validate query parameters for durable DSH `session/attachment` lookup. */
export function parseAttachmentQuery(query: Record<string, unknown>): ValidatedAttachmentQuery | undefined {
  const attachmentId = typeof query.attachmentId === 'string' ? query.attachmentId.trim() : ''
  const mediaType = isAllowedImageMime(typeof query.mediaType === 'string' ? query.mediaType : undefined)
  const bytes = parsePositiveSafeInt(query.bytes)
  const width = parsePositiveSafeInt(query.width)
  const height = parsePositiveSafeInt(query.height)
  if (!attachmentId || !mediaType || !bytes || !width || !height || bytes > MAX_IMAGE_BYTES) return undefined
  const name = typeof query.name === 'string' && query.name.trim() ? query.name.trim() : undefined
  return {
    attachmentId,
    mediaType,
    bytes,
    width,
    height,
    ...(name ? { name } : {}),
  }
}
