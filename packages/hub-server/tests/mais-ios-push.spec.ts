import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttp2Server } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'

const apns = vi.hoisted(() => ({ url: '' }))
vi.mock('node:http2', async importOriginal => {
  const http2 = await importOriginal<typeof import('node:http2')>()
  return { ...http2, connect: () => http2.connect(apns.url) }
})

it('pushes only new completed Bot replies and new Todos to the signed-in iPhone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mais-apns-'))
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyFile = join(root, 'apns.p8')
  await writeFile(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })

  const deliveries: { token: string; topic: unknown; type: unknown; jwt: string; destination: string }[] = []
  const receiver = createHttp2Server()
  receiver.on('stream', (stream, headers) => {
    let body = ''
    stream.setEncoding('utf8')
    stream.on('data', data => { body += data })
    stream.on('end', () => {
      deliveries.push({
        token: String(headers[':path']),
        topic: headers['apns-topic'],
        type: headers['apns-push-type'],
        jwt: String(headers.authorization).split(' ')[1]!,
        destination: JSON.parse(body).destination,
      })
      stream.respond({ ':status': 200 })
      stream.end()
    })
  })
  receiver.listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  apns.url = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`

  let cursor = 4
  let stateReads = 0
  const currentSessionFile = join(root, 'current-session')
  const rotatedSession = 'session-22222222-2222-4222-8222-222222222222'
  const record = (seq: number, type: string, data: object = {}) => ({ type: 'event', event: { seq, time: seq * 1000, type, data } })
  const reply = (seq: number) => record(seq, 'assistant/message', {
    message: { source: { kind: 'model' }, content: [{ type: 'text', text: 'fixture reply' }] },
  })
  const records = [
    record(1, 'turn/start'), reply(2), record(4, 'turn/end', { reason: { kind: 'completed' } }),
    record(5, 'turn/start'), reply(6), record(7, 'turn/end', { reason: { kind: 'completed' } }),
  ]
  const dsh = createHttpServer((request, response) => {
    if (request.url?.startsWith('/?token=')) {
      response.writeHead(303, { 'Set-Cookie': 'dsh=fixture', Location: '/' }).end()
      return
    }
    let body = ''
    request.on('data', data => { body += data })
    request.on('end', () => {
      const rpc = JSON.parse(body)
      const forNewSession = rpc.payload.args.request.sessionId === rotatedSession
        || rpc.payload.args.request.address?.sessionId === rotatedSession
      if (request.url === '/api/session/state') stateReads++
      const value = request.url === '/api/session/state' ? { cursor }
        : { cursor, records: records.filter(row => row.event.seq <= cursor && (!forNewSession || row.event.seq <= 4)) }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ type: 'server-response', rpcId: rpc.rpcId, result: { ok: true, value } }))
    })
  })
  dsh.listen(0, '127.0.0.1')
  await once(dsh, 'listening')
  const usersFile = join(root, 'users.yaml')
  const user = new UserStore(usersFile).createUser({ username: 'alice', password: 'test-password', role: 'admin' })
  const toolToken = 'fixture-apns-bot-tool-token'.padEnd(40, 'x')
  vi.stubEnv('TEST_APNS_TOOLS', toolToken)
  vi.stubEnv('TEST_APNS_NATIVE', 'fixture-apns-dsh-token'.padEnd(40, 'x'))
  vi.stubEnv('TEST_APNS_PROXY', 'fixture-apns-proxy'.padEnd(40, 'x'))

  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  try {
    hub = await startHubServer(resolveHubConfig({
      port: 0, usersFile, coordinator: { stateFile: join(root, 'coordinator.sqlite'), workers: [] },
      apns: { environment: 'sandbox', teamId: 'TEAMTEST01', keyId: 'KEYTEST001', keyFile, stateFile: join(root, 'push.sqlite') },
      nativeWeb: {
        proxySecretEnv: 'TEST_APNS_PROXY', publicOrigin: 'https://mais.example.test',
        accounts: [{
          username: user.username, userCreatedAt: user.createdAt, routeId: 'fixture-apns-route',
          mainSessionId: 'session-11111111-1111-4111-8111-111111111111',
          currentSessionFile,
          origin: `http://127.0.0.1:${(dsh.address() as { port: number }).port}`,
          tokenEnv: 'TEST_APNS_NATIVE', toolsTokenEnv: 'TEST_APNS_TOOLS',
        }],
      },
    }))
    const post = (path: string, payload: object, headers = {}) => fetch(hub!.url + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload),
    })
    const login = await post('/api/auth/login', { username: 'alice', password: 'test-password' })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!
    const deviceToken = '0123456789abcdef'.repeat(4)
    const device = { installationId: '11111111-aaaa-4bbb-8ccc-111111111111', deviceToken }
    expect((await post('/api/mais-bot/ios-push', device)).status).toBe(401)
    expect((await post('/api/mais-bot/ios-push', device, { cookie })).status).toBe(200)
    await vi.waitFor(() => expect(stateReads).toBeGreaterThan(0))
    expect(deliveries).toHaveLength(0)

    cursor = 7
    const todo = { title: 'Choose a time', confirmation: 'ask_user' }
    const tools = { authorization: `Bearer ${toolToken}` }
    expect((await post('/api/native-tools/tasks', todo, tools)).status).toBe(201)
    await vi.waitFor(() => expect(deliveries.map(item => item.destination).sort()).toEqual(['chat', 'todos']), { timeout: 8000 })
    for (const delivery of deliveries) {
      expect(delivery.token).toBe('/3/device/' + deviceToken)
      expect(delivery.topic).toBe('com.meetlife.mais')
      expect(delivery.type).toBe('alert')
      const [header, claims, signature] = delivery.jwt.split('.') as [string, string, string]
      expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
    }

    cursor = 4
    await writeFile(currentSessionFile, `${rotatedSession}\n`)
    await vi.waitFor(() => expect(deliveries.map(item => item.destination).sort()).toEqual(['chat', 'chat', 'todos']), { timeout: 8000 })

    await post('/api/auth/logout', {}, { cookie })
    expect((await post('/api/mais-bot/ios-push', device, { cookie })).status).toBe(401)
    expect((await post('/api/native-tools/tasks', todo, tools)).status).toBe(201)
    await hub.close()
    hub = undefined
    expect(deliveries).toHaveLength(3)
  } finally {
    await hub?.close()
    receiver.close()
    dsh.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
}, 13500)
