import type { Context } from '@deepseek-ai/cordis'
import type { ApiProxy } from '@deepseek-ai/dsh-host-apiproxy/api'
import { createV2ApiProxyShim } from './v2-adapter.js'

export interface AcpApiProxySelection {
  readonly kind: 'sessionController' | 'apiProxy'
  readonly apiProxy: ApiProxy
}

/** Select the controller adapter whenever it is present; retain apiProxy for older DSH hosts. */
export function resolveAcpApiProxy(ctx: Context, includeLegacyProperty = false): AcpApiProxySelection | undefined {
  if (ctx.get('sessionController')) {
    return { kind: 'sessionController', apiProxy: createV2ApiProxyShim(ctx) }
  }

  const legacyApiProxy = ctx.get('apiProxy')
    ?? (includeLegacyProperty ? (ctx as { apiProxy?: ApiProxy }).apiProxy : undefined)
  if (legacyApiProxy) return { kind: 'apiProxy', apiProxy: legacyApiProxy as ApiProxy }
  return undefined
}
