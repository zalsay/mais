<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AskQuestionItem } from '../types.js'
import type { NativeQuestionAnswerEntry } from '../api/maisNativeChat.js'

export interface InteractionApprovalData {
  readonly id?: string
  readonly rpcId?: string
  readonly toolName: string
  readonly reason?: string
}

export interface InteractionQuestionData {
  readonly id?: string
  readonly rpcId?: string
  readonly questions: readonly AskQuestionItem[]
}

const props = withDefaults(defineProps<{
  botName: string
  pendingApproval?: InteractionApprovalData
  pendingQuestion?: InteractionQuestionData
  busy?: boolean
  allowCancelQuestion?: boolean
}>(), {
  busy: false,
  allowCancelQuestion: false,
})

const emit = defineEmits<{
  respondApproval: [outcome: 'allowed-once' | 'rejected']
  respondQuestion: [answers: readonly NativeQuestionAnswerEntry[]]
  cancelQuestion: []
}>()

interface DraftEntry {
  selected: string[]
  custom: string
}

const drafts = ref<Record<string, DraftEntry>>({})

const questionKey = computed(() =>
  props.pendingQuestion
    ? `${props.pendingQuestion.id ?? props.pendingQuestion.rpcId ?? ''}:${props.pendingQuestion.questions.map(q => q.id).join(',')}`
    : '',
)

watch(
  questionKey,
  () => {
    const next: Record<string, DraftEntry> = {}
    for (const q of props.pendingQuestion?.questions ?? []) {
      next[q.id] = { selected: [], custom: '' }
    }
    drafts.value = next
  },
  { immediate: true },
)

function toggleOption(q: AskQuestionItem, label: string): void {
  const cur = drafts.value[q.id] ?? { selected: [], custom: '' }
  if (q.multiSelect) {
    const selected = cur.selected.includes(label)
      ? cur.selected.filter(x => x !== label)
      : [...cur.selected, label]
    drafts.value[q.id] = { ...cur, selected }
    return
  }
  const nextSelected = cur.selected.includes(label) ? [] : [label]
  drafts.value[q.id] = {
    selected: nextSelected,
    custom: nextSelected.length > 0 ? '' : cur.custom,
  }
}

function updateCustom(q: AskQuestionItem, event: Event): void {
  const value = (event.target as HTMLInputElement).value
  const cur = drafts.value[q.id] ?? { selected: [], custom: '' }
  drafts.value[q.id] = {
    selected: !q.multiSelect && value.trim() ? [] : cur.selected,
    custom: value,
  }
}

const hasAnyAnswer = computed(() => {
  const qs = props.pendingQuestion?.questions ?? []
  if (qs.length === 0) return false
  return qs.some(q => {
    const entry = drafts.value[q.id]
    return Boolean(entry && (entry.selected.length > 0 || entry.custom.trim()))
  })
})

function submitQuestions(): void {
  if (props.busy || !props.pendingQuestion || !hasAnyAnswer.value) return
  const answers: NativeQuestionAnswerEntry[] = props.pendingQuestion.questions.map(q => {
    const entry = drafts.value[q.id]
    const selected = entry?.selected ?? []
    const custom = entry?.custom.trim()
    if (!q.multiSelect && custom) {
      return { id: q.id, selected: [], custom }
    }
    return {
      id: q.id,
      selected: [...selected],
      ...(custom ? { custom } : {}),
    }
  })
  emit('respondQuestion', answers)
}
</script>

