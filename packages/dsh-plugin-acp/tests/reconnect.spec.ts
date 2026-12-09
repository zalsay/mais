import { createServer } from 'node:http'
import type { Agent as AcpAgent } from '@agentclientprotocol/sdk'
import { expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { resolveNodeConfig } from '../src/config.js'
import { startReverseTunnelConnector } from '../src/transport.js'

it.each([[401, 2], [403, 2], [503, 1]])(
  'reconnects after the Hub rejects the WebSocket handshake with %s', async (statusCode, expectedRegistrations) => {
    let registrations = 0
    const attemptedTokens: (string | undefined)[] = []
    const attemptedNodeNames: (string | string[] | undefined)[] = []
    let connected = 0
    const server = createServer((_req, res) => {
      registrations += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        serverId: 'fixture-node', displayName: '测试节点 🚀', trustId: 'fixture-trust',
        apiKeyId: 'fixture', connectionToken: `fixture-token-${registrations}`, wsPath: '/v1/nodes/connect',
      }))
    })
    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      attemptedTokens.push(req.headers.authorization)
      attemptedNodeNames.push(req.headers['x-dsh-node-name'])
      if (attemptedTokens.length === 1) {
        socket.end(`HTTP/1.1 ${statusCode} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
        return
      }
      wss.handleUpgrade(req, socket, head, () => {
        connected += 1
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const stop = startReverseTunnelConnector(resolveNodeConfig({
      hubUrl: `http://127.0.0.1:${port}`,
      apiKey: 'fixture-api-key',
      reconnectMinMs: 200,
    }), () => ({} as AcpAgent), { info() {}, warn() {}, error() {} })

    try {
      await vi.waitFor(() => expect(connected).toBe(1), { timeout: 1500 })
      expect(attemptedTokens).toEqual(['Bearer fixture-token-1', `Bearer fixture-token-${expectedRegistrations}`])
      expect(attemptedNodeNames).toEqual([undefined, undefined])
      expect(registrations).toBe(expectedRegistrations)
    } finally {
      await stop()
      await new Promise<void>(resolve => wss.close(() => resolve()))
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  },
)
