<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AskQuestionItem } from '../types.js'
import type { NativeQuestionAnswerEntry } from '../api/maisNativeChat.js'
import { serverThemeStyle } from '../utils/botCatalog.js'
import { handleMarkdownClick, renderSafeMarkdown } from '../utils/markdown.js'

export interface InteractionApprovalData {
  readonly id?: string
  readonly rpcId?: string
  readonly toolName: string
  readonly reason?: string
}

export interface InteractionQuestionData {
  readonly id?: string
  readonly rpcId?: string
  readonly callId?: string
  readonly state?: 'open' | 'continued'
  readonly questions: readonly AskQuestionItem[]
}

const props = withDefaults(defineProps<{
  botName: string
  pendingApproval?: InteractionApprovalData
  pendingQuestion?: InteractionQuestionData
  busy?: boolean
  allowCancelQuestion?: boolean
  hideSkipButton?: boolean
  hideHeaderClose?: boolean
  accentColor?: string | null
}>(), {
  busy: false,
  allowCancelQuestion: false,
  hideSkipButton: false,
  hideHeaderClose: false,
  accentColor: undefined,
})

const emit = defineEmits<{
  respondApproval: [outcome: 'allowed-once' | 'rejected']
  respondQuestion: [answers: readonly NativeQuestionAnswerEntry[]]
  cancelQuestion: []
}>()

interface DraftEntry {
  selected: string[]
  custom: string
  skipped: boolean
}

const RECOMMENDED_SUFFIX = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i

function parseRecommendedLabel(label: string): { label: string; recommended: boolean } {
  return RECOMMENDED_SUFFIX.test(label)
    ? { label: label.replace(RECOMMENDED_SUFFIX, ''), recommended: true }
    : { label, recommended: false }
}

function initialSelectedForQuestion(q: AskQuestionItem): string[] {
  const options = q.options ?? []
  const candidates = q.multiSelect ? options : options.slice(0, 1)
  return candidates.map(o => o.label).filter(label => RECOMMENDED_SUFFIX.test(label))
}

const themeStyle = computed(() => serverThemeStyle(props.accentColor))
const drafts = ref<Record<string, DraftEntry>>({})
const currentIndex = ref(0)
const minimized = ref(false)
const feedback = ref('')

const questionKey = computed(() =>
  props.pendingQuestion
    ? `${props.pendingQuestion.id ?? props.pendingQuestion.rpcId ?? props.pendingQuestion.callId ?? ''}:${props.pendingQuestion.questions.map(q => q.id).join(',')}`
    : '',
)

watch(
  questionKey,
  () => {
    const next: Record<string, DraftEntry> = {}
    for (const q of props.pendingQuestion?.questions ?? []) {
      next[q.id] = {
        selected: initialSelectedForQuestion(q),
        custom: '',
        skipped: false,
      }
    }
    drafts.value = next
    currentIndex.value = 0
    minimized.value = false
    feedback.value = ''
  },
  { immediate: true },
)

const questions = computed(() => props.pendingQuestion?.questions ?? [])
const currentQuestion = computed(() => questions.value[currentIndex.value])
const currentDraft = computed<DraftEntry>(() => {
  const q = currentQuestion.value
  if (!q) return { selected: [], custom: '', skipped: false }
  return drafts.value[q.id] ?? { selected: [], custom: '', skipped: false }
})

const planReview = computed(() => {
  if (questions.value.length !== 1) return undefined
  const q = questions.value[0]
  if (!q || q.intent?.kind !== 'plan-review') return undefined
  const firstDecline = (q.options ?? []).find(o => o.label !== q.intent?.approve)?.label
  return {
    id: q.id,
    question: q.question,
    detail: q.detail ?? '',
    approveLabel: q.intent.approve,
    declineLabel: firstDecline,
  }
})

function isDraftAnswered(entry: DraftEntry | undefined): boolean {
  return Boolean(entry && (entry.selected.length > 0 || entry.custom.trim() !== ''))
}

function isDraftCompleted(entry: DraftEntry | undefined): boolean {
  return Boolean(entry && (isDraftAnswered(entry) || entry.skipped))
}

function toggleOption(q: AskQuestionItem, label: string): void {
  if (props.busy) return
  feedback.value = ''
  const cur = drafts.value[q.id] ?? { selected: [], custom: '', skipped: false }
  if (q.multiSelect) {
    const selected = cur.selected.includes(label)
      ? cur.selected.filter(x => x !== label)
      : [...cur.selected, label]
    drafts.value[q.id] = { ...cur, selected, skipped: false }
    return
  }
  drafts.value[q.id] = {
    selected: [label],
    custom: '',
    skipped: false,
  }
  if (currentIndex.value < questions.value.length - 1) {
    currentIndex.value += 1
  }
}

