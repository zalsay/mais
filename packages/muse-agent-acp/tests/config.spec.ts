import { describe, expect, it } from 'vitest'
import { sha256Hex } from '@dsh-hub/protocol'
import { museNodeConfigFromEnv, resolveMuseNodeConfig } from '@dsh-hub/muse-agent-acp'

describe('resolveMuseNodeConfig', () => {
  it('applies defaults for the local Muse node', () => {
    const config = resolveMuseNodeConfig({})
    expect(config.nodeId).toBe('muse-main')
    expect(config.displayName).toBe('竹子 · Muse')
    expect(config.listenHost).toBe('127.0.0.1')
    expect(config.listenPort).toBe(9481)
    expect(config.listenPath).toBe('/acp')
    expect(config.wakeHost).toBe('127.0.0.1')
    expect(config.wakePort).toBe(9482)
    expect(config.wakeVisibilityMs).toBe(10 * 60 * 1000)
    expect(config.promptTimeoutMs).toBe(30 * 60 * 1000)
  })

  it('hashes plaintext forward tokens into digests', () => {
    const config = resolveMuseNodeConfig({ tokens: [{ id: 'hub', token: 'abc' }] })
    expect(config.tokenDigests).toEqual([{ id: 'hub', sha256: sha256Hex('abc') }])
  })
})

describe('museNodeConfigFromEnv', () => {
  it('parses env vars including JSON token arrays', () => {
    const raw = museNodeConfigFromEnv({
      MUSE_NODE_ID: 'muse-1',
      MUSE_ACP_PORT: '1234',
      MUSE_ACP_TOKENS: '[{"id":"hub","token":"t"}]',
      MUSE_HUB_URL: 'https://hub.example.com',
      MUSE_HUB_API_KEY: 'key-1',
      MUSE_WAKE_PORT: '9999',
    } as NodeJS.ProcessEnv)
    expect(raw.nodeId).toBe('muse-1')
    expect(raw.listenPort).toBe(1234)
    expect(raw.tokens).toEqual([{ id: 'hub', token: 't' }])
    expect(raw.hubUrl).toBe('https://hub.example.com')
    expect(raw.apiKey).toBe('key-1')
    expect(raw.wakePort).toBe(9999)
  })
})
