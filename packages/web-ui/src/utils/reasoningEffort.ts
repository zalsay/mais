import type { ReasoningEffort } from '@dsh-hub/protocol'
import type { SessionModelsSnapshot } from '../types.js'

export const REASONING_EFFORT_LEVELS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'high'

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && REASONING_EFFORT_LEVELS.includes(value as ReasoningEffort)
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  return isReasoningEffort(value) ? value : DEFAULT_REASONING_EFFORT
}

export function formatReasoningEffortLabel(effort: unknown): string {
  if (typeof effort !== 'string') return ''
  const key = effort.toLowerCase()
  return isReasoningEffort(key) ? EFFORT_LABELS[key] : effort
}

export interface ModelEffortOption {
  readonly id: string
  readonly name: string
}

export function resolveSessionModelEfforts(models?: SessionModelsSnapshot): {
  efforts: ReadonlyArray<ModelEffortOption> | undefined
  value: string
  sliderAvailable: boolean | undefined
} {
  const current = models?.current
  const entry = current
    ? models?.groups
        .find(group => group.id === current.provider)
        ?.models.find(m => m.id === current.model)
    : undefined
  const rawEfforts = entry?.reasoning?.efforts
  if (rawEfforts !== undefined) {
    if (rawEfforts.length === 0) {
      return {
        efforts: [],
        value: '',
        sliderAvailable: false,
      }
    }
    const efforts = rawEfforts.map(({ id, name }) => ({
      id,
      name: id === 'off'
        ? '关闭'
        : id === 'max'
          ? '最高'
          : isReasoningEffort(id)
            ? formatReasoningEffortLabel(id)
            : (name || id),
    }))
    const hasId = (candidate: string | undefined): candidate is string =>
      typeof candidate === 'string' && efforts.some(e => e.id === candidate)
    const value = hasId(current?.reasoningEffort)
      ? current.reasoningEffort
      : hasId(entry?.reasoning?.defaultEffort)
        ? entry.reasoning.defaultEffort
        : hasId(DEFAULT_REASONING_EFFORT)
          ? DEFAULT_REASONING_EFFORT
          : efforts[0]!.id
    return {
      efforts,
      value,
      sliderAvailable: efforts.length > 1,
    }
  }
  return {
    efforts: undefined,
    value: normalizeReasoningEffort(current?.reasoningEffort),
    sliderAvailable: undefined,
  }
}

export function formatModelSwitchError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const trimmed = raw.trim()
  if (!trimmed) return '切换模型或思考深度失败，请稍后重试。'

  const modelMatch = trimmed.match(
    /provider\s+"([^"]+)"\s+model\s+"([^"]+)"\s+does not support reasoning effort\s+"([^"]+)"/i,
  )
  if (modelMatch) {
    const [, provider, model, effort] = modelMatch
    return `模型 ${provider} / ${model} 不支持「${formatReasoningEffortLabel(effort)}」思考深度，请换用其他支持等级（如「高」）。`
  }

  const genericMatch = trimmed.match(/does not support reasoning effort\s+"([^"]+)"/i)
  if (genericMatch) {
    const [, effort] = genericMatch
    return `当前模型不支持「${formatReasoningEffortLabel(effort)}」思考深度，请换用其他支持等级（如「高」）。`
  }

  return trimmed
}
