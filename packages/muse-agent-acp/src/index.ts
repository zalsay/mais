import { createMuseAcpAgent, type MuseAgentLogger } from './agent.js'
import {
  resolveMuseNodeConfig,
  type MuseNodeConfig,
  type ResolvedMuseNodeConfig,
} from './config.js'
import { startForwardAcpServer, startReverseTunnelConnector, type TransportLogger } from './transport.js'
import { startWakeControlServer, WakeQueue } from './wake-queue.js'

export * from './agent.js'
export * from './config.js'
export * from './transport.js'
export * from './wake-queue.js'
export { museNodeVersion } from './version.js'

export interface RunningMuseNode {
  readonly config: ResolvedMuseNodeConfig
  readonly forwardPort?: number
  readonly wakePort?: number
  readonly close: () => Promise<void>
}

/**
 * Start the Muse ACP node: a forward Hub->Node listener (when listenPort > 0),
 * a reverse registration tunnel (when hubUrl + apiKey are configured), and the
 * localhost wake control endpoint the Muse runtime polls for prompts
 * (when wakePort > 0).
 */
export async function startMuseNode(
  raw: MuseNodeConfig,
  logger: TransportLogger & MuseAgentLogger,
): Promise<RunningMuseNode> {
  const config = resolveMuseNodeConfig(raw)
  const queue = new WakeQueue(config.wakeVisibilityMs, config.wakeStateFile)
  const makeAgent = createMuseAcpAgent({
    queue,
    nodeId: config.nodeId,
    displayName: config.displayName,
    logger,
    promptTimeoutMs: config.promptTimeoutMs,
  })

  let wake: { readonly port: number; readonly close: () => Promise<void> } | undefined
  if (config.wakePort > 0) {
    wake = await startWakeControlServer(queue, config.wakeHost, config.wakePort)
    logger.info(`muse-agent-acp wake control listening on http://${config.wakeHost}:${wake.port}`)
  } else {
    logger.warn('muse-agent-acp wake control disabled (wakePort=0); prompts will wait for a resolution that cannot arrive')
  }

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
    `muse-agent-acp node "${config.displayName}" (${config.nodeId}) up; prompts execute via the local wake queue`,
  )

  return {
    config,
    forwardPort: forward?.port,
    wakePort: wake?.port,
    close: async () => {
      await stopReverse()
      await forward?.close()
      await wake?.close()
    },
  }
}
