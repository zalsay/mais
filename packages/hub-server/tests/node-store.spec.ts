import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NodeRegistry, NodeStore, resolveHubConfig } from '@dsh-hub/hub-server'

describe('@dsh-hub/hub-server NodeStore & persistence', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('persists forward nodes atomically with 0o600 permissions and loads across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-store-'))
    tempDirs.push(dir)
    const nodesFile = join(dir, 'nested', 'nodes.json')

    const store = new NodeStore(nodesFile)
    expect(store.load()).toEqual({ version: 1, nodes: [], removedStaticIds: [] })

    // Boot Hub Registry #1 with one static node
    const cfg = resolveHubConfig({
      nodesFile,
      staticNodes: [
        { serverId: 'static-1', displayName: 'Static 1', url: 'ws://127.0.0.1:19991/acp', token: 't1' },
      ],
    })
    const reg1 = new NodeRegistry(cfg)
    reg1.start()

    // Dynamically add a node & remove the static node
    reg1.registerForwardNode({
      serverId: 'dyn-2',
      displayName: 'Dynamic 2',
      url: 'ws://127.0.0.1:19992/acp',
      token: 't2',
      tags: ['gpu'],
    })
    expect(reg1.removeNode('static-1')).toBe(true)
    await reg1.closeAll()

    // Verify 0o600 permissions on nodes.json
    const mode = statSync(nodesFile).mode & 0o777
    expect(mode).toBe(0o600)

    // Boot Hub Registry #2 with same config + nodesFile -> static-1 stays deleted, dyn-2 is restored
    const reg2 = new NodeRegistry(cfg)
    reg2.start()
    const list2 = reg2.listNodes()
    expect(list2.map(n => n.serverId)).toEqual(['dyn-2'])
    expect(list2[0]?.displayName).toBe('Dynamic 2')
    expect(list2[0]?.tags).toEqual(['gpu'])
    await reg2.closeAll()
  })

  it('throws clear error on corrupted nodes.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-corrupt-'))
    tempDirs.push(dir)
    const nodesFile = join(dir, 'nodes.json')
    writeFileSync(nodesFile, '{"notNodes":true}', 'utf8')

    const store = new NodeStore(nodesFile)
    expect(() => store.load()).toThrow(/Invalid nodes persistence file/)
  })

  it('persists server botShape and botColor across restarts and clears when set to null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-appearance-'))
    tempDirs.push(dir)
    const nodesFile = join(dir, 'nodes.json')
    const cfg = resolveHubConfig({
      nodesFile,
      staticNodes: [
        { serverId: 'srv-1', displayName: 'Server 1', url: 'ws://127.0.0.1:19993/acp', token: 't1' },
      ],
    })

    const reg1 = new NodeRegistry(cfg)
    reg1.start()
    const updated = reg1.updateNode('srv-1', { botShape: 'whale', botColor: 'sky' })
    expect(updated?.botShape).toBe('whale')
    expect(updated?.botColor).toBe('sky')
    await reg1.closeAll()

    const reg2 = new NodeRegistry(cfg)
    reg2.start()
    expect(reg2.getNodeInfo('srv-1')).toMatchObject({ botShape: 'whale', botColor: 'sky' })
    const reset = reg2.updateNode('srv-1', { botShape: null, botColor: null })
    expect(reset?.botShape).toBeUndefined()
    expect(reset?.botColor).toBeUndefined()
    await reg2.closeAll()

    const reg3 = new NodeRegistry(cfg)
    reg3.start()
    expect(reg3.getNodeInfo('srv-1')?.botShape).toBeUndefined()
    expect(reg3.getNodeInfo('srv-1')?.botColor).toBeUndefined()
    await reg3.closeAll()
  })

  it('restores agent metadata and enables offline prompts for Muse nodes and advertised outbox support', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-agent-state-'))
    tempDirs.push(dir)
    const nodesFile = join(dir, 'nodes.json')
    writeFileSync(nodesFile, JSON.stringify({
      version: 1,
      nodes: [],
      removedStaticIds: [],
      nodeAgents: {
        'muse-new': {
          agentInfo: { name: 'muse-agent-acp', version: '1.0.0' },
          promptOutbox: true,
        },
        'muse-old': {
          agentInfo: { name: 'muse-agent-acp', version: '0.9.0' },
          promptOutbox: false,
        },
        'dsh-old': {
          agentInfo: { name: 'dsh-plugin-acp', version: '0.0.3' },
          promptOutbox: false,
        },
      },
    }), 'utf8')
    const cfg = resolveHubConfig({
      nodesFile,
      reconnectMinMs: 10_000,
      reconnectMaxMs: 10_000,
      staticNodes: [
        { serverId: 'muse-new', url: 'ws://127.0.0.1:1/acp', token: '' },
        { serverId: 'muse-old', url: 'ws://127.0.0.1:2/acp', token: '' },
        { serverId: 'dsh-old', url: 'ws://127.0.0.1:3/acp', token: '' },
      ],
    })
    const registry = new NodeRegistry(cfg)
    registry.start()
    expect(registry.getNodeInfo('muse-new')).toMatchObject({
      agentInfo: { name: 'muse-agent-acp', version: '1.0.0' },
      acceptsOfflinePrompts: true,
    })
    expect(registry.supportsOfflinePrompts('muse-new')).toBe(true)
    expect(registry.getNodeInfo('muse-old')).toMatchObject({
      agentInfo: { name: 'muse-agent-acp', version: '0.9.0' },
      acceptsOfflinePrompts: true,
    })
    expect(registry.supportsOfflinePrompts('muse-old')).toBe(true)
    expect(registry.getNodeInfo('dsh-old')?.acceptsOfflinePrompts).toBeUndefined()
    expect(registry.supportsOfflinePrompts('dsh-old')).toBe(false)
    await registry.closeAll()
  })
})
