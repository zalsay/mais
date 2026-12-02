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
if (!tools.tools.find(tool => tool.name === 'delegate')) throw new Error('Missing delegate tool')
const ready = await fetch(new URL('/ready', url), { method: 'POST', headers: { Authorization: process.env.MAIS_COORDINATOR_MCP_AUTH } })
if (ready.status !== 204) throw new Error('Coordinator tool readiness acknowledgement failed')
let mainSessions = 0
const turns = new Map()
new AgentSideConnection(conn => ({
  initialize: async () => ({ protocolVersion: PROTOCOL_VERSION }),
  authenticate: async () => {},
  newSession: async () => ({ sessionId: `main-${++mainSessions}` }),
  cancel: async () => {},
  prompt: async ({ sessionId, prompt }) => {
    const count = (turns.get(sessionId) || 0) + 1
    turns.set(sessionId, count)
    const task = prompt[0].text
    const tool = await client.callTool({ name: 'delegate', arguments: { serverId: task === 'bad target' ? 'not-allowed' : 'worker-a', task } })
    const reply = tool.isError ? tool.content[0].text : JSON.parse(tool.content[0].text).text
    await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${sessionId}/${count}: ${reply}` } } })
    return { stopReason: 'end_turn' }
  },
}), ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