<template>
  <!-- Approval Card -->
  <div v-if="pendingApproval" class="bt-q" data-testid="mais-approval-card">
    <div class="bt-q-head">
      <div class="bt-q-text">
        <h4 class="bt-q-title">需要授权 · {{ pendingApproval.toolName }}</h4>
        <p v-if="pendingApproval.reason" class="bt-q-detail">
          {{ pendingApproval.reason }}
        </p>
      </div>
    </div>
    <div class="bt-q-foot">
      <button type="button" class="bt-q-btn" :disabled="busy" @click="emit('respondApproval', 'rejected')">
        拒绝
      </button>
      <button type="button" class="bt-q-submit" :disabled="busy" @click="emit('respondApproval', 'allowed-once')">
        {{ busy ? '处理中…' : '允许一次' }}
      </button>
    </div>
  </div>

  <!-- Ask-User Question Card -->
  <div v-if="pendingQuestion" class="bt-q" data-testid="mais-question-card">
    <div class="bt-q-head">
      <div class="bt-q-text">
        <h4 class="bt-q-title">{{ botName }} 想向你确认</h4>
      </div>
    </div>
    <div v-for="q in pendingQuestion.questions" :key="q.id" class="bt-q-list">
      <span v-if="q.header" class="bt-q-badge">{{ q.header }}</span>
      <div class="bt-q-prompt">{{ q.question }}</div>
      <p v-if="q.detail" class="bt-q-detail">{{ q.detail }}</p>
      <button
        v-for="(opt, oidx) in (q.options ?? [])"
        :key="opt.label"
        type="button"
        class="bt-q-opt"
        :disabled="busy"
        :aria-pressed="drafts[q.id]?.selected.includes(opt.label)"
        @click="toggleOption(q, opt.label)"
      >
        <span class="bt-key">{{ oidx + 1 }}</span>
        <span class="bt-q-body">
          <span class="bt-q-label">{{ opt.label }}</span>
          <span v-if="opt.description" class="bt-q-desc">{{ opt.description }}</span>
        </span>
      </button>
      <div v-if="drafts[q.id]" class="bt-q-field">
        <input
          :value="drafts[q.id]!.custom"
          type="text"
          :disabled="busy"
          :placeholder="(q.options?.length ?? 0) > 0 ? '补充回答…' : '请输入回答…'"
          class="bt-q-input"
          @input="updateCustom(q, $event)"
          @keydown.enter.prevent="submitQuestions"
        />
      </div>
    </div>
    <div class="bt-q-foot">
      <button
        v-if="allowCancelQuestion"
        type="button"
        class="bt-q-btn"
        :disabled="busy"
        @click="emit('cancelQuestion')"
      >
        取消
      </button>
      <button
        type="button"
        class="bt-q-submit"
        :disabled="busy || !hasAnyAnswer"
        @click="submitQuestions"
      >
        {{ busy ? '提交中…' : '提交' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.bt-q {
  margin: 8px 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bt-card, color-mix(in srgb, var(--color-studio-panel, #1f1f1f) 92%, transparent));
  box-shadow: inset 0 0 0 1px var(--bt-line-2, rgba(255, 255, 255, 0.14));
  border-radius: 16px;
  padding: 14px 16px;
  color: var(--bt-ink, var(--color-studio-ink, #f2f2f2));
}

.bt-q-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.bt-q-text {
  min-width: 0;
}

.bt-q-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
}

.bt-q-detail {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.64)));
  line-height: 1.45;
}

.bt-q-badge {
  align-self: flex-start;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.72)));
  font-size: 11px;
  font-weight: 500;
}

.bt-q-prompt {
  font-size: 13px;
  font-weight: 500;
  padding: 4px 4px 2px;
}

.bt-q-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bt-q-opt {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 8px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--bt-ink, var(--color-studio-ink, #f2f2f2));
  text-align: left;
  cursor: pointer;
  transition: background-color 0.14s ease;
}

.bt-q-opt:disabled,
.bt-q-submit:disabled,
.bt-q-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.bt-q-opt:not(:disabled):hover,
.bt-q-opt[aria-pressed="true"] {
  background: var(--bt-hover, rgba(255, 255, 255, 0.07));
}

.bt-q-opt[aria-pressed="true"] .bt-key {
  background: var(--bt-accent, var(--color-studio-accent, #6567ce));
  color: var(--bt-accent-ink, #ffffff);
}

.bt-key {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.64)));
  font-size: 12px;
  line-height: 24px;
  text-align: center;
}

.bt-q-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.bt-q-label {
  font-size: 13.5px;
  font-weight: 500;
}

.bt-q-desc {
  font-size: 12px;
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.64)));
  line-height: 1.4;
}

.bt-q-field {
  display: flex;
  margin-top: 4px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 0.5px solid var(--bt-line-2, rgba(255, 255, 255, 0.14));
}

.bt-q-input {
  width: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--bt-ink, var(--color-studio-ink, #f2f2f2));
  font: inherit;
  font-size: 13.5px;
}

.bt-q-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.bt-q-submit,
.bt-q-btn {
  height: 34px;
  padding: 0 14px;
  border: 0;
  border-radius: 999px;
  font: inherit;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
}

.bt-q-submit {
  background: var(--bt-accent, var(--color-studio-accent, #6567ce));
  color: var(--bt-accent-ink, #ffffff);
}

.bt-q-btn {
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink, var(--color-studio-ink, #f2f2f2));
}
</style>
