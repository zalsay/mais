import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { openPrivateSqlite } from './private-sqlite.js'

export type GroupScopeKind = 'auto' | 'host' | 'members' | 'all'
export type GroupRoundStatus = 'queued' | 'planning' | 'collecting' | 'summarizing' | 'completed' | 'ended' | 'failed'
export type GroupHostTurnKind = 'plan' | 'append_plan' | 'followup_or_summary' | 'summary'
export type GroupCallStatus = 'pending' | 'waiting_idle' | 'dispatched' | 'replied' | 'timeout' | 'offline' | 'stopped' | 'unconfirmed'
export type GroupCallOrigin = 'initial' | 'followup' | 'user_append'
export type GroupMessageKind = 'text' | 'call_card' | 'summary'

export interface GroupModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface GroupRecord {
  readonly groupId: string
  readonly creatorOwner: string
  readonly runtimeOwner: string
  readonly name: string
  readonly hostSessionId: string
  readonly hostCwd?: string
  readonly hostAgentPreset?: string
  readonly hostModel?: GroupModelSelection
  readonly hostGeneration: number
  readonly pinned: boolean
  readonly memberVersion: number
  readonly lastActivityAt: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface GroupMemberRecord {
  readonly memberId: string
  readonly groupId: string
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
  readonly contextMode: 'original' | 'dedicated'
  readonly label: string
  readonly role?: string
  readonly position: number
  readonly active: boolean
  readonly createdAt: number
}

export interface GroupRoundRecord {
  readonly roundId: string
  readonly groupId: string
  readonly clientMessageId: string
  readonly userMessageId: string
  readonly userText: string
  readonly scopeKind: GroupScopeKind
  readonly scopeMemberIds: readonly string[]
  readonly quoteMessageIds: readonly string[]
  readonly status: GroupRoundStatus
  readonly batch: number
  readonly autoFollowupUsed: boolean
  readonly version: number
  readonly summaryVersion: number
  readonly hasLateReplies: boolean
  readonly activeHostTurnId?: string
  readonly hostTurnKind?: GroupHostTurnKind
  readonly hostRequestId?: string
  readonly hostBaselineSeq?: number
  readonly hostPrompt?: string
  readonly failureReason?: string
  readonly createdAt: number
  readonly startedAt?: number
  readonly endedAt?: number
  readonly updatedAt: number
}

export interface GroupCallRecord {
  readonly callId: string
  readonly groupId: string
  readonly roundId: string
  readonly batch: number
  readonly memberId: string
  readonly memberLabel: string
  readonly role?: string
  readonly question: string
  readonly quoteMessageIds: readonly string[]
  readonly origin: GroupCallOrigin
  readonly status: GroupCallStatus
  readonly requestId: string
  readonly dispatchId?: string
  readonly deadlineAt: number
  readonly memberReplyMessageId?: string
  readonly dispatchedAt?: number
  readonly repliedAt?: number
  readonly late: boolean
  readonly failureNote?: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface GroupQuotePreview {
  readonly messageId: string
  readonly authorLabel: string
  readonly textPreview: string
}

export interface GroupMessageRecord {
  readonly id: string
  readonly groupId: string
  readonly seq: number
  readonly authorKind: 'user' | 'host' | 'member' | 'system'
  readonly memberId?: string
  readonly authorLabel: string
  readonly roleLabel?: string
  readonly kind: GroupMessageKind
  readonly text: string
  readonly roundId?: string
  readonly callId?: string
  readonly callIds: readonly string[]
  readonly questionPreview?: string
  readonly quoteMessageIds: readonly string[]
  readonly quoteSnapshot: readonly GroupQuotePreview[]
  readonly late: boolean
  readonly summaryVersion?: number
  readonly createdAt: number
}

export interface GroupStreamEvent {
  readonly seq: number
  readonly type: string
  readonly [key: string]: unknown
}

interface Row {
  [key: string]: unknown
}

function str(value: unknown): string {
  return String(value)
}

function strOr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function num(value: unknown): number {
  return Number(value)
}

function bool(value: unknown): boolean {
  return Number(value) === 1
}

function parseJsonArray<T = string>(value: unknown): T[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function mapGroup(row: Row): GroupRecord {
  const model = typeof row['host_model_json'] === 'string' && row['host_model_json']
    ? JSON.parse(row['host_model_json'] as string) as GroupModelSelection
    : undefined
  return {
    groupId: str(row['group_id']),
    creatorOwner: str(row['creator_owner']),
    runtimeOwner: str(row['runtime_owner']),
    name: str(row['name']),
    hostSessionId: str(row['host_session_id']),
    ...(strOr(row['host_cwd']) ? { hostCwd: str(row['host_cwd']) } : {}),
    ...(strOr(row['host_agent_preset']) ? { hostAgentPreset: str(row['host_agent_preset']) } : {}),
    ...(model ? { hostModel: model } : {}),
    hostGeneration: num(row['host_generation']),
    pinned: bool(row['pinned']),
    memberVersion: num(row['member_version']),
    lastActivityAt: num(row['last_activity_at']),
    createdAt: num(row['created_at']),
    updatedAt: num(row['updated_at']),
  }
}

function mapMember(row: Row): GroupMemberRecord {
  return {
    memberId: str(row['member_id']),
    groupId: str(row['group_id']),
    shareId: str(row['share_id']),
    serverId: str(row['server_id']),
    sessionId: str(row['session_id']),
    contextMode: row['context_mode'] === 'dedicated' ? 'dedicated' : 'original',
    label: str(row['label']),
    ...(strOr(row['role_label']) ? { role: str(row['role_label']) } : {}),
    position: num(row['position']),
    active: bool(row['active']),
    createdAt: num(row['created_at']),
  }
}

function mapRound(row: Row): GroupRoundRecord {
  return {
    roundId: str(row['round_id']),
    groupId: str(row['group_id']),
    clientMessageId: str(row['client_message_id']),
    userMessageId: str(row['user_message_id']),
    userText: str(row['user_text']),
    scopeKind: str(row['scope_kind']) as GroupScopeKind,
    scopeMemberIds: parseJsonArray<string>(row['scope_member_ids_json']),
    quoteMessageIds: parseJsonArray<string>(row['quote_message_ids_json']),
    status: str(row['status']) as GroupRoundStatus,
    batch: num(row['batch']),
    autoFollowupUsed: bool(row['auto_followup_used']),
    version: num(row['version']),
    summaryVersion: num(row['summary_version']),
    hasLateReplies: bool(row['has_late_replies']),
    ...(strOr(row['active_host_turn_id']) ? { activeHostTurnId: str(row['active_host_turn_id']) } : {}),
    ...(strOr(row['host_turn_kind']) ? { hostTurnKind: str(row['host_turn_kind']) as GroupHostTurnKind } : {}),
    ...(strOr(row['host_request_id']) ? { hostRequestId: str(row['host_request_id']) } : {}),
    ...(row['host_baseline_seq'] !== null && row['host_baseline_seq'] !== undefined ? { hostBaselineSeq: num(row['host_baseline_seq']) } : {}),
    ...(strOr(row['host_prompt']) ? { hostPrompt: str(row['host_prompt']) } : {}),
    ...(strOr(row['failure_reason']) ? { failureReason: str(row['failure_reason']) } : {}),
    createdAt: num(row['created_at']),
    ...(row['started_at'] !== null && row['started_at'] !== undefined ? { startedAt: num(row['started_at']) } : {}),
    ...(row['ended_at'] !== null && row['ended_at'] !== undefined ? { endedAt: num(row['ended_at']) } : {}),
    updatedAt: num(row['updated_at']),
  }
}

function mapCall(row: Row): GroupCallRecord {
  return {
    callId: str(row['call_id']),
    groupId: str(row['group_id']),
    roundId: str(row['round_id']),
    batch: num(row['batch']),
    memberId: str(row['member_id']),
    memberLabel: str(row['member_label']),
    ...(strOr(row['role_label']) ? { role: str(row['role_label']) } : {}),
    question: str(row['question']),
    quoteMessageIds: parseJsonArray<string>(row['quote_message_ids_json']),
    origin: str(row['origin']) as GroupCallOrigin,
    status: str(row['status']) as GroupCallStatus,
    requestId: str(row['request_id']),
    ...(strOr(row['dispatch_id']) ? { dispatchId: str(row['dispatch_id']) } : {}),
    deadlineAt: num(row['deadline_at']),
    ...(strOr(row['member_reply_message_id']) ? { memberReplyMessageId: str(row['member_reply_message_id']) } : {}),
    ...(row['dispatched_at'] !== null && row['dispatched_at'] !== undefined ? { dispatchedAt: num(row['dispatched_at']) } : {}),
    ...(row['replied_at'] !== null && row['replied_at'] !== undefined ? { repliedAt: num(row['replied_at']) } : {}),
    late: bool(row['late']),
    ...(strOr(row['failure_note']) ? { failureNote: str(row['failure_note']) } : {}),
    createdAt: num(row['created_at']),
    updatedAt: num(row['updated_at']),
  }
}

function mapMessage(row: Row): GroupMessageRecord {
  return {
    id: str(row['id']),
    groupId: str(row['group_id']),
    seq: num(row['seq']),
    authorKind: str(row['author_kind']) as GroupMessageRecord['authorKind'],
    ...(strOr(row['member_id']) ? { memberId: str(row['member_id']) } : {}),
    authorLabel: str(row['author_label']),
    ...(strOr(row['role_label']) ? { roleLabel: str(row['role_label']) } : {}),
    kind: str(row['kind']) as GroupMessageKind,
    text: str(row['text']),
    ...(strOr(row['round_id']) ? { roundId: str(row['round_id']) } : {}),
    ...(strOr(row['call_id']) ? { callId: str(row['call_id']) } : {}),
    callIds: parseJsonArray<string>(row['call_ids_json']),
    ...(strOr(row['question_preview']) ? { questionPreview: str(row['question_preview']) } : {}),
    quoteMessageIds: parseJsonArray<string>(row['quote_message_ids_json']),
    quoteSnapshot: parseJsonArray<GroupQuotePreview>(row['quote_snapshot_json']),
    late: bool(row['late']),
    ...(row['summary_version'] !== null && row['summary_version'] !== undefined ? { summaryVersion: num(row['summary_version']) } : {}),
    createdAt: num(row['created_at']),
  }
}

const ACTIVE_ROUND_STATUSES = ['queued', 'planning', 'collecting', 'summarizing'] as const
export function isActiveHostRoundStatus(status: GroupRoundStatus): boolean {
  return status === 'planning' || status === 'collecting' || status === 'summarizing'
}

export interface NewMemberInput {
  readonly memberId?: string
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
  readonly contextMode: 'original' | 'dedicated'
  readonly label: string
  readonly role?: string
}

export interface NewCallInput {
  readonly memberId: string
  readonly question: string
  readonly quoteMessageIds: readonly string[]
  readonly origin: GroupCallOrigin
}

export class GroupChatStore {
  private txDepth = 0
  private closed = false

  static async open(path: string): Promise<GroupChatStore> {
    const db = await openPrivateSqlite(path)
    try { return new GroupChatStore(db) }
    catch (error) { db.close(); throw error }
  }

  private constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mais_groups (
        group_id TEXT PRIMARY KEY,
        creator_owner TEXT NOT NULL,
        runtime_owner TEXT NOT NULL,
        name TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        host_cwd TEXT,
        host_agent_preset TEXT,
        host_model_json TEXT,
        host_generation INTEGER NOT NULL DEFAULT 1,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        member_version INTEGER NOT NULL DEFAULT 1,
        last_activity_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_mais_groups_creator ON mais_groups (creator_owner, pinned DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mais_groups_runtime ON mais_groups (runtime_owner, pinned DESC, last_activity_at DESC);

      CREATE TABLE IF NOT EXISTS mais_group_members (
        member_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        share_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        context_mode TEXT NOT NULL CHECK (context_mode IN ('original', 'dedicated')),
        label TEXT NOT NULL,
        role_label TEXT,
        position INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mais_group_members_target ON mais_group_members (group_id, server_id, session_id) WHERE active = 1;
      CREATE INDEX IF NOT EXISTS idx_mais_group_members_group ON mais_group_members (group_id, position);

      CREATE TABLE IF NOT EXISTS mais_group_rounds (
        round_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        user_text TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('auto', 'host', 'members', 'all')),
        scope_member_ids_json TEXT NOT NULL DEFAULT '[]',
        quote_message_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK (status IN ('queued', 'planning', 'collecting', 'summarizing', 'completed', 'ended', 'failed')),
        batch INTEGER NOT NULL DEFAULT 0,
        auto_followup_used INTEGER NOT NULL DEFAULT 0 CHECK (auto_followup_used IN (0, 1)),
        version INTEGER NOT NULL DEFAULT 1,
        summary_version INTEGER NOT NULL DEFAULT 0,
        has_late_replies INTEGER NOT NULL DEFAULT 0 CHECK (has_late_replies IN (0, 1)),
        active_host_turn_id TEXT,
        host_turn_kind TEXT CHECK (host_turn_kind IN ('plan', 'append_plan', 'followup_or_summary', 'summary')),
        host_request_id TEXT,
        host_baseline_seq INTEGER,
        host_prompt TEXT,
        failure_reason TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        updated_at INTEGER NOT NULL,
        UNIQUE (group_id, client_message_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_mais_group_rounds_group ON mais_group_rounds (group_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS mais_group_calls (
        call_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        round_id TEXT NOT NULL,
        batch INTEGER NOT NULL,
        member_id TEXT NOT NULL,
        member_label TEXT NOT NULL,
        role_label TEXT,
        question TEXT NOT NULL,
        quote_message_ids_json TEXT NOT NULL DEFAULT '[]',
        origin TEXT NOT NULL CHECK (origin IN ('initial', 'followup', 'user_append')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'waiting_idle', 'dispatched', 'replied', 'timeout', 'offline', 'stopped', 'unconfirmed')),
        request_id TEXT NOT NULL UNIQUE,
        dispatch_id TEXT,
        deadline_at INTEGER NOT NULL,
        member_reply_message_id TEXT,
        dispatched_at INTEGER,
        replied_at INTEGER,
        late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
        failure_note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mais_group_calls_reply_msg ON mais_group_calls (member_reply_message_id) WHERE member_reply_message_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_mais_group_calls_round ON mais_group_calls (round_id, batch, created_at);
      CREATE INDEX IF NOT EXISTS idx_mais_group_calls_pending ON mais_group_calls (status, deadline_at);

      CREATE TABLE IF NOT EXISTS mais_group_messages (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'host', 'member', 'system')),
        member_id TEXT,
        author_label TEXT NOT NULL,
        role_label TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('text', 'call_card', 'summary')),
        text TEXT NOT NULL,
        round_id TEXT,
        call_id TEXT,
        call_ids_json TEXT NOT NULL DEFAULT '[]',
        question_preview TEXT,
        quote_message_ids_json TEXT NOT NULL DEFAULT '[]',
        quote_snapshot_json TEXT NOT NULL DEFAULT '[]',
        late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
        summary_version INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (group_id, seq)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mais_group_messages_call ON mais_group_messages (call_id) WHERE call_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_mais_group_messages_group_seq ON mais_group_messages (group_id, seq DESC);

      CREATE TABLE IF NOT EXISTS mais_group_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_mais_group_events_group_id ON mais_group_events (group_id, id);
      CREATE INDEX IF NOT EXISTS idx_mais_groups_host_session ON mais_groups (host_session_id);
    `)
    const roundCols = db.prepare('PRAGMA table_info(mais_group_rounds)').all() as Array<{ name: string }>
    if (!roundCols.some(col => col.name === 'host_prompt')) {
      db.exec('ALTER TABLE mais_group_rounds ADD COLUMN host_prompt TEXT;')
    }
  }

  private touchedGroups = new Set<string>()
  onCommit: ((groupIds: readonly string[]) => void) | undefined

  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn()
    this.touchedGroups.clear()
    this.db.exec('BEGIN IMMEDIATE')
    this.txDepth++
    let committed = false
    try {
      const result = fn()
      this.db.exec('COMMIT')
      committed = true
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    } finally {
      this.txDepth--
      const touched = [...this.touchedGroups]
      this.touchedGroups.clear()
      if (committed && touched.length > 0 && this.onCommit) this.onCommit(touched)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private all(sql: string, ...params: Array<string | number | null>): Row[] {
    return this.db.prepare(sql).all(...params) as unknown as Row[]
  }

  private get(sql: string, ...params: Array<string | number | null>): Row | undefined {
    return this.db.prepare(sql).get(...params) as unknown as Row | undefined
  }

  private run(sql: string, ...params: Array<string | number | null>): number {
    return Number(this.db.prepare(sql).run(...params).changes)
  }

  private appendEventRaw(groupId: string, type: string, payload: Record<string, unknown>, now = Date.now()): void {
    this.db.prepare('INSERT INTO mais_group_events (group_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(groupId, type, JSON.stringify(payload), now)
    this.touchedGroups.add(groupId)
  }

  private emitGroupRaw(groupId: string, now = Date.now()): void {
    const group = this.getGroup(groupId)
    if (!group) return
    this.appendEventRaw(groupId, 'group', { group, members: this.listMembers(groupId) }, now)
  }

  private emitRoundRaw(roundId: string, now = Date.now()): void {
    const round = this.getRound(roundId)
    if (round) this.appendEventRaw(round.groupId, 'round', { round }, now)
  }

  private emitCallRaw(callId: string, now = Date.now()): void {
    const call = this.getCall(callId)
    if (call) this.appendEventRaw(call.groupId, 'call', { call }, now)
  }

  private emitMessageRaw(messageId: string, now = Date.now()): void {
    const row = this.get('SELECT * FROM mais_group_messages WHERE id = ?', messageId)
    if (row) {
      const message = mapMessage(row)
      this.appendEventRaw(message.groupId, 'message', { message }, now)
    }
  }

  private touchGroupRaw(groupId: string, now: number): void {
    this.run('UPDATE mais_groups SET last_activity_at = MAX(last_activity_at, ?), updated_at = ? WHERE group_id = ?', now, now, groupId)
  }

  private buildQuoteSnapshot(groupId: string, messageIds: readonly string[]): GroupQuotePreview[] {
    const out: GroupQuotePreview[] = []
    for (const id of messageIds.slice(0, 20)) {
      const row = this.get('SELECT id, author_label, text FROM mais_group_messages WHERE group_id = ? AND id = ?', groupId, id)
      if (!row) continue
      out.push({ messageId: str(row['id']), authorLabel: str(row['author_label']), textPreview: str(row['text']).slice(0, 120) })
    }
    return out
  }

  private insertMessageRaw(input: {
    groupId: string
    authorKind: GroupMessageRecord['authorKind']
    authorLabel: string
    roleLabel?: string
    kind: GroupMessageKind
    text: string
    roundId?: string
    callId?: string
    callIds?: readonly string[]
    questionPreview?: string
    memberId?: string
    quoteMessageIds?: readonly string[]
    late?: boolean
    summaryVersion?: number
    id?: string
    now: number
  }): GroupMessageRecord {
    const seqRow = this.get('SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM mais_group_messages WHERE group_id = ?', input.groupId)
    const seq = num(seqRow?.['nextSeq'])
    const id = input.id ?? `gm_${randomUUID().replace(/-/g, '')}`
    const quoteIds = input.quoteMessageIds ?? []
    this.db.prepare(`INSERT INTO mais_group_messages (
      id, group_id, seq, author_kind, member_id, author_label, role_label, kind, text, round_id, call_id,
      call_ids_json, question_preview, quote_message_ids_json, quote_snapshot_json, late, summary_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, input.groupId, seq, input.authorKind, input.memberId ?? null, input.authorLabel, input.roleLabel ?? null,
      input.kind, input.text, input.roundId ?? null, input.callId ?? null, JSON.stringify(input.callIds ?? []),
      input.questionPreview ?? null, JSON.stringify(quoteIds),
      JSON.stringify(this.buildQuoteSnapshot(input.groupId, quoteIds)), input.late ? 1 : 0,
      input.summaryVersion ?? null, input.now,
    )
    return mapMessage(this.get('SELECT * FROM mais_group_messages WHERE id = ?', id)!)
  }

  getGroup(groupId: string): GroupRecord | undefined {
    const row = this.get('SELECT * FROM mais_groups WHERE group_id = ?', groupId)
    return row ? mapGroup(row) : undefined
  }

  listGroupsByCreator(creatorOwner: string): GroupRecord[] {
    return this.all('SELECT * FROM mais_groups WHERE creator_owner = ? ORDER BY pinned DESC, last_activity_at DESC, created_at DESC', creatorOwner)
      .map(mapGroup)
  }

  listGroupsForIdentity(creatorOwner: string, runtimeOwner: string): GroupRecord[] {
    return this.all(
      'SELECT * FROM mais_groups WHERE creator_owner = ? OR runtime_owner = ? ORDER BY pinned DESC, last_activity_at DESC, created_at DESC',
      creatorOwner,
      runtimeOwner,
    ).map(mapGroup)
  }

  createGroup(group: GroupRecord, members: readonly NewMemberInput[]): { group: GroupRecord; members: GroupMemberRecord[] } {
    return this.tx(() => {
      this.db.prepare(`INSERT INTO mais_groups (
        group_id, creator_owner, runtime_owner, name, host_session_id, host_cwd, host_agent_preset,
        host_model_json, host_generation, pinned, member_version, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(
        group.groupId, group.creatorOwner, group.runtimeOwner, group.name, group.hostSessionId,
        group.hostCwd ?? null, group.hostAgentPreset ?? null, group.hostModel ? JSON.stringify(group.hostModel) : null,
        group.hostGeneration, group.pinned ? 1 : 0, group.lastActivityAt, group.createdAt, group.updatedAt,
      )
      members.forEach((member, index) => {
        this.insertMemberRaw(group.groupId, member, index + 1, group.createdAt)
      })
      this.emitGroupRaw(group.groupId, group.createdAt)
      return { group: this.getGroup(group.groupId)!, members: this.listMembers(group.groupId) }
    })
  }

  private insertMemberRaw(groupId: string, member: NewMemberInput, position: number, now: number): string {
    const memberId = member.memberId ?? `mem_${randomUUID().replace(/-/g, '')}`
    this.db.prepare(`INSERT INTO mais_group_members (
      member_id, group_id, share_id, server_id, session_id, context_mode, label, role_label, position, active, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`).run(
      memberId, groupId, member.shareId, member.serverId, member.sessionId, member.contextMode,
      member.label, member.role ?? null, position, now,
    )
    return memberId
  }

  listMembers(groupId: string, includeInactive = false): GroupMemberRecord[] {
    const rows = includeInactive
      ? this.all('SELECT * FROM mais_group_members WHERE group_id = ? ORDER BY position ASC, created_at ASC', groupId)
      : this.all('SELECT * FROM mais_group_members WHERE group_id = ? AND active = 1 ORDER BY position ASC, created_at ASC', groupId)
    return rows.map(mapMember)
  }

  getMember(memberId: string): GroupMemberRecord | undefined {
    const row = this.get('SELECT * FROM mais_group_members WHERE member_id = ?', memberId)
    return row ? mapMember(row) : undefined
  }

  updateGroup(groupId: string, patch: { readonly name?: string; readonly pinned?: boolean }): GroupRecord | undefined {
    return this.tx(() => {
      const current = this.getGroup(groupId)
      if (!current) return undefined
      const now = Date.now()
      this.run('UPDATE mais_groups SET name = ?, pinned = ?, updated_at = ? WHERE group_id = ?',
        patch.name ?? current.name, (patch.pinned ?? current.pinned) ? 1 : 0, now, groupId)
      this.emitGroupRaw(groupId, now)
      return this.getGroup(groupId)
    })
  }

  updateHostBinding(groupId: string, binding: {
    readonly hostSessionId: string
    readonly hostCwd?: string
    readonly hostAgentPreset?: string
    readonly hostModel?: GroupModelSelection
  }): GroupRecord | undefined {
    return this.tx(() => {
      const current = this.getGroup(groupId)
      if (!current) return undefined
      const now = Date.now()
      this.run(`UPDATE mais_groups SET host_session_id = ?, host_cwd = ?, host_agent_preset = ?,
        host_model_json = ?, host_generation = host_generation + 1, updated_at = ? WHERE group_id = ?`,
      binding.hostSessionId, binding.hostCwd ?? current.hostCwd ?? null, binding.hostAgentPreset ?? current.hostAgentPreset ?? null,
      binding.hostModel ? JSON.stringify(binding.hostModel) : (current.hostModel ? JSON.stringify(current.hostModel) : null), now, groupId)
      this.emitGroupRaw(groupId, now)
      return this.getGroup(groupId)
    })
  }

  addMembers(groupId: string, additions: readonly NewMemberInput[]): GroupMemberRecord[] {
    return this.tx(() => {
      const posRow = this.get('SELECT COALESCE(MAX(position), 0) AS maxPos FROM mais_group_members WHERE group_id = ?', groupId)
      let position = num(posRow?.['maxPos'])
      const now = Date.now()
      for (const addition of additions) {
        position++
        this.insertMemberRaw(groupId, addition, position, now)
      }
      this.run('UPDATE mais_groups SET member_version = member_version + 1, last_activity_at = ?, updated_at = ? WHERE group_id = ?', now, now, groupId)
      this.emitGroupRaw(groupId, now)
      return this.listMembers(groupId)
    })
  }

  removeMember(groupId: string, memberId: string): { members: GroupMemberRecord[]; calls: GroupCallRecord[] } {
    return this.tx(() => {
      const now = Date.now()
      this.run('UPDATE mais_group_members SET active = 0 WHERE group_id = ? AND member_id = ?', groupId, memberId)
      const activeCalls = this.all(`SELECT * FROM mais_group_calls WHERE group_id = ? AND member_id = ? AND status IN ('pending', 'waiting_idle', 'dispatched')`, groupId, memberId)
        .map(mapCall)
      for (const call of activeCalls) {
        this.updateCallRaw(call.callId, { status: 'stopped', failureNote: '成员已移出群，停止派单与回收' }, now)
      }
      this.run('UPDATE mais_groups SET member_version = member_version + 1, last_activity_at = ?, updated_at = ? WHERE group_id = ?', now, now, groupId)
      this.emitGroupRaw(groupId, now)
      return {
        members: this.listMembers(groupId),
        calls: activeCalls.map(call => this.getCall(call.callId)!).filter(Boolean),
      }
    })
  }

  getRound(roundId: string): GroupRoundRecord | undefined {
    const row = this.get('SELECT * FROM mais_group_rounds WHERE round_id = ?', roundId)
    return row ? mapRound(row) : undefined
  }

  getRoundByClientMessageId(groupId: string, clientMessageId: string): GroupRoundRecord | undefined {
    const row = this.get('SELECT * FROM mais_group_rounds WHERE group_id = ? AND client_message_id = ?', groupId, clientMessageId)
    return row ? mapRound(row) : undefined
  }

  getActiveHostRound(groupId: string): GroupRoundRecord | undefined {
    const row = this.get(`SELECT * FROM mais_group_rounds WHERE group_id = ? AND status IN ('planning', 'collecting', 'summarizing')
      ORDER BY created_at ASC, rowid ASC LIMIT 1`, groupId)
    return row ? mapRound(row) : undefined
  }

  listQueuedRounds(groupId: string): GroupRoundRecord[] {
    return this.all(`SELECT * FROM mais_group_rounds WHERE group_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC`, groupId)
      .map(mapRound)
  }

  listRecentRounds(groupId: string, limit = 80): GroupRoundRecord[] {
    return this.all(`SELECT * FROM mais_group_rounds WHERE group_id = ? AND (
      status IN ('queued', 'planning', 'collecting', 'summarizing') OR round_id IN (
        SELECT round_id FROM mais_group_rounds WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
    ) ORDER BY created_at ASC, rowid ASC`, groupId, groupId, limit).map(mapRound)
  }

  listRoundsByStatuses(statuses: readonly GroupRoundStatus[]): GroupRoundRecord[] {
    if (!statuses.length) return []
    const placeholders = statuses.map(() => '?').join(', ')
    return this.all(`SELECT * FROM mais_group_rounds WHERE status IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`,
      ...statuses).map(mapRound)
  }

  createRoundWithUserMessage(input: {
    readonly groupId: string
    readonly clientMessageId: string
    readonly userText: string
    readonly scopeKind: GroupScopeKind
    readonly scopeMemberIds: readonly string[]
    readonly quoteMessageIds: readonly string[]
    readonly label: string
    readonly queueIfBusy: boolean
  }): { round: GroupRoundRecord; deduped: boolean } {
    return this.tx(() => {
      const existing = this.getRoundByClientMessageId(input.groupId, input.clientMessageId)
      if (existing) return { round: existing, deduped: true }
      const now = Date.now()
      const hasActive = this.getActiveHostRound(input.groupId) !== undefined
      const directMembers = input.scopeKind === 'members' && input.scopeMemberIds.length > 0
      const status: GroupRoundStatus = input.queueIfBusy && hasActive
        ? 'queued'
        : (directMembers ? 'collecting' : 'planning')
      const roundId = `rnd_${randomUUID().replace(/-/g, '')}`
      const message = this.insertMessageRaw({
        groupId: input.groupId, authorKind: 'user', authorLabel: input.label, kind: 'text',
        text: input.userText, roundId, quoteMessageIds: input.quoteMessageIds, now,
      })
      this.db.prepare(`INSERT INTO mais_group_rounds (
        round_id, group_id, client_message_id, user_message_id, user_text, scope_kind,
        scope_member_ids_json, quote_message_ids_json, status, batch, auto_followup_used, version,
        summary_version, has_late_replies, created_at, started_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, 0, 0, ?, ?, ?)`).run(
        roundId, input.groupId, input.clientMessageId, message.id, input.userText, input.scopeKind,
        JSON.stringify(input.scopeMemberIds), JSON.stringify(input.quoteMessageIds), status, now,
        status === 'queued' ? null : now, now,
      )
      this.touchGroupRaw(input.groupId, now)
      this.emitMessageRaw(message.id, now)
      this.emitRoundRaw(roundId, now)
      this.emitGroupRaw(input.groupId, now)
      return { round: this.getRound(roundId)!, deduped: false }
    })
  }

  promoteNextQueuedRound(groupId: string): GroupRoundRecord | undefined {
    return this.tx(() => {
      if (this.getActiveHostRound(groupId)) return undefined
      const next = this.listQueuedRounds(groupId)[0]
      if (!next) return undefined
      const now = Date.now()
      const nextStatus: GroupRoundStatus = next.scopeKind === 'members' && next.scopeMemberIds.length > 0
        ? 'collecting'
        : 'planning'
      this.updateRoundRaw(next.roundId, { status: nextStatus, startedAt: now }, now)
      return this.getRound(next.roundId)
    })
  }

  updateRoundRaw(roundId: string, patch: {
    readonly status?: GroupRoundStatus
    readonly batch?: number
    readonly autoFollowupUsed?: boolean
    readonly summaryVersion?: number
    readonly hasLateReplies?: boolean
    readonly activeHostTurnId?: string | null
    readonly hostTurnKind?: GroupHostTurnKind | null
    readonly hostRequestId?: string | null
    readonly hostBaselineSeq?: number | null
    readonly hostPrompt?: string | null
    readonly failureReason?: string | null
    readonly startedAt?: number | null
    readonly endedAt?: number | null
  }, now = Date.now()): void {
    const cur = this.getRound(roundId)
    if (!cur) return
    this.run(`UPDATE mais_group_rounds SET status = ?, batch = ?, auto_followup_used = ?, version = version + 1,
      summary_version = ?, has_late_replies = ?, active_host_turn_id = ?, host_turn_kind = ?, host_request_id = ?,
      host_baseline_seq = ?, host_prompt = ?, failure_reason = ?, started_at = ?, ended_at = ?, updated_at = ? WHERE round_id = ?`,
    patch.status ?? cur.status, patch.batch ?? cur.batch, (patch.autoFollowupUsed ?? cur.autoFollowupUsed) ? 1 : 0,
    patch.summaryVersion ?? cur.summaryVersion, (patch.hasLateReplies ?? cur.hasLateReplies) ? 1 : 0,
    patch.activeHostTurnId !== undefined ? patch.activeHostTurnId : (cur.activeHostTurnId ?? null),
    patch.hostTurnKind !== undefined ? patch.hostTurnKind : (cur.hostTurnKind ?? null),
    patch.hostRequestId !== undefined ? patch.hostRequestId : (cur.hostRequestId ?? null),
    patch.hostBaselineSeq !== undefined ? patch.hostBaselineSeq : (cur.hostBaselineSeq ?? null),
    patch.hostPrompt !== undefined ? patch.hostPrompt : (cur.hostPrompt ?? null),
    patch.failureReason !== undefined ? patch.failureReason : (cur.failureReason ?? null),
    patch.startedAt !== undefined ? patch.startedAt : (cur.startedAt ?? null),
    patch.endedAt !== undefined ? patch.endedAt : (cur.endedAt ?? null),
    now, roundId)
  }

  saveRound(roundId: string, patch: Parameters<GroupChatStore['updateRoundRaw']>[1]): GroupRoundRecord | undefined {
    return this.tx(() => {
      this.updateRoundRaw(roundId, patch)
      this.emitRoundRaw(roundId)
      return this.getRound(roundId)
    })
  }

  claimHostTurn(roundId: string, expectedVersion: number, input: {
    readonly turnId: string
    readonly hostTurnKind: GroupHostTurnKind
    readonly hostRequestId: string
    readonly hostBaselineSeq?: number | null
    readonly hostPrompt: string
    readonly toStatus: GroupRoundStatus
    readonly fromStatuses?: readonly GroupRoundStatus[]
  }): GroupRoundRecord | undefined {
    return this.tx(() => {
      const round = this.getRound(roundId)
      if (!round || round.version !== expectedVersion || round.activeHostTurnId) return undefined
      const allowed = input.fromStatuses ?? (['planning', 'collecting', 'summarizing'] as const)
      if (!allowed.includes(round.status)) return undefined
      this.updateRoundRaw(roundId, {
        status: input.toStatus,
        activeHostTurnId: input.turnId,
        hostTurnKind: input.hostTurnKind,
        hostRequestId: input.hostRequestId,
        hostBaselineSeq: input.hostBaselineSeq ?? null,
        hostPrompt: input.hostPrompt,
        failureReason: null,
      })
      this.emitRoundRaw(roundId)
      return this.getRound(roundId)
    })
  }

  clearHostTurn(roundId: string, patch: Parameters<GroupChatStore['updateRoundRaw']>[1] = {}): GroupRoundRecord | undefined {
    return this.saveRound(roundId, { ...patch, activeHostTurnId: null, hostTurnKind: null, hostRequestId: null, hostBaselineSeq: null, hostPrompt: null })
  }

  appendUserSupplement(input: {
    readonly groupId: string
    readonly roundId: string
    readonly clientMessageId: string
    readonly text: string
    readonly label: string
    readonly quoteMessageIds: readonly string[]
  }): { message: GroupMessageRecord; deduped: boolean } {
    return this.tx(() => {
      const id = `gm_${Buffer.from(input.groupId + ':' + input.clientMessageId).toString('hex').slice(0, 48)}`
      const existing = this.get('SELECT * FROM mais_group_messages WHERE id = ?', id)
      if (existing) return { message: mapMessage(existing), deduped: true }
      const now = Date.now()
      const message = this.insertMessageRaw({
        id, groupId: input.groupId, authorKind: 'user', authorLabel: input.label, kind: 'text',
        text: input.text, roundId: input.roundId, quoteMessageIds: input.quoteMessageIds, now,
      })
      this.touchGroupRaw(input.groupId, now)
      this.emitMessageRaw(message.id, now)
      return { message, deduped: false }
    })
  }

  findGroupByHostSession(sessionId: string): GroupRecord | undefined {
    const row = this.get('SELECT * FROM mais_groups WHERE host_session_id = ?', sessionId)
    return row ? mapGroup(row) : undefined
  }

  isHostSession(sessionId: string): boolean {
    return this.get('SELECT 1 AS ok FROM mais_groups WHERE host_session_id = ? LIMIT 1', sessionId) !== undefined
  }

  findRoundsWithHostTurn(groupId: string): GroupRoundRecord[] {
    return this.all('SELECT * FROM mais_group_rounds WHERE group_id = ? AND active_host_turn_id IS NOT NULL ORDER BY created_at DESC', groupId)
      .map(mapRound)
  }

  insertCallsWithCard(input: {
    readonly groupId: string
    readonly roundId: string
    readonly batch: number
    readonly items: readonly NewCallInput[]
    readonly deadlineAt: number
    readonly note: string
    readonly roleLabel: string
    readonly origin: GroupCallOrigin
    readonly clearHostTurn?: boolean
    readonly autoFollowupUsed?: boolean
  }): { round: GroupRoundRecord; calls: GroupCallRecord[]; card: GroupMessageRecord } {
    return this.tx(() => {
      const now = Date.now()
      const callIds: string[] = []
      for (const item of input.items) {
        const callId = `call_${randomUUID().replace(/-/g, '')}`
        const memberRow = this.get('SELECT * FROM mais_group_members WHERE group_id = ? AND member_id = ?', input.groupId, item.memberId)
        if (!memberRow) throw new Error(`Unknown group member ${item.memberId}`)
        const member = mapMember(memberRow)
        const requestId = `gc_${callId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 72)}`
        this.db.prepare(`INSERT INTO mais_group_calls (
          call_id, group_id, round_id, batch, member_id, member_label, role_label, question, quote_message_ids_json,
          origin, status, request_id, deadline_at, late, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?)`).run(
          callId, input.groupId, input.roundId, input.batch, item.memberId, member.label, member.role ?? null,
          item.question, JSON.stringify(item.quoteMessageIds), item.origin, requestId, input.deadlineAt, now, now,
        )
        callIds.push(callId)
      }
      const card = this.insertMessageRaw({
        groupId: input.groupId, authorKind: 'host', authorLabel: '主 Bot', roleLabel: input.roleLabel,
        kind: 'call_card', text: input.note || (input.roleLabel === '追问' ? '补充追问以下成员：' : '本轮分工如下：'),
        roundId: input.roundId, callIds, quoteMessageIds: input.items[0]?.quoteMessageIds ?? [], now,
      })
      this.updateRoundRaw(input.roundId, {
        status: 'collecting',
        batch: Math.max(this.getRound(input.roundId)?.batch ?? 0, input.batch),
        autoFollowupUsed: input.autoFollowupUsed ?? this.getRound(input.roundId)?.autoFollowupUsed,
        ...(input.clearHostTurn === false ? {} : { activeHostTurnId: null, hostTurnKind: null, hostRequestId: null, hostBaselineSeq: null, hostPrompt: null }),
      }, now)
      this.touchGroupRaw(input.groupId, now)
      for (const callId of callIds) this.emitCallRaw(callId, now)
      this.emitMessageRaw(card.id, now)
      this.emitRoundRaw(input.roundId, now)
      return {
        round: this.getRound(input.roundId)!,
        calls: callIds.map(id => this.getCall(id)!),
        card: mapMessage(this.get('SELECT * FROM mais_group_messages WHERE id = ?', card.id)!),
      }
    })
  }

  appendSystemNotice(groupId: string, text: string, roundId?: string): GroupMessageRecord {
    return this.tx(() => {
      const now = Date.now()
      const message = this.insertMessageRaw({
        groupId, authorKind: 'system', authorLabel: '系统', kind: 'text', text, ...(roundId ? { roundId } : {}), now,
      })
      this.emitMessageRaw(message.id, now)
      return message
    })
  }

  appendHostText(input: {
    readonly groupId: string
    readonly roundId?: string
    readonly text: string
    readonly roleLabel: string
    readonly kind?: GroupMessageKind
    readonly quoteMessageIds?: readonly string[]
    readonly summaryVersion?: number
    readonly completeRound?: boolean
  }): { message: GroupMessageRecord; round?: GroupRoundRecord } {
    return this.tx(() => {
      const now = Date.now()
      let summaryVersion = input.summaryVersion
      if (input.kind === 'summary') {
        if (summaryVersion === undefined && input.roundId) {
          summaryVersion = (this.getRound(input.roundId)?.summaryVersion ?? 0) + 1
        }
      }
      const message = this.insertMessageRaw({
        groupId: input.groupId, authorKind: 'host', authorLabel: '主 Bot', roleLabel: input.roleLabel,
        kind: input.kind ?? 'text', text: input.text, ...(input.roundId ? { roundId: input.roundId } : {}),
        quoteMessageIds: input.quoteMessageIds, ...(summaryVersion !== undefined ? { summaryVersion } : {}), now,
      })
      if (input.roundId && input.completeRound !== false) {
        const round = this.getRound(input.roundId)
        if (round && (round.status !== 'completed' || input.kind === 'summary')) {
          this.updateRoundRaw(input.roundId, {
            status: 'completed',
            summaryVersion: input.kind === 'summary' ? (summaryVersion ?? round.summaryVersion) : round.summaryVersion,
            activeHostTurnId: null, hostTurnKind: null, hostRequestId: null, hostBaselineSeq: null, hostPrompt: null,
            endedAt: round.endedAt ?? now,
          }, now)
          this.emitRoundRaw(input.roundId, now)
        }
      }
      this.touchGroupRaw(input.groupId, now)
      this.emitMessageRaw(message.id, now)
      return { message, ...(input.roundId ? { round: this.getRound(input.roundId)! } : {}) }
    })
  }

  getCall(callId: string): GroupCallRecord | undefined {
    const row = this.get('SELECT * FROM mais_group_calls WHERE call_id = ?', callId)
    return row ? mapCall(row) : undefined
  }

  listCallsForRound(roundId: string): GroupCallRecord[] {
    return this.all('SELECT * FROM mais_group_calls WHERE round_id = ? ORDER BY created_at ASC, rowid ASC', roundId).map(mapCall)
  }

  listCallsForGroup(groupId: string): GroupCallRecord[] {
    return this.all('SELECT * FROM mais_group_calls WHERE group_id = ? ORDER BY created_at ASC, rowid ASC', groupId).map(mapCall)
  }

  listCallsByStatuses(statuses: readonly GroupCallStatus[]): GroupCallRecord[] {
    if (!statuses.length) return []
    const placeholders = statuses.map(() => '?').join(', ')
    return this.all(`SELECT * FROM mais_group_calls WHERE status IN (${placeholders}) ORDER BY created_at ASC`, ...statuses).map(mapCall)
  }

  private updateCallRaw(callId: string, patch: {
    readonly status?: GroupCallStatus
    readonly dispatchId?: string | null
    readonly memberReplyMessageId?: string | null
    readonly dispatchedAt?: number | null
    readonly repliedAt?: number | null
    readonly deadlineAt?: number
    readonly late?: boolean
    readonly failureNote?: string | null
  }, now = Date.now()): void {
    const cur = this.getCall(callId)
    if (!cur) return
    this.run(`UPDATE mais_group_calls SET status = ?, dispatch_id = ?, member_reply_message_id = ?,
      dispatched_at = ?, replied_at = ?, deadline_at = ?, late = ?, failure_note = ?, updated_at = ? WHERE call_id = ?`,
    patch.status ?? cur.status,
    patch.dispatchId !== undefined ? patch.dispatchId : (cur.dispatchId ?? null),
    patch.memberReplyMessageId !== undefined ? patch.memberReplyMessageId : (cur.memberReplyMessageId ?? null),
    patch.dispatchedAt !== undefined ? patch.dispatchedAt : (cur.dispatchedAt ?? null),
    patch.repliedAt !== undefined ? patch.repliedAt : (cur.repliedAt ?? null),
    patch.deadlineAt ?? cur.deadlineAt, (patch.late ?? cur.late) ? 1 : 0,
    patch.failureNote !== undefined ? patch.failureNote : (cur.failureNote ?? null), now, callId)
  }

  saveCall(callId: string, patch: Parameters<GroupChatStore['updateCallRaw']>[1]): GroupCallRecord | undefined {
    return this.tx(() => {
      this.updateCallRaw(callId, patch)
      this.emitCallRaw(callId)
      return this.getCall(callId)
    })
  }

  stopPendingCallsForRound(roundId: string, note: string): GroupCallRecord[] {
    return this.tx(() => {
      const now = Date.now()
      const pending = this.all(`SELECT * FROM mais_group_calls WHERE round_id = ? AND status IN ('pending', 'waiting_idle')`, roundId)
      for (const row of pending) this.updateCallRaw(str(row['call_id']), { status: 'stopped', failureNote: note }, now)
      return pending.map(row => this.getCall(str(row['call_id']))!)
    })
  }

  extendDeadlinesForCalls(callIds: readonly string[], deadlineAt: number): void {
    this.tx(() => {
      const now = Date.now()
      for (const callId of callIds) {
        this.updateCallRaw(callId, { deadlineAt }, now)
        this.emitCallRaw(callId, now)
      }
    })
  }

  confirmMemberReply(callId: string, text: string, groupLabel?: string): { message: GroupMessageRecord; call: GroupCallRecord } | undefined {
    void groupLabel
    return this.tx(() => {
      const call = this.getCall(callId)
      if (!call || call.memberReplyMessageId || call.status === 'stopped' || call.status === 'replied') return undefined
      if (!text.trim()) return undefined
      const round = this.getRound(call.roundId)
      const now = Date.now()
      const summaryClosed = round !== undefined && (round.status === 'completed' || round.status === 'ended' || round.status === 'summarizing')
      const late = summaryClosed || call.status === 'timeout'
      const message = this.insertMessageRaw({
        groupId: call.groupId, authorKind: 'member', memberId: call.memberId, authorLabel: call.memberLabel,
        ...(call.role ? { roleLabel: call.role } : {}), kind: 'text', text: text.trim(),
        roundId: call.roundId, callId: call.callId, questionPreview: call.question.slice(0, 160),
        quoteMessageIds: call.quoteMessageIds, late, now,
      })
      this.updateCallRaw(callId, { status: 'replied', memberReplyMessageId: message.id, repliedAt: now, late, failureNote: null }, now)
      if (late && round && round.status !== 'completed' && round.status !== 'ended') {
        this.updateRoundRaw(round.roundId, { hasLateReplies: round.hasLateReplies }, now)
      }
      if (late && round && (round.status === 'completed' || round.status === 'ended' || round.status === 'summarizing') && !round.hasLateReplies) {
        this.updateRoundRaw(round.roundId, { hasLateReplies: true }, now)
        this.emitRoundRaw(round.roundId, now)
      }
      this.touchGroupRaw(call.groupId, now)
      this.emitMessageRaw(message.id, now)
      this.emitCallRaw(callId, now)
      return { message, call: this.getCall(callId)! }
    })
  }

  markLateReplyOnRound(roundId: string): void {
    this.tx(() => {
      const round = this.getRound(roundId)
      if (!round || round.hasLateReplies) return
      this.updateRoundRaw(roundId, { hasLateReplies: true })
      this.emitRoundRaw(roundId)
    })
  }

  markCallsUnconfirmedForReplyTimeout(callIds: readonly string[], note: string): GroupCallRecord[] {
    return this.tx(() => {
      const now = Date.now()
      const updated: GroupCallRecord[] = []
      for (const callId of callIds) {
        const call = this.getCall(callId)
        if (!call || call.memberReplyMessageId || call.status === 'stopped' || call.status === 'replied') continue
        this.updateCallRaw(callId, { status: 'timeout', failureNote: note }, now)
        this.emitCallRaw(callId, now)
        updated.push(this.getCall(callId)!)
      }
      return updated
    })
  }

  listDispatchedOpenCalls(): GroupCallRecord[] {
    return this.all(`SELECT * FROM mais_group_calls WHERE status IN ('pending', 'waiting_idle', 'dispatched', 'unconfirmed', 'timeout')
      AND dispatch_id IS NOT NULL ORDER BY created_at ASC`).map(mapCall)
  }

  listUnclaimedCalls(): GroupCallRecord[] {
    return this.all(`SELECT * FROM mais_group_calls WHERE status IN ('pending', 'waiting_idle') ORDER BY created_at ASC, rowid ASC`).map(mapCall)
  }

  getMessage(groupId: string, messageId: string): GroupMessageRecord | undefined {
    const row = this.get('SELECT * FROM mais_group_messages WHERE group_id = ? AND id = ?', groupId, messageId)
    return row ? mapMessage(row) : undefined
  }

  listMessages(groupId: string, beforeSeq?: number, limit = 50): { items: GroupMessageRecord[]; hasMore: boolean; nextBeforeSeq?: number } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)))
    const rows = beforeSeq !== undefined
      ? this.all('SELECT * FROM mais_group_messages WHERE group_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', groupId, beforeSeq, safeLimit + 1)
      : this.all('SELECT * FROM mais_group_messages WHERE group_id = ? ORDER BY seq DESC LIMIT ?', groupId, safeLimit + 1)
    const hasMore = rows.length > safeLimit
    const page = rows.slice(0, safeLimit).map(mapMessage).reverse()
    return {
      items: page,
      hasMore,
      ...(hasMore && page.length > 0 ? { nextBeforeSeq: page[0]!.seq } : {}),
    }
  }

  listMessagesForRound(groupId: string, roundId: string): GroupMessageRecord[] {
    return this.all('SELECT * FROM mais_group_messages WHERE group_id = ? AND round_id = ? ORDER BY seq ASC', groupId, roundId).map(mapMessage)
  }

  allMessagesForSummary(groupId: string, roundId: string): GroupMessageRecord[] {
    return this.all(`SELECT * FROM mais_group_messages WHERE group_id = ? AND round_id = ? AND kind = 'text' AND author_kind != 'user'
      ORDER BY seq ASC`, groupId, roundId).map(mapMessage)
  }

  summaryMessages(groupId: string): GroupMessageRecord[] {
    return this.all(`SELECT * FROM mais_group_messages WHERE group_id = ? AND kind = 'summary' ORDER BY seq DESC LIMIT 5`, groupId).map(mapMessage)
  }

  latestEventId(groupId: string): number {
    const row = this.get('SELECT COALESCE(MAX(id), 0) AS maxId FROM mais_group_events WHERE group_id = ?', groupId)
    return num(row?.['maxId'])
  }

  readEventsAfter(groupId: string, afterId: number, limit = 500): { events: GroupStreamEvent[]; reset: boolean; lastEventId: number } {
    const minRow = this.get('SELECT MIN(id) AS minId FROM mais_group_events WHERE group_id = ?', groupId)
    const minId = minRow?.['minId'] !== null && minRow?.['minId'] !== undefined ? num(minRow['minId']) : undefined
    if (afterId > 0 && minId !== undefined && minId > afterId + 1) {
      return { events: [{ seq: this.latestEventId(groupId), type: 'reset' }], reset: true, lastEventId: this.latestEventId(groupId) }
    }
    const rows = this.all('SELECT id, type, payload_json FROM mais_group_events WHERE group_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
      groupId, afterId, limit)
    const events: GroupStreamEvent[] = rows.map(row => {
      const seq = num(row['id'])
      const payload = JSON.parse(str(row['payload_json'])) as Record<string, unknown>
      return { ...payload, seq, type: str(row['type']) }
    })
    const lastEventId = events.length ? events[events.length - 1]!.seq : Math.max(afterId, this.latestEventId(groupId))
    return { events, reset: false, lastEventId }
  }

  activeGroupIdsWithWork(now = Date.now(), collectWindowMs = 24 * 60 * 60 * 1000): string[] {
    const rows = this.all(`SELECT DISTINCT group_id FROM mais_group_rounds WHERE status IN ('queued', 'planning', 'collecting', 'summarizing')
      UNION
      SELECT DISTINCT group_id FROM mais_group_calls WHERE status IN ('pending', 'waiting_idle', 'dispatched')
      UNION
      SELECT DISTINCT group_id FROM mais_group_calls WHERE dispatch_id IS NOT NULL AND member_reply_message_id IS NULL
        AND status IN ('timeout', 'unconfirmed') AND COALESCE(dispatched_at, updated_at) > ?`, now - collectWindowMs)
    return rows.map(row => str(row['group_id']))
  }
}
