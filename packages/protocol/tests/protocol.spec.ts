import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  createWebSocketMessageStream,
  extractBearerToken,
  sha256Hex,
  timingSafeEqualHex,
  verifyTokenAgainstDigests,
  type WebSocketLike,
} from '@dsh-hub/protocol'

class FakeSocket extends EventEmitter implements WebSocketLike {
  readyState = 1
  readonly sent: string[] = []
  closedWith: { code?: number; reason?: string } | undefined

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = { code, reason }
    this.emit('close')
  }
}

describe('@dsh-hub/protocol auth', () => {
  it('verifies bearer tokens via SHA-256 constant-time comparison', () => {
    const token = 'super-secret-token-123'
    const digest = sha256Hex(token)
    expect(digest).toHaveLength(64)
    expect(timingSafeEqualHex(digest, digest.toUpperCase())).toBe(true)
    expect(timingSafeEqualHex(digest, 'deadbeef')).toBe(false)

    expect(extractBearerToken('Bearer my-tok')).toBe('my-tok')
    expect(extractBearerToken('bearer  spaced ')).toBe('spaced')
    expect(extractBearerToken('Basic abc')).toBeUndefined()
    expect(extractBearerToken(undefined)).toBeUndefined()

    const entries = [{ id: 'n1', sha256: digest }]
    expect(verifyTokenAgainstDigests(token, entries)?.id).toBe('n1')
    expect(verifyTokenAgainstDigests('wrong', entries)).toBeUndefined()
    expect(verifyTokenAgainstDigests(undefined, entries)).toBeUndefined()
  })
})

describe('@dsh-hub/protocol ws-stream', () => {
  it('reads and writes JSON-RPC messages and enforces size & format guards', async () => {
    const sock = new FakeSocket()
    const stream = createWebSocketMessageStream(sock, 128)
    const reader = stream.readable.getReader()
    const writer = stream.writable.getWriter()

    await writer.write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
    expect(sock.sent).toHaveLength(1)
    expect(JSON.parse(sock.sent[0]!)).toMatchObject({ method: 'initialize' })

    sock.emit('message', Buffer.from('{"jsonrpc":"2.0","id":1,"result":{}}'), false)
    const item = await reader.read()
    expect(item.done).toBe(false)
    expect(item.value).toMatchObject({ id: 1, result: {} })

    // Oversized incoming frame triggers error & socket close 1003
    sock.emit('message', Buffer.from('x'.repeat(256)), false)
    await expect(reader.read()).rejects.toThrow(/maxMessageBytes/)
    expect(sock.closedWith?.code).toBe(1003)
  })

  it('rejects malformed JSON and non-object JSON frames', async () => {
    const sock1 = new FakeSocket()
    const reader1 = createWebSocketMessageStream(sock1).readable.getReader()
    sock1.emit('message', Buffer.from('{bad-json'), false)
    await expect(reader1.read()).rejects.toThrow(/not valid JSON/)

    const sock2 = new FakeSocket()
    const reader2 = createWebSocketMessageStream(sock2).readable.getReader()
    sock2.emit('message', Buffer.from('[1,2,3]'), false)
    await expect(reader2.read()).rejects.toThrow(/JSON-RPC object/)
  })
})
