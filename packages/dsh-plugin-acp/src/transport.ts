import { createServer, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { AgentSideConnection, type Agent as AcpAgent } from '@agentclientprotocol/sdk'
import { WebSocket, WebSocketServer } from 'ws'
import {
  createWebSocketMessageStream,
  extractBearerToken,
  HUB_NODE_ENDPOINTS,
  NODE_HEADERS,
  verifyTokenAgainstDigests,
  type NodeRegisterResponse,
  type WebSocketLike,
} from '@dsh-hub/protocol'
import type { ResolvedNodeConfig } from './config.js'
import { pluginVersion } from './version.js'

export interface TransportLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  if (socket.writable) {
    socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
  socket.destroy()
}

/**
 * Create a WebSocket upgrade handler that authenticates Bearer tokens and
 * binds each accepted connection to an ACP AgentSideConnection.
 */
export function createAuthenticatedUpgradeHandler(
  config: ResolvedNodeConfig,
  makeAgent: (conn: AgentSideConnection) => AcpAgent,
  logger: TransportLogger,
): {
  readonly handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  readonly closeAll: () => Promise<void>
} {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxWsMessageBytes,
  })
  const activeSockets = new Set<WebSocket>()

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const token = extractBearerToken(req.headers.authorization)
    const principal = verifyTokenAgainstDigests(token, config.tokenDigests)
    if (!principal) {
      logger.warn(`dsh-plugin-acp rejected unauthorized upgrade from ${req.socket.remoteAddress ?? 'unknown'}`)
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      activeSockets.add(ws)
      ws.once('close', () => {
        activeSockets.delete(ws)
      })
      const stream = createWebSocketMessageStream(ws as unknown as WebSocketLike, config.maxWsMessageBytes)
      new AgentSideConnection(makeAgent, stream)
      logger.info(`dsh-plugin-acp accepted forward ACP session from principal=${principal.id}`)
    })
  }

  const closeAll = async (): Promise<void> => {
    for (const ws of activeSockets) {
      ws.close(1001, 'Server shutting down')
    }
    activeSockets.clear()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }

  return { handleUpgrade, closeAll }
}

/**
 * Start a standalone HTTP/WebSocket server for forward Hub -> Node ACP connections.
 */
