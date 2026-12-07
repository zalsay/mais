import type { ReasoningEffort } from '@dsh-hub/protocol'

export const REASONING_EFFORT_LEVELS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium'

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && REASONING_EFFORT_LEVELS.includes(value as ReasoningEffort)
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  return isReasoningEffort(value) ? value : DEFAULT_REASONING_EFFORT
}
