import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HubDownlinkEvent } from '@dsh-hub/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { startAcpStdioBridge } from '../src/acp-stdio-bridge.js'
import { resolveHubConfig, startHubServer } from '../src/index.js'

const fixture = fileURLToPath(new URL('./fixtures/stdio-bridge-agent.mjs', import.meta.url))
const token = 'bridge-test-secret'
const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})

async function bridge(mode = 'normal', overrides: Partial<Parameters<typeof startAcpStdioBridge>[0]> = {}, pidFile?: string) {
  const server = await startAcpStdioBridge({
    token, port: 0, command: process.execPath, args: [fixture, mode, ...(pidFile ? [pidFile] : [])], ...overrides,
  })
  cleanups.push(() => server.close())
  return server
}

function connect(url: string, secret = token) {
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${secret}` } })
  cleanups.push(async () => { ws.terminate() })
  return ws
}

async function rejectUpgrade(url: string, secret: string) {
  const ws = connect(url, secret)
  const response = await once(ws, 'unexpected-response')
  const statusCode = response[1].statusCode
  response[1].resume()
  // Calling terminate before open emits an error on the client.
  ws.on('error', () => {})
  return statusCode
}

it('requires authentication before starting the CLI, isolates env, and refuses a second client', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'acp-bridge-test-'))
  cleanups.push(() => rm(cwd, { recursive: true, force: true }))
  const pidFile = join(cwd, 'pid')
  vi.stubEnv('DSH_ACP_BRIDGE_TOKEN', token)
  vi.stubEnv('BRIDGE_TEST_PROVIDER', 'fixture-provider-secret')
  vi.stubEnv('BRIDGE_TEST_UNLISTED', 'not passed')
  const server = await bridge('arg with ; $() spaces', { cwd, passEnv: ['BRIDGE_TEST_PROVIDER', 'DSH_ACP_BRIDGE_TOKEN'] }, pidFile)
  expect(await rejectUpgrade(server.url, 'wrong')).toBe(401)
  expect(await rejectUpgrade(`${server.url}/wrong`, token)).toBe(404)
  await expect(readFile(pidFile)).rejects.toMatchObject({ code: 'ENOENT' })

  const ws = connect(server.url)
  await once(ws, 'open')
  expect(await rejectUpgrade(server.url, token)).toBe(503)
  const reply = once(ws, 'message')
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'fixture/env' }, null, 2))
  expect(JSON.parse(String((await reply)[0])).result).toEqual({
    cwd: await realpath(cwd), arg: 'arg with ; $() spaces', secret: 'fixture-provider-secret',
    exposedBridgeToken: false, exposedUnlisted: false,
  })
})

it('runs the real Hub as client and forwards sessions, updates, two-way approvals and cancellation', async () => {
  const server = await bridge()
  const hub = await startHubServer(resolveHubConfig({
    host: '127.0.0.1', port: 0,
    webTokens: [{ id: 'web', token: 'test-web-token' }],
    staticNodes: [{ serverId: 'stdio', url: server.url, token }],
  }))
  cleanups.push(() => hub.close())
  const events: HubDownlinkEvent[] = []
  const unsubscribe = hub.registry.subscribe(event => events.push(event))
  cleanups.push(async () => unsubscribe())
  await vi.waitFor(() => expect(hub.registry.getConnection('stdio')?.agentInfo?.name).toBe('fixture-cli'))
  expect(hub.registry.getConnection('stdio')?.isDshNode).toBe(false)

  const post = async (path: string, data: unknown) => {
    const res = await fetch(`${hub.url}/api/nodes/stdio/${path}`, {
      method: 'POST', headers: { authorization: 'Bearer test-web-token', 'content-type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    })
    expect(res.status).toBe(200)
    return res.json()
  }
  const acp = (method: string, params: object) => post('acp', { method, params })
  const { sessionId } = await acp('session/new', { cwd: process.cwd(), mcpServers: [] })
  expect(sessionId).toBe('fixture-session')
  const prompt = (text: string) => acp('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
  for (const [text, outcome, expected] of [
    ['继续', 'allowed-once', { outcome: 'selected', optionId: 'grant-this' }],
    ['denied', 'rejected', { outcome: 'selected', optionId: 'deny-this' }],
    ['ambiguous', 'allowed-once', { outcome: 'cancelled' }],
    ['permanent-only', 'allowed-once', { outcome: 'cancelled' }],
  ] as const) {
    events.length = 0
    const completion = prompt(text)
    const approval = await vi.waitFor(() => {
      const event = events.find(event => event.channel === 'mux' && event.frame.type === 'approval/requested')
      if (event?.channel !== 'mux' || !event.rpcId) throw new Error('Waiting for approval')
      return event
    })
    await post('respond', { rpcId: approval.rpcId, kind: 'approval', payload: { outcome } })
    expect(await completion).toMatchObject({ stopReason: 'end_turn', _meta: { outcome: expected } })
    expect(events.flatMap(event => {
      if (event.channel !== 'acp') return []
      const update = event.notification.update
      return update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text] : []
    })).toEqual(['先：', text])
  }
  events.length = 0
  const completion = prompt('wait')
  await vi.waitFor(() => expect(events.filter(event => event.channel === 'acp')).toHaveLength(2))
  expect(await acp('session/cancel', { sessionId })).toEqual({ cancelled: true })
  expect(await completion).toEqual({ stopReason: 'cancelled' })
})

it.each(['invalid', 'oversize', 'exit', 'missing'])('disconnects when CLI output/process fails (%s)', async mode => {
  const server = await bridge(mode, { maxMessageBytes: 1024, ...(mode === 'missing' ? { command: join(tmpdir(), `no-dsh-acp-command-${process.pid}`) } : {}) })
  const ws = connect(server.url)
  const [code] = await once(ws, 'close')
  expect(code).toBe(1011)
})

it('rejects non-JSON WebSocket messages before writing to the CLI', async () => {
  const server = await bridge()
  const ws = connect(server.url)
  await once(ws, 'open')
  const closed = once(ws, 'close')
  ws.send('not JSON')
  expect((await closed)[0]).toBe(1003)
})

it('flushes the final JSON-RPC reply before closing an exited CLI connection', async () => {
  const server = await bridge()
  const ws = connect(server.url)
  await once(ws, 'open')
  const reply = once(ws, 'message')
  const closed = once(ws, 'close')
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'fixture/exit' }))
  expect(JSON.parse(String((await reply)[0]))).toEqual({ jsonrpc: '2.0', id: 3, result: { done: true } })
  expect((await closed)[0]).toBe(1011)
})

it('kills a CLI that ignores SIGTERM on disconnect, then allows a new process', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'acp-bridge-stop-'))
  cleanups.push(() => rm(cwd, { recursive: true, force: true }))
  const pidFile = join(cwd, 'pid')
  const server = await bridge('stubborn', {}, pidFile)
  const ws = connect(server.url)
  await once(ws, 'open')
  const reply = once(ws, 'message')
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
  await reply
  const pid = Number(await readFile(pidFile, 'utf8'))
  const closed = once(ws, 'close')
  ws.close()
  await closed
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
  const next = connect(server.url)
  await once(next, 'open')
  const nextReply = once(next, 'message')
  next.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' }))
  await nextReply
  expect(Number(await readFile(pidFile, 'utf8'))).not.toBe(pid)
})
