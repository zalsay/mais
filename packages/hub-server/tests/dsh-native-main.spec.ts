import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { CoordinatorContextError } from '../src/coordinator.js'
import { openDshNativeMain } from '../src/dsh-native-main.js'

it('reuses the bound session after reopening, uses a distinct request ID per turn, and never creates a replacement', async () => {
  const sessionId = 'session-11111111-1111-4111-8111-111111111111'
  const promptRequests = new Map<string, string>()
  let exists = true
  let waited = false
  const seen: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const { method, rpcId, payload } = JSON.parse(Buffer.concat(chunks).toString())
    const request = payload?.args?.request
    seen.push(method)
    if (request?.sessionId !== sessionId) { res.writeHead(400).end(); return }
    const state = { running: false, cursor: promptRequests.size }
    let value: unknown
    if (method === 'session/projections') value = exists ? { values: {} } : null
    else if (method === 'session/state') value = state
    else if (method === 'session/prompt') {
      promptRequests.set(request.requestId, request.content[0].text)
      waited = false
      value = { accepted: true }
    } else if (method === 'session/wait') {
      const records = waited ? [{ type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: Array.from(promptRequests.values()).at(-1) }] } } } }] : []
      value = { reason: 'idle', state, output: { records, truncated: false } }
      waited = true
    } else { res.writeHead(400).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rpcId, result: { ok: true, value } }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const config = { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, sessionId }
  const signal = AbortSignal.timeout(5000)
  const replies: string[] = []
  try {
    for (const [id, text] of [['request-1', 'first'], ['request-2', 'second']] as const) {
      const main = await openDshNativeMain(config, signal)
      try {
        expect(main.sessionId).toBe(sessionId)
        await main.prompt(sessionId, text, reply => replies.push(reply), signal, id)
      } finally { main.close() }
    }
    expect([...promptRequests]).toEqual([['request-1', 'first'], ['request-2', 'second']])
    expect(replies).toEqual(['first', 'second'])
    exists = false
    await expect(openDshNativeMain(config, signal)).rejects.toBeInstanceOf(CoordinatorContextError)
    expect(seen).not.toContain('session/create')
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
