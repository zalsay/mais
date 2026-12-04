#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'
import { museNodeConfigFromEnv, startMuseNode } from './index.js'

const logger = {
  info: (message: string) => console.log(`[muse-agent-acp] ${message}`),
  warn: (message: string) => console.warn(`[muse-agent-acp] ${message}`),
  error: (message: string) => console.error(`[muse-agent-acp] ${message}`),
}

const raw = museNodeConfigFromEnv()
// Default A2A credential source: the local A2A server's own config file.
// The token is read at boot and never printed.
if (!raw.a2aToken && !raw.a2aConfigPath) {
  raw.a2aConfigPath = join(homedir(), 'workspace', 'a2a', 'config.json')
}

const node = await startMuseNode(raw, logger)

const shutdown = (signal: string): void => {
  logger.info(`received ${signal}, shutting down`)
  void node.close().then(() => process.exit(0))
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
