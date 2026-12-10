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

it('removes the LeftCoordinatorPanel header banner, places the expand control in TopHeader, and gates the four views on fullscreen', async () => {
  const panel = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
  const header = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/TopHeader.vue'), 'utf8')
  const app = await readFile(resolve(process.cwd(), 'packages/web-ui/src/App.vue'), 'utf8')
  expect(panel.match(/<header[^>]*>[\s\S]*?<\/header>/)).toBeNull()
  expect(panel).not.toContain('Mais Bot 可以帮你')
  expect(header).toContain("emit('toggleCoordinatorExpanded')")
  expect(header).toContain('全页展开 Mais Bot')
  expect(panel).toMatch(/<nav v-if="expanded"[^>]*aria-label="Mais Bot 视图"/)
  for (const label of ['对话', '任务板', '派单记录', '计划']) expect(panel).toContain(`label: '${label}'`)
  expect(app).toContain(':expanded="coordinatorExpanded"')
  expect(app).toContain('@toggle-coordinator-expanded="toggleCoordinatorExpanded"')
  expect(app).toMatch(/<main v-show="!coordinatorExpanded"/)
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
