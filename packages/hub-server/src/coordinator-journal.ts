import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isReasoningEffort, sha256Hex, type CoordinatorExecutionStatus, type CoordinatorRunKind, type CoordinatorUsage, type CoordinatorTurnState, type MaisBotModelPreference, type MaisMemoryEntry, type MaisTask, type MaisTaskConfirmation, type MaisTaskRun, type MaisTaskStatus, type MaisSchedule, type MaisScheduleOutcome, type ReasoningEffort } from '@dsh-hub/protocol'
import { openPrivateSqlite } from './private-sqlite.js'

export interface ChildBinding {
  readonly serverId: string
  readonly thread: string
  readonly sessionId: string
}

export const MAIS_MEMORY_KEY = /^[a-z][a-z0-9_.-]{0,63}$/i
const sensitiveMemoryKey = /password|passwd|token|credential|secret|api[_.-]?key|private[_.-]?key/i

export const MIN_SCHEDULE_INTERVAL = 60_000
export const MAX_SCHEDULE_INTERVAL = 31 * 24 * 60 * 60_000
export type NewMaisSchedule = { prompt: string; intervalMs?: number; runAt?: number }
const scheduleFields = `schedule_id AS scheduleId, prompt, interval_ms AS intervalMs, next_run_at AS nextRunAt,
  status, last_request_id AS lastRequestId, last_status AS lastStatus, last_result AS lastResult, updated_at AS updatedAt`

export type MaisConnectorStatus = CoordinatorExecutionStatus | 'received' | 'rejected'
export type MaisCallbackStatus = 'not_configured' | 'pending' | 'sent' | 'unconfirmed' | 'not_sent'
export interface MaisConnectorReceipt {
  readonly requestId: string
  readonly status: MaisConnectorStatus
  readonly callbackStatus: MaisCallbackStatus
  readonly text: string | null
}

export type MaisBotModelPreferences = {
  readonly models: readonly MaisBotModelPreference[]
  readonly defaultModel: string | null
  readonly selectedModel: string | null
  readonly reasoningEffort?: ReasoningEffort | null
}

type TurnRow = { requestId: string; status: CoordinatorExecutionStatus; updatedAt: number }
export type CoordinatorState = { mainSessionId?: string; children: ChildBinding[] }

