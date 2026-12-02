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
})
