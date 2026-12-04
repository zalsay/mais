import { Readable, Writable } from 'node:stream'
import { setTimeout } from 'node:timers/promises'
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
const switchable = process.argv[2] === 'switchable'
const tool = new URL('/ready', process.env.MAIS_COORDINATOR_MCP_URL)
await fetch(tool, { method: 'POST', headers: { Authorization: process.env.MAIS_COORDINATOR_MCP_AUTH } })
let sessions = 0
let count = 0
let declineSwitch = false
let model = 'flash'
const configOptions = () => [{ id: 'fixture-model', category: 'model', name: 'Model', type: 'select', currentValue: model,
  options: [{ value: 'flash', name: 'Flash' }, { value: 'pro', name: 'Pro' }, { value: 'unlisted', name: 'Unlisted' }] }]
new AgentSideConnection(conn => ({
  initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }),
  authenticate: async () => {},
  newSession: async () => ({ sessionId: `main-${++sessions}`, ...(switchable && { configOptions: configOptions() }) }),
  loadSession: async ({ sessionId }) => {
    if (sessionId !== 'main-1' || sessions) throw new Error('unexpected restore')
    sessions = 1
    count = switchable ? 4 : 2
    return switchable ? { configOptions: configOptions() } : {}
  },
  setSessionConfigOption: async ({ configId, sessionId, value }) => {
    if (!switchable || configId !== 'fixture-model' || sessionId !== 'main-1' || sessions !== 1) throw new Error('unexpected switch')
    if (declineSwitch) declineSwitch = false
    else model = value
    return { configOptions: configOptions() }
  },
  cancel: async () => {},
  prompt: async ({ sessionId, prompt }) => {
    if (prompt[0].text === 'decline next switch') declineSwitch = true
    await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${sessionId}/${++count}/${model}` } } })
    if (prompt[0].text === 'hold') await setTimeout(600)
    return { stopReason: 'end_turn' }
  },
}), ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
