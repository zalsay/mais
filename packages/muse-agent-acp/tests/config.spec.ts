import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '@dsh-hub/protocol'
import {
  loadA2aTokenFromConfigFile,
  museNodeConfigFromEnv,
  resolveMuseNodeConfig,
} from '@dsh-hub/muse-agent-acp'

describe('resolveMuseNodeConfig', () => {
  it('applies defaults for the local Muse node', () => {
    const config = resolveMuseNodeConfig({})
    expect(config.nodeId).toBe('muse-main')
    expect(config.displayName).toBe('竹子 · Muse')
    expect(config.listenHost).toBe('127.0.0.1')
    expect(config.listenPort).toBe(9481)
    expect(config.listenPath).toBe('/acp')
    expect(config.a2aUrl).toBe('http://127.0.0.1:9877/')
    expect(config.a2aToken).toBeUndefined()
  })

  it('hashes plaintext forward tokens into digests', () => {
    const config = resolveMuseNodeConfig({ tokens: [{ id: 'hub', token: 'abc' }] })
    expect(config.tokenDigests).toEqual([{ id: 'hub', sha256: sha256Hex('abc') }])
  })

  it('reads the A2A token from a config file when no explicit token is set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muse-acp-'))
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({ token: 'file-token' }))
    expect(loadA2aTokenFromConfigFile(path)).toBe('file-token')
    expect(resolveMuseNodeConfig({ a2aConfigPath: path }).a2aToken).toBe('file-token')
    expect(resolveMuseNodeConfig({ a2aConfigPath: path, a2aToken: 'explicit' }).a2aToken).toBe('explicit')
    expect(loadA2aTokenFromConfigFile(join(dir, 'missing.json'))).toBeUndefined()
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
    } as NodeJS.ProcessEnv)
    expect(raw.nodeId).toBe('muse-1')
    expect(raw.listenPort).toBe(1234)
    expect(raw.tokens).toEqual([{ id: 'hub', token: 't' }])
    expect(raw.hubUrl).toBe('https://hub.example.com')
    expect(raw.apiKey).toBe('key-1')
  })
})
