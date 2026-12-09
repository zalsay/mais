import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CoordinatorJournal } from '../src/coordinator-journal.js'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'

it('keeps the original native DSH session and sends a distinct request ID for each turn', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mais-native-main-'))
  const http = createServer()
  let sessionId = ''
  let catalogModel = 'fixture-model'
  let selectedModel = catalogModel
  let selectedReasoningEffort = 'medium'
  let confirmSwitch = true
  let originalExists = true
  let nativeRunning = false
  let promptCount = 0
  let waitsSincePrompt = 0
  const acceptedRequestIds = new Set<unknown>()
  const requests: Array<{ method: string; payload: { args?: { request?: Record<string, unknown> } } }> = []
  http.on('request', async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const envelope = JSON.parse(Buffer.concat(chunks).toString()) as { rpcId: string; method: string; payload: { args?: { request?: Record<string, unknown> } } }
    requests.push({ method: envelope.method, payload: envelope.payload })
    const request = envelope.payload.args?.request
    let value: unknown
    if (envelope.method === 'session/create') {
      sessionId = String(request?.sessionId ?? 'native-main-1')
      value = { sessionId }
    } else if (envelope.method === 'session/modelCatalog') {
      value = { default: { provider: 'fixture', model: catalogModel }, groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: catalogModel, name: catalogModel }] }], failures: [] }
    } else if (envelope.method === 'session/projections') {
      expect(request).toMatchObject({ sessionId: 'native-main-1' })
      value = originalExists ? { asOfSeq: 0, values: { modelSelection: { next: { provider: 'fixture', model: selectedModel, reasoningEffort: selectedReasoningEffort }, lastUsed: null } } } : null
    } else if (envelope.method === 'session/selectModel') {
      expect(request).toMatchObject({ sessionId, provider: 'fixture', model: catalogModel })
      if (confirmSwitch) {
        selectedModel = String(request?.model)
        if (typeof request?.reasoningEffort === 'string') selectedReasoningEffort = request.reasoningEffort
      }
      value = confirmSwitch ? { selected: { provider: 'fixture', model: selectedModel, reasoningEffort: selectedReasoningEffort } } : {}
    } else if (envelope.method === 'session/state') {
      value = { cursor: promptCount * 3, active: true, running: nativeRunning, queue: [], pendingInput: [] }
    } else if (envelope.method === 'session/prompt') {
      // DSH acknowledges an already accepted request without enqueuing it again.
      if (!acceptedRequestIds.has(request?.requestId)) {
        acceptedRequestIds.add(request?.requestId)
        promptCount += 1
        waitsSincePrompt = 0
      }
      value = { accepted: true }
    } else if (envelope.method === 'session/wait') {
      waitsSincePrompt += 1
      value = waitsSincePrompt === 1 || Number(request?.afterSeq) >= promptCount * 3
        ? { reason: 'idle', state: { cursor: promptCount * 3, active: true, running: false, queue: [], pendingInput: [] }, output: { records: [], truncated: false } }
        : { reason: 'idle', state: { cursor: promptCount * 3, active: true, running: false, queue: [], pendingInput: [] }, output: { records: [{ type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `native-${promptCount}/${selectedModel}` }] } } } }], truncated: false } }
    } else if (envelope.method === 'session/cancel') value = { accepted: true }
    else throw new Error(`unexpected native method ${envelope.method}`)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rpcId: envelope.rpcId, result: { ok: true, value } }))
  })

  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  try {
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    const port = (http.address() as { port: number }).port
    const usersFile = join(work, 'users.yaml')
    const users = new UserStore(usersFile)
    const alice = users.createUser({ username: 'alice', password: 'test-password', role: 'admin' })
    const stateFile = join(work, 'coordinator.sqlite')
    const journal = await CoordinatorJournal.open(stateFile)
    try {
      journal.saveBotModelPreferences(JSON.stringify([alice.username, alice.createdAt]), {
        defaultModel: 'old-personal-default', selectedModel: null, models: [], reasoningEffort: 'low',
      })
    } finally { journal.close() }
    const config = resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile, coordinator: {
      cwd: work, dshNative: { baseUrl: `http://127.0.0.1:${port}` },
      model: 'old-hub-default', stateFile, workers: [{ serverId: 'native-worker', cwd: work }],
    } })
    hub = await startHubServer(config)
    const login = await fetch(`${hub.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'test-password' }) })
    let { token } = await login.json() as { token: string }
    const modelConfig = await fetch(`${hub.url}/api/mais-bot/model-config`, { headers: { authorization: `Bearer ${token}` } })
    expect(modelConfig.status).toBe(200)
    expect(await modelConfig.json()).toMatchObject({
      defaultModel: null, serverDefaultModel: 'fixture-model', canSave: false, models: [{ id: 'fixture-model', provider: 'fixture' }],
    })
    const saveHubDefault = await fetch(`${hub.url}/api/mais-bot/model-config`, {
      method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'preferences', defaultModel: 'fixture-model', models: [] }),
    })
    expect(saveHubDefault.status).toBe(409)
    expect(await saveHubDefault.json()).toMatchObject({ message: '原生主 Agent 的默认模型由专用 DSH 配置管理。' })
    const postTurn = (text: string, requestId: string) => fetch(`${hub!.url}/api/coordinator/turn`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text, requestId }), signal: AbortSignal.timeout(3000),
    })
    const turn = async (text: string, requestId: string) => {
      const response = await postTurn(text, requestId)
      expect(response.status).toBe(200)
      return response.text()
    }
    const nativePrompts = () => requests.filter(request => request.method === 'session/prompt').map(request => request.payload.args?.request)
    const getConfig = async () => (await fetch(`${hub!.url}/api/mais-bot/model-config`, { headers: { authorization: `Bearer ${token}` } })).json()
    const select = (model: string, reasoningEffort?: string) => fetch(`${hub!.url}/api/mais-bot/model-config`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'select', model, ...(reasoningEffort ? { reasoningEffort } : {}) }),
    })
    expect(await turn('first native turn', 'turn-first')).toContain('native-1/fixture-model')
    expect(requests.some(request => request.method === 'session/selectModel')).toBe(false)
    expect(await getConfig()).toMatchObject({ currentModel: 'fixture-model', reasoningEffort: 'medium' })
    catalogModel = 'new-from-native-settings'
    expect(await getConfig()).toMatchObject({ serverDefaultModel: catalogModel, models: [{ id: catalogModel, available: true }], canSelect: true })
    nativeRunning = true
    expect((await select(catalogModel)).status).toBe(409)
    expect(requests.some(request => request.method === 'session/selectModel')).toBe(false)
    nativeRunning = false
    confirmSwitch = false
    expect((await select(catalogModel)).status).toBe(409)
    expect(await getConfig()).toMatchObject({ selectedModel: null, currentModel: null })
    expect(await turn('must not prompt with an unconfirmed model', 'turn-unconfirmed-model')).toContain('未发送消息')
    expect(promptCount).toBe(1)
    confirmSwitch = true
    expect(await (await select(catalogModel, 'xhigh')).json()).toMatchObject({ currentModel: catalogModel, selectedModel: catalogModel, reasoningEffort: 'xhigh' })
    expect(requests.filter(request => request.method === 'session/selectModel').at(-1)?.payload.args?.request).toMatchObject({
      sessionId, provider: 'fixture', model: catalogModel, reasoningEffort: 'xhigh',
    })
    expect(await turn('second native turn', 'turn-second')).toContain('native-2/new-from-native-settings')
    expect(sessionId).toBe('native-main-1')
    expect(requests.filter(request => request.method === 'session/prompt')).toHaveLength(2)
    expect(requests.filter(request => request.method === 'session/create')).toHaveLength(1)
    expect(requests.find(request => request.method === 'session/modelCatalog')?.payload.args).toEqual({})
    expect(nativePrompts()).toMatchObject([
      { sessionId: 'native-main-1', requestId: 'turn-first', mode: 'queue' },
      { sessionId: 'native-main-1', requestId: 'turn-second', mode: 'queue' },
    ])
    await hub.close()
    hub = await startHubServer(config)
    const relogin = await fetch(`${hub.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'test-password' }) })
    token = (await relogin.json() as { token: string }).token
    catalogModel = 'configured-while-detached'
    expect(await getConfig()).toMatchObject({ sessionExists: true, sessionConnected: false, currentModel: null, canSelect: true })
    const switchCount = requests.filter(request => request.method === 'session/selectModel').length
    expect(await (await select(catalogModel, 'low')).json()).toMatchObject({ selectedModel: catalogModel, currentModel: null, reasoningEffort: 'low' })
    expect(requests.filter(request => request.method === 'session/selectModel')).toHaveLength(switchCount)
    const replay = await postTurn('second native turn', 'turn-second')
    expect(replay.status).toBe(409)
    await replay.json()
    expect(nativePrompts()).toHaveLength(2)
    expect(await turn('continue after restart', 'turn-after-restart')).toContain('native-3/configured-while-detached')
    expect(requests.filter(request => request.method === 'session/create')).toHaveLength(1)
    expect(requests.filter(request => request.method === 'session/selectModel').at(-1)?.payload.args?.request).toMatchObject({
      sessionId, provider: 'fixture', model: catalogModel, reasoningEffort: 'low',
    })
    expect(nativePrompts().at(-1)).toMatchObject({ sessionId: 'native-main-1', requestId: 'turn-after-restart' })
    expect(await getConfig()).toMatchObject({ currentModel: catalogModel, sessionConnected: true, reasoningEffort: 'low' })
    await hub.close()
    hub = await startHubServer(config)
    const finalLogin = await fetch(`${hub.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'test-password' }) })
    token = (await finalLogin.json() as { token: string }).token
    originalExists = false
    expect(await turn('must not replace missing session', 'turn-session-missing')).toContain('未创建替代会话')
    expect(requests.filter(request => request.method === 'session/create')).toHaveLength(1)
    expect(promptCount).toBe(3)
  } finally {
    await hub?.close()
    await new Promise<void>(resolve => http.close(() => resolve()))
    await rm(work, { recursive: true, force: true })
  }
}, 20_000)
