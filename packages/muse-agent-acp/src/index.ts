import { A2aClient } from './a2a-client.js'
import { createMuseAcpAgent, type MuseAgentLogger } from './agent.js'
import {
  museNodeConfigFromEnv,
  resolveMuseNodeConfig,
  type MuseNodeConfig,
  type ResolvedMuseNodeConfig,
} from './config.js'
import { startForwardAcpServer, startReverseTunnelConnector, type TransportLogger } from './transport.js'

export * from './a2a-client.js'
export * from './agent.js'
export * from './config.js'
export * from './transport.js'
export { museNodeVersion } from './version.js'

export interface RunningMuseNode {
  readonly config: ResolvedMuseNodeConfig
  readonly forwardPort?: number
  readonly close: () => Promise<void>
}

/**
 * Start the Muse ACP node: a forward Hub->Node listener (when listenPort > 0)
 * and/or a reverse registration tunnel (when hubUrl + apiKey are configured).
 */
export async function startMuseNode(
  raw: MuseNodeConfig,
  logger: TransportLogger & MuseAgentLogger,
): Promise<RunningMuseNode> {
  const config = resolveMuseNodeConfig(raw)
  const a2a = new A2aClient({ baseUrl: config.a2aUrl, token: config.a2aToken })
  const makeAgent = createMuseAcpAgent({
    a2a,
    nodeId: config.nodeId,
    displayName: config.displayName,
    logger,
    pollIntervalMs: config.pollIntervalMs,
    promptTimeoutMs: config.promptTimeoutMs,
  })

  let forward: { readonly port: number; readonly close: () => Promise<void> } | undefined
  if (config.listenPort > 0) {
    forward = await startForwardAcpServer(config, makeAgent, logger)
  }
  const stopReverse = config.hubUrl
    ? startReverseTunnelConnector(config, makeAgent, logger)
    : async () => {}

  if (!forward && !config.hubUrl) {
    logger.warn('muse-agent-acp started with neither a forward listener nor a hubUrl; nothing can connect')
  }
  logger.info(
    `muse-agent-acp node "${config.displayName}" (${config.nodeId}) up; A2A at ${config.a2aUrl}` +
    (config.a2aToken ? ' (token configured)' : ' (NO A2A token — requests will be rejected)'),
  )

  return {
    config,
    forwardPort: forward?.port,
    close: async () => {
      await stopReverse()
      await forward?.close()
    },
  }
}
