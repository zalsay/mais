import type { MaisBotModelConfig } from '@dsh-hub/protocol'

export function maisBotModelSelector(config?: MaisBotModelConfig) {
  // Older Hubs did not distinguish a persisted session from an attached one.
  const connected = config?.sessionConnected ?? config?.sessionExists ?? false
  const models = config?.models ?? []
  const label = (id: string) => {
    const model = models.find(item => item.id === id)
    return model?.displayName ?? model?.name ?? id
  }
  const pending = Boolean(config?.sessionExists && !connected)
  const selected = (connected ? config?.currentModel : config?.selectedModel) ?? ''
  const defaultId = config?.defaultModel ?? config?.serverDefaultModel
  const options: Array<{ value: string; label: string; disabled?: boolean }> = [{
    value: '',
    label: !config ? '模型不可用'
      : connected && !config.currentModel ? (config.nativeSettingsUrl && defaultId ? `DSH 默认：${label(defaultId)}（会话未确认）` : '当前会话模型未确认')
      : pending ? '沿用原会话设置'
      : `默认：${defaultId ? label(defaultId) : '服务器设置'}`,
    disabled: connected,
  }]
  const selectable = models.filter(model => model.available && model.selectable)
  if (selected && !selectable.some(model => model.id === selected)) {
    options.push({ value: selected, label: pending ? `${label(selected)}（待恢复）` : label(selected), disabled: true })
  }
  for (const model of selectable) {
    options.push({ value: model.id, label: pending && model.id === selected ? `${label(model.id)}（待恢复）` : (model.displayName ?? model.name) })
  }
  return { options, selected, pending, disabled: !config?.canSelect || config.busy }
}

export function maisBotModelStatusText(
  config: MaisBotModelConfig | undefined,
  selector: ReturnType<typeof maisBotModelSelector>,
  state: { saving: boolean; loading: boolean },
): string {
  if (state.saving) return config?.sessionConnected ? '正在切换…' : '正在保存…'
  if (state.loading) return '正在读取…'
  if (selector.pending) return '原会话将在下次对话时恢复'
  if (config?.sessionConnected && !config.canSelect) return '当前主会话暂不支持切换'
  return ''
}

export function maisBotModelButtonTitle(
  selector: ReturnType<typeof maisBotModelSelector>,
  statusText: string,
): string {
  const current = selector.options.find(opt => opt.value === selector.selected)?.label
  const base = current ? `模型：${current}` : 'Mais Bot 模型选择'
  return statusText ? `${base}（${statusText}）` : base
}
