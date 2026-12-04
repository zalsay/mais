import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer } from 'node:http'
import { isAbsolute } from 'node:path'
import { TextDecoder } from 'node:util'
import { DEFAULT_MAX_WS_MESSAGE_BYTES, extractBearerToken, sha256Hex, verifyTokenAgainstDigests } from '@dsh-hub/protocol'
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'

export const ACP_BRIDGE_TOKEN_ENV = 'DSH_ACP_BRIDGE_TOKEN'
const STOP_GRACE_MS = 1500
const POSIX_PROCESS_GROUP = process.platform !== 'win32'
const spawnString = z.string().refine(value => !value.includes('\0'), 'NUL is not permitted')

export const acpStdioBridgeOptions = z.strictObject({
  command: spawnString.refine(value => value.trim().length > 0, 'command is required'),
  args: z.array(spawnString).readonly().optional(),
  cwd: spawnString.refine(isAbsolute, 'cwd must be an absolute path').optional(),
  passEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).readonly().optional(),
  host: z.string().min(1).optional(),
  port: z.number().int().min(0).max(65535).optional(),
  path: z.string().regex(/^\/[A-Za-z0-9_./-]*$/).optional(),
  maxMessageBytes: z.number().int().min(1).max(DEFAULT_MAX_WS_MESSAGE_BYTES).optional(),
})

export interface AcpStdioBridgeServer {
  readonly url: string
  close(): Promise<void>
}

function validateRpcMessage(text: string): void {
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('jsonrpc' in value) || value.jsonrpc !== '2.0') {
    throw new Error('Expected a single JSON-RPC 2.0 object')
  }
}

// Read by byte (not by JS character), so limits apply before a complete line is buffered,
// and a code point split across chunks is decoded only after the full line arrives.
async function* stdioMessages(stdout: AsyncIterable<Buffer>, limit: number): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let fragments: Buffer[] = []
  let length = 0
  for await (const chunk of stdout) {
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset)
      const end = newline < 0 ? chunk.length : newline
      const fragment = chunk.subarray(offset, end)
      length += fragment.length
      // Permit one extra byte for CRLF; still enforce the actual message size below.
      if (length > limit + 1) throw new Error('ACP stdout exceeds the message limit')
      if (fragment.length > 0) fragments.push(fragment)
      offset = end + 1
      if (newline < 0) continue
      let line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, length)
      if (line[line.length - 1] === 13) line = line.subarray(0, -1)
      if (line.length > limit) throw new Error('ACP stdout exceeds the message limit')
      fragments = []
      length = 0
      const text = decoder.decode(line)
      validateRpcMessage(text)
      yield text
    }
  }
  if (length !== 0) throw new Error('ACP stdout ended with an unterminated line')
}

function forwardSocket(socket: WebSocket, child: ChildProcessWithoutNullStreams, maxBytes: number) {
  const stream = createWebSocketStream(socket, { readableObjectMode: true, readableHighWaterMark: 1 })
  let stopping = false
  let childClosed = false
  let socketClosed = false
  let killTimer: NodeJS.Timeout | undefined
  let drainTimer: NodeJS.Timeout | undefined
  let closeTimer: NodeJS.Timeout | undefined
  let finish!: () => void
  const closed = new Promise<void>(resolve => { finish = resolve })

  function signalChild(signal: NodeJS.Signals): void {
    if (!child.pid) return
    try {
      if (POSIX_PROCESS_GROUP) process.kill(-child.pid, signal)
      else if (!childClosed && child.exitCode === null && child.signalCode === null) child.kill(signal)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (child.exitCode === null && child.signalCode === null && !childClosed) child.kill(signal)
      else if (code && code !== 'ESRCH') process.stderr.write(`ACP bridge: could not signal CLI process (${code})\n`)
    }
  }

  function settle(): void {
    if (childClosed && socketClosed) finish()
  }

  function stop(code: number, reason: string): void {
    if (stopping) return
    stopping = true
    clearTimeout(drainTimer)
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    signalChild('SIGTERM')
    if (childClosed) signalChild('SIGKILL')
    else killTimer = setTimeout(() => signalChild('SIGKILL'), STOP_GRACE_MS).unref()
    if (!socketClosed) {
      socket.close(code, reason)
      // A stream paused by backpressure must still be able to read the close response.
      socket.resume()
      closeTimer = setTimeout(() => socket.terminate(), STOP_GRACE_MS).unref()
    }
    settle()
  }

  socket.once('close', () => {
    socketClosed = true
    clearTimeout(closeTimer)
    stop(1001, 'ACP websocket closed')
    settle()
  })
  stream.on('error', () => stop(1011, 'ACP websocket failed'))
  child.stdin.on('error', () => stop(1011, 'ACP CLI stdin failed'))
  child.once('error', () => stop(1011, 'ACP CLI could not start'))
  child.once('exit', () => {
    // Let the last replies flush, but do not stall if descendants hold stdout open.
    if (!stopping) drainTimer = setTimeout(() => stop(1011, 'ACP CLI exited'), STOP_GRACE_MS).unref()
  })
  child.once('close', () => {
    childClosed = true
    if (stopping) {
      clearTimeout(killTimer)
      signalChild('SIGKILL')
    }
    settle()
  })

  void (async () => {
    try {
      // Object mode keeps each WebSocket message framed even when the consumer is slow.
      for await (const raw of stream.iterator({ destroyOnReturn: false })) {
        if (stopping) return
        let line: string
        try {
          const text = raw.toString()
          validateRpcMessage(text)
          // Removing physical line breaks from valid JSON preserves its values,
          // including integer tokens that cannot round-trip through JS Number.
          line = text.replace(/[\r\n]/g, '')
        } catch {
          stop(1003, 'Expected one JSON-RPC object per WebSocket message')
          return
        }
        if (Buffer.byteLength(line) > maxBytes) {
          stop(1009, 'ACP input exceeds message limit')
          return
        }
        await new Promise<void>((resolve, reject) => child.stdin.write(`${line}\n`, error => error ? reject(error) : resolve()))
      }
    } catch {
      stop(1011, 'ACP CLI input failed')
    }
  })()

  void (async () => {
    try {
      for await (const message of stdioMessages(child.stdout, maxBytes)) {
        if (stopping) return
        if (Buffer.byteLength(message) > maxBytes) throw new Error('ACP output exceeds message limit')
        await new Promise<void>((resolve, reject) => socket.send(message, error => error ? reject(error) : resolve()))
      }
      stop(1011, 'ACP CLI stdout closed')
    } catch {
      stop(1011, 'Invalid ACP CLI output')
    }
  })()

  return { closed, stop: () => stop(1001, 'ACP bridge shutting down') }
}