function updateCustom(q: AskQuestionItem, event: Event): void {
  feedback.value = ''
  const value = (event.target as HTMLInputElement).value
  const cur = drafts.value[q.id] ?? { selected: [], custom: '', skipped: false }
  drafts.value[q.id] = {
    selected: q.multiSelect ? cur.selected : [],
    custom: value,
    skipped: false,
  }
}

function submitAll(nextDrafts: Record<string, DraftEntry> = drafts.value): void {
  if (props.busy || !props.pendingQuestion) return
  const missingIdx = questions.value.findIndex(q => !isDraftCompleted(nextDrafts[q.id]))
  if (missingIdx >= 0) {
    currentIndex.value = missingIdx
    feedback.value = '请先完成这道问题。'
    return
  }
  const answers: NativeQuestionAnswerEntry[] = questions.value.map((q) => {
    const entry = nextDrafts[q.id]
    if (!entry || entry.skipped) {
      return { id: q.id, selected: [] }
    }
    const custom = entry.custom.trim()
    return {
      id: q.id,
      selected: custom === '' || q.multiSelect ? [...entry.selected] : [],
      ...(custom ? { custom } : {}),
    }
  })
  emit('respondQuestion', answers)
}

function skipCurrent(): void {
  const q = currentQuestion.value
  if (props.busy || !q) return
  feedback.value = ''
  const nextDrafts: Record<string, DraftEntry> = {
    ...drafts.value,
    [q.id]: { selected: [], custom: '', skipped: true },
  }
  drafts.value = nextDrafts
  if (currentIndex.value < questions.value.length - 1) {
    currentIndex.value += 1
    return
  }
  submitAll(nextDrafts)
}

function continueOrSubmit(): void {
  const q = currentQuestion.value
  if (props.busy || !q) return
  if (!isDraftAnswered(drafts.value[q.id])) {
    feedback.value = '请选择一个选项或填写自定义答案。'
    return
  }
  feedback.value = ''
  if (currentIndex.value < questions.value.length - 1) {
    currentIndex.value += 1
    return
  }
  submitAll()
}

function approvePlan(): void {
  if (props.busy || !planReview.value) return
  emit('respondQuestion', [{ id: planReview.value.id, selected: [planReview.value.approveLabel] }])
}

function declinePlan(): void {
  if (props.busy || !planReview.value) return
  if (planReview.value.declineLabel) {
    emit('respondQuestion', [{ id: planReview.value.id, selected: [planReview.value.declineLabel] }])
    return
  }
  emit('cancelQuestion')
}
</script>

