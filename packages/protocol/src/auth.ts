import { createHash, timingSafeEqual } from 'node:crypto'

export interface TokenDigestEntry {
  readonly id: string
  readonly sha256: string
  readonly nodeId?: string
  readonly displayName?: string
  readonly tags?: readonly string[]
}

/** Compute lowercase hex SHA-256 digest of a bearer secret. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Constant-time comparison of two equal-length hex strings. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase()
  const normB = b.trim().toLowerCase()
  if (normA.length === 0 || normA.length !== normB.length) return false
  return timingSafeEqual(Buffer.from(normA, 'utf8'), Buffer.from(normB, 'utf8'))
}

/** Extract bearer token from an HTTP Authorization header. */
export function extractBearerToken(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  const token = match?.[1]?.trim()
  return token && token.length > 0 ? token : undefined
}

/** Extract API key from `x-dsh-api-key` header or `Authorization: Bearer ...`. */
export function extractApiKey(headers: {
  readonly 'x-dsh-api-key'?: string | string[]
  readonly authorization?: string | string[]
}): string | undefined {
  const rawKey = Array.isArray(headers['x-dsh-api-key'])
    ? headers['x-dsh-api-key'][0]
    : headers['x-dsh-api-key']
  const trimmed = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (trimmed.length > 0) return trimmed
  return extractBearerToken(headers.authorization)
}

/** Verify a raw bearer token against pre-hashed SHA-256 token entries. */
export function verifyTokenAgainstDigests(
  token: string | undefined,
  entries: readonly TokenDigestEntry[],
): TokenDigestEntry | undefined {
  if (!token) return undefined
  const digest = sha256Hex(token)
  let matched: TokenDigestEntry | undefined
  for (const entry of entries) {
    if (timingSafeEqualHex(digest, entry.sha256)) {
      matched = entry
    }
  }
  return matched
}