export async function startAcpStdioBridge(input: z.input<typeof acpStdioBridgeOptions> & { readonly token: string }): Promise<AcpStdioBridgeServer> {
  const { token, ...options } = input
  if (!token || /\s/.test(token)) throw new Error('ACP bridge requires a non-empty Bearer token without whitespace')
  const config = acpStdioBridgeOptions.parse(options)
  const host = config.host ?? '127.0.0.1'
  const path = config.path ?? '/acp'
  const maxBytes = config.maxMessageBytes ?? DEFAULT_MAX_WS_MESSAGE_BYTES
  const digests = [{ id: 'hub', sha256: sha256Hex(token) }]
  const env: NodeJS.ProcessEnv = Object.create(null)
  // Windows processes may also need SystemRoot to start. All other env is opt-in.
  for (const name of ['PATH', ...(process.platform === 'win32' ? ['SystemRoot'] : []), ...(config.passEnv ?? [])]) {
    if (name.toUpperCase() !== ACP_BRIDGE_TOKEN_ENV && process.env[name] !== undefined) env[name] = process.env[name]
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxBytes })
  const server = createServer((_req, res) => { res.writeHead(404).end() })
  let active: ReturnType<typeof forwardSocket> | undefined
  let shutdown: Promise<void> | undefined
  server.on('upgrade', (req, socket, head) => {
    const deny = (status: string) => {
      socket.once('error', () => socket.destroy())
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
    }
    if (req.url !== path) return deny('404 Not Found')
    if (!verifyTokenAgainstDigests(extractBearerToken(req.headers.authorization), digests)) return deny('401 Unauthorized')
    if (active || shutdown) return deny('503 Service Unavailable')
    wss.handleUpgrade(req, socket, head, (ws) => {
      try {
        const child = spawn(config.command, [...(config.args ?? [])], {
          cwd: config.cwd,
          env,
          shell: false,
          detached: POSIX_PROCESS_GROUP,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        child.stderr.pipe(process.stderr, { end: false })
        const bridge = forwardSocket(ws, child, maxBytes)
        active = bridge
        void bridge.closed.then(() => { if (active === bridge) active = undefined })
      } catch {
        ws.on('error', () => {})
        ws.close(1011, 'ACP CLI could not start')
        const timer = setTimeout(() => ws.terminate(), STOP_GRACE_MS).unref()
        ws.once('close', () => clearTimeout(timer))
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port ?? 9482, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('ACP bridge has no TCP address')
  return {
    url: `ws://${host.includes(':') ? `[${host}]` : host}:${address.port}${path}`,
    close() {
      shutdown ??= (async () => {
        const closing = active
        closing?.stop()
        const httpClosed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        server.closeAllConnections()
        await Promise.all([httpClosed, closing?.closed, new Promise<void>(resolve => wss.close(() => resolve()))])
      })()
      return shutdown
    },
  }
}
