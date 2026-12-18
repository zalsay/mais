import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

it('keeps the home left panel as the Mais Bot conversation area with draft-only quick starts', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
  expect(source).toContain('aria-label="Mais Bot 对话区"')
  expect(source).toContain('向 Mais Bot 发送消息…')
  expect(source).toContain('快速开始')
  expect(source).toMatch(/function useQuickStart\(text: string\): void \{\s+inputText\.value = text/)
  expect(source).toContain('@submit.prevent="submitDispatch"')
})

it('merges personal center into TopHeader logo, removes toggle/fullscreen controls and expanded views, and merges desktop Bot header into TopHeader', async () => {
  const panel = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
  const header = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/TopHeader.vue'), 'utf8')
  const app = await readFile(resolve(process.cwd(), 'packages/web-ui/src/App.vue'), 'utf8')
  const botView = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')

  expect(panel.match(/<header[^>]*>[\s\S]*?<\/header>/)).toBeNull()
  expect(panel).not.toContain('Mais Bot 可以帮你')
  expect(panel).not.toContain('<nav v-if="expanded"')
  expect(panel).not.toContain('aria-label="Mais Bot 视图"')
  for (const removed of ['任务板', '派单记录', '计划']) expect(panel).not.toContain(`label: '${removed}'`)
  expect(panel).not.toContain("view === 'tasks'")

  expect(header).toContain("emit('openAccount')")
  expect(header).not.toContain('>person<')
  expect(header).toContain('id="top-header-bot-slot"')
  expect(header).not.toContain('mais-bot-trigger')
  expect(header).not.toContain('toggleCoordinatorExpanded')
  expect(header).not.toContain('全页展开')

  expect(app).not.toContain('coordinatorExpanded')
  expect(app).not.toContain('toggleLeftPanel')

  expect(botView).toContain('<Teleport defer to="#top-header-bot-slot">')
  expect(botView).not.toContain('class="dsb-head')
})

it('only allows mentioning agents that have joined Mais Bot', async () => {
  const panel = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
  expect(panel).toContain('const selectableMentionAgents = computed<MentionAgentOption[]>(() => joinedAgents.value)')
  expect(panel).not.toContain('最近会话')
  expect(panel).not.toContain('emptyOnlineNodes')
})

it('uses a stop icon button, syncs attached queue dock border color, and lifts the thread when queued', async () => {
  const panel = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
  const qdock = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MaisQueueDock.vue'), 'utf8')
  expect(panel).not.toContain('请求取消')
  expect(panel).toContain('aria-label="停止响应"')
  expect(panel).toContain('.coord-composer-stack')
  expect(panel).toContain('--qdock-border-color')
  expect(panel).toContain(':has(.coord-composer-box:focus-within)')
  expect(panel).toContain('store.nativeChat.queue.length')
  expect(panel).toContain('ResizeObserver')
  expect(qdock).toContain('var(--qdock-border-color')
})

it('renders user chat bubbles with distinct surface colors instead of base bg-studio-bg', async () => {
  const panel = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
  expect(panel).toContain('coord-user-bubble w-full rounded-xl px-3.5 py-2.5 text-sm whitespace-pre-wrap')
  expect(panel).not.toContain('bg-studio-bg border border-studio-border rounded-xl px-3.5 py-2.5')
  expect(panel).toContain('background: rgb(44, 44, 46);')
  expect(panel).toContain('background: rgb(237, 243, 254);')
})
