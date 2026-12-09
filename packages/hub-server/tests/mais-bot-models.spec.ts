import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'

it.each(['switchable', 'fixed'])('keeps model settings owner-scoped and never replaces the %s ACP session', async mode => {
  const cwd = await mkdtemp(join(tmpdir(), 'mais-models-'))
  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  try {
    const usersFile = join(cwd, 'users.yaml')
    const users = new UserStore(usersFile)
    for (const username of ['alice', 'bob']) users.createUser({ username, password: 'test-password', role: 'user' })
    const config = resolveHubConfig({ port: 0, usersFile, coordinator: {
      command: process.execPath, cwd, stateFile: join(cwd, 'state.sqlite'),
      args: [fileURLToPath(new URL('./fixtures/mais-model-main.mjs', import.meta.url)), mode],
      models: [{ id: 'flash', provider: 'example', name: 'Flash' }, { id: 'pro', provider: 'example', name: 'Pro' }],
      workers: [{ serverId: 'test-worker', cwd }],
    } })
    hub = await startHubServer(config)
    const request = (path: string, token?: string, body?: object, method = body ? 'POST' : 'GET') => fetch(`${hub!.url}${path}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    })
    const login = async (username: string) => (await (await request('/api/auth/login', undefined, { username, password: 'test-password' })).json()).token as string
    const path = '/api/mais-bot/model-config'
    expect((await request('/api/mais-bot/models')).status).toBe(401)
    expect((await request(path)).status).toBe(401)
    let alice = await login('alice')
    const bob = await login('bob')
    const put = (body: object) => request(path, alice, body, 'PUT')
    const get = async (token = alice) => (await request(path, token)).json()
    expect(await (await request('/api/mais-bot/models', alice)).json()).toMatchObject({ models: [{ id: 'flash' }, { id: 'pro' }] })
    expect((await put({ action: 'select', model: 'injected' })).status).toBe(400)
    expect((await put({ action: 'select', model: 'pro', reasoningEffort: 'ultra' })).status).toBe(400)
    expect(await get()).toMatchObject({ reasoningEffort: 'high' })
    expect((await put({ action: 'preferences', models: [], defaultModel: null, apiKey: 'ignored-no' })).status).toBe(400)
    if (mode === 'switchable') {
      expect((await put({ action: 'preferences', models: [{ id: 'pro', name: 'My Pro', selectable: true }], defaultModel: 'pro' })).status).toBe(200)
      expect(await get(bob)).toMatchObject({ defaultModel: null, selectedModel: null, currentModel: null, reasoningEffort: 'high' })
      expect(await get()).toMatchObject({ defaultModel: 'pro', currentModel: null, models: [{ id: 'flash' }, { id: 'pro', displayName: 'My Pro' }] })
      expect((await put({ action: 'select', model: 'flash', reasoningEffort: 'medium' })).status).toBe(200)
      expect(await get()).toMatchObject({ selectedModel: 'flash', currentModel: null, sessionExists: false, reasoningEffort: 'medium' })
      expect((await put({ action: 'select', model: null })).status).toBe(200)
    }
    const turn = '/api/coordinator/turn'
    const first = await request(turn, alice, { text: 'first' })
    expect(await first.text()).toContain(mode === 'switchable' ? 'main-1/1/pro' : 'main-1/1/flash')
    if (mode === 'switchable') {
      const running = await request(turn, alice, { text: 'hold' })
      const reader = running.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('main-1')
      expect((await put({ action: 'select', model: 'flash' })).status).toBe(409)
      while (!(await reader.read()).done) { /* drain */ }
      expect((await put({ action: 'select', model: 'flash' })).status).toBe(200)
      expect(await get()).toMatchObject({ currentModel: 'flash', selectedModel: 'flash', canSelect: true })
      expect((await put({ action: 'select', model: 'unknown' })).status).toBe(400)
      expect(await (await request(turn, alice, { text: 'decline next switch' })).text()).toContain('main-1/3/flash')
      const refused = await put({ action: 'select', model: 'pro' })
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ error: 'model_switch_unconfirmed' })
      expect(await get()).toMatchObject({ selectedModel: 'flash', currentModel: 'flash' })
    } else {
      expect(await get()).toMatchObject({ currentModel: null, canSelect: false })
      expect((await put({ action: 'select', model: 'pro' })).status).toBe(409)
    }
    const second = await request(turn, alice, { text: 'continue' })
    expect(await second.text()).toContain(mode === 'switchable' ? 'main-1/4/flash' : 'main-1/2/flash')
    await hub.close()
    hub = await startHubServer(config)
    alice = await login('alice')
    if (mode === 'switchable') {
      expect(await get()).toMatchObject({ defaultModel: 'pro', selectedModel: 'flash', currentModel: null, sessionExists: true, sessionConnected: false, canSelect: true })
      expect((await put({ action: 'select', model: 'pro' })).status).toBe(200)
      expect(await get()).toMatchObject({ selectedModel: 'pro', currentModel: null, sessionExists: true, sessionConnected: false, canSelect: true })
      expect(await (await request(turn, alice, { text: 'after restart' })).text()).toContain('main-1/5/pro')
      expect(await get()).toMatchObject({ currentModel: 'pro', selectedModel: 'pro', sessionConnected: true })
    } else {
      expect(await (await request(turn, alice, { text: 'after restart' })).text()).toContain('main-1/3/flash')
      expect(await get()).toMatchObject({ currentModel: null, sessionConnected: true, canSelect: false })
    }
  } finally { await hub?.close(); await rm(cwd, { recursive: true, force: true }) }
}, 20_000)
