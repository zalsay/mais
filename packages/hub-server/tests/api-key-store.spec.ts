import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiKeyStore, resolveHubConfig, startHubServer } from '@dsh-hub/hub-server'
import { NODE_HEADERS, type NodeRegisterResponse } from '@dsh-hub/protocol'

describe('@dsh-hub/hub-server ApiKeyStore & trusted connections', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('persists hashed API keys with 0o600 permissions and tracks lastUsedAt & deletion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-apikeys-'))
    tempDirs.push(dir)
    const apiKeysFile = join(dir, 'nested', 'api-keys.yaml')

    const store = new ApiKeyStore(apiKeysFile)
    expect(store.hasKeys()).toBe(false)

    const { apiKey, info } = store.createKey({ name: 'cluster-a', createdBy: 'admin' })
    expect(apiKey.startsWith('dshk_')).toBe(true)
    expect(info.name).toBe('cluster-a')
    expect(info.nodeId).toMatch(/^node_/)
    expect(info.prefix.startsWith('dshk_')).toBe(true)

    const mode = statSync(apiKeysFile).mode & 0o777
    expect(mode).toBe(0o600)

    expect(store.verifyKey('wrong-key')).toBeUndefined()
    const verified = store.verifyKey(apiKey)
    expect(verified?.id).toBe(info.id)

    // Reload from YAML on disk
    const reloaded = new ApiKeyStore(apiKeysFile)
    expect(reloaded.listKeys()).toHaveLength(1)
    expect(reloaded.listKeys()[0]?.lastUsedAt).toBeTruthy()
    expect(reloaded.verifyKey(apiKey)?.id).toBe(info.id)

    expect(reloaded.deleteKey(info.id)).toBe(true)
    expect(reloaded.verifyKey(apiKey)).toBeUndefined()
  })

  it('requires valid API key to register, persists trusted connection across restarts, and supports revoking trust', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-trust-'))
    tempDirs.push(dir)
    const apiKeysFile = join(dir, 'api-keys.yaml')
    const nodesFile = join(dir, 'nodes.json')
    const webToken = 'admin-web-token'

    const cfg = resolveHubConfig({
      host: '127.0.0.1',
      port: 0,
      webTokens: [{ id: 'web', token: webToken }],
      apiKeysFile,
      nodesFile,
    })

    const hub1 = await startHubServer(cfg)
    cleanups.push(() => hub1.close())

    // Unauthenticated or invalid registration is strictly rejected with 401
    const noKeyRes = await fetch(`${hub1.url}/v1/nodes/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'nat-01' }),
    })
    expect(noKeyRes.status).toBe(401)

    const badKeyRes = await fetch(`${hub1.url}/v1/nodes/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [NODE_HEADERS.apiKey]: 'dshk_invalid_key',
      },
      body: JSON.stringify({ nodeId: 'nat-01' }),
    })
    expect(badKeyRes.status).toBe(401)

    // Admin issues an API key via HTTP API -> Hub issues nodeId automatically
    const createKeyRes = await fetch(`${hub1.url}/api/api-keys`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${webToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'gpu-nat-key', displayName: 'NAT Server 01' }),
    })
    expect(createKeyRes.status).toBe(200)
    const { apiKey, info } = (await createKeyRes.json()) as {
      apiKey: string
      info: { id: string; nodeId: string; displayName: string }
    }
    expect(info.nodeId).toMatch(/^node_/)

    // Node registers with API key (even if body tries to spoof nodeId, server ignores it and uses server-issued nodeId)
    const regRes = await fetch(`${hub1.url}/v1/nodes/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [NODE_HEADERS.apiKey]: apiKey,
      },
      body: JSON.stringify({ nodeId: 'spoofed-client-id', pluginVersion: '0.1.0' }),
    })
    expect(regRes.status).toBe(200)
    const reg = (await regRes.json()) as NodeRegisterResponse
    expect(reg.serverId).toBe(info.nodeId)
    expect(reg.displayName).toBe('NAT Server 01')
    expect(reg.apiKeyId).toBe(info.id)
    expect(reg.trustId).toMatch(/^trust_/)
    expect(reg.connectionToken).toMatch(/^dsht_/)

    // Verify trusted connection is exposed on GET /api/nodes
    const nodesRes1 = await fetch(`${hub1.url}/api/nodes`, {
      headers: { authorization: `Bearer ${webToken}` },
    })
    const nodesBody1 = (await nodesRes1.json()) as {
      nodes: Array<{ serverId: string; trust?: { trusted: boolean; trustId: string; apiKeyId: string } }>
    }
    const n1 = nodesBody1.nodes.find(n => n.serverId === info.nodeId)
    expect(n1?.trust?.trusted).toBe(true)
    expect(n1?.trust?.trustId).toBe(reg.trustId)

    await hub1.close()
    cleanups.pop()

    // Restart Hub -> trusted node persists in nodes.json and connectionToken still authenticates
    const hub2 = await startHubServer(cfg)
    cleanups.push(() => hub2.close())
    expect(
      hub2.registry.authenticateTrustedSocket({
        connectionToken: reg.connectionToken,
        trustId: reg.trustId,
      })?.serverId,
    ).toBe(info.nodeId)

    // Rename node via PATCH /api/nodes/:serverId -> updates node, apiKey displayName, and persists
    const renameRes = await fetch(`${hub2.url}/api/nodes/${info.nodeId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${webToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Renamed NAT Server' }),
    })
    expect(renameRes.status).toBe(200)
    const renamedBody = (await renameRes.json()) as { node: { serverId: string; displayName: string } }
    expect(renamedBody.node.displayName).toBe('Renamed NAT Server')
    expect(hub2.apiKeyStore.listKeys()[0]?.displayName).toBe('Renamed NAT Server')

    // Revoke trust via HTTP API -> connectionToken immediately becomes invalid
    const revokeRes = await fetch(`${hub2.url}/api/nodes/${info.nodeId}/revoke-trust`, {
      method: 'POST',
      headers: { authorization: `Bearer ${webToken}` },
    })
    expect(revokeRes.status).toBe(200)
    expect(
      hub2.registry.authenticateTrustedSocket({
        connectionToken: reg.connectionToken,
        trustId: reg.trustId,
      }),
    ).toBeUndefined()

    // Remove node connection via DELETE /api/nodes/:serverId
    const removeRes = await fetch(`${hub2.url}/api/nodes/${info.nodeId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${webToken}` },
    })
    expect(removeRes.status).toBe(200)
    expect(hub2.registry.getNodeInfo(info.nodeId)).toBeUndefined()
  })
})
