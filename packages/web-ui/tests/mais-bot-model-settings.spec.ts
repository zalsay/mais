import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

it('uses the DSH native settings page instead of duplicating credentials/model forms', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MaisBotModelSettings.vue'), 'utf8')
  expect(source).toContain('DSH 原生模型配置')
  expect(source).toContain('打开 DSH 原生配置页面')
  expect(source).toContain('nativeSettingsUrl')
  expect(source).not.toContain('DEEPSEEK_API_KEY')
  expect(source).not.toContain('保存模型配置')
})

it('keeps the Personal Center entry scoped to Mais Bot', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/PersonalCenterPage.vue'), 'utf8')
  expect(source).toContain("label: 'Mais Bot 模型'")
  expect(source).toContain("activeSection === 'mais-bot'")
  expect(source).toContain('<MaisBotModelSettings')
})