/** One Hub owns the file. A previous process's running rows must never be replayed. */
export class CoordinatorJournal {
  static async open(path: string): Promise<CoordinatorJournal> {
    const db = await openPrivateSqlite(path)
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS coordinator_main (
          owner TEXT PRIMARY KEY, session_id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS mais_bot_models (
          owner TEXT PRIMARY KEY, preferences TEXT NOT NULL, default_model TEXT, selected_model TEXT, reasoning_effort TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS coordinator_child (
          owner TEXT NOT NULL, server_id TEXT NOT NULL, thread TEXT NOT NULL, session_id TEXT NOT NULL,
          PRIMARY KEY (owner, server_id, thread)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS coordinator_turn (
          owner TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner, request_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS coordinator_run (
          owner TEXT NOT NULL, request_id TEXT NOT NULL, run_id TEXT NOT NULL, server_id TEXT NOT NULL, thread TEXT NOT NULL,
          session_id TEXT, submitted INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
          kind TEXT NOT NULL DEFAULT 'delegate',
          PRIMARY KEY (owner, request_id, run_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS mais_task (
          owner TEXT NOT NULL, task_id TEXT NOT NULL, title TEXT NOT NULL, details TEXT NOT NULL,
          status TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (owner, task_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS mais_task_run (
          owner TEXT NOT NULL, task_id TEXT NOT NULL, request_id TEXT NOT NULL, run_id TEXT NOT NULL,
          PRIMARY KEY (owner, request_id, run_id),
          FOREIGN KEY (owner, task_id) REFERENCES mais_task (owner, task_id),
          FOREIGN KEY (owner, request_id, run_id) REFERENCES coordinator_run (owner, request_id, run_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS mais_task_run_by_task ON mais_task_run (owner, task_id);
        CREATE TABLE IF NOT EXISTS mais_connector_event (
          connector_id TEXT NOT NULL, event_id TEXT NOT NULL, sender_id TEXT NOT NULL, owner TEXT NOT NULL,
          payload_digest TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL, last_result TEXT,
          callback_status TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (connector_id, event_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS mais_memory (
          owner TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner, key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS mais_schedule (
          owner TEXT NOT NULL, schedule_id TEXT NOT NULL, prompt TEXT NOT NULL, interval_ms INTEGER,
          next_run_at INTEGER NOT NULL, status TEXT NOT NULL, last_request_id TEXT,
          last_status TEXT, last_result TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (owner, schedule_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS mais_schedule_due ON mais_schedule (status, next_run_at);
      `)
      if (!db.prepare('PRAGMA table_info(coordinator_run)').all().some(column => column.name === 'kind')) {
        db.exec("ALTER TABLE coordinator_run ADD COLUMN kind TEXT NOT NULL DEFAULT 'delegate'")
      }
      if (!db.prepare('PRAGMA table_info(mais_bot_models)').all().some(column => column.name === 'reasoning_effort')) {
        db.exec('ALTER TABLE mais_bot_models ADD COLUMN reasoning_effort TEXT')
      }
      if (!db.prepare('PRAGMA table_info(mais_task)').all().some(column => column.name === 'confirmation')) {
        db.exec("ALTER TABLE mais_task ADD COLUMN confirmation TEXT CHECK (confirmation IN ('text', 'ask_user'))")
      }
      db.prepare("UPDATE coordinator_turn SET status = 'unconfirmed', updated_at = ? WHERE status = 'running'").run(Date.now())
      db.prepare("UPDATE coordinator_run SET status = 'unconfirmed', updated_at = ? WHERE status = 'running'").run(Date.now())
      db.prepare(`UPDATE mais_schedule AS schedule SET last_status = COALESCE((
        SELECT status FROM coordinator_turn WHERE owner = schedule.owner AND request_id = schedule.last_request_id
      ), 'unconfirmed') WHERE schedule.last_status = 'running'`).run()
      db.prepare(`UPDATE mais_connector_event AS event SET status = COALESCE((
        SELECT status FROM coordinator_turn WHERE owner = event.owner AND request_id = event.request_id
      ), 'unconfirmed') WHERE event.status = 'received'`).run()
      db.prepare("UPDATE mais_connector_event SET callback_status = 'unconfirmed' WHERE callback_status = 'pending'").run()
      return new CoordinatorJournal(db)
    } catch (error) { db.close(); throw error }
  }

  private closed = false
  private constructor(private readonly db: DatabaseSync) {}

  bindings(owner: string): CoordinatorState {
    const row = this.db.prepare('SELECT session_id AS sessionId FROM coordinator_main WHERE owner = ?').get(owner) as { sessionId: string } | undefined
    const children = this.db.prepare(`SELECT server_id AS serverId, thread, session_id AS sessionId
      FROM coordinator_child WHERE owner = ?`).all(owner) as unknown as ChildBinding[]
    return { mainSessionId: row?.sessionId, children }
  }

  persistMain(owner: string, sessionId: string): void {
    this.db.prepare('INSERT INTO coordinator_main (owner, session_id) VALUES (?, ?)').run(owner, sessionId)
  }

  botModelPreferences(owner: string): MaisBotModelPreferences {
    const row = this.db.prepare(`SELECT preferences, default_model AS defaultModel, selected_model AS selectedModel, reasoning_effort AS reasoningEffort
      FROM mais_bot_models WHERE owner = ?`).get(owner) as { preferences: string; defaultModel: string | null; selectedModel: string | null; reasoningEffort?: string | null } | undefined
    return {
      models: row ? JSON.parse(row.preferences) as MaisBotModelPreference[] : [],
      defaultModel: row?.defaultModel ?? null,
      selectedModel: row?.selectedModel ?? null,
      reasoningEffort: isReasoningEffort(row?.reasoningEffort) ? row.reasoningEffort : null,
    }
  }

  saveBotModelPreferences(owner: string, preferences: MaisBotModelPreferences): void {
    this.db.prepare(`INSERT INTO mais_bot_models (owner, preferences, default_model, selected_model, reasoning_effort) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (owner) DO UPDATE SET preferences = excluded.preferences, default_model = excluded.default_model,
        selected_model = excluded.selected_model, reasoning_effort = excluded.reasoning_effort`)
      .run(owner, JSON.stringify(preferences.models), preferences.defaultModel, preferences.selectedModel, preferences.reasoningEffort ?? null)
  }

  persistChild(owner: string, child: ChildBinding): void {
    this.db.prepare('INSERT INTO coordinator_child (owner, server_id, thread, session_id) VALUES (?, ?, ?, ?)')
      .run(owner, child.serverId, child.thread, child.sessionId)
  }

  reserve(owner: string, requestId: string, text: string): 'new' | 'duplicate' | 'conflict' {
    const digest = sha256Hex(text)
    const result = this.db.prepare(`INSERT INTO coordinator_turn (owner, request_id, digest, status, updated_at)
      VALUES (?, ?, ?, 'running', ?) ON CONFLICT (owner, request_id) DO NOTHING`).run(owner, requestId, digest, Date.now())
    if (result.changes) return 'new'
    const existing = this.db.prepare('SELECT digest FROM coordinator_turn WHERE owner = ? AND request_id = ?').get(owner, requestId)
    return existing?.digest === digest ? 'duplicate' : 'conflict'
  }

  finish(owner: string, requestId: string, status: CoordinatorExecutionStatus): void {
    this.db.prepare("UPDATE coordinator_turn SET status = ?, updated_at = ? WHERE owner = ? AND request_id = ? AND status = 'running'")
      .run(status, Date.now(), owner, requestId)
  }

  beginRun(owner: string, requestId: string, runId: string, serverId: string, thread: string, sessionId?: string, taskId?: string, kind: CoordinatorRunKind = 'delegate'): void {
    if (taskId && !this.task(owner, taskId)) throw new Error('任务不存在或不属于当前任务板。')
    this.db.exec('BEGIN')
    try {
      this.db.prepare(`INSERT INTO coordinator_run (owner, request_id, run_id, server_id, thread, session_id, status, updated_at, kind)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`).run(owner, requestId, runId, serverId, thread, sessionId ?? null, Date.now(), kind)
      if (taskId) this.db.prepare('INSERT INTO mais_task_run (owner, task_id, request_id, run_id) VALUES (?, ?, ?, ?)').run(owner, taskId, requestId, runId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  updateRun(owner: string, requestId: string, runId: string, status: CoordinatorExecutionStatus, sessionId?: string): void {
    this.db.prepare(`UPDATE coordinator_run SET status = ?, session_id = COALESCE(?, session_id), updated_at = ?
      WHERE owner = ? AND request_id = ? AND run_id = ? AND status = 'running'`)
      .run(status, sessionId ?? null, Date.now(), owner, requestId, runId)
  }

  settleLateRun(owner: string, requestId: string, runId: string, status: 'completed' | 'cancelled' | 'failed'): void {
    if (this.closed) return
    this.db.prepare(`UPDATE coordinator_run SET status = ?, updated_at = ?
      WHERE owner = ? AND request_id = ? AND run_id = ? AND submitted = 1 AND status IN ('unconfirmed', 'timed_out')`)
      .run(status, Date.now(), owner, requestId, runId)
  }

  markRunSubmitted(owner: string, requestId: string, runId: string): void {
    this.db.prepare("UPDATE coordinator_run SET submitted = 1 WHERE owner = ? AND request_id = ? AND run_id = ? AND status = 'running'")
      .run(owner, requestId, runId)
  }

  childNeedsReconciliation(owner: string, child: ChildBinding): boolean {
    const latest = this.db.prepare(`SELECT status FROM coordinator_run WHERE owner = ? AND server_id = ? AND thread = ?
      AND session_id = ? AND submitted = 1 AND status IN ('running', 'unconfirmed', 'timed_out', 'completed', 'failed', 'cancelled')
      ORDER BY rowid DESC LIMIT 1`).get(owner, child.serverId, child.thread, child.sessionId)
    return latest?.status === 'unconfirmed' || latest?.status === 'timed_out' || latest?.status === 'running'
  }

  claimConnectorEvent(connectorId: string, eventId: string, senderId: string, owner: string, digest: string,
    requestId: string, callback: MaisCallbackStatus = 'not_configured'): 'new' | 'duplicate' | 'conflict' {
    const result = this.db.prepare(`INSERT INTO mais_connector_event
      (connector_id, event_id, sender_id, owner, payload_digest, request_id, status, callback_status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?) ON CONFLICT (connector_id, event_id) DO NOTHING`)
      .run(connectorId, eventId, senderId, owner, digest, requestId, callback, Date.now())
    if (result.changes) return 'new'
    const existing = this.db.prepare(`SELECT payload_digest AS digest FROM mais_connector_event
      WHERE connector_id = ? AND event_id = ? AND owner = ? AND sender_id = ?`).get(connectorId, eventId, owner, senderId)
    return existing?.digest === digest ? 'duplicate' : 'conflict'
  }

  finishConnectorEvent(connectorId: string, eventId: string, status: MaisConnectorStatus, text: string): void {
    this.db.prepare(`UPDATE mais_connector_event SET status = ?, last_result = ?, updated_at = ?
      WHERE connector_id = ? AND event_id = ? AND status = 'received'`)
      .run(status, text.slice(0, 4000) || null, Date.now(), connectorId, eventId)
  }

  finishConnectorCallback(connectorId: string, eventId: string, status: 'sent' | 'unconfirmed' | 'not_sent'): void {
    this.db.prepare(`UPDATE mais_connector_event SET callback_status = ?, updated_at = ?
      WHERE connector_id = ? AND event_id = ? AND callback_status = 'pending'`).run(status, Date.now(), connectorId, eventId)
  }

  connectorEvent(connectorId: string, eventId: string, owner: string, senderId: string): MaisConnectorReceipt | undefined {
    return this.db.prepare(`SELECT request_id AS requestId, status, callback_status AS callbackStatus, last_result AS text
      FROM mais_connector_event WHERE connector_id = ? AND event_id = ? AND owner = ? AND sender_id = ?`)
      .get(connectorId, eventId, owner, senderId) as unknown as MaisConnectorReceipt | undefined
  }

  remember(owner: string, input: { key: string; value: string }): MaisMemoryEntry {
    const key = input.key.trim().toLowerCase()
    if (!MAIS_MEMORY_KEY.test(key)) throw new Error('记忆键名无效。')
    if (sensitiveMemoryKey.test(key)) throw new Error('不可保存敏感凭证类记忆。')
    const value = input.value.trim()
    if (!value || value.length > 2000) throw new Error('记忆内容须为 1 至 2000 个字符。')
    const updatedAt = Date.now()
    const result = this.db.prepare(`INSERT INTO mais_memory (owner, key, value, updated_at)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mais_memory WHERE owner = ? AND key = ?)
        OR (SELECT COUNT(*) FROM mais_memory WHERE owner = ?) < 100
      ON CONFLICT (owner, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(owner, key, value, updatedAt, owner, key, owner)
    if (!result.changes) throw new Error('记忆已达 100 条，请先删除旧记忆。')
    return { key, value, updatedAt }
  }

  recallMemory(owner: string, key?: string): MaisMemoryEntry[] {
    const base = 'SELECT key, value, updated_at AS updatedAt FROM mais_memory WHERE owner = ?'
    return (key === undefined
      ? this.db.prepare(`${base} ORDER BY updated_at DESC, key LIMIT 100`).all(owner)
      : this.db.prepare(`${base} AND key = ?`).all(owner, key.toLowerCase())) as unknown as MaisMemoryEntry[]
  }

  forgetMemory(owner: string, key: string): boolean {
    return Boolean(this.db.prepare('DELETE FROM mais_memory WHERE owner = ? AND key = ?').run(owner, key.toLowerCase()).changes)
  }

  createSchedule(owner: string, input: NewMaisSchedule): MaisSchedule {
    const updatedAt = Date.now()
    const { intervalMs, runAt } = input
    const prompt = input.prompt.trim()
    if (!prompt || prompt.length > 8000 || (intervalMs === undefined && runAt === undefined)
      || (intervalMs !== undefined && (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_SCHEDULE_INTERVAL || intervalMs > MAX_SCHEDULE_INTERVAL))
      || (runAt !== undefined && (!Number.isSafeInteger(runAt) || runAt <= updatedAt || runAt - updatedAt > 366 * 24 * 60 * 60_000))) {
      throw new Error('计划需要有效的提示词、未来执行时间或 1 分钟至 31 天的间隔。')
    }
    const scheduleId = randomUUID()
    const item = this.db.prepare(`INSERT INTO mais_schedule
      (owner, schedule_id, prompt, interval_ms, next_run_at, status, updated_at)
      SELECT ?, ?, ?, ?, ?, 'paused', ?
      WHERE (SELECT COUNT(*) FROM mais_schedule WHERE owner = ? AND status IN ('paused', 'active')) < 20
      RETURNING ${scheduleFields}`).get(owner, scheduleId, prompt, intervalMs ?? null, runAt ?? updatedAt + intervalMs!, updatedAt, owner)
    if (!item) throw new Error('待启用或执行中的计划最多 20 项。')
    return item as unknown as MaisSchedule
  }

  listSchedules(owner: string): MaisSchedule[] {
    return this.db.prepare(`SELECT ${scheduleFields} FROM mais_schedule WHERE owner = ?
      ORDER BY CASE WHEN status IN ('active', 'paused') THEN 0 ELSE 1 END, updated_at DESC LIMIT 30`).all(owner) as unknown as MaisSchedule[]
  }

  activateSchedule(owner: string, id: string, now = Date.now()): MaisSchedule | undefined {
    return this.db.prepare(`UPDATE mais_schedule SET status = 'active',
      next_run_at = CASE WHEN next_run_at <= ? THEN ? + interval_ms ELSE next_run_at END, updated_at = ?
      WHERE owner = ? AND schedule_id = ? AND status = 'paused' AND (interval_ms IS NOT NULL OR next_run_at > ?)
      RETURNING ${scheduleFields}`).get(now, now, now, owner, id, now) as unknown as MaisSchedule | undefined
  }

  cancelSchedule(owner: string, id: string): MaisSchedule | undefined {
    return this.db.prepare(`UPDATE mais_schedule SET status = 'cancelled', updated_at = ?
      WHERE owner = ? AND schedule_id = ? AND status IN ('active', 'paused') RETURNING ${scheduleFields}`)
      .get(Date.now(), owner, id) as unknown as MaisSchedule | undefined
  }

  claimDueSchedules(now: number, limit: number): Array<{ owner: string; schedule: MaisSchedule; requestId: string }> {
    const rows = this.db.prepare(`SELECT owner, ${scheduleFields} FROM mais_schedule
      WHERE status = 'active' AND next_run_at <= ? AND last_status IS NOT 'running'
      ORDER BY next_run_at, schedule_id LIMIT ?`).all(now, limit) as unknown as Array<MaisSchedule & { owner: string }>
    const update = this.db.prepare(`UPDATE mais_schedule SET next_run_at = ?, updated_at = ?, status = ?,
      last_status = 'running', last_request_id = ?, last_result = NULL
      WHERE owner = ? AND schedule_id = ? AND status = 'active' AND next_run_at = ? AND last_status IS NOT 'running'`)
    const claimed: Array<{ owner: string; schedule: MaisSchedule; requestId: string }> = []
    for (const { owner, ...schedule } of rows) {
      const requestId = `sched_${randomUUID()}`
      const nextRunAt = schedule.intervalMs === null ? schedule.nextRunAt : now + schedule.intervalMs
      const status = schedule.intervalMs === null ? 'finished' : 'active'
      if (update.run(nextRunAt, now, status, requestId, owner, schedule.scheduleId, schedule.nextRunAt).changes) {
        claimed.push({ owner, requestId, schedule })
      }
    }
    return claimed
  }

  finishSchedule(owner: string, scheduleId: string, status: MaisScheduleOutcome, requestId: string, result?: string): void {
    this.db.prepare(`UPDATE mais_schedule SET last_status = ?, last_result = ?, updated_at = ?,
      status = CASE WHEN ? = 'owner_unavailable' AND status = 'active' THEN 'cancelled' ELSE status END
      WHERE owner = ? AND schedule_id = ? AND last_request_id = ? AND last_status = 'running'`)
      .run(status, result || null, Date.now(), status, owner, scheduleId, requestId)
  }

  usage(owner: string): CoordinatorUsage {
    const count = (table: 'coordinator_turn' | 'coordinator_run') => {
      const rows = this.db.prepare(`SELECT status, COUNT(*) AS count FROM ${table} WHERE owner = ? GROUP BY status`).all(owner) as Array<{ status: CoordinatorExecutionStatus; count: number }>
      return Object.fromEntries(rows.map(row => [row.status, Number(row.count)])) as Partial<Record<CoordinatorExecutionStatus, number>>
    }
    return { turns: count('coordinator_turn'), remoteRuns: count('coordinator_run') }
  }

  turns(owner: string, requestId?: string): CoordinatorTurnState[] {
    const rows = (requestId === undefined
      ? this.db.prepare(`SELECT request_id AS requestId, status, updated_at AS updatedAt FROM coordinator_turn
          WHERE owner = ? ORDER BY updated_at DESC LIMIT 25`).all(owner)
      : this.db.prepare(`SELECT request_id AS requestId, status, updated_at AS updatedAt FROM coordinator_turn
          WHERE owner = ? AND request_id = ?`).all(owner, requestId)) as unknown as TurnRow[]
    const children = this.db.prepare(`SELECT run_id AS runId, kind, server_id AS serverId, thread, session_id AS sessionId, status, updated_at AS updatedAt
      FROM coordinator_run WHERE owner = ? AND request_id = ? ORDER BY updated_at`)
    return rows.map(row => ({ ...row, children: children.all(owner, row.requestId) as unknown as CoordinatorTurnState['children'] }))
  }

  task(owner: string, taskId: string): Omit<MaisTask, 'runs'> | undefined {
    return this.db.prepare(`SELECT task_id AS taskId, title, details, status, updated_at AS updatedAt, confirmation
      FROM mais_task WHERE owner = ? AND task_id = ?`).get(owner, taskId) as Omit<MaisTask, 'runs'> | undefined
  }

  private withRuns(owner: string, task: Omit<MaisTask, 'runs'>): MaisTask {
    const runs = this.db.prepare(`SELECT r.run_id AS runId, r.kind, r.server_id AS serverId, r.session_id AS sessionId, r.status
      FROM mais_task_run AS link JOIN coordinator_run AS r USING (owner, request_id, run_id)
      WHERE link.owner = ? AND link.task_id = ? ORDER BY r.rowid DESC LIMIT 10`).all(owner, task.taskId) as unknown as MaisTaskRun[]
    const { confirmation, ...fields } = task
    return { ...fields, ...(confirmation ? { confirmation } : {}), runs }
  }

  listTasks(owner: string, status?: MaisTaskStatus, confirmationOnly = false): MaisTask[] {
    const rows = this.db.prepare(`SELECT task_id AS taskId, title, details, status, updated_at AS updatedAt, confirmation
      FROM mais_task WHERE owner = ? ${status ? 'AND status = ?' : ''}
      ${confirmationOnly ? "AND confirmation IS NOT NULL AND status NOT IN ('done', 'cancelled')" : ''}
      ORDER BY updated_at DESC, task_id LIMIT 50`).all(...(status ? [owner, status] : [owner])) as unknown as Omit<MaisTask, 'runs'>[]
    return rows.map(task => this.withRuns(owner, task))
  }

  confirmationTask(owner: string, taskId: string): Omit<MaisTask, 'runs'> | undefined {
    const task = this.task(owner, taskId)
    return task?.confirmation && task.status !== 'done' && task.status !== 'cancelled' ? task : undefined
  }

  createTask(owner: string, input: { title: string; details?: string; confirmation?: MaisTaskConfirmation }): MaisTask {
    const taskId = randomUUID()
    const updatedAt = Date.now()
    this.db.prepare('INSERT INTO mais_task (owner, task_id, title, details, status, updated_at, confirmation) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(owner, taskId, input.title, input.details ?? '', 'todo', updatedAt, input.confirmation ?? null)
    return { taskId, title: input.title, details: input.details ?? '', status: 'todo', updatedAt,
      ...(input.confirmation ? { confirmation: input.confirmation } : {}), runs: [] }
  }

  updateTask(owner: string, input: { taskId: string; title?: string; details?: string; status?: MaisTaskStatus; confirmation?: MaisTaskConfirmation | null }): MaisTask {
    const task = this.task(owner, input.taskId)
    if (!task) throw new Error('任务不存在或不属于当前任务板。')
    const title = input.title ?? task.title
    const details = input.details ?? task.details
    const status = input.status ?? task.status
    const updatedAt = Date.now()
    const confirmation = input.confirmation === undefined ? task.confirmation ?? null : input.confirmation
    this.db.prepare('UPDATE mais_task SET title = ?, details = ?, status = ?, updated_at = ?, confirmation = ? WHERE owner = ? AND task_id = ?')
      .run(title, details, status, updatedAt, confirmation, owner, input.taskId)
    return this.withRuns(owner, { taskId: input.taskId, title, details, status, updatedAt, confirmation })
  }

  close(): void { if (!this.closed) { this.closed = true; this.db.close() } }
}
