import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { DEFAULT_MAX_WS_MESSAGE_BYTES } from './constants.js'

/** Minimal structural WebSocket contract compatible with `ws` and Fastify WebSocket. */
export interface WebSocketLike {
  readonly readyState?: number
  send(data: string): void
  close?(code?: number, reason?: string): void
  on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown
  once(event: 'close', listener: () => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown
  off(event: 'close', listener: () => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
}

function toBuffer(data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (!isBinary && typeof data === 'string') return Buffer.from(data, 'utf8')
  return Buffer.from(data)
}

/**
 * Adapt a WebSocket connection into an ACP JSON-RPC 2.0 `Stream`.
 * Supports single JSON-RPC objects (and batch arrays if sent by v2 peers).
 */
export function createWebSocketMessageStream(
  socket: WebSocketLike,
  maxMessageBytes: number = DEFAULT_MAX_WS_MESSAGE_BYTES,
): Stream {
  let controller: ReadableStreamDefaultController<AnyMessage> | undefined
  let settled = false

  const fail = (error: Error): void => {
    if (settled) return
    settled = true
    controller?.error(error)
    socket.close?.(1003, error.message.slice(0, 120))
  }

  const onMessage = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void => {
    if (settled) return
    const raw = toBuffer(data, isBinary)
    if (raw.byteLength > maxMessageBytes) {
      fail(new Error('WebSocket message exceeds maxMessageBytes limit'))
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw.toString('utf8'))
    } catch {
      fail(new Error('WebSocket message is not valid JSON'))
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail(new Error('WebSocket message must be a JSON-RPC object'))
      return
    }
    controller?.enqueue(parsed as AnyMessage)
  }

  const onClose = (): void => {
    if (settled) return
    settled = true
    controller?.close()
  }

  const onError = (error: Error): void => {
    fail(error)
  }

  const cleanup = (): void => {
    socket.off('message', onMessage)
    socket.off('close', onClose)
    socket.off('error', onError)
  }

  const readable = new ReadableStream<AnyMessage>({
    start(readableController) {
      controller = readableController
      socket.on('message', onMessage)
      socket.once('close', onClose)
      socket.once('error', onError)
    },
    cancel() {
      settled = true
      cleanup()
    },
  })

  const writable = new WritableStream<AnyMessage>({
    write(message) {
      const encoded = JSON.stringify(message)
      if (Buffer.byteLength(encoded, 'utf8') > maxMessageBytes) {
        throw new Error('Outgoing WebSocket message exceeds maxMessageBytes limit')
      }
      if (socket.readyState !== undefined && socket.readyState !== 1) {
        throw new Error('WebSocket is not open')
      }
      socket.send(encoded)
    },
    abort(reason) {
      cleanup()
      if (socket.readyState === undefined || socket.readyState === 1) {
        socket.close?.(1000, reason instanceof Error ? reason.message.slice(0, 120) : undefined)
      }
    },
  })

  return { readable, writable }
}
