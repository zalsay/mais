export const DSH_PROTOCOL_VERSION = 1 as const
export const DSH_META_KEY = 'dsh' as const
export const PROMPT_OUTBOX_META_KEY = 'maisPromptOutbox' as const
export const PROMPT_OUTBOX_METHODS = {
  pending: 'node/pendingPrompts',
  ack: 'node/ackPrompt',
} as const

export const DSH_EXT_METHODS = {
  rpc: '_dsh/rpc',
  typert: '_dsh/typert',
  respond: '_dsh/respond',
  exportRead: '_dsh/export.read',
  eventsSubscribe: '_dsh/events.subscribe',
} as const

export const DSH_EXT_NOTIFICATIONS = {
  muxFrame: '_dsh/mux.frame',
  hostFrame: '_dsh/host.frame',
} as const

export const DEFAULT_MAX_WS_MESSAGE_BYTES = 32 * 1024 * 1024 // 32 MiB

export const NODE_HEADERS = {
  nodeId: 'x-dsh-node-id',
  nodeName: 'x-dsh-node-name',
  pluginVersion: 'x-dsh-plugin-version',
  apiKey: 'x-dsh-api-key',
  trustId: 'x-dsh-trust-id',
} as const

export const HUB_NODE_ENDPOINTS = {
  register: '/v1/nodes/register',
  connect: '/v1/nodes/connect',
} as const