<template>
  <!-- Approval Card -->
  <div v-if="pendingApproval" class="bt-q" :style="themeStyle" data-testid="mais-approval-card">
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

  <!-- Plan Review Card (DSH native intent=plan-review) -->
  <div
    v-if="pendingQuestion && planReview"
    class="bt-q bt-q--plan"
    :style="themeStyle"
    data-testid="mais-question-card"
  >
    <div class="bt-q-strip">
      <span class="bt-q-dot" :class="{ 'is-busy': busy }" aria-hidden="true" />
      <span class="bt-q-strip-label">计划待审</span>
      <span v-if="pendingQuestion.state === 'continued'" class="bt-q-status-pill">已继续工作，仍可回答</span>
    </div>
    <div class="bt-q-plan-title">{{ planReview.question }}</div>
    <div
      v-if="planReview.detail"
      class="bt-q-plan-detail bt-md"
      v-html="renderSafeMarkdown(planReview.detail)"
      @click="handleMarkdownClick"
    />
    <div class="bt-q-foot">
      <button type="button" class="bt-q-btn" :disabled="busy" @click="declinePlan">
        要求修改
      </button>
      <button type="button" class="bt-q-submit" :disabled="busy" @click="approvePlan">
        {{ busy ? '提交中…' : '同意执行' }}
      </button>
    </div>
  </div>

  <!-- Ask-User Question Card (DSH native QuestionComposer style) -->
  <div
    v-else-if="pendingQuestion && currentQuestion"
    class="bt-q"
    :class="{ 'bt-q--minimized': minimized }"
    :style="themeStyle"
    data-testid="mais-question-card"
  >
    <header class="bt-q-head">
      <div class="bt-q-text">
        <span v-if="currentQuestion.header" class="bt-q-badge">{{ currentQuestion.header }}</span>
        <h4 v-else class="bt-q-title">{{ botName }} 想向你确认</h4>
        <div v-if="minimized" class="bt-q-prompt">{{ currentQuestion.question }}</div>
      </div>
      <div class="bt-q-head-actions">
        <span v-if="pendingQuestion.state === 'continued'" class="bt-q-status-pill">已继续工作，仍可回答</span>
        <button
          type="button"
          class="bt-q-icon-btn"
          :aria-label="minimized ? '展开问题卡片' : '收起问题卡片'"
          :title="minimized ? '展开问题卡片' : '收起问题卡片'"
          :aria-expanded="!minimized"
          :disabled="busy"
          @click="minimized = !minimized"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">
            {{ minimized ? 'expand_less' : 'expand_more' }}
          </span>
        </button>
        <button
          v-if="!hideHeaderClose && (allowCancelQuestion || pendingQuestion.state === 'continued')"
          type="button"
          class="bt-q-icon-btn"
          aria-label="放弃整组问题"
          title="放弃整组问题"
          :disabled="busy"
          @click="emit('cancelQuestion')"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
        </button>
      </div>
    </header>

    <template v-if="!minimized">
      <div class="bt-q-list">
        <div class="bt-q-prompt">{{ currentQuestion.question }}</div>
        <p v-if="currentQuestion.detail" class="bt-q-detail">{{ currentQuestion.detail }}</p>

        <button
          v-for="(opt, oidx) in (currentQuestion.options ?? [])"
          :key="opt.label"
          type="button"
          class="bt-q-opt"
          :role="currentQuestion.multiSelect ? 'checkbox' : 'radio'"
          :disabled="busy"
          :aria-checked="currentDraft.selected.includes(opt.label)"
          :aria-pressed="currentDraft.selected.includes(opt.label)"
          @click="toggleOption(currentQuestion, opt.label)"
        >
          <span v-if="currentQuestion.multiSelect" class="bt-check" :class="{ 'is-checked': currentDraft.selected.includes(opt.label) }">
            <span v-if="currentDraft.selected.includes(opt.label)" aria-hidden="true" class="material-symbols-outlined">check</span>
          </span>
          <span v-else class="bt-key">{{ oidx + 1 }}</span>
          <span class="bt-q-body">
            <span class="bt-q-line">
              <span class="bt-q-label">{{ parseRecommendedLabel(opt.label).label }}</span>
              <span v-if="parseRecommendedLabel(opt.label).recommended" class="bt-q-rec">推荐</span>
            </span>
            <span v-if="opt.description" class="bt-q-desc">{{ opt.description }}</span>
          </span>
        </button>

        <div
          class="bt-q-field"
          :class="{
            'is-active': currentDraft.custom !== '',
            'is-yielded': !currentQuestion.multiSelect && currentDraft.selected.length > 0 && (currentQuestion.options?.length ?? 0) > 0,
          }"
        >
          <span v-if="(currentQuestion.options?.length ?? 0) > 0 && currentQuestion.multiSelect" class="bt-check" :class="{ 'is-checked': currentDraft.custom.trim() !== '' }" aria-hidden="true">
            <span v-if="currentDraft.custom.trim() !== ''" class="material-symbols-outlined">check</span>
          </span>
          <span v-else-if="(currentQuestion.options?.length ?? 0) > 0" class="bt-key" aria-hidden="true">
            <span class="material-symbols-outlined" style="font-size: 13px;">edit</span>
          </span>
          <input
            :value="currentDraft.custom"
            type="text"
            :disabled="busy"
            :placeholder="(currentQuestion.options?.length ?? 0) > 0 ? '输入你的答案（补充说明）…' : '输入你的答案…'"
            class="bt-q-input"
            @input="updateCustom(currentQuestion, $event)"
            @keydown.enter.prevent="continueOrSubmit"
          />
        </div>
      </div>

      <footer class="bt-q-footer">
        <div v-if="questions.length > 1" class="bt-q-pager">
          <button
            type="button"
            class="bt-q-icon-btn"
            aria-label="上一题"
            :disabled="currentIndex === 0 || busy"
            @click="currentIndex -= 1; feedback = ''"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">chevron_left</span>
          </button>
          <span class="bt-q-progress">{{ currentIndex + 1 }} / {{ questions.length }}</span>
          <button
            type="button"
            class="bt-q-icon-btn"
            aria-label="下一题"
            :disabled="currentIndex === questions.length - 1 || busy"
            @click="currentIndex += 1; feedback = ''"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">chevron_right</span>
          </button>
        </div>
        <div v-if="feedback" class="bt-q-feedback" role="status">{{ feedback }}</div>
        <div class="bt-q-foot">
          <button v-if="!hideSkipButton" type="button" class="bt-q-btn" :disabled="busy" @click="skipCurrent">
            跳过
          </button>
          <button
            type="button"
            class="bt-q-submit"
            :disabled="busy || !isDraftAnswered(currentDraft)"
            @click="continueOrSubmit"
          >
            {{ busy ? '提交中…' : currentIndex < questions.length - 1 ? '下一题' : '提交' }}
          </button>
        </div>
      </footer>
    </template>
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

