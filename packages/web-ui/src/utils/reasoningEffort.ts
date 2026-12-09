import type { ReasoningEffort } from '@dsh-hub/protocol'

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
