import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import type { CoordinatorEvent } from '@dsh-hub/protocol'

const usage = 'Usage: dsh-hub mais send [requestId] < prompt.txt | state [requestId] | tasks | schedules | memory [key] | schedule <activate|cancel> <scheduleId> | cancel <requestId>'
const requestIdPattern = /^[A-Za-z0-9_-]{1,80}$/

interface CliIO {
  readonly env: NodeJS.ProcessEnv
  readonly stdin: AsyncIterable<Buffer | string>
  write(line: string): void
  notice?(line: string): void
}

function resolveBaseUrl(value: string): URL {
  const url = new URL(value)
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.hash || url.search) {
    throw new Error('MAIS_URL must use HTTPS (plain HTTP is only allowed on loopback) and must not contain credentials, query or fragment.')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

async function readPrompt(stdin: CliIO['stdin']): Promise<string> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > 64_000) throw new Error('Prompt exceeds 64,000 bytes.')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text || text.length > 16_000) throw new Error('Provide 1–16,000 prompt characters on stdin.')
  return text
}

export async function runMaisCli(argv: readonly string[], io: CliIO): Promise<void> {
  const [command, id, ...rest] = argv
  if (command === '--help' || command === 'help' || !command) { io.write(`${usage}\n`); return }
  const isScheduleAction = command === 'schedule'
  if (!['send', 'state', 'tasks', 'schedules', 'memory', 'schedule', 'cancel'].includes(command)
      || (!isScheduleAction && rest.length)
      || (['send', 'state', 'cancel'].includes(command) && id !== undefined && !requestIdPattern.test(id))
      || (['tasks', 'schedules'].includes(command) && id !== undefined)
      || (command === 'cancel' && !id)
      || (isScheduleAction && (id !== 'activate' && id !== 'cancel' || rest.length !== 1 || !requestIdPattern.test(rest[0]!)))) throw new Error(usage)
  if (!io.env.MAIS_URL || !io.env.MAIS_USER_TOKEN) throw new Error('Set MAIS_URL and MAIS_USER_TOKEN (a personal Mais login session token).')
  const base = resolveBaseUrl(io.env.MAIS_URL)
  const headers = { authorization: `Bearer ${io.env.MAIS_USER_TOKEN}` }
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, base), { ...init, redirect: 'error', signal: AbortSignal.timeout(260_000), headers: { ...headers, ...init?.headers } })
  const ensureOk = async (response: Response) => {
    if (response.ok) return
    const { message, error } = await response.json().catch(() => ({})) as { message?: string; error?: string }
    throw new Error(message || error || `Mais HTTP ${response.status}`)
  }
  if (command !== 'send') {
    const path = command === 'cancel' ? `turn/${id}/cancel`
      : command === 'schedule' ? `schedules/${rest[0]}/${id}`
      : command === 'state' && id ? `state?requestId=${id}` : command === 'schedules' ? 'schedules' : command === 'memory' && id ? `memory?key=${encodeURIComponent(id)}` : command === 'memory' ? 'memory' : command
    const response = await request(`api/coordinator/${path}`, command === 'schedule'
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }
      : { method: command === 'cancel' ? 'POST' : 'GET' })
    await ensureOk(response)
    io.write(`${JSON.stringify(await response.json(), null, 2)}\n`)
    return
  }
  const text = await readPrompt(io.stdin)
  const requestId = id ?? randomUUID()
  io.notice?.(`Mais requestId: ${requestId}\n`)
  const response = await request('api/coordinator/turn', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: JSON.stringify({ text, requestId }),
  })
  await ensureOk(response)
  if (!response.body || !response.headers.get('content-type')?.includes('application/x-ndjson')) throw new Error('Invalid Mais turn stream.')
  const input = Readable.fromWeb(response.body as ReadableStream<Uint8Array>)
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line) continue
      const event = JSON.parse(line) as CoordinatorEvent
      if (event.type === 'text') io.write(event.text)
      if (event.type === 'error') throw new Error(event.message)
      if (event.type === 'done') { io.write('\n'); return }
    }
    throw new Error(`Mais stream ended without a result. Check state ${requestId} before retrying.`)
  } finally { lines.close(); input.destroy() }
}
