import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startHubServer, resolveHubConfig, UserStore } from '../packages/hub-server/dist/index.js'
import WebSocket from '../packages/hub-server/node_modules/ws/wrapper.mjs'
import { DshNativeClient } from '../packages/hub-server/dist/dsh-native-client.js'

// Opt-in smoke test. Starts two synthetic DSH hosts on random loopback ports,
// with disposable homes and no production config, credentials or model access.
const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, PATH } = process.env
assert(DSH_INSTALL_DIR && DSH_NODE_EXECUTABLE, 'Set DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE to the DSH version under test')
const root = await mkdtemp(join(await realpath(tmpdir()), 'mais-native-smoke-'))
const authority = 'mais.example.test'
const active = []

async function spawnNative(name) {
  const home = join(root, name)
  await mkdir(home)
  const child = spawn(DSH_NODE_EXECUTABLE, [join(DSH_INSTALL_DIR, 'lib/bin.js'), '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--trusted-host', authority, '--no-open'], {
    cwd: home,
    env: { PATH, HOME: home, DSH_HOME: join(home, '.dsh'), TMPDIR: home, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  active.push(child)
  const url = await new Promise((resolve, reject) => {
    let startup = ''
    const timer = setTimeout(() => reject(new Error('Fixture DSH did not report its Web URL')), 20_000)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Fixture DSH exited with code ${code}`)) })
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
      startup = (startup + data.toString('utf8')).slice(-100_000)
      const hit = /http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+/.exec(startup)
      if (hit) { clearTimeout(timer); resolve(new URL(hit[0])); startup = '' }
    })
  })
  const token = url.searchParams.get('token')
  assert(token)
  const web = new DshNativeClient({ baseUrl: url.origin, loginAuthority: authority, token })
  const cookie = await web.proxyCookie(AbortSignal.timeout(12_000)).catch(cause => { throw new Error(`Fixture ${name} native cookie exchange failed`, { cause }) })
  return { home, origin: url.origin, cookie, token }
}

function http(native, path, { method = 'GET', body, cookie = native.cookie } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, native.origin), {
      method, signal: AbortSignal.timeout(5_000), headers: {
        host: authority,
        ...(cookie ? { cookie } : {}),
        ...(body ? { origin: `https://${authority}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } : {}),
      },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', cause => reject(new Error(`Native HTTP ${method} ${path} failed`, { cause })))
    req.end(body)
  })
}

async function rpc(native, method, input) {
  const rpcId = randomUUID()
  const response = await http(native, `/api/${method}`, {
    method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request: input } } }),
  })
  assert.equal(response.status, 200, `native ${method} HTTP status`)
  const result = JSON.parse(response.body)
  assert.equal(result.rpcId, rpcId)
  return result.result
}

async function connect(native) {
  const url = new URL('/api/remote.mux', native.origin.replace(/^http:/, 'ws:'))
  const ws = new WebSocket(url, { headers: { host: authority, cookie: native.cookie, origin: `https://${authority}`, 'sec-fetch-site': 'same-origin' }, handshakeTimeout: 5_000 })
  await once(ws, 'open').catch(cause => { throw new Error('Native WebSocket handshake failed', { cause }) })
  const closed = once(ws, 'close')
  ws.close()
  await closed
}

