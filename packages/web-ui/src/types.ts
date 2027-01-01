import type { HubNodeInfo, HubSessionSummary } from '@dsh-hub/protocol'

export type SessionStatusCategory = 'running' | 'pending' | 'error' | 'idle'

export interface ChatImageAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

export interface ToolCallEntry {
  readonly callId: string
  readonly name: string
  readonly argumentsRaw: string
  readonly status: 'running' | 'completed' | 'failed' | 'unconfirmed'
  readonly output?: string
  readonly isError?: boolean
  readonly attachments?: ChatAttachmentItem[]
}

export interface ChatAttachmentItem {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType?: string
  readonly size?: number
  readonly previewUrl?: string
  readonly attachmentRef?: ChatImageAttachmentRef
  readonly filePath?: string
}

export interface ChatTimelineNode {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'system-notice'
  readonly time: number
  readonly text: string
  readonly attachments?: ChatAttachmentItem[]
  readonly reasoning?: string
  readonly toolCalls?: ToolCallEntry[]
  readonly isStreaming?: boolean
  readonly turnEnded?: boolean
  readonly isSteer?: boolean
  readonly steerError?: string
  readonly steerPending?: boolean
  readonly noticeKind?: 'error' | 'max-tokens' | 'compaction'
  readonly questionReply?: {
    readonly callId?: string
    readonly items: ReadonlyArray<{
      readonly id: string
      readonly header?: string
      readonly question: string
      readonly answers: readonly string[]
      readonly skipped?: boolean
    }>
  }
}

export interface PendingApproval {
  readonly rpcId: string
  readonly approvalId: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
}

export interface AskQuestionOption {
  readonly label: string
  readonly description?: string
}

export interface AskQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly AskQuestionOption[]
  readonly multiSelect?: boolean
  readonly intent?: { readonly kind: 'plan-review'; readonly approve: string }
}

export interface PendingQuestion {
  readonly rpcId?: string
  readonly callId?: string
  readonly sessionId: string
  readonly state?: 'open' | 'continued'
  readonly questions: readonly AskQuestionItem[]
}

export interface QueuedMessageItem {
  readonly id: string
  readonly placement: 'queued' | 'steering' | 'context'
  readonly text: string
  readonly rpcId?: string
  readonly pending?: boolean
}

export interface BotGoalState {
  readonly id: string
  readonly revision: number
  readonly objective: string
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
  readonly activation?: 'armed' | 'disarmed'
  readonly blockedReason?: { readonly code: string; readonly message: string }
  readonly roundsStarted?: number
  readonly maxGoalRounds?: number
}

export interface BackgroundJobItem {
  readonly id: string
  readonly kind?: string
  readonly command?: string
  readonly status: string
}

export interface TodoEntry {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

export interface ModelOptionInfo {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly modelName: string
  readonly description?: string
}

export interface SessionModelsSnapshot {
  readonly current: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly routable: boolean
  readonly groups: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly models: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly description?: string
      readonly reasoning?: {
        readonly efforts: ReadonlyArray<{ readonly id: string; readonly name: string }>
        readonly defaultEffort?: string
      }
    }>
  }>
}

export interface AgentPresetItem {
  readonly id: string
  readonly name?: string
  readonly isDefault?: boolean
  readonly broken?: string
}

export interface DirectoryListing {
  readonly path: string
  readonly ancestors: readonly string[]
  readonly home: string
  readonly entries: ReadonlyArray<{ readonly name: string; readonly path: string; readonly hidden?: boolean }>
}

export interface HubSessionView extends HubSessionSummary {
  /** Composite UI key `${serverId}::${sessionId}`. */
  readonly key: string
  readonly icon: string
  readonly category: string
  readonly modelLabel: string
  readonly summaryText: string
  readonly lastMessageText?: string
  readonly lastMessageAt?: number
  readonly stepLabel: string
  readonly lastError?: string
  readonly statusCategory: SessionStatusCategory
  readonly pendingApproval?: PendingApproval
  readonly pendingQuestion?: PendingQuestion
  readonly queue: QueuedMessageItem[]
  readonly goal?: BotGoalState | null
  readonly jobs: BackgroundJobItem[]
  readonly todos: TodoEntry[]
  readonly messages: ChatTimelineNode[]
  readonly hasMoreHistory: boolean
  readonly earliestSeq?: number
  readonly historyLoaded: boolean
  readonly historyLoading?: boolean
  readonly historyError?: string
  readonly models?: SessionModelsSnapshot
  readonly presets?: ReadonlyArray<{ readonly id: string; readonly name?: string; readonly broken?: string }>
}

export interface CoordinatorMessage {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly attachments?: readonly ChatAttachmentItem[]
  readonly badge?: string
  readonly thinkingAgent?: string
  readonly mentionState?: 'thinking' | 'done' | 'pending' | 'error'
  readonly shareId?: string
  readonly promptText?: string
  readonly baselineSeq?: number
  readonly mentions?: readonly string[]
  readonly sessionTarget?: { readonly serverId: string; readonly sessionId: string }
  readonly time: number
  readonly isSteer?: boolean
  readonly steerError?: string
  readonly steerPending?: boolean
}

export interface PublicUserView {
  readonly username: string
  readonly displayName: string
  readonly role: 'admin' | 'user'
  readonly createdAt: string
  readonly updatedAt: string
}

export interface AuthStatusResponse {
  readonly authEnabled: boolean
  readonly userAuthEnabled: boolean
  readonly hasUsers: boolean
  readonly requiresLogin: boolean
  readonly user: PublicUserView | null
}

export type { HubNodeInfo, HubSessionSummary }
