import { expect, it, vi } from 'vitest'
import { buildHubApp, NodeRegistry, resolveHubConfig } from '../src/index.js'

it('authenticates scoped session lists and forwards only the requested server ID to the aggregator', async () => {
  const config = resolveHubConfig({ webTokens: [{ id: 'test', token: 'test-token' }] })
  const registry = new NodeRegistry(config)
  const list = vi.spyOn(registry, 'listAllSessions').mockResolvedValue({ items: [], errors: [] })
  vi.spyOn(registry, 'getNodeInfo').mockImplementation(serverId => ({
    serverId, displayName: serverId, status: 'online', transport: 'forward',
  }))
  vi.spyOn(registry, 'getConnection').mockReturnValue({} as never)
  const { app } = await buildHubApp(config, registry)
  try {
    const url = '/api/sessions?serverId=node-a'
    const headers = { authorization: 'Bearer test-token' }
    expect((await app.inject(url)).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/sessions?serverId=', headers })).statusCode).toBe(400)
    expect((await app.inject({ url: '/api/sessions?serverId=node-a&serverId=node-b', headers })).statusCode).toBe(400)
    expect(list).not.toHaveBeenCalled()
    expect((await app.inject({ url, headers })).json()).toEqual({ items: [], errors: [] })
    expect(list.mock.calls).toEqual([['node-a']])
    expect((await app.inject({ url: '/api/sessions', headers })).statusCode).toBe(200)
    expect(list.mock.lastCall?.[0]).toBeUndefined()
  } finally {
    await app.close()
  }
})
