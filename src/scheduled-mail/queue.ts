import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SecretBox } from '../http/crypto.js';
import { ToolError } from '../imap.js';

export const states = ['queued', 'sending', 'sent', 'cancelled', 'failed', 'uncertain'] as const;
export type State = typeof states[number];
export interface Row {
  id: string; user_id: number; account_id: number; grant_id: number; send_at: number; next_at: number;
  state: State; claimed_at: number | null; attempts: number; payload: string | null; metadata: string;
  request_hash: string; detail: string | null;
}
export interface Metadata {
  account: string; subject: string; recipients: string[]; messageId: string;
}
export interface Payload {
  raw: string;
  envelope: { from: string | false; to: string[] };
  sender: string;
  saveToSent: boolean;
  reply?: { mailbox: string; uid: number; messageId?: string };
}
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS scheduled_mail (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL,
    grant_id INTEGER NOT NULL,
    send_at INTEGER NOT NULL,
    next_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','sent','cancelled','failed','uncertain')),
    claimed_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    payload TEXT,
    metadata TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    idem_key TEXT,
    detail TEXT,
    UNIQUE(user_id, idem_key)
  );
  CREATE INDEX IF NOT EXISTS scheduled_mail_due ON scheduled_mail(state,next_at,send_at);
  CREATE INDEX IF NOT EXISTS scheduled_mail_owner ON scheduled_mail(user_id,send_at,id);
  CREATE INDEX IF NOT EXISTS scheduled_mail_mailbox ON scheduled_mail(user_id,account_id,state,claimed_at);
  CREATE TRIGGER IF NOT EXISTS scheduled_mail_grant_revoked AFTER DELETE ON grants
  BEGIN
    UPDATE scheduled_mail SET state='failed',payload=NULL,detail='Sending authorization revoked or expired.'
      WHERE user_id=OLD.user_id AND grant_id=OLD.id AND state='queued';
  END;
  CREATE TRIGGER IF NOT EXISTS scheduled_mail_mailbox_removed AFTER DELETE ON mail_accounts
  BEGIN
    UPDATE scheduled_mail SET state='failed',payload=NULL,detail='Scheduled mailbox removed.'
      WHERE user_id=OLD.user_id AND account_id=OLD.id AND state='queued';
  END;
`;

export class ScheduledQueue {
  private readonly box: SecretBox;
  constructor(private readonly db: DatabaseSync, secret: string) {
    this.box = new SecretBox(secret);
    db.exec(SCHEMA);
  }

  private aad(id: string, kind: string) { return `scheduled_mail:${kind}:${id}`; }

  hash(args: unknown) {
    return createHash('sha256').update(JSON.stringify(args)).digest('hex');
  }

  existing(userId: number, key: string | undefined, hash: string) {
    if (!key) return undefined;
    const row = this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id = ? AND idem_key = ?').get(userId, key) as unknown as Row | undefined;
    if (row && row.request_hash !== hash) throw new ToolError('Idempotency key already used for a different email.');
    return row;
  }

  add(userId: number, accountId: number, grantId: number, at: number, key: string | undefined, hash: string,
      metadata: Metadata, payload: Payload): Row {
    const id = randomUUID();
    const result = this.db.prepare(`
      INSERT INTO scheduled_mail(id,user_id,account_id,grant_id,send_at,next_at,idem_key,request_hash,metadata,payload)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,idem_key) DO NOTHING
    `).run(id,userId,accountId,grantId,at,at,key ?? null,hash,
      this.box.encrypt(JSON.stringify(metadata),this.aad(id,'metadata')),
      this.box.encrypt(JSON.stringify(payload),this.aad(id,'payload')));
    if (!result.changes) return this.existing(userId,key,hash)!;
    return this.get(userId,id)!;
  }

  get(userId: number, id: string) {
    return this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND id=?').get(userId,id) as unknown as Row | undefined;
  }

  list(userId: number, accountId: number | null, state: State | null, from: number | null, to: number | null, offset: number) {
    return this.db.prepare(`
      SELECT id,send_at,state,metadata,attempts,detail FROM scheduled_mail
      WHERE user_id=? AND (? IS NULL OR account_id=?) AND (? IS NULL OR state=?)
        AND (? IS NULL OR send_at>=?) AND (? IS NULL OR send_at<=?)
      ORDER BY send_at,id LIMIT 51 OFFSET ?
    `).all(userId,accountId,accountId,state,state,from,from,to,to,offset) as unknown as Row[];
  }

  summary(row: Row) {
    const meta = JSON.parse(this.box.decrypt(row.metadata,this.aad(row.id,'metadata'))) as Metadata;
    return { id:row.id, send_at:new Date(row.send_at).toISOString(), state:row.state,
      attempts:row.attempts, ...meta, ...(row.detail ? { detail:row.detail } : {}) };
  }

  payload(row: Row): Payload {
    return JSON.parse(this.box.decrypt(row.payload!,this.aad(row.id,'payload'))) as Payload;
  }

  cancel(userId: number, id: string) {
    this.db.prepare(`
      UPDATE scheduled_mail SET state='cancelled',payload=NULL WHERE user_id=? AND id=? AND state='queued'
    `).run(userId,id);
    return this.get(userId,id);
  }

  claim(now: number, spacing: number) {
    return this.db.prepare(`
      UPDATE scheduled_mail SET state='sending', claimed_at=?, attempts=attempts+1
      WHERE id=(
        SELECT job.id FROM scheduled_mail job
        WHERE job.state='queued' AND job.next_at<=? AND NOT EXISTS (
          SELECT 1 FROM scheduled_mail other
          WHERE other.user_id=job.user_id AND other.account_id=job.account_id
            AND (other.state='sending' OR other.claimed_at>?)
        )
        ORDER BY job.send_at,job.id LIMIT 1
      ) RETURNING *
    `).get(now,now,now-spacing) as unknown as Row | undefined;
  }

  recover(now: number) {
    this.db.prepare(`
      UPDATE scheduled_mail SET state='uncertain',payload=NULL,detail='Interrupted during delivery; check SMTP/Sent before resending.'
      WHERE state='sending' AND claimed_at<=?
    `).run(now-15*60_000);
  }

  finish(row: Row, state: State, detail: string | null, nextAt = row.next_at) {
    this.db.prepare(`
      UPDATE scheduled_mail SET state=?,detail=?,next_at=?,payload=CASE WHEN ?='queued' THEN payload ELSE NULL END
      WHERE id=? AND state='sending' AND attempts=?
    `).run(state,detail,nextAt,state,row.id,row.attempts);
  }

  archiveWarning(id: string, warning: string) {
    this.db.prepare(`
      UPDATE scheduled_mail SET detail=CASE WHEN detail IS NULL THEN ? ELSE detail || ' ' || ? END
      WHERE id=? AND state='sent'
    `).run(warning,warning,id);
  }
}
