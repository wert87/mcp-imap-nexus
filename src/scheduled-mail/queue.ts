import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SecretBox } from '../http/crypto.js';

export type ScheduledStatus = 'scheduled' | 'sending' | 'retry_wait' | 'sent' | 'failed' | 'cancelled' | 'delivery_unknown';
export interface ScheduledEmail {
  id: string;
  userId: number;
  account: string;
  sendAt: number;
  status: ScheduledStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  messageId: string;
}
type Row = { id: string; user_id: number; account: string; send_at: number; status: ScheduledStatus; attempts: number; last_error: string | null; created_at: number; updated_at: number; message_id: string; payload: string; lease_until: number | null };
const now = () => Math.floor(Date.now() / 1000);
const map = (r: Row): ScheduledEmail => ({ id: r.id, userId: r.user_id, account: r.account, sendAt: r.send_at, status: r.status, attempts: r.attempts, lastError: r.last_error, createdAt: r.created_at, updatedAt: r.updated_at, messageId: r.message_id });

/** Durable encrypted queue. A claimed job is never automatically retried after an uncertain SMTP result. */
export class ScheduledMailQueue {
  private readonly box: SecretBox;
  constructor(private readonly db: DatabaseSync, secret: string) {
    if (secret.length < 32) throw new Error('Scheduled Mail requires a strong encryption secret.');
    this.box = new SecretBox(secret);
    db.exec(`CREATE TABLE IF NOT EXISTS scheduled_mail (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      account TEXT NOT NULL,
      send_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('scheduled','sending','retry_wait','sent','failed','cancelled','delivery_unknown')),
      payload TEXT NOT NULL,
      message_id TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      lease_until INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scheduled_mail_due ON scheduled_mail(status,send_at);
    CREATE INDEX IF NOT EXISTS scheduled_mail_user ON scheduled_mail(user_id,created_at);`);
  }
  schedule(userId: number, account: string, sendAt: number, payload: unknown): ScheduledEmail {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new Error('Invalid user');
    if (!account.trim()) throw new Error('Account required');
    if (!Number.isSafeInteger(sendAt) || sendAt <= now() || sendAt > now() + 366 * 86400) throw new Error('send_at must be in the future, within one year');
    const id = randomUUID(), created = now();
    const messageId = `<${id}@scheduled.mcp-imap>`;
    const encrypted = this.box.encrypt(JSON.stringify(payload), `scheduled-mail:${id}:${userId}`);
    this.db.prepare(`INSERT INTO scheduled_mail(id,user_id,account,send_at,status,payload,message_id,created_at,updated_at)
      VALUES(?,?,?,?,'scheduled',?,?,?,?)`).run(id,userId,account,sendAt,encrypted,messageId,created,created);
    return this.get(userId,id)!;
  }
  get(userId: number,id: string): ScheduledEmail | undefined {
    const row=this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND id=?').get(userId,id) as Row | undefined;
    return row ? map(row) : undefined;
  }
  list(userId: number, status?: ScheduledStatus, limit=100): ScheduledEmail[] {
    const safeLimit=Math.max(1,Math.min(100,Math.floor(limit)));
    const rows = status
      ? this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND status=? ORDER BY send_at DESC LIMIT ?').all(userId,status,safeLimit)
      : this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? ORDER BY send_at DESC LIMIT ?').all(userId,safeLimit);
    return (rows as Row[]).map(map);
  }
  cancel(userId: number,id: string): boolean {
    return this.db.prepare(`UPDATE scheduled_mail SET status='cancelled',updated_at=?
      WHERE id=? AND user_id=? AND status IN ('scheduled','retry_wait')`).run(now(),id,userId).changes===1;
  }
  claim(): { job: ScheduledEmail; payload: unknown } | undefined {
    // SQLite UPDATE RETURNING atomically claims one due job, even across processes.
    const row=this.db.prepare(`UPDATE scheduled_mail SET status='sending',attempts=attempts+1,lease_until=?,updated_at=?
      WHERE id=(SELECT id FROM scheduled_mail WHERE status IN ('scheduled','retry_wait') AND send_at<=? ORDER BY send_at,id LIMIT 1)
      RETURNING *`).get(now()+120,now(),now()) as Row | undefined;
    if(!row) return undefined;
    return {job:map(row),payload:JSON.parse(this.box.decrypt(row.payload,`scheduled-mail:${row.id}:${row.user_id}`)) as unknown};
  }
  complete(id:string,status:'sent'|'failed'|'retry_wait'|'delivery_unknown',error?:string,retryAt?:number):void {
    if(status==='retry_wait' && (!retryAt || retryAt<=now())) throw new Error('Future retryAt required');
    this.db.prepare(`UPDATE scheduled_mail SET status=?,last_error=?,send_at=CASE WHEN ?='retry_wait' THEN ? ELSE send_at END,
      lease_until=NULL,updated_at=? WHERE id=? AND status='sending'`).run(status,error?.slice(0,1000)??null,status,retryAt??null,now(),id);
  }
  /** After a crash the SMTP outcome is unknown: do not automatically resend. */
  recoverUncertain():number {
    return this.db.prepare(`UPDATE scheduled_mail SET status='delivery_unknown',last_error='Worker interrupted during SMTP send; manual reconciliation required',
      lease_until=NULL,updated_at=? WHERE status='sending' AND lease_until<?`).run(now(),now()).changes;
  }
}
