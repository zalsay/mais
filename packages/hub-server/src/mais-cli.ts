const usage = 'Usage: dsh-hub mais state [requestId] | tasks | schedules | memory [key] | schedule <activate|cancel> <scheduleId>'
const requestIdPattern = /^[A-Za-z0-9_-]{1,80}$/

interface CliIO {
  readonly env: NodeJS.ProcessEnv
  write(line: string): void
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

export async function runMaisCli(argv: readonly string[], io: CliIO): Promise<void> {
  const [command, id, ...rest] = argv
  if (command === '--help' || command === 'help' || !command) { io.write(`${usage}\n`); return }
  const isScheduleAction = command === 'schedule'
  if (!['state', 'tasks', 'schedules', 'memory', 'schedule'].includes(command)
      || (!isScheduleAction && rest.length)
      || (command === 'state' && id !== undefined && !requestIdPattern.test(id))
      || (['tasks', 'schedules'].includes(command) && id !== undefined)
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
  const path = command === 'schedule' ? `schedules/${rest[0]}/${id}`
    : command === 'state' && id ? `state?requestId=${id}` : command === 'schedules' ? 'schedules' : command === 'memory' && id ? `memory?key=${encodeURIComponent(id)}` : command === 'memory' ? 'memory' : command
  const response = await request(`api/coordinator/${path}`, command === 'schedule'
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }
    : undefined)
  await ensureOk(response)
  io.write(`${JSON.stringify(await response.json(), null, 2)}\n`)
}
