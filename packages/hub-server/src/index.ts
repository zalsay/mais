import { loadHubConfigFromEnv, type HubServerConfig } from './config.js'
import { buildHubApp } from './app.js'
import { NodeRegistry } from './node-registry.js'

export * from './config.js'
export * from './api-key-store.js'
export * from './external-api-key-store.js'
export * from './node-store.js'
export * from './user-store.js'
export * from './node-connection.js'
export * from './node-registry.js'
export * from './node-prompt-outbox.js'
export * from './app.js'

export async function startHubServer(config: HubServerConfig = loadHubConfigFromEnv()): Promise<{
  readonly url: string
  readonly port: number
  readonly registry: NodeRegistry
  readonly apiKeyStore: import('./api-key-store.js').ApiKeyStore
  readonly close: () => Promise<void>
}> {
  const registry = new NodeRegistry(config)
  const { app, apiKeyStore } = await buildHubApp(config, registry)
  registry.start()

  await app.listen({ host: config.host, port: config.port })
  const address = app.server.address()
  const actualPort = typeof address === 'object' && address ? address.port : config.port
  const url = `http://${config.host}:${actualPort}`

  return {
    url,
    port: actualPort,
    registry,
    apiKeyStore,
    close: () => app.close(),
  }
}
