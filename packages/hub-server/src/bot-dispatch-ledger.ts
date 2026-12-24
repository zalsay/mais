import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { sha256Hex } from '@dsh-hub/protocol'
import type { BotSessionGrant } from './config.js'
import { openPrivateSqlite } from './private-sqlite.js'

interface ReceiptIdentity {
  readonly botId: string
  readonly requestId: string
  readonly shareId: string
  readonly serverId: string
  readonly sessionId: string
}

type DispatchRequest = ReceiptIdentity & { readonly text: string }
type FinalStatus = 'accepted' | 'unconfirmed'
export interface DispatchReceipt {
  readonly status: FinalStatus | 'sending'
  readonly requestId: string
  readonly updatedAt: number
}

interface Row {
  share_id: string
  server_id: string
  session_id: string
  text_sha256: string
  dispatch_id: string | null
  status: FinalStatus | 'sending'
  updated_at: number
}

type Claim = { kind: 'conflict' } | { kind: 'new'; dispatchId: string } | { kind: 'existing'; receipt: DispatchReceipt }

export interface PersistedBotMentionRecord {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly badge?: string
  readonly thinkingAgent?: string
  readonly mentionState?: 'thinking' | 'done' | 'pending' | 'error'
  readonly shareId?: string
  readonly promptText?: string
  readonly baselineSeq?: number
  readonly mentions?: readonly string[]
  readonly sessionTarget?: { readonly serverId: string; readonly sessionId: string }
  readonly time: number
}

export interface PersistedRecentBotRecord {
  readonly serverId: string
  readonly sessionId: string
  readonly openedAt: number
  readonly title?: string
  readonly serverName?: string
  readonly modelLabel?: string
  readonly cwd?: string
  readonly summaryText?: string
  readonly lastMessageText?: string
  readonly lastMessageAt?: number
  readonly updatedAt?: number
}

/** Persists exactly one enqueue attempt per Bot/request ID, not a remote execution result. */
export class BotDispatchLedger {
  private readonly inFlight = new Set<string>()
  private closed = false

  static async open(path: string): Promise<BotDispatchLedger> {
    const db = await openPrivateSqlite(path)
    try { return new BotDispatchLedger(db) }
    catch (error) { db.close(); throw error }
  }

