import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchMaisTodos,
  MaisTodoError,
  maisTodosEndpoint,
  parseMaisTodoList,
  postTodoPrompt,
  postTodoRespond,
} from '../src/api/maisTodos.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('maisTodos API client', () => {
  it('resolves same-origin todos endpoint and rejects cross-origin hub URLs', () => {
    vi.stubGlobal('location', { href: 'https://hub.example.test/', origin: 'https://hub.example.test', pathname: '/' })
    expect(maisTodosEndpoint('')).toBe('https://hub.example.test/api/mais-bot/todos')
    expect(maisTodosEndpoint('https://hub.example.test/dsh-hub')).toBe('https://hub.example.test/dsh-hub/api/mais-bot/todos')
    expect(maisTodosEndpoint('https://other.example.test')).toBeUndefined()
    vi.stubGlobal('location', { href: 'https://hub.example.test/dsh-hub/', origin: 'https://hub.example.test', pathname: '/dsh-hub/' })
    expect(maisTodosEndpoint('')).toBe('https://hub.example.test/dsh-hub/api/mais-bot/todos')
  })

  it('parses valid todo items and rejects malformed root payloads', () => {
    const parsed = parseMaisTodoList({
      tasks: [
        {
          taskId: 'task-1',
          title: '确认部署窗口',
          details: '今晚 22:00 还是明天早上？',
          updatedAt: 1700000000000,
          confirmation: 'text',
        },
        {
          taskId: 'task-2',
          title: '选择发布策略',
          updatedAt: 1700000000001,
          confirmation: 'ask_user',
        },
        {
          taskId: '',
          title: 'ignored',
          updatedAt: 1,
          confirmation: 'text',
        },
        {
          taskId: 'task-3',
          title: 'unsupported',
          updatedAt: 1,
          confirmation: 'unknown',
        },
      ],
    })
    expect(parsed).toEqual([
      {
        taskId: 'task-1',
        title: '确认部署窗口',
        details: '今晚 22:00 还是明天早上？',
        updatedAt: 1700000000000,
        confirmation: 'text',
      },
      {
        taskId: 'task-2',
        title: '选择发布策略',
        details: '',
        updatedAt: 1700000000001,
        confirmation: 'ask_user',
      },
    ])
    expect(() => parseMaisTodoList({ items: [] })).toThrow('无效的待办列表响应。')
  })

  it('handles fetchMaisTodos success, 404 fallback, 503 message, and 401 status', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({
        tasks: [{ taskId: 't1', title: '待办 1', details: '详情', updatedAt: 100, confirmation: 'ask_user' }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: 'task_board_unavailable', message: 'Mais 待办服务未启用。' }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 })))

    await expect(fetchMaisTodos('https://hub.example.test/api/mais-bot/todos', controller.signal)).resolves.toHaveLength(1)
    await expect(fetchMaisTodos('https://hub.example.test/api/mais-bot/todos', controller.signal)).rejects.toMatchObject({
      status: 404,
      message: '当前 Hub 版本尚未启用待办。',
    })
    await expect(fetchMaisTodos('https://hub.example.test/api/mais-bot/todos', controller.signal)).rejects.toMatchObject({
      status: 503,
      code: 'task_board_unavailable',
      message: 'Mais 待办服务未启用。',
    })
    await expect(fetchMaisTodos('https://hub.example.test/api/mais-bot/todos', controller.signal)).rejects.toBeInstanceOf(MaisTodoError)
  })

  it('posts todo prompts and propagates 409/404 errors', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ accepted: true }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ error: 'bot_busy', message: 'Mais Bot 正在处理其他事项，请稍后再试。' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ error: 'task_not_found', message: '这条待办已处理或不存在。' }, { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)

    const signal = new AbortController().signal
    await expect(postTodoPrompt('https://hub.example.test/api/mais-bot/chat', {
      requestId: 'req-1',
      taskId: 'task-1',
      text: '确认今晚发布',
    }, signal)).resolves.toBeUndefined()

    expect(fetchMock).toHaveBeenCalledWith('https://hub.example.test/api/mais-bot/chat/prompt', expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      body: JSON.stringify({ requestId: 'req-1', taskId: 'task-1', text: '确认今晚发布' }),
    }))

    await expect(postTodoPrompt('https://hub.example.test/api/mais-bot/chat', {
      requestId: 'req-2',
      taskId: 'task-2',
    }, signal)).rejects.toMatchObject({
      status: 409,
      code: 'bot_busy',
      message: 'Mais Bot 正在处理其他事项，请稍后再试。',
    })

    await expect(postTodoPrompt('https://hub.example.test/api/mais-bot/chat', {
      requestId: 'req-3',
      taskId: 'task-3',
    }, signal)).rejects.toMatchObject({
      status: 404,
      code: 'task_not_found',
      message: '这条待办已处理或不存在。',
    })
  })

  it('posts ask_user responses and cancellations and propagates 409', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ accepted: true }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ accepted: true }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ error: 'pending_interaction_not_found', message: '这条待办的选项已变化，请刷新后再试。' }, { status: 409 }))
    vi.stubGlobal('fetch', fetchMock)

    const signal = new AbortController().signal
    await expect(postTodoRespond('https://hub.example.test/api/mais-bot/chat', {
      kind: 'question',
      eventId: 'ev-1',
      taskId: 'task-1',
      callId: 'call-1',
      answers: [{ id: 'task-1', selected: ['选项 A'] }],
    }, signal)).resolves.toBeUndefined()

    await expect(postTodoRespond('https://hub.example.test/api/mais-bot/chat', {
      kind: 'question',
      eventId: 'ev-2',
      taskId: 'task-1',
      callId: 'call-2',
      cancelled: true,
    }, signal)).resolves.toBeUndefined()

    await expect(postTodoRespond('https://hub.example.test/api/mais-bot/chat', {
      kind: 'question',
      eventId: 'ev-3',
      taskId: 'task-1',
      cancelled: true,
    }, signal)).rejects.toMatchObject({
      status: 409,
      code: 'pending_interaction_not_found',
      message: '这条待办的选项已变化，请刷新后再试。',
    })
  })
})