try {
  const [alice, bob] = await Promise.all([spawnNative('alice'), spawnNative('bob')])
  assert.notEqual(alice.cookie, bob.cookie)
  const shell = await http(alice, '/')
  assert.equal(shell.status, 200)
  assert.match(shell.body, /<base href="\.\/">/)
  assert.match(shell.body, /__DSH_BOOT__/)
  assert.equal((await http(bob, '/', { cookie: alice.cookie })).status, 401)
  const main = await rpc(alice, 'session/create', { cwd: alice.home })
  assert.equal(main.ok, true)
  const { sessionId } = main.value
  await connect(alice)
  const title = 'Synthetic event written while disconnected'
  const renamed = await rpc(alice, 'session/rename', { sessionId, title })
  assert.equal(renamed.ok, true)
  await connect(alice)
  const own = await rpc(alice, 'session/projections', { sessionId })
  const cross = await rpc(bob, 'session/projections', { sessionId })
  assert(own.ok && own.value, 'own session remains addressable after two WebSocket connections')
  assert(!cross.ok || cross.value == null, 'other account cannot see main session')
  const history = await rpc(alice, 'session/page', { address: { kind: 'session', sessionId }, maxMessages: 64 })
  assert.equal(history.ok, true, 'native history page after reconnect')
  assert(history.value.records.some(record => record.event?.type === 'session/title'
    && record.event.data?.title === title), 'event written while disconnected survives reconnect')
  const usersFile = join(root, 'users.yaml')
  const users = new UserStore(usersFile)
  const password = randomUUID()
  users.createUser({ username: 'fixture', password, role: 'admin' })
  process.env.MAIS_NATIVE_CHAT_SMOKE_TOKEN = alice.token
  process.env.MAIS_NATIVE_CHAT_SMOKE_PROXY = randomUUID()
  const hub = await startHubServer(resolveHubConfig({ usersFile, port: 0, nativeWeb: {
    publicOrigin: `https://${authority}`, proxySecretEnv: 'MAIS_NATIVE_CHAT_SMOKE_PROXY', accounts: [{ username: 'fixture',
      userCreatedAt: users.getUser('fixture').createdAt, routeId: 'fixture-native-chat', mainSessionId: sessionId,
      origin: alice.origin, tokenEnv: 'MAIS_NATIVE_CHAT_SMOKE_TOKEN' }],
  } }))
  try {
    const login = await fetch(`${hub.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'fixture', password }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const chat = `${hub.url}/api/mais-bot/chat`
    const headers = { cookie, 'content-type': 'application/json' }
    const page = await fetch(chat, { headers })
    assert.equal(page.status, 200)
    assert.deepEqual((await page.json()).messages, [])
    async function firstSnapshot() {
      const controller = new AbortController()
      try {
        const result = await fetch(`${chat}/events`, { headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]) })
        assert.equal(result.status, 200)
        const reader = result.body.getReader()
        let input = ''
        try {
          const decoder = new TextDecoder()
          while (!input.includes('\n')) {
            const { done, value } = await reader.read()
            if (done) throw new Error('Hub follow closed before DSH snapshot')
            input += decoder.decode(value, { stream: true })
          }
          const frame = JSON.parse(input.split('\n', 1)[0])
          assert.equal(frame.type, 'snapshot')
          return frame
        } finally { controller.abort(); await reader.cancel().catch(() => {}) }
      } finally { controller.abort() }
    }
    await firstSnapshot()
    const message = 'Synthetic native chat transport smoke, no model access'
    const requestId = randomUUID()
    const prompt = await fetch(`${chat}/prompt`, { method: 'POST', headers, body: JSON.stringify({ text: message, requestId }) })
    assert.equal(prompt.status, 202)
    let recovered
    for (let attempt = 0; attempt < 8; attempt++) {
      recovered = (await firstSnapshot()).messages.find(item => item.requestId === requestId)
      if (recovered) break
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    assert.equal(recovered?.text, message, 'same request is visible in DSH history after the follower disconnected')
  } finally { await hub.close() }
  console.log('Native DSH Web: authorized HTML, private account, Hub snapshot, separate POST and same-message recovery verified.')
} finally {
  await Promise.all(active.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exiting = once(child, 'exit')
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 3_000)
    force.unref()
    try { await exiting } finally { clearTimeout(force) }
  }))
  if ((await realpath(root)) === root && /^mais-native-smoke-[A-Za-z0-9]+$/.test(root.slice(root.lastIndexOf('/') + 1))) {
    await rm(root, { recursive: true, force: true })
  }
}
