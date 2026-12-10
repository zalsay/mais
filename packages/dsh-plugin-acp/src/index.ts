import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import type { ApiProxy } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { createDshAcpBridge } from './bridge.js'
import { resolveAcpApiProxy } from './adapter-selection.js'
import { resolveNodeConfig, type AcpNodeRuntimeConfig } from './config.js'
import {
  createAuthenticatedUpgradeHandler,
  startReverseTunnelConnector,
  startStandaloneAcpServer,
} from './transport.js'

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

function mountAcpNode(ctx: Context, rawConfig: AcpNodeRuntimeConfig, apiProxy: ApiProxy, owner = ctx): void {
  const config = resolveNodeConfig(rawConfig)
  const logger = ctx.logger
  const typertGateway = ctx.get('typertGateway') as TypertGateway | undefined

  const makeBridge = (config: ReturnType<typeof resolveNodeConfig>) => createDshAcpBridge({
    ctx,
    apiProxy,
    agents: ctx.agents,
    typertGateway,
    config,
    logger,
  })
  const makeAgent = makeBridge(config)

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

  // Mode 2: replace only the reverse tunnel on a connection update or manual reconnect.
  let reverseConfig = { ...config }
  let stopReverse: (() => Promise<void>) | undefined
  let reverseUpdates = Promise.resolve()
  let disposed = false
  const startReverse = (next: typeof config): void => {
    if (!next.hubUrl) return
    if (!next.apiKey) {
      logger.warn('dsh-plugin-acp: hubUrl is set without apiKey; Hub registration requires a valid API Key')
    } else {
      stopReverse = startReverseTunnelConnector(next, makeBridge(next), logger)
    }
  }
  startReverse(reverseConfig)
  // Older profiles may pass plain strings and never emit this Loader event.
  // Loader targets the owning entry's fiber, not the selected injection child.
  const offUpdates = owner.on?.('loader/volatile-update' as never, () => {
    reverseUpdates = reverseUpdates.then(async () => {
      if (disposed) return
      const next = resolveNodeConfig(rawConfig)
      if (next.hubUrl === reverseConfig.hubUrl && next.apiKey === reverseConfig.apiKey
        && next.reconnectToggle === reverseConfig.reconnectToggle) return
      const stop = stopReverse
      stopReverse = undefined
      await stop?.()
      if (disposed) return
      // Read again after closing the old tunnel so rapid saves coalesce.
      reverseConfig = resolveNodeConfig(rawConfig)
      startReverse(reverseConfig)
    }).catch(() => { logger.warn('dsh-plugin-acp: could not refresh the Mais reverse tunnel') })
  }, { global: true })
  if (disposers.length === 0 && !config.hubUrl) {
    logger.warn('dsh-plugin-acp activated with neither forward listener nor hubUrl; plugin is idle')
  }

  ctx.effect(() => async () => {
    disposed = true
    offUpdates?.()
    await Promise.allSettled([
      ...disposers.map(disposer => Promise.resolve(disposer())),
      reverseUpdates.then(() => stopReverse?.()),
    ])
  }, 'acp-node.transport')
}

/**
 * Cordis plugin entry installed into dsh profiles via `dsh plugin add`.
 * Supports both legacy `ctx.apiProxy` (`dsh 0.1.x`) and `ctx.sessionController` (`dsh >= 0.2.2`).
 */
export function apply(ctx: Context, rawConfig: AcpNodeRuntimeConfig): void {
  const isCordisRuntime = typeof ctx.inject === 'function'
  if (!isCordisRuntime) {
    const apiProxy = resolveAcpApiProxy(ctx, true)
    if (apiProxy) mountAcpNode(ctx, rawConfig, apiProxy.apiProxy)
    return
  }

  let candidateCtx: Context | undefined
  let mountTimer: ReturnType<typeof setTimeout> | undefined
  let mounted = false
  const mountSelection = (targetCtx: Context): void => {
    const selected = resolveAcpApiProxy(targetCtx, false)
    if (!selected || mounted) return
    mounted = true
    mountAcpNode(targetCtx, rawConfig, selected.apiProxy, ctx)
  }
  const scheduleMount = (childCtx: Context): void => {
    if (mounted) return
    candidateCtx = childCtx
    if (mountTimer) return
    // Coalesce services provided in the same startup turn so sessionController
    // wins even if the legacy apiProxy injection callback ran first.
    mountTimer = setTimeout(() => {
      mountTimer = undefined
      const targetCtx = candidateCtx
      candidateCtx = undefined
      if (targetCtx) mountSelection(targetCtx)
    }, 0)
  }

  // The injection callbacks cover both already-present and late services.
  // Coalescing their first activation lets sessionController win if both are
  // registered during startup, regardless of callback order.
  ctx.effect(() => () => {
    if (mountTimer) clearTimeout(mountTimer)
    mountTimer = undefined
    candidateCtx = undefined
  }, 'acp-node.adapter-selection')
  ctx.inject(['apiProxy'], scheduleMount)
  ctx.inject(['sessionController' as never], scheduleMount)
}