export async function startStandaloneAcpServer(
  config: ResolvedNodeConfig,
  makeAgent: (conn: AgentSideConnection) => AcpAgent,
  logger: TransportLogger,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const host = config.listenHost ?? '127.0.0.1'
  const port = config.listenPort ?? 0
  const { handleUpgrade, closeAll } = createAuthenticatedUpgradeHandler(config, makeAgent, logger)

  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', nodeId: config.nodeId }))
      return
    }
    res.writeHead(426, { 'content-type': 'text/plain' })
    res.end('Upgrade Required')
  })

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    if (pathname !== config.listenPath) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    handleUpgrade(req, socket, head)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  logger.info(`dsh-plugin-acp listening on ws://${host}:${actualPort}${config.listenPath}`)

  return {
    port: actualPort,
    close: async () => {
      await closeAll()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function resolveHubEndpoints(hubUrl: string): {
  readonly registerHttpUrl: string
  readonly wsBaseUrl: string
} {
  const parsed = new URL(hubUrl)
  const httpProto = parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : 'http:'
  const wsProto = httpProto === 'https:' ? 'wss:' : 'ws:'

  let basePath = parsed.pathname.replace(/\/+$/, '')
  for (const suffix of [HUB_NODE_ENDPOINTS.register, HUB_NODE_ENDPOINTS.connect]) {
    if (basePath.endsWith(suffix)) {
      basePath = basePath.slice(0, -suffix.length)
      break
    }
  }
  basePath = basePath.replace(/\/+$/, '')

  return {
    registerHttpUrl: `${httpProto}//${parsed.host}${basePath}${HUB_NODE_ENDPOINTS.register}`,
    wsBaseUrl: `${wsProto}//${parsed.host}${basePath}`,
  }
}

/**
 * Register with the Hub using the configured API Key (`POST /v1/nodes/register`)
 * to obtain a trusted connection credential, then establish and maintain an
 * auto-reconnecting ACP WebSocket tunnel (`/v1/nodes/connect`).
 */
export function startReverseTunnelConnector(
  config: ResolvedNodeConfig,
  makeAgent: (conn: AgentSideConnection) => AcpAgent,
  logger: TransportLogger,
): () => Promise<void> {
  if (!config.hubUrl) {
    return async () => {}
  }

  let endpoints: ReturnType<typeof resolveHubEndpoints>
  try {
    endpoints = resolveHubEndpoints(config.hubUrl)
  } catch (error) {
    logger.error(`dsh-plugin-acp invalid hubUrl "${config.hubUrl}": ${error instanceof Error ? error.message : String(error)}`)
    return async () => {}
  }

  let stopped = false
  let currentSocket: WebSocket | undefined
  let currentAbort: AbortController | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let attempt = 0
  let trustedCred:
    | { readonly trustId: string; readonly connectionToken: string; readonly wsPath: string }
    | undefined

  const clearTimers = (): void => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const scheduleReconnect = (): void => {
    if (stopped) return
    const base = Math.min(config.reconnectMaxMs, config.reconnectMinMs * Math.pow(2, attempt))
    const jitter = Math.floor(Math.random() * Math.min(1000, base * 0.25))
    const delay = base + jitter
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void connectOnce()
    }, delay)
  }

  const registerWithApiKey = async (): Promise<boolean> => {
    if (!config.apiKey) {
      logger.error('dsh-plugin-acp: cannot register to Mais without apiKey')
      return false
    }

    const abort = new AbortController()
    currentAbort = abort
    const timeout = setTimeout(() => {
      abort.abort(new Error(`registration timed out after ${config.registerTimeoutMs}ms`))
    }, config.registerTimeoutMs)
    timeout.unref?.()
    try {
      const res = await fetch(endpoints.registerHttpUrl, {
        method: 'POST',
        signal: abort.signal,
        headers: {
          'content-type': 'application/json',
          [NODE_HEADERS.apiKey]: config.apiKey,
        },
        body: JSON.stringify({
          pluginVersion,
        }),
      })
      if (!res.ok) {
        logger.warn(`dsh-plugin-acp registration rejected by Mais (status=${res.status})`)
        return false
      }
      const reg = (await res.json()) as NodeRegisterResponse
      config.nodeId = reg.serverId
      config.displayName = reg.displayName
      trustedCred = {
        trustId: reg.trustId,
        connectionToken: reg.connectionToken,
        wsPath: reg.wsPath || HUB_NODE_ENDPOINTS.connect,
      }
      logger.info(`dsh-plugin-acp registered with Mais; server issued nodeId=${reg.serverId}, displayName=${reg.displayName}, trustId=${reg.trustId}, apiKeyId=${reg.apiKeyId}`)
      return true
    } catch (error) {
      if (!stopped) {
        logger.warn(`dsh-plugin-acp registration request failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    } finally {
      clearTimeout(timeout)
      if (currentAbort === abort) currentAbort = undefined
    }
  }

  const connectOnce = async (): Promise<void> => {
    if (stopped || !config.hubUrl) return

    if (!trustedCred) {
      const ok = await registerWithApiKey()
      if (stopped) return
      if (!ok || !trustedCred) {
        if (config.apiKey) scheduleReconnect()
        return
      }
    }

    const activeTrust = trustedCred
    const wsUrl = `${endpoints.wsBaseUrl}${activeTrust.wsPath.startsWith('/') ? activeTrust.wsPath : `/${activeTrust.wsPath}`}`
    const headers: Record<string, string> = {
      authorization: `Bearer ${activeTrust.connectionToken}`,
      [NODE_HEADERS.nodeId]: config.nodeId,
      [NODE_HEADERS.trustId]: activeTrust.trustId,
      [NODE_HEADERS.pluginVersion]: pluginVersion,
    }

    const ws = new WebSocket(wsUrl, {
      headers,
      maxPayload: config.maxWsMessageBytes,
      handshakeTimeout: config.handshakeTimeoutMs,
    })
    currentSocket = ws

    let alive = true
    ws.on('pong', () => {
      alive = true
    })

    ws.once('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        trustedCred = undefined
        logger.warn(`dsh-plugin-acp trusted connection rejected (status=${res.statusCode}); will re-register with apiKey`)
      } else {
        logger.warn(`dsh-plugin-acp reverse tunnel handshake rejected (status=${res.statusCode})`)
      }
      // Handling this event suppresses ws's default handshake abort; close
      // the rejected socket so the existing close handler can retry it.
      ws.terminate()
    })

    ws.once('open', () => {
      if (stopped) {
        ws.close(1000, 'Plugin disposed')
        return
      }
      attempt = 0
      logger.info(`dsh-plugin-acp trusted reverse tunnel connected to ${wsUrl} as nodeId=${config.nodeId} (trustId=${activeTrust.trustId})`)

      const stream = createWebSocketMessageStream(ws as unknown as WebSocketLike, config.maxWsMessageBytes)
      new AgentSideConnection(makeAgent, stream)

      heartbeatTimer = setInterval(() => {
        if (!alive) {
          logger.warn(`dsh-plugin-acp reverse tunnel heartbeat timeout for ${wsUrl}`)
          ws.terminate()
          return
        }
        alive = false
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping()
        }
      }, 15000)
    })

    ws.once('close', (code, reason) => {
      clearTimers()
      if (currentSocket === ws) currentSocket = undefined
      if (code === 1008) {
        trustedCred = undefined
      }
      if (!stopped) {
        logger.warn(`dsh-plugin-acp reverse tunnel closed (code=${code}, reason=${reason.toString()})`)
        scheduleReconnect()
      }
    })

    ws.once('error', (error) => {
      logger.warn(`dsh-plugin-acp reverse tunnel error: ${error.message}`)
    })
  }

  void connectOnce()

  return async () => {
    stopped = true
    clearTimers()
    currentAbort?.abort()
    currentAbort = undefined
    const ws = currentSocket
    currentSocket = undefined
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.close(1000, 'Plugin disposed')
        setTimeout(resolve, 1000)
      })
    }
  }
}