describe('Web Todo view wiring', () => {
  it('wires Todo tab into TopHeader, MobileBottomNav, App, and reuses MaisInteractionCards', async () => {
    const [header, bottomNav, app, todoView, interactionCards] = await Promise.all([
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/TopHeader.vue'), 'utf8'),
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MobileBottomNav.vue'), 'utf8'),
      readFile(resolve(process.cwd(), 'packages/web-ui/src/App.vue'), 'utf8'),
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MaisTodosView.vue'), 'utf8'),
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MaisInteractionCards.vue'), 'utf8'),
    ])

    expect(header).toContain("emit('update:viewMode', 'todos')")
    expect(header).toContain('待办')
    expect(header.indexOf('待办')).toBeLessThan(header.indexOf('Bot 对话'))
    expect(header.indexOf('Bot 对话')).toBeLessThan(header.indexOf('工作台'))

    expect(bottomNav).toContain("id: 'todos', label: '待办'")
    expect(app).toContain('<MaisTodosView')
    expect(app).toContain(':todo-count="todoCount"')
    expect(app).toContain("viewMode = ref<'todos' | 'bot' | 'workspace'>('bot')")

    expect(todoView).toContain('<MaisInteractionCards')
    expect(todoView).toContain('hide-skip-button')
    expect(todoView).toContain('hide-header-close')
    expect(todoView).toContain('跳过')
    expect(todoView).toContain('文字确认')
    expect(todoView).toContain('选择选项')
    expect(todoView).toContain('重新读取选项')
    expect(todoView).toContain('crypto.randomUUID()')

    expect(interactionCards).toContain('hideSkipButton?: boolean')
    expect(interactionCards).toContain('hideHeaderClose?: boolean')
  })
})
