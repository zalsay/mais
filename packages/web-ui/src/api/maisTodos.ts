import type { NativeQuestionAnswerEntry } from './maisNativeChat.js'
import { maisNativeWebEndpoint } from './maisNativeWeb.js'

export type MaisTodoConfirmation = 'text' | 'ask_user'

export interface MaisTodoItem {
  readonly taskId: string
  readonly title: string
  readonly details: string
  readonly updatedAt: number
  readonly confirmation: MaisTodoConfirmation
}

export class MaisTodoError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

const BROWSER_REQUEST = {
  credentials: 'same-origin',
  mode: 'same-origin',
  redirect: 'error',
  cache: 'no-store',
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function maisTodosEndpoint(baseUrl: string): string | undefined {
  const entry = maisNativeWebEndpoint(baseUrl)
  return entry && new URL('./todos', entry).href
}

export function parseMaisTodoList(value: unknown): MaisTodoItem[] {
  if (!isRecord(value) || !Array.isArray(value.tasks)) {
    throw new Error('无效的待办列表响应。')
  }
  const items: MaisTodoItem[] = []
  for (const raw of value.tasks) {
    if (!isRecord(raw)) continue
    const taskId = typeof raw.taskId === 'string' && raw.taskId ? raw.taskId : undefined
    const title = typeof raw.title === 'string' && raw.title ? raw.title : undefined
    const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined
    const confirmation = raw.confirmation === 'text' || raw.confirmation === 'ask_user' ? raw.confirmation : undefined
    if (!taskId || !title || updatedAt === undefined || !confirmation) continue
    items.push({
      taskId,
      title,
      details: typeof raw.details === 'string' ? raw.details : '',
      updatedAt,
      confirmation,
    })
  }
  return items
}

async function parseTodoError(response: Response, fallback404?: string): Promise<MaisTodoError> {
  const body: unknown = await response.json().catch(() => null)
  const code = isRecord(body) && typeof body.error === 'string' && body.error ? body.error : undefined
  const serverMessage = isRecord(body) && typeof body.message === 'string' && body.message ? body.message : undefined
  if (serverMessage) {
    return new MaisTodoError(response.status, serverMessage, code)
  }
  if (response.status === 401) {
    return new MaisTodoError(401, '登录已失效，请重新登录。', code)
  }
  if (response.status === 404) {
    return new MaisTodoError(404, fallback404 ?? '当前 Hub 版本尚未启用待办。', code)
  }
  return new MaisTodoError(response.status, `请求失败（HTTP ${response.status}）`, code)
}

export async function fetchMaisTodos(endpoint: string, signal: AbortSignal): Promise<MaisTodoItem[]> {
  const response = await fetch(endpoint, {
    ...BROWSER_REQUEST,
    signal,
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw await parseTodoError(response)
  return parseMaisTodoList(await response.json())
}

export async function postTodoPrompt(
  chatEndpoint: string,
  body: { requestId: string; taskId: string; text?: string },
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(`${chatEndpoint}/prompt`, {
    ...BROWSER_REQUEST,
    signal,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.status !== 200 && response.status !== 202) {
    throw await parseTodoError(response, '这条待办已处理或不存在。')
  }
  const result: unknown = await response.json()
  if (!isRecord(result) || result.accepted !== true) {
    throw new Error('主 Bot 未返回明确的受理结果。')
  }
}

export async function postTodoRespond(
  chatEndpoint: string,
  body: {
    kind: 'question'
    eventId: string
    taskId: string
    callId?: string
    answers?: readonly NativeQuestionAnswerEntry[]
    cancelled?: true
  },
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(`${chatEndpoint}/respond`, {
    ...BROWSER_REQUEST,
    signal,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.status !== 200 && response.status !== 202) {
    throw await parseTodoError(response, '该请求已失效或已处理，请刷新重试。')
  }
  const result: unknown = await response.json()
  if (!isRecord(result) || result.accepted !== true) {
    throw new Error('主 Bot 未返回明确的受理结果。')
  }
}
