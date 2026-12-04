#!/usr/bin/env node
import { museNodeConfigFromEnv, startMuseNode } from './index.js'

const logger = {
  info: (message: string) => console.log(`[muse-agent-acp] ${message}`),
  warn: (message: string) => console.warn(`[muse-agent-acp] ${message}`),
  error: (message: string) => console.error(`[muse-agent-acp] ${message}`),
}

const node = await startMuseNode(museNodeConfigFromEnv(), logger)

const shutdown = (signal: string): void => {
  logger.info(`received ${signal}, shutting down`)
  void node.close().then(() => process.exit(0))
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