.bt-q--minimized {
  gap: 0;
  padding: 10px 14px;
}

.bt-q-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.bt-q-text {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bt-q-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.bt-q-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.64)));
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.bt-q-icon-btn:not(:disabled):hover {
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink, var(--color-studio-ink, #f2f2f2));
}

.bt-q-icon-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.bt-q-status-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--bt-accent, var(--color-studio-accent, #6567ce)) 16%, transparent);
  color: var(--bt-accent, var(--color-studio-accent, #6567ce));
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}

.bt-q-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.bt-q-detail {
  margin: 2px 0 4px;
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
  font-size: 13.5px;
  font-weight: 500;
  padding: 2px 2px 2px;
  line-height: 1.45;
}

.bt-q-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bt-q-opt {
  display: flex;
  align-items: flex-start;
  gap: 10px;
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
  opacity: 0.45;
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
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.64)));
  font-size: 12px;
  line-height: 22px;
  text-align: center;
}

.bt-check {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-top: 1px;
  border-radius: 6px;
  border: 1.5px solid var(--bt-line-2, rgba(255, 255, 255, 0.25));
  color: transparent;
}

.bt-check .material-symbols-outlined {
  font-size: 14px;
}

.bt-check.is-checked {
  background: var(--bt-accent, var(--color-studio-accent, #6567ce));
  border-color: var(--bt-accent, var(--color-studio-accent, #6567ce));
  color: var(--bt-accent-ink, #ffffff);
}

.bt-q-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.bt-q-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.bt-q-label {
  font-size: 13.5px;
  font-weight: 500;
}

.bt-q-rec {
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--bt-accent, var(--color-studio-accent, #6567ce)) 18%, transparent);
  color: var(--bt-accent, var(--color-studio-accent, #6567ce));
  font-size: 10.5px;
  font-weight: 600;
}

.bt-q-desc {
  font-size: 12px;
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.64)));
  line-height: 1.4;
}

.bt-q-field {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 4px;
  padding: 7px 10px;
  border-radius: 10px;
  border: 0.5px solid var(--bt-line-2, rgba(255, 255, 255, 0.14));
  transition: border-color 0.14s ease, opacity 0.14s ease;
}

.bt-q-field.is-active {
  border-color: var(--bt-accent, var(--color-studio-accent, #6567ce));
}

.bt-q-field.is-yielded {
  opacity: 0.7;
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

.bt-q-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.bt-q-pager {
  display: flex;
  align-items: center;
  gap: 4px;
}

.bt-q-progress {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.68)));
  min-width: 34px;
  text-align: center;
}

.bt-q-feedback {
  font-size: 12px;
  color: #f59e0b;
}

.bt-q-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-left: auto;
}

.bt-q-submit,
.bt-q-btn {
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: 999px;
  font: inherit;
  font-size: 13px;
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

.bt-q--plan {
  gap: 8px;
}

.bt-q-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--bt-ink-2, var(--color-studio-muted, rgba(242, 242, 242, 0.72)));
}

.bt-q-strip-label {
  letter-spacing: 0.02em;
}

.bt-q-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #f59e0b;
}

.bt-q-dot.is-busy {
  background: var(--bt-accent, var(--color-studio-accent, #6567ce));
}

.bt-q-plan-title {
  font-size: 14px;
  font-weight: 600;
}

.bt-q-plan-detail {
  max-height: 200px;
  overflow-y: auto;
  padding: 8px 10px;
  border-radius: 10px;
  background: rgba(0, 0, 0, 0.16);
  font-size: 12.5px;
  line-height: 1.5;
}
</style>
