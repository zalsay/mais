import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import type { ApiProxy } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { createDshAcpBridge } from './bridge.js'
import { Config, resolveNodeConfig, type AcpNodePluginConfig } from './config.js'
import {
  createAuthenticatedUpgradeHandler,
  startReverseTunnelConnector,
  startStandaloneAcpServer,
} from './transport.js'
import { createV2ApiProxyShim } from './v2-adapter.js'

export { Config, resolveNodeConfig, type AcpNodePluginConfig } from './config.js'
export { createDshAcpBridge, type BridgeDependencies } from './bridge.js'
export { acpPromptToDshParts, sessionEventToAcpUpdates, turnEndToAcpStopReason } from './acp-mapper.js'
export {
  createAuthenticatedUpgradeHandler,
  startReverseTunnelConnector,
  startStandaloneAcpServer,
} from './transport.js'

export const name = 'acp-node'
export const inject = ['agents', 'sessions'] as const

function mountAcpNode(ctx: Context, rawConfig: AcpNodePluginConfig, apiProxy: ApiProxy): void {
  const config = resolveNodeConfig(rawConfig)
  const logger = ctx.logger
  const typertGateway = ctx.get('typertGateway') as TypertGateway | undefined

  const makeAgent = createDshAcpBridge({
    ctx,
    apiProxy,
    agents: ctx.agents,
    typertGateway,
    config,
    logger,
  })

  const disposers: Array<() => Promise<void> | void> = []

  // Mode 1A: Mount onto dsh-host-webserver if requested and available
  if (config.mountOnWebServer) {
    const webServer = ctx.get('webServer') as WebServer | undefined
    if (webServer) {
      if (config.tokenDigests.length === 0) {
        logger.warn('dsh-plugin-acp: mountOnWebServer=true with no tokenDigests configured; all forward ACP upgrades will be rejected (401)')
      }
      const { handleUpgrade, closeAll } = createAuthenticatedUpgradeHandler(config, makeAgent, logger)
      const unregister = webServer.registerUpgrade({
        path: config.listenPath,
        handler: handleUpgrade,
      })
      disposers.push(async () => {
        unregister()
        await closeAll()
      })
      logger.info(`dsh-plugin-acp mounted forward ACP upgrade route at ${config.listenPath} on ctx.webServer`)
    } else {
      logger.warn('dsh-plugin-acp: mountOnWebServer=true but ctx.webServer is not present in this profile')
    }
  }

  // Mode 1B: Standalone forward WS server
  if (config.listenHost !== undefined || config.listenPort !== undefined) {
    if (config.tokenDigests.length === 0) {
      logger.warn('dsh-plugin-acp: standalone listener started with no tokenDigests configured; all forward ACP upgrades will be rejected (401)')
    }
    const serverPromise = startStandaloneAcpServer(config, makeAgent, logger)
    disposers.push(async () => {
      const server = await serverPromise.catch(() => undefined)
      if (server) await server.close()
    })
  }

  // Mode 2: Reverse tunnel registration to Hub (NAT / private network servers)
  if (config.hubUrl) {
    if (!config.apiKey) {
      logger.warn('dsh-plugin-acp: hubUrl is set without apiKey; Hub registration requires a valid API Key')
    }
    const stopReverse = startReverseTunnelConnector(config, makeAgent, logger)
    disposers.push(stopReverse)
  }

  if (disposers.length === 0) {
    logger.warn('dsh-plugin-acp activated with neither forward listener nor hubUrl; plugin is idle')
  }

  ctx.effect(() => async () => {
    await Promise.allSettled(disposers.map(dispose => Promise.resolve(dispose())))
  }, 'acp-node.transport')
}

/**
 * Cordis plugin entry installed into dsh profiles via `dsh plugin add`.
 * Supports both legacy `ctx.apiProxy` (`dsh 0.1.x`) and `ctx.sessionController` (`dsh >= 0.2.2`).
 */
export function apply(ctx: Context, rawConfig: AcpNodePluginConfig): void {
  const isCordisRuntime = typeof ctx.inject === 'function'
  const legacyApiProxy = (ctx.get('apiProxy')
    ?? (!isCordisRuntime ? (ctx as { apiProxy?: ApiProxy }).apiProxy : undefined)) as ApiProxy | undefined
  if (legacyApiProxy) {
    mountAcpNode(ctx, rawConfig, legacyApiProxy)
    return
  }

  const v2Controller = ctx.get('sessionController')
  if (v2Controller) {
    mountAcpNode(ctx, rawConfig, createV2ApiProxyShim(ctx))
    return
  }

  let mounted = false
  if (isCordisRuntime) {
    ctx.inject(['apiProxy'], (childCtx) => {
      if (mounted) return
      mounted = true
      const proxy = childCtx.get('apiProxy') as ApiProxy | undefined
      if (proxy) mountAcpNode(childCtx, rawConfig, proxy)
    })
    ctx.inject(['sessionController' as never], (childCtx) => {
      if (mounted) return
      mounted = true
      mountAcpNode(childCtx, rawConfig, createV2ApiProxyShim(childCtx))
    })
  }
}
