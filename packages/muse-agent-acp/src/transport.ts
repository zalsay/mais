import { createServer, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { AgentSideConnection, type Agent as AcpAgent } from '@agentclientprotocol/sdk'
import { HttpsProxyAgent } from 'https-proxy-agent'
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
import type { ResolvedMuseNodeConfig } from './config.js'
import { museNodeVersion } from './version.js'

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
 * HTTP header values must be Latin-1: Node rejects anything else with
 * ERR_INVALID_CHAR. Display names may contain CJK (e.g. the Hub-issued
 * "Muse-竹子"), which used to crash the node on every reconnect —
 * registration succeeded, then `new WebSocket` threw synchronously and the
 * process exited. Strip non-Latin-1 characters for the header only; the
 * full display name is unchanged everywhere else.
 */
export function toSafeHeaderValue(value: string, fallback: string): string {
  const safe = [...value]
    .filter(ch => {
      const code = ch.codePointAt(0) ?? 0
      return code >= 0x20 && code <= 0xff && code !== 0x7f
    })
    .join('')
    .trim()
  return safe || fallback
}

/**
 * Outbound WebSocket connections to the Hub must honor the standard proxy
 * environment (HTTPS_PROXY / ALL_PROXY, NO_PROXY exemptions): on hosts whose
 * egress only works through a proxy, a direct `ws` connection never reaches
 * the Hub. (Registration uses global fetch, which honors the same variables
 * when the process runs with NODE_USE_ENV_PROXY=1.)
 */
export function proxyAgentFor(targetUrl: string): HttpsProxyAgent<string> | undefined {
  let host: string
  try {
    host = new URL(targetUrl).hostname.toLowerCase()
  } catch {
    return undefined
  }
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return undefined
  const noProxy = (process.env['NO_PROXY'] || process.env['no_proxy'] || '')
    .split(',')
    .map(entry => entry.trim().toLowerCase().replace(/^\./, ''))
    .filter(Boolean)
  if (noProxy.some(entry => entry === '*' || host === entry || host.endsWith(`.${entry}`))) {
    return undefined
  }
  const proxyUrl =
    process.env['HTTPS_PROXY'] || process.env['https_proxy'] ||
    process.env['ALL_PROXY'] || process.env['all_proxy']
  if (!proxyUrl) return undefined
  try {
    return new HttpsProxyAgent(proxyUrl)
  } catch {
    return undefined
  }
}

/**
 * Start the forward (Hub -> Node) ACP WebSocket listener.
 * Incoming Hub connections are authenticated against the configured token
 * digests and each accepted socket is bound to an AgentSideConnection.
 */
export async function startForwardAcpServer(
  config: ResolvedMuseNodeConfig,
  makeAgent: (conn: AgentSideConnection) => AcpAgent,
  logger: TransportLogger,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxWsMessageBytes })
  const activeSockets = new Set<WebSocket>()

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const token = extractBearerToken(req.headers.authorization)
    const principal = verifyTokenAgainstDigests(token, config.tokenDigests)
    if (!principal) {
      logger.warn(`muse-agent-acp rejected unauthorized upgrade from ${req.socket.remoteAddress ?? 'unknown'}`)
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      activeSockets.add(ws)
      ws.once('close', () => activeSockets.delete(ws))
      const stream = createWebSocketMessageStream(ws as unknown as WebSocketLike, config.maxWsMessageBytes)
      new AgentSideConnection(makeAgent, stream)
      logger.info(`muse-agent-acp accepted forward ACP connection from principal=${principal.id}`)
    })
  }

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
    server.listen(config.listenPort, config.listenHost, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : config.listenPort
  logger.info(`muse-agent-acp listening on ws://${config.listenHost}:${actualPort}${config.listenPath}`)

  return {
    port: actualPort,
    close: async () => {
      for (const ws of activeSockets) ws.close(1001, 'Server shutting down')
      activeSockets.clear()
      await new Promise<void>(resolve => wss.close(() => resolve()))
      await new Promise<void>(resolve => server.close(() => resolve()))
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
 * to obtain a trusted connection credential, then maintain an auto-reconnecting
 * ACP WebSocket tunnel (`/v1/nodes/connect`) — the NAT-friendly reverse mode.
 * Returns a stop function.
 */
export function startReverseTunnelConnector(
  config: ResolvedMuseNodeConfig,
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
    logger.error(`muse-agent-acp invalid hubUrl "${config.hubUrl}": ${error instanceof Error ? error.message : String(error)}`)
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
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void connectOnce()
    }, base + jitter)
  }

  const registerWithApiKey = async (): Promise<boolean> => {
    if (!config.apiKey) {
      logger.error('muse-agent-acp: cannot register to Mais without apiKey (MUSE_HUB_API_KEY)')
      return false
    }
    const abort = new AbortController()
    currentAbort = abort
    try {
      const res = await fetch(endpoints.registerHttpUrl, {
        method: 'POST',
        signal: abort.signal,
        headers: {
          'content-type': 'application/json',
          [NODE_HEADERS.apiKey]: config.apiKey,
        },
        body: JSON.stringify({ pluginVersion: museNodeVersion }),
      })
      if (!res.ok) {
        logger.warn(`muse-agent-acp registration rejected by Mais (status=${res.status})`)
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
      logger.info(`muse-agent-acp registered with Mais; server issued nodeId=${reg.serverId}, displayName=${reg.displayName}, trustId=${reg.trustId}`)
      return true
    } catch (error) {
      if (!stopped) {
        logger.warn(`muse-agent-acp registration request failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    } finally {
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
      [NODE_HEADERS.nodeName]: toSafeHeaderValue(config.displayName, config.nodeId),
      [NODE_HEADERS.trustId]: activeTrust.trustId,
      [NODE_HEADERS.pluginVersion]: museNodeVersion,
    }

    let ws: WebSocket
    try {
      ws = new WebSocket(wsUrl, {
        headers,
        maxPayload: config.maxWsMessageBytes,
        agent: proxyAgentFor(wsUrl),
      })
    } catch (error) {
      // A synchronous throw here (e.g. an invalid header) used to be an
      // unhandled rejection that killed the process and spun systemd's
      // restart loop. Treat it like any other connect failure instead.
      logger.warn(`muse-agent-acp WebSocket connect failed: ${error instanceof Error ? error.message : String(error)}`)
      scheduleReconnect()
      return
    }
    currentSocket = ws

    let alive = true
    ws.on('pong', () => {
      alive = true
    })

    ws.once('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        trustedCred = undefined
        logger.warn(`muse-agent-acp trusted connection rejected (status=${res.statusCode}); will re-register with apiKey`)
      }
    })

    ws.once('open', () => {
      if (stopped) {
        ws.close(1000, 'Node disposed')
        return
      }
      attempt = 0
      logger.info(`muse-agent-acp reverse tunnel connected to ${wsUrl} as nodeId=${config.nodeId} (trustId=${activeTrust.trustId})`)
      const stream = createWebSocketMessageStream(ws as unknown as WebSocketLike, config.maxWsMessageBytes)
      new AgentSideConnection(makeAgent, stream)
      heartbeatTimer = setInterval(() => {
        if (!alive) {
          logger.warn(`muse-agent-acp reverse tunnel heartbeat timeout for ${wsUrl}`)
          ws.terminate()
          return
        }
        alive = false
        if (ws.readyState === WebSocket.OPEN) ws.ping()
      }, 15000)
    })

    ws.once('close', (code, reason) => {
      clearTimers()
      if (currentSocket === ws) currentSocket = undefined
      if (code === 1008) trustedCred = undefined
      if (!stopped) {
        logger.warn(`muse-agent-acp reverse tunnel closed (code=${code}, reason=${reason.toString()})`)
        scheduleReconnect()
      }
    })

    ws.once('error', (error) => {
      logger.warn(`muse-agent-acp reverse tunnel error: ${error.message}`)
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
        ws.close(1000, 'Node disposed')
        setTimeout(resolve, 1000)
      })
    }
  }
}
