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
  status: FinalStatus | 'sending'
  updated_at: number
}

type Claim = { kind: 'conflict' } | { kind: 'new'; dispatchId: string } | { kind: 'existing'; receipt: DispatchReceipt }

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
        updated_at INTEGER NOT NULL, PRIMARY KEY (bot_id, request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bot_session_web_grants (
        bot_id TEXT NOT NULL, server_id TEXT NOT NULL, session_id TEXT NOT NULL, share_id TEXT NOT NULL,
        label TEXT NOT NULL, can_send INTEGER NOT NULL CHECK (can_send IN (0, 1)),
        PRIMARY KEY (bot_id, server_id, session_id), UNIQUE (bot_id, share_id)
      ) STRICT;
    `)
  }

  listGrants(botId: string): BotSessionGrant[] {
    const rows = this.db.prepare(`SELECT server_id AS serverId, session_id AS sessionId, share_id AS shareId,
      label, can_send AS canSend FROM bot_session_web_grants WHERE bot_id = ? ORDER BY rowid`).all(botId)
    return (rows as unknown as Array<Omit<BotSessionGrant, 'canSend'> & { canSend: number }>)
      .map(row => ({ ...row, canSend: row.canSend === 1 }))
  }

  saveGrant(botId: string, target: Pick<BotSessionGrant, 'serverId' | 'sessionId'>, label: string, canSend: boolean): BotSessionGrant | undefined {
    const row = this.db.prepare(`INSERT INTO bot_session_web_grants (bot_id, server_id, session_id, share_id, label, can_send)
      SELECT ?, ?, ?, ?, ?, ? WHERE
        (SELECT count(*) FROM bot_session_web_grants WHERE bot_id = ?) < 100 OR
        EXISTS (SELECT 1 FROM bot_session_web_grants WHERE bot_id = ? AND server_id = ? AND session_id = ?)
      ON CONFLICT(bot_id, server_id, session_id) DO UPDATE SET label = excluded.label, can_send = excluded.can_send
      RETURNING share_id AS shareId`).get(botId, target.serverId, target.sessionId, `web_${randomUUID()}`, label, Number(canSend),
      botId, botId, target.serverId, target.sessionId)
    if (typeof row?.shareId === 'string') return { serverId: target.serverId, sessionId: target.sessionId, shareId: row.shareId, label, canSend }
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

  lookup(request: DispatchRequest): Exclude<Claim, { kind: 'new' }> | undefined {
    const row = this.get(request)
    if (!row) return
    if (!this.matches(row, request) || row.text_sha256 !== sha256Hex(request.text)) return { kind: 'conflict' }
    return { kind: 'existing', receipt: this.receipt(row, request) }
  }

  claim(request: DispatchRequest): Claim {
    const inserted = this.db.prepare(`
      INSERT INTO bot_dispatch_receipts (bot_id, request_id, share_id, server_id, session_id, text_sha256, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'sending', ?) ON CONFLICT (bot_id, request_id) DO NOTHING
    `).run(request.botId, request.requestId, request.shareId, request.serverId, request.sessionId, sha256Hex(request.text), Date.now())
    if (inserted.changes === 0) {
      const existing = this.lookup(request)
      if (!existing) throw new Error('Dispatch receipt disappeared during admission')
      return existing
    }
    this.inFlight.add(this.key(request))
    // A caller-chosen ID must not collide in the shared worker's RPC namespace.
    return { kind: 'new', dispatchId: randomUUID() }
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
