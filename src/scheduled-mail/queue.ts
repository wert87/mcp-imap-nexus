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
  originTokenId: number | null;
  originGrantId: number | null;
}
type Row = { id: string; user_id: number; account: string; send_at: number; status: ScheduledStatus; attempts: number; last_error: string | null; created_at: number; updated_at: number; message_id: string; origin_token_id: number | null; origin_grant_id: number | null; idempotency_key: string | null; payload: string; lease_until: number | null };
const now = () => Math.floor(Date.now() / 1000);
const map = (r: Row): ScheduledEmail => ({ id: r.id, userId: r.user_id, account: r.account, sendAt: r.send_at, status: r.status, attempts: r.attempts, lastError: r.last_error, createdAt: r.created_at, updatedAt: r.updated_at, messageId: r.message_id, originTokenId: r.origin_token_id, originGrantId: r.origin_grant_id });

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
    db.exec(`CREATE TABLE IF NOT EXISTS scheduled_mail_events (
      id INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES scheduled_mail(id) ON DELETE CASCADE,
      event TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS scheduled_mail_events_job ON scheduled_mail_events(job_id,created_at);`);
    db.exec("CREATE TABLE IF NOT EXISTS scheduled_mail_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const columns = db.prepare('PRAGMA table_info(scheduled_mail)').all() as Array<{name:string}>;
    if (!columns.some(c=>c.name==='origin_token_id')) db.exec('ALTER TABLE scheduled_mail ADD COLUMN origin_token_id INTEGER');
    if (!columns.some(c=>c.name==='origin_grant_id')) db.exec('ALTER TABLE scheduled_mail ADD COLUMN origin_grant_id INTEGER');
    if (!columns.some(c=>c.name==='idempotency_key')) db.exec('ALTER TABLE scheduled_mail ADD COLUMN idempotency_key TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS scheduled_mail_idempotency ON scheduled_mail(user_id,idempotency_key) WHERE idempotency_key IS NOT NULL');
  }
  isEnabled():boolean {
    const setting=this.db.prepare("SELECT value FROM scheduled_mail_settings WHERE key='enabled'").get() as {value:string}|undefined;
    return setting?.value !== 'false';
  }
  setEnabled(enabled:boolean):void {
    this.db.prepare("INSERT INTO scheduled_mail_settings(key,value) VALUES('enabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(enabled?'true':'false');
  }
  schedule(userId: number, account: string, sendAt: number, payload: unknown, originTokenId: number | null = null, idempotencyKey?: string, originGrantId: number | null = null): ScheduledEmail {
    if (!this.isEnabled()) throw new Error('Scheduled Mail is paused by administrator');
    if (!Number.isSafeInteger(userId) || userId < 1) throw new Error('Invalid user');
    if (!account.trim()) throw new Error('Account required');
    if (!Number.isSafeInteger(sendAt) || sendAt <= now() || sendAt > now() + 366 * 86400) throw new Error('send_at must be in the future, within one year');
    if (idempotencyKey && (idempotencyKey.length > 128 || idempotencyKey.length < 8)) throw new Error('idempotency_key must contain 8–128 characters');
    if (idempotencyKey) {
      const previous = this.db.prepare('SELECT id FROM scheduled_mail WHERE user_id=? AND idempotency_key=?').get(userId,idempotencyKey) as {id:string}|undefined;
      if (previous) return this.get(userId,previous.id)!;
    }
    const active = this.db.prepare("SELECT COUNT(*) AS n FROM scheduled_mail WHERE user_id=? AND status IN ('scheduled','retry_wait','sending')").get(userId) as {n:number};
    if (active.n >= 200) throw new Error('Scheduled email quota exceeded (200 active jobs per user)');
    const id = randomUUID(), created = now();
    const messageId = `<${id}@scheduled.mcp-imap>`;
    const encrypted = this.box.encrypt(JSON.stringify(payload), `scheduled-mail:${id}:${userId}`);
    this.db.prepare(`INSERT INTO scheduled_mail(id,user_id,account,send_at,status,payload,message_id,created_at,updated_at,origin_token_id,idempotency_key,origin_grant_id)
      VALUES(?,?,?,?,'scheduled',?,?,?,?,?,?,?)`).run(id,userId,account,sendAt,encrypted,messageId,created,created,originTokenId,idempotencyKey??null,originGrantId);
    this.event(id,'scheduled');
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
  listAll(limit=200):ScheduledEmail[] {
    return (this.db.prepare('SELECT * FROM scheduled_mail ORDER BY created_at DESC LIMIT ?').all(Math.max(1,Math.min(200,Math.floor(limit)))) as Row[]).map(map);
  }
  countsAll():Array<{status:ScheduledStatus;total:number}> {
    return this.db.prepare('SELECT status,COUNT(*) AS total FROM scheduled_mail GROUP BY status').all() as Array<{status:ScheduledStatus;total:number}>;
  }
  cancel(userId: number,id: string): boolean {
    const changed=this.db.prepare(`UPDATE scheduled_mail SET status='cancelled',updated_at=?
      WHERE id=? AND user_id=? AND status IN ('scheduled','retry_wait')`).run(now(),id,userId).changes===1;
    if(changed)this.event(id,'cancelled');
    return changed;
  }
  claim(): { job: ScheduledEmail; payload: unknown } | undefined {
    if (!this.isEnabled()) return undefined;
    // SQLite UPDATE RETURNING atomically claims one due job, even across processes.
    const row=this.db.prepare(`UPDATE scheduled_mail SET status='sending',attempts=attempts+1,lease_until=?,updated_at=?
      WHERE id=(SELECT id FROM scheduled_mail WHERE status IN ('scheduled','retry_wait') AND send_at<=? ORDER BY send_at,id LIMIT 1)
      RETURNING *`).get(now()+120,now(),now()) as Row | undefined;
    if(!row) return undefined;
    this.event(row.id,'sending',`attempt ${row.attempts}`);
    return {job:map(row),payload:JSON.parse(this.box.decrypt(row.payload,`scheduled-mail:${row.id}:${row.user_id}`)) as unknown};
  }
  complete(id:string,status:'sent'|'failed'|'retry_wait'|'delivery_unknown',error?:string,retryAt?:number):void {
    if(status==='retry_wait' && (!retryAt || retryAt<=now())) throw new Error('Future retryAt required');
    this.db.prepare(`UPDATE scheduled_mail SET status=?,last_error=?,send_at=CASE WHEN ?='retry_wait' THEN ? ELSE send_at END,
      lease_until=NULL,updated_at=? WHERE id=? AND status='sending'`).run(status,error?.slice(0,1000)??null,status,retryAt??null,now(),id);
    this.event(id,status,error?.slice(0,1000));
  }
  private event(id:string,event:string,detail?:string):void {
    this.db.prepare('INSERT INTO scheduled_mail_events(job_id,event,detail,created_at) VALUES(?,?,?,?)').run(id,event,detail??null,now());
  }
  history(userId:number,id:string):Array<{event:string;detail:string|null;created_at:number}> {
    return this.db.prepare('SELECT e.event,e.detail,e.created_at FROM scheduled_mail_events e JOIN scheduled_mail j ON j.id=e.job_id WHERE j.user_id=? AND j.id=? ORDER BY e.id').all(userId,id) as Array<{event:string;detail:string|null;created_at:number}>;
  }
  counts(userId:number):Array<{status:ScheduledStatus;total:number}> {
    return this.db.prepare('SELECT status,COUNT(*) AS total FROM scheduled_mail WHERE user_id=? GROUP BY status').all(userId) as Array<{status:ScheduledStatus;total:number}>;
  }
  /** After a crash the SMTP outcome is unknown: do not automatically resend. */
  recoverUncertain():number {
    return Number(this.db.prepare(`UPDATE scheduled_mail SET status='delivery_unknown',last_error='Worker interrupted during SMTP send; manual reconciliation required',
      lease_until=NULL,updated_at=? WHERE status='sending' AND lease_until<?`).run(now(),now()).changes);
  }
}
