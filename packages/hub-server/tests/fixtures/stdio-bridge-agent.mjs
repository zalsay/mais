import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'

const [mode, pidFile] = process.argv.slice(2)
if (pidFile) writeFileSync(pidFile, String(process.pid))
if (mode === 'stubborn') process.on('SIGTERM', () => {})
if (mode === 'invalid') process.stdout.write('not JSON\n')
if (mode === 'oversize') process.stdout.write('x'.repeat(2048))
if (mode === 'exit') process.exit(3)

const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
let pending

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  const { id, method, params } = message
  switch (method) {
    case 'initialize': {
      const reply = JSON.stringify({ jsonrpc: '2.0', id, result: {
        protocolVersion: 1,
        agentInfo: { name: 'fixture-cli', version: '1' },
        agentCapabilities: {},
      } })
      process.stdout.write(reply.slice(0, 15))
      await new Promise(resolve => setTimeout(resolve, 10))
      process.stdout.write(`${reply.slice(15)}\r\n`)
      break
    }
    case 'session/new':
      send({ id, result: { sessionId: 'fixture-session' } })
      break
    case 'session/prompt': {
      pending = { id, sessionId: params.sessionId }
      const text = params.prompt[0].text
      const update = value => ({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: pending.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } },
      } })
      process.stdout.write([update('先：'), update(text)].map(value => `${JSON.stringify(value)}\n`).join(''))
      const options = text === 'permanent-only' ? [] : text === 'ambiguous'
        ? [{ optionId: 'a', name: 'A', kind: 'allow_once' }, { optionId: 'b', name: 'B', kind: 'allow_once' }]
        : [{ optionId: 'grant-this', name: 'Grant this', kind: 'allow_once' }]
      if (text !== 'wait') send({ id: 'permission-id', method: 'session/request_permission', params: {
        sessionId: pending.sessionId,
        toolCall: { toolCallId: 'tool-1', title: 'Fixture permission' },
        options: [...options,
          { optionId: 'deny-this', name: 'Deny this', kind: 'reject_once' },
          { optionId: 'permanent', name: 'Always allow', kind: 'allow_always' }],
      } })
      break
    }
    case 'session/cancel':
      if (pending) send({ id: pending.id, result: { stopReason: 'cancelled' } })
      pending = undefined
      break
    case 'fixture/exit':
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { done: true } })}\n`, () => process.exit(0))
      break
    case 'fixture/env':
      send({ id, result: { cwd: process.cwd(), arg: mode, secret: process.env.BRIDGE_TEST_PROVIDER,
        exposedBridgeToken: Boolean(process.env.DSH_ACP_BRIDGE_TOKEN), exposedUnlisted: Boolean(process.env.BRIDGE_TEST_UNLISTED) } })
      break
    default:
      if (id === 'permission-id' && pending) {
        const { outcome } = message.result
        send({ id: pending.id, result: { stopReason: 'end_turn', _meta: { outcome } } })
        pending = undefined
      }
  }
}
if (mode === 'stubborn') setInterval(() => {}, 20_000)
