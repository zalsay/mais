import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'

it('presents the native main Bot default model and current session as separate rows', async () => {
  const view = await readFile(new URL('../src/components/BotWorkspaceView.vue', import.meta.url), 'utf8')
  expect(view).toMatch(/<template v-if="selectedBotKey === 'main'">\s*<MaisBotDefaultModelCard v-if="mainDefaultModelEndpoint"/)
  const card = await readFile(new URL('../src/components/MaisBotDefaultModelCard.vue', import.meta.url), 'utf8')
  expect(card).toContain('当前会话模型')
  expect(card).toContain('默认模型')
  expect(card).toContain('session-model')
  expect(card).toMatch(/<StudioSelect[\s\S]*?@update:model-value="select\(row.target, \$event\)"/)
})

it('reuses the unified model menu and renders a reasoning slider only for an adjustable default model', async () => {
  const card = await readFile(new URL('../src/components/MaisBotDefaultModelCard.vue', import.meta.url), 'utf8')
  expect(card).toContain(':slider-available="row.efforts.length > 1"')
  expect(card).toMatch(/#slider=[^>]*>[\s\S]*?<ReasoningEffortSlider[^>]*:efforts="row.efforts"/)
})

it('defaults sliderAvailable to undefined in StudioSelect so composer pickers show the slider view and close on Esc', async () => {
  const select = await readFile(new URL('../src/components/StudioSelect.vue', import.meta.url), 'utf8')
  expect(select).toMatch(/withDefaults\(defineProps<[\s\S]*?>\(\),\s*\{[\s\S]*?sliderAvailable:\s*undefined,[\s\S]*?\}\)/)
  expect(select).toContain('const hasSliderView = computed(() => Boolean(slots.slider) && props.sliderAvailable !== false)')
  expect(select).toContain('@keydown.esc.stop.prevent="closeMenu(true)"')
})