  private constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bot_dispatch_receipts (
        bot_id TEXT NOT NULL, request_id TEXT NOT NULL, share_id TEXT NOT NULL,
        server_id TEXT NOT NULL, session_id TEXT NOT NULL, text_sha256 TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('sending', 'accepted', 'unconfirmed')),
        updated_at INTEGER NOT NULL, dispatch_id TEXT, PRIMARY KEY (bot_id, request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bot_session_web_grants (
        bot_id TEXT NOT NULL, server_id TEXT NOT NULL, session_id TEXT NOT NULL, share_id TEXT NOT NULL,
        label TEXT NOT NULL, alias TEXT, can_send INTEGER NOT NULL CHECK (can_send IN (0, 1)),
        sub_bot_role TEXT, sub_bot_instructions TEXT,
        PRIMARY KEY (bot_id, server_id, session_id), UNIQUE (bot_id, share_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bot_mention_records (
        bot_id TEXT NOT NULL, id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        text TEXT NOT NULL, badge TEXT, thinking_agent TEXT,
        mention_state TEXT CHECK (mention_state IN ('thinking', 'done', 'pending', 'error')),
        share_id TEXT, prompt_text TEXT, baseline_seq INTEGER, mentions_json TEXT,
        server_id TEXT, session_id TEXT, time INTEGER NOT NULL,
        PRIMARY KEY (bot_id, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_bot_mention_records_time ON bot_mention_records (bot_id, time);
      CREATE TABLE IF NOT EXISTS bot_recent_sessions (
        bot_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        title TEXT,
        server_name TEXT,
        model_label TEXT,
        cwd TEXT,
        summary_text TEXT,
        last_message_text TEXT,
        last_message_at INTEGER,
        updated_at INTEGER,
        PRIMARY KEY (bot_id, server_id, session_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_bot_recent_sessions_opened ON bot_recent_sessions (bot_id, opened_at DESC);
    `)
    const grantCols = db.prepare('PRAGMA table_info(bot_session_web_grants)').all() as Array<{ name: string }>
    if (!grantCols.some(col => col.name === 'alias')) {
      db.exec('ALTER TABLE bot_session_web_grants ADD COLUMN alias TEXT;')
    }
    if (!grantCols.some(col => col.name === 'sub_bot_role')) {
      db.exec('ALTER TABLE bot_session_web_grants ADD COLUMN sub_bot_role TEXT;')
    }
    if (!grantCols.some(col => col.name === 'sub_bot_instructions')) {
      db.exec('ALTER TABLE bot_session_web_grants ADD COLUMN sub_bot_instructions TEXT;')
    }
    const receiptCols = db.prepare('PRAGMA table_info(bot_dispatch_receipts)').all() as Array<{ name: string }>
    if (!receiptCols.some(col => col.name === 'dispatch_id')) {
      db.exec('ALTER TABLE bot_dispatch_receipts ADD COLUMN dispatch_id TEXT;')
    }
  }

  listMentionRecords(botId: string, limit = 100): PersistedBotMentionRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)))
    const rows = this.db.prepare(`
      SELECT id, role, text, badge, thinking_agent AS thinkingAgent, mention_state AS mentionState,
        share_id AS shareId, prompt_text AS promptText, baseline_seq AS baselineSeq,
        mentions_json AS mentionsJson, server_id AS serverId, session_id AS sessionId, time
      FROM (
        SELECT *, rowid AS seqRow FROM bot_mention_records WHERE bot_id = ?
        ORDER BY time DESC, rowid DESC LIMIT ?
      ) ORDER BY time ASC, seqRow ASC
    `).all(botId, safeLimit) as Array<{
      id: string
      role: 'user' | 'assistant'
      text: string
      badge: string | null
      thinkingAgent: string | null
      mentionState: 'thinking' | 'done' | 'pending' | 'error' | null
      shareId: string | null
      promptText: string | null
      baselineSeq: number | null
      mentionsJson: string | null
      serverId: string | null
      sessionId: string | null
      time: number
    }>
    return rows.map((row) => {
      let mentions: string[] | undefined
      if (row.mentionsJson) {
        try {
          const parsed = JSON.parse(row.mentionsJson) as unknown
          if (Array.isArray(parsed)) mentions = parsed.filter((v): v is string => typeof v === 'string')
        } catch { /* ignore */ }
      }
      return {
        id: row.id,
        role: row.role,
        text: row.text,
        ...(row.badge !== null ? { badge: row.badge } : {}),
        ...(row.thinkingAgent !== null ? { thinkingAgent: row.thinkingAgent } : {}),
        ...(row.mentionState !== null ? { mentionState: row.mentionState } : {}),
        ...(row.shareId !== null ? { shareId: row.shareId } : {}),
        ...(row.promptText !== null ? { promptText: row.promptText } : {}),
        ...(row.baselineSeq !== null ? { baselineSeq: row.baselineSeq } : {}),
        ...(mentions && mentions.length > 0 ? { mentions } : {}),
        ...(row.serverId !== null && row.sessionId !== null
          ? { sessionTarget: { serverId: row.serverId, sessionId: row.sessionId } }
          : {}),
        time: row.time,
      }
    })
  }

  upsertMentionRecord(botId: string, record: PersistedBotMentionRecord): void {
    this.db.prepare(`
      INSERT INTO bot_mention_records (
        bot_id, id, role, text, badge, thinking_agent, mention_state,
        share_id, prompt_text, baseline_seq, mentions_json, server_id, session_id, time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, id) DO UPDATE SET
        text = excluded.text,
        badge = excluded.badge,
        thinking_agent = excluded.thinking_agent,
        mention_state = excluded.mention_state,
        share_id = excluded.share_id,
        prompt_text = excluded.prompt_text,
        baseline_seq = excluded.baseline_seq,
        mentions_json = excluded.mentions_json,
        server_id = excluded.server_id,
        session_id = excluded.session_id,
        time = excluded.time
    `).run(
      botId,
      record.id,
      record.role,
      record.text,
      record.badge ?? null,
      record.thinkingAgent ?? null,
      record.mentionState ?? null,
      record.shareId ?? null,
      record.promptText ?? null,
      record.baselineSeq ?? null,
      record.mentions && record.mentions.length > 0 ? JSON.stringify(record.mentions) : null,
      record.sessionTarget?.serverId ?? null,
      record.sessionTarget?.sessionId ?? null,
      record.time,
    )
    this.db.prepare(`
      DELETE FROM bot_mention_records
      WHERE bot_id = ? AND id NOT IN (
        SELECT id FROM bot_mention_records WHERE bot_id = ? ORDER BY time DESC, rowid DESC LIMIT 500
      )
    `).run(botId, botId)
  }

  listRecentBots(botId: string, limit = 8): PersistedRecentBotRecord[] {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)))
    const rows = this.db.prepare(`
      SELECT server_id AS serverId, session_id AS sessionId, opened_at AS openedAt,
        title, server_name AS serverName, model_label AS modelLabel, cwd,
        summary_text AS summaryText, last_message_text AS lastMessageText,
        last_message_at AS lastMessageAt, updated_at AS updatedAt
      FROM bot_recent_sessions
      WHERE bot_id = ?
      ORDER BY opened_at DESC, rowid DESC
      LIMIT ?
    `).all(botId, safeLimit) as Array<{
      serverId: string
      sessionId: string
      openedAt: number
      title: string | null
      serverName: string | null
      modelLabel: string | null
      cwd: string | null
      summaryText: string | null
      lastMessageText: string | null
      lastMessageAt: number | null
      updatedAt: number | null
    }>
    return rows.map(row => ({
      serverId: row.serverId,
      sessionId: row.sessionId,
      openedAt: row.openedAt,
      ...(row.title !== null ? { title: row.title } : {}),
      ...(row.serverName !== null ? { serverName: row.serverName } : {}),
      ...(row.modelLabel !== null ? { modelLabel: row.modelLabel } : {}),
      ...(row.cwd !== null ? { cwd: row.cwd } : {}),
      ...(row.summaryText !== null ? { summaryText: row.summaryText } : {}),
      ...(row.lastMessageText !== null ? { lastMessageText: row.lastMessageText } : {}),
      ...(row.lastMessageAt !== null ? { lastMessageAt: row.lastMessageAt } : {}),
      ...(row.updatedAt !== null ? { updatedAt: row.updatedAt } : {}),
    }))
  }

  upsertRecentBot(botId: string, record: PersistedRecentBotRecord, limit = 8): PersistedRecentBotRecord[] {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)))
    this.db.prepare(`
      INSERT INTO bot_recent_sessions (
        bot_id, server_id, session_id, opened_at, title, server_name,
        model_label, cwd, summary_text, last_message_text, last_message_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, server_id, session_id) DO UPDATE SET
        opened_at = MAX(bot_recent_sessions.opened_at, excluded.opened_at),
        title = COALESCE(excluded.title, bot_recent_sessions.title),
        server_name = COALESCE(excluded.server_name, bot_recent_sessions.server_name),
        model_label = COALESCE(excluded.model_label, bot_recent_sessions.model_label),
        cwd = COALESCE(excluded.cwd, bot_recent_sessions.cwd),
        summary_text = COALESCE(excluded.summary_text, bot_recent_sessions.summary_text),
        last_message_text = COALESCE(excluded.last_message_text, bot_recent_sessions.last_message_text),
        last_message_at = COALESCE(excluded.last_message_at, bot_recent_sessions.last_message_at),
        updated_at = COALESCE(excluded.updated_at, bot_recent_sessions.updated_at)
    `).run(
      botId,
      record.serverId,
      record.sessionId,
      record.openedAt,
      record.title ?? null,
      record.serverName ?? null,
      record.modelLabel ?? null,
      record.cwd ?? null,
      record.summaryText ?? null,
      record.lastMessageText ?? null,
      record.lastMessageAt ?? null,
      record.updatedAt ?? null,
    )
    this.db.prepare(`
      DELETE FROM bot_recent_sessions
      WHERE bot_id = ? AND rowid NOT IN (
        SELECT rowid FROM bot_recent_sessions WHERE bot_id = ? ORDER BY opened_at DESC, rowid DESC LIMIT ?
      )
    `).run(botId, botId, safeLimit)
    return this.listRecentBots(botId, safeLimit)
  }

  removeRecentBot(botId: string, target: { readonly serverId: string; readonly sessionId: string }): void {
    this.db.prepare('DELETE FROM bot_recent_sessions WHERE bot_id = ? AND server_id = ? AND session_id = ?')
      .run(botId, target.serverId, target.sessionId)
  }

  clearRecentBots(botId: string): void {
    this.db.prepare('DELETE FROM bot_recent_sessions WHERE bot_id = ?').run(botId)
  }

  listGrants(botId: string): BotSessionGrant[] {
    const rows = this.db.prepare(`SELECT server_id AS serverId, session_id AS sessionId, share_id AS shareId,
      label, alias, can_send AS canSend, sub_bot_role AS role, sub_bot_instructions AS instructions
      FROM bot_session_web_grants WHERE bot_id = ? ORDER BY rowid`).all(botId)
    return (rows as unknown as Array<Omit<BotSessionGrant, 'canSend' | 'alias'> & {
      alias: string | null; canSend: number; role: string | null; instructions: string | null
    }>)
      .map(row => ({
        serverId: row.serverId,
        sessionId: row.sessionId,
        shareId: row.shareId,
        label: row.label,
        ...(row.alias ? { alias: row.alias } : {}),
        ...(row.role && row.instructions ? { subBot: { role: row.role, instructions: row.instructions } } : {}),
        canSend: row.canSend === 1,
      }))
  }

  saveGrant(botId: string, target: Pick<BotSessionGrant, 'serverId' | 'sessionId'>, label: string, canSend: boolean,
    subBot?: BotSessionGrant['subBot']): BotSessionGrant | undefined {
    const row = this.db.prepare(`INSERT INTO bot_session_web_grants (bot_id, server_id, session_id, share_id, label, can_send, sub_bot_role, sub_bot_instructions)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE
        (SELECT count(*) FROM bot_session_web_grants WHERE bot_id = ?) < 100 OR
        EXISTS (SELECT 1 FROM bot_session_web_grants WHERE bot_id = ? AND server_id = ? AND session_id = ?)
      ON CONFLICT(bot_id, server_id, session_id) DO UPDATE SET label = excluded.label, can_send = excluded.can_send
      RETURNING share_id AS shareId, alias, sub_bot_role AS role, sub_bot_instructions AS instructions`)
      .get(botId, target.serverId, target.sessionId, `web_${randomUUID()}`, label, Number(canSend),
        subBot?.role ?? null, subBot?.instructions ?? null, botId, botId, target.serverId, target.sessionId) as
      | { shareId?: string; alias?: string | null; role?: string | null; instructions?: string | null }
      | undefined
    if (typeof row?.shareId === 'string') {
      return {
        serverId: target.serverId,
        sessionId: target.sessionId,
        shareId: row.shareId,
        label,
        ...(row.alias ? { alias: row.alias } : {}),
        ...(row.role && row.instructions ? { subBot: { role: row.role, instructions: row.instructions } } : {}),
        canSend,
      }
    }
  }

  renameGrant(botId: string, target: Pick<BotSessionGrant, 'serverId' | 'sessionId'>, alias: string | null): BotSessionGrant | undefined {
    const row = this.db.prepare(`UPDATE bot_session_web_grants SET alias = ?
      WHERE bot_id = ? AND server_id = ? AND session_id = ?
      RETURNING share_id AS shareId, label, alias, can_send AS canSend,
        sub_bot_role AS role, sub_bot_instructions AS instructions`)
      .get(alias, botId, target.serverId, target.sessionId) as
      | { shareId?: string; label?: string; alias?: string | null; canSend?: number; role?: string | null; instructions?: string | null }
      | undefined
    if (typeof row?.shareId === 'string') {
      return {
        serverId: target.serverId,
        sessionId: target.sessionId,
        shareId: row.shareId,
        label: row.label ?? target.sessionId,
        ...(row.alias ? { alias: row.alias } : {}),
        ...(row.role && row.instructions ? { subBot: { role: row.role, instructions: row.instructions } } : {}),
        canSend: row.canSend === 1,
      }
    }
  }

  revokeGrant(botId: string, target: Pick<BotSessionGrant, 'serverId' | 'sessionId'>): void {
    this.db.prepare('DELETE FROM bot_session_web_grants WHERE bot_id = ? AND server_id = ? AND session_id = ?')
      .run(botId, target.serverId, target.sessionId)
  }

  private get(identity: ReceiptIdentity): Row | undefined {
    return this.db.prepare('SELECT * FROM bot_dispatch_receipts WHERE bot_id = ? AND request_id = ?')
      .get(identity.botId, identity.requestId) as unknown as Row | undefined
  }

  private key(identity: ReceiptIdentity): string {
    return JSON.stringify([identity.botId, identity.requestId])
  }

  private matches(row: Row, identity: ReceiptIdentity): boolean {
    return row.share_id === identity.shareId && row.server_id === identity.serverId && row.session_id === identity.sessionId
  }

  private receipt(row: Row, identity: ReceiptIdentity): DispatchReceipt {
    // A leftover intent is never re-dispatched. The process may have crashed after the remote enqueue.
    const status = row.status === 'sending' && !this.inFlight.has(this.key(identity)) ? 'unconfirmed' : row.status
    return { status, requestId: identity.requestId, updatedAt: row.updated_at }
  }

  read(identity: ReceiptIdentity): DispatchReceipt | undefined {
    const row = this.get(identity)
    return row && this.matches(row, identity) ? this.receipt(row, identity) : undefined
  }

  readDispatchId(identity: ReceiptIdentity): string | undefined {
    const row = this.get(identity)
    if (row && this.matches(row, identity)) return row.dispatch_id ?? undefined
  }

  lookup(request: DispatchRequest): Exclude<Claim, { kind: 'new' }> | undefined {
    const row = this.get(request)
    if (!row) return
    if (!this.matches(row, request) || row.text_sha256 !== sha256Hex(request.text)) return { kind: 'conflict' }
    return { kind: 'existing', receipt: this.receipt(row, request) }
  }

  claim(request: DispatchRequest): Claim {
    // A caller-chosen ID must not collide in the shared worker's RPC namespace.
    const dispatchId = randomUUID()
    const inserted = this.db.prepare(`
      INSERT INTO bot_dispatch_receipts (bot_id, request_id, share_id, server_id, session_id, text_sha256, status, updated_at, dispatch_id)
      VALUES (?, ?, ?, ?, ?, ?, 'sending', ?, ?) ON CONFLICT (bot_id, request_id) DO NOTHING
    `).run(request.botId, request.requestId, request.shareId, request.serverId, request.sessionId, sha256Hex(request.text), Date.now(), dispatchId)
    if (inserted.changes === 0) {
      const existing = this.lookup(request)
      if (!existing) throw new Error('Dispatch receipt disappeared during admission')
      return existing
    }
    this.inFlight.add(this.key(request))
    return { kind: 'new', dispatchId }
  }

  finish(identity: ReceiptIdentity, status: FinalStatus): void {
    if (!this.inFlight.delete(this.key(identity))) return
    this.db.prepare(`UPDATE bot_dispatch_receipts SET status = ?, updated_at = ?
      WHERE bot_id = ? AND request_id = ? AND share_id = ? AND server_id = ? AND session_id = ? AND status = 'sending'`)
      .run(status, Date.now(), identity.botId, identity.requestId, identity.shareId, identity.serverId, identity.sessionId)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
