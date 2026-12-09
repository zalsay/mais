import { Readable, Writable } from 'node:stream'
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const url = new URL(process.env.MAIS_COORDINATOR_MCP_URL)
const client = new Client({ name: 'coordinator-test-main', version: '1.0.0' })
const anonymous = await fetch(url, { method: 'POST' })
if (anonymous.status !== 404) throw new Error('Tool endpoint must reject unauthenticated requests')
await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: process.env.MAIS_COORDINATOR_MCP_AUTH } } }))
const tools = await client.listTools()
const expectedTools = ['delegate', 'delegate_many', 'handoff', 'list_workers', 'list_children', 'list_tasks', 'create_task', 'update_task', 'list_schedules', 'create_schedule', 'cancel_schedule', 'remember', 'recall', 'forget']
if (expectedTools.some(name => !tools.tools.find(tool => tool.name === name))) throw new Error('Missing Mais coordinator tool')
const ready = await fetch(new URL('/ready', url), { method: 'POST', headers: { Authorization: process.env.MAIS_COORDINATOR_MCP_AUTH } })
if (ready.status !== 204) throw new Error('Coordinator tool readiness acknowledgement failed')
let mainSessions = 0
const modelOptions = currentValue => [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue,
  options: [{ value: 'default', name: 'Default' }, { value: 'mais-test', name: 'Mais test' }] }]
let model = 'default'
const turns = new Map()
let resolveCancel
new AgentSideConnection(conn => ({
  initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }),
  authenticate: async () => {},
  newSession: async () => ({ sessionId: `main-${++mainSessions}`, configOptions: modelOptions(model) }),
  setSessionConfigOption: async ({ configId, value }) => {
    if (mainSessions !== 1 || configId !== 'model' || value !== 'mais-test') throw new Error('Unexpected model switch')
    model = value
    return { configOptions: modelOptions(model) }
  },
  loadSession: async ({ sessionId }) => {
    if (sessionId !== 'main-1') throw new Error('Unexpected saved main session')
    turns.set(sessionId, 4)
    return {}
  },
  cancel: async () => resolveCancel?.(),
  prompt: async ({ sessionId, prompt }) => {
    const count = (turns.get(sessionId) || 0) + 1
    turns.set(sessionId, count)
    const task = prompt[0].text
    if (mainSessions && model !== 'mais-test') throw new Error('Main prompt ran without configured model')
    if (task === 'draft schedule and remember') {
      const schedule = await client.callTool({ name: 'create_schedule', arguments: { prompt: 'check the board', intervalMs: 60_000 } })
      const memory = await client.callTool({ name: 'remember', arguments: { key: 'project', value: 'Mais' } })
      if (schedule.isError || memory.isError) throw new Error('Mais persistent tool failed')
      return { stopReason: 'end_turn' }
    }
    if (task === 'hold the main') {
      const cancelled = new Promise(resolve => { resolveCancel = resolve })
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'main is waiting' } } })
      await cancelled
      resolveCancel = undefined
      return { stopReason: 'cancelled' }
    }
    const roster = await client.callTool({ name: 'list_workers' })
    const [worker] = JSON.parse(roster.content[0].text)
    if (worker.workerId === 'worker-a' || worker.id || worker.serverId) throw new Error('Roster exposed internal node ID')
    const tool = await client.callTool({ name: 'delegate', arguments: { workerId: task === 'bad target' ? 'not-allowed' : worker.workerId, task } })
    const reply = tool.isError ? tool.content[0].text : JSON.parse(tool.content[0].text).text
    await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${sessionId}/${count}: ${reply}` } } })
    return { stopReason: 'end_turn' }
  },
}), ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
