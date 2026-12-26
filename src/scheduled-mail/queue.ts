import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SecretBox } from '../http/crypto.js';

export const scheduledStatuses = ['scheduled', 'sending', 'retry_wait', 'sent', 'failed', 'cancelled', 'delivery_unknown'] as const;
export type ScheduledStatus = typeof scheduledStatuses[number];
export type Origin = { kind: 'web' } | { kind: 'oauth' | 'api'; id: number; identity: string };
export interface Binding {
  mailboxId: number;
  mailboxIdentity: string;
  origin: Origin;
  actor: string;
}

export interface Delivery {
  outcome: 'accepted' | 'partial';
  accepted: string[];
  rejected: string[];
}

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
  delivery?: Delivery;
}

type Row = {
  id: string; user_id: number; account: string; send_at: number; status: ScheduledStatus; attempts: number;
  last_error: string | null; created_at: number; updated_at: number; message_id: string;
  origin_token_id: number | null; origin_grant_id: number | null; idempotency_key: string | null;
  payload: string; lease_until: number | null; binding: string | null; request_hash: string | null;
  delivery: string | null; delivery_deadline: number | null;
};

const now = () => Math.floor(Date.now() / 1000);
const DAY = 86400;
const LEGACY_REASON = 'Original authorization could not be verified after upgrade. Schedule this message again.';
export const AUTHORIZATION_INVALID = 'The original sending authorization or mailbox is no longer available.';
const WINDOW_EXPIRED = 'The delivery window expired.';
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_PENDING = 200;

export class ScheduledMailQueue {
  private readonly box: SecretBox;
  private maintainAfter = 0;

  constructor(private readonly db: DatabaseSync, secret: string, private readonly historyDays = 0) {
    if (secret.length < 32) throw new Error('Scheduled Mail requires a strong encryption secret.');
    this.box = new SecretBox(secret);
    this.transaction(() => {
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
      CREATE INDEX IF NOT EXISTS scheduled_mail_user ON scheduled_mail(user_id,created_at);
      CREATE TABLE IF NOT EXISTS scheduled_mail_events (
        id INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES scheduled_mail(id) ON DELETE CASCADE,
        event TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS scheduled_mail_events_job ON scheduled_mail_events(job_id,created_at);
      CREATE TABLE IF NOT EXISTS scheduled_mail_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
      const columns = db.prepare('PRAGMA table_info(scheduled_mail)').all();
      for (const [name, type] of [
        ['origin_token_id', 'INTEGER'], ['origin_grant_id', 'INTEGER'], ['idempotency_key', 'TEXT'],
        ['binding', 'TEXT'], ['request_hash', 'TEXT'], ['delivery', 'TEXT'], ['delivery_deadline', 'INTEGER'],
      ]) {
        if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE scheduled_mail ADD COLUMN ${name} ${type}`);
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS scheduled_mail_idempotency
        ON scheduled_mail(user_id,idempotency_key) WHERE idempotency_key IS NOT NULL;`);
      const originMatches = (kind: string, idField: string) => `${idField}=OLD.id
        AND json_extract(binding,'$.origin.kind')='${kind}'
        AND json_extract(binding,'$.origin.identity')=OLD.schedule_identity`;
      const mailboxMatches = "json_extract(binding,'$.mailboxId')=OLD.id AND json_extract(binding,'$.mailboxIdentity')=OLD.schedule_identity";
      for (const [name, event, matches] of [
        ['grant_removed', 'DELETE ON grants', originMatches('oauth', 'origin_grant_id')],
        ['grant_narrowed', "UPDATE OF scopes ON grants WHEN instr(' ' || NEW.scopes || ' ', ' mail:schedule ')=0",
          originMatches('oauth', 'origin_grant_id')],
        ['token_removed', 'DELETE ON api_tokens', originMatches('api', 'origin_token_id')],
        ['token_revoked', 'UPDATE OF revoked_at ON api_tokens WHEN NEW.revoked_at IS NOT NULL',
          originMatches('api', 'origin_token_id')],
        ['mailbox_removed', 'DELETE ON mail_accounts', mailboxMatches],
        ['mailbox_changed', 'UPDATE OF schedule_identity ON mail_accounts WHEN NEW.schedule_identity!=OLD.schedule_identity', mailboxMatches],
      ]) {
        const pending = `user_id=OLD.user_id AND status IN ('scheduled','retry_wait') AND ${matches}`;
        db.exec(`CREATE TRIGGER IF NOT EXISTS scheduled_mail_${name} AFTER ${event} BEGIN
          INSERT INTO scheduled_mail_events(job_id,event,detail,created_at)
            SELECT id,'failed','${AUTHORIZATION_INVALID}',unixepoch() FROM scheduled_mail WHERE ${pending};
          UPDATE scheduled_mail SET status='failed',last_error='${AUTHORIZATION_INVALID}',payload='',updated_at=unixepoch()
            WHERE ${pending};
        END;`);
      }
      // Legacy rows stay visible with their encrypted content and history, but can no longer reach SMTP.
      this.moveJobs(
        "binding IS NULL AND status IN ('scheduled','retry_wait')",
        [], 'failed', LEGACY_REASON, false,
      );
    });
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private map(r: Row): ScheduledEmail {
    const delivery = r.delivery
      ? JSON.parse(this.box.decrypt(r.delivery, `scheduled-delivery:${r.id}:${r.user_id}`)) as Delivery
      : undefined;
    return { id: r.id, userId: r.user_id, account: r.account, sendAt: r.send_at, status: r.status, attempts: r.attempts,
      lastError: r.last_error, createdAt: r.created_at, updatedAt: r.updated_at, messageId: r.message_id,
      originTokenId: r.origin_token_id, originGrantId: r.origin_grant_id, ...(delivery ? { delivery } : {}) };
  }

  isEnabled(): boolean {
    const setting = this.db.prepare("SELECT value FROM scheduled_mail_settings WHERE key='enabled'").get();
    return setting?.value !== 'false';
  }

  setEnabled(enabled: boolean): void {
    this.db.prepare("INSERT INTO scheduled_mail_settings(key,value) VALUES('enabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(enabled ? 'true' : 'false');
  }

  schedule(userId: number, account: string, sendAt: number, payload: unknown, binding: Binding,
           authorized: () => boolean, idempotencyKey?: string, request: unknown = payload): ScheduledEmail {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new Error('Invalid user');
    if (!account.trim()) throw new Error('Account required');
    if (idempotencyKey && (idempotencyKey.length > 128 || idempotencyKey.length < 8)) {
      throw new Error('idempotency_key must contain 8–128 characters');
    }
    const id = randomUUID();
    const messageId = `<${id}@scheduled.mcp-imap>`;
    const hash = createHash('sha256').update(JSON.stringify([account, sendAt, request])).digest('hex');
    const encrypted = this.box.encrypt(JSON.stringify(payload), `scheduled-mail:${id}:${userId}`);
    const origin = binding.origin;

    return this.transaction(() => {
      if (!this.isEnabled()) throw new Error('Scheduled Mail is paused by administrator');
      if (!authorized()) throw new Error(AUTHORIZATION_INVALID);
      if (idempotencyKey) {
        const previous = this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND idempotency_key=?')
          .get(userId, idempotencyKey) as Row | undefined;
        if (previous) {
          if (previous.request_hash !== hash) throw new Error('Idempotency key already used. Use a new key for a new message.');
          return this.map(previous);
        }
      }
      const time = now();
      if (!Number.isSafeInteger(sendAt) || sendAt <= time || sendAt > time + 366 * DAY) {
        throw new Error('send_at must be in the future, within one year');
      }
      const usage = this.db.prepare(`
        SELECT count(*) AS jobs, coalesce(sum(length(payload)),0) AS bytes FROM scheduled_mail
        WHERE user_id=? AND status IN ('scheduled','retry_wait','sending')
      `).get(userId) as { jobs: number; bytes: number };
      if (usage.jobs >= MAX_PENDING || usage.bytes + encrypted.length > MAX_PENDING_BYTES) {
        throw new Error('Scheduled email quota exceeded (200 active jobs or 64 MiB per user)');
      }
      const row = this.db.prepare(`
        INSERT INTO scheduled_mail(id,user_id,account,send_at,status,payload,message_id,created_at,updated_at,origin_token_id,
          idempotency_key,origin_grant_id,binding,request_hash,delivery_deadline)
        VALUES(?,?,?,?,'scheduled',?,?,?,?,?,?,?,?,?,?) RETURNING *
      `).get(id, userId, account, sendAt, encrypted, messageId, time, time,
        origin.kind === 'api' ? origin.id : null, idempotencyKey ?? null, origin.kind === 'oauth' ? origin.id : null,
        JSON.stringify(binding), hash, sendAt + DAY) as Row;
      this.event(id, 'scheduled');
      return this.map(row);
    });
  }

  get(userId: number, id: string): ScheduledEmail | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND id=?').get(userId, id) as Row | undefined;
    return row && this.map(row);
  }

  list(userId: number, status?: ScheduledStatus, limit = 100): ScheduledEmail[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = status
      ? this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND status=? ORDER BY send_at DESC LIMIT ?').all(userId, status, safeLimit)
      : this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? ORDER BY send_at DESC LIMIT ?').all(userId, safeLimit);
    return (rows as Row[]).map(row => this.map(row));
  }

  listAll(limit = 200): ScheduledEmail[] {
    return (this.db.prepare('SELECT * FROM scheduled_mail ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, Math.floor(limit)))) as Row[]).map(row => this.map(row));
  }

  countsAll(): Array<{ status: ScheduledStatus; total: number }> {
    return this.db.prepare('SELECT status,COUNT(*) AS total FROM scheduled_mail GROUP BY status').all() as Array<{ status: ScheduledStatus; total: number }>;
  }

  cancel(userId: number, id: string): boolean {
    return this.transaction(() => this.moveJobs(
      "id=? AND user_id=? AND status IN ('scheduled','retry_wait')", [id, userId], 'cancelled',
    ) === 1);
  }

  claim(): { job: ScheduledEmail; payload: unknown; binding: Binding } | undefined {
    const row = this.transaction(() => {
      if (!this.isEnabled()) return undefined;
      const time = now();
      this.moveJobs("status IN ('scheduled','retry_wait') AND delivery_deadline<=?", [time], 'failed', WINDOW_EXPIRED);
      const job = this.db.prepare(`UPDATE scheduled_mail SET status='sending',attempts=attempts+1,lease_until=?,updated_at=?
        WHERE id=(SELECT id FROM scheduled_mail WHERE status IN ('scheduled','retry_wait')
          AND binding IS NOT NULL AND send_at<=? ORDER BY send_at,id LIMIT 1) RETURNING *`)
        .get(time + 15 * 60, time, time) as Row | undefined;
      if (job) this.event(job.id, 'sending', `attempt ${job.attempts}`);
      return job;
    });
    if (!row) return undefined;
    const job = this.map(row);
    try {
      return { job, payload: JSON.parse(this.box.decrypt(row.payload, `scheduled-mail:${row.id}:${row.user_id}`)),
        binding: JSON.parse(row.binding!) as Binding };
    } catch {
      this.complete(job.id, 'failed', 'The stored message could not be opened.');
      return undefined;
    }
  }

  complete(id: string, status: 'sent' | 'failed' | 'retry_wait' | 'delivery_unknown', error?: string, retryAt?: number,
           delivery?: Delivery, authorized?: () => boolean): boolean {
    if (status === 'retry_wait' && (!retryAt || !authorized)) throw new Error('Retry needs a time and authorization check');
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM scheduled_mail WHERE id=? AND status='sending'").get(id) as Row | undefined;
      if (!row) return false;
      if (status === 'retry_wait' && !authorized?.()) {
        status = 'failed';
        error = AUTHORIZATION_INVALID;
      } else if (status === 'retry_wait' && (retryAt! <= now() || retryAt! >= row.delivery_deadline!)) {
        status = 'failed';
        error = WINDOW_EXPIRED;
      }
      const encrypted = delivery ? this.box.encrypt(JSON.stringify(delivery), `scheduled-delivery:${id}:${row.user_id}`) : null;
      this.db.prepare(`UPDATE scheduled_mail SET status=?,last_error=?,send_at=CASE WHEN ?='retry_wait' THEN ? ELSE send_at END,
        payload=CASE WHEN ?='retry_wait' THEN payload ELSE '' END,delivery=?,lease_until=NULL,updated_at=? WHERE id=?`)
        .run(status, error?.slice(0, 1000) ?? null, status, retryAt ?? null, status, encrypted, now(), id);
      this.event(id, delivery?.outcome === 'partial' ? 'partial' : status, error?.slice(0, 1000));
      return true;
    });
  }

  note(id: string, detail: string): void {
    this.event(id, 'archive_warning', detail);
  }

  private moveJobs(where: string, args: Array<string | number>, status: ScheduledStatus, detail?: string, clearPayload = true): number {
    const rows = this.db.prepare(`UPDATE scheduled_mail SET status=?,last_error=?,lease_until=NULL,updated_at=?,
      payload=CASE WHEN ? THEN '' ELSE payload END WHERE ${where} RETURNING id`)
      .all(status, detail ?? null, now(), clearPayload ? 1 : 0, ...args);
    for (const row of rows) this.event(String(row.id), status, detail);
    return rows.length;
  }

  private event(id: string, event: string, detail?: string): void {
    this.db.prepare('INSERT INTO scheduled_mail_events(job_id,event,detail,created_at) VALUES(?,?,?,?)')
      .run(id, event, detail ?? null, now());
  }

  history(userId: number, id: string): Array<{ event: string; detail: string | null; created_at: number }> {
    return this.db.prepare('SELECT e.event,e.detail,e.created_at FROM scheduled_mail_events e JOIN scheduled_mail j ON j.id=e.job_id WHERE j.user_id=? AND j.id=? ORDER BY e.id')
      .all(userId, id) as Array<{ event: string; detail: string | null; created_at: number }>;
  }

  counts(userId: number): Array<{ status: ScheduledStatus; total: number }> {
    return this.db.prepare('SELECT status,COUNT(*) AS total FROM scheduled_mail WHERE user_id=? GROUP BY status')
      .all(userId) as Array<{ status: ScheduledStatus; total: number }>;
  }

  maintain(): number {
    return this.transaction(() => {
      const time = now();
      const recovered = this.moveJobs("status='sending' AND (lease_until IS NULL OR lease_until<=?)", [time],
        'delivery_unknown', 'Worker interrupted during SMTP send; manual reconciliation required.', false);
      if (this.historyDays && time >= this.maintainAfter) {
        this.db.prepare(`DELETE FROM scheduled_mail WHERE status IN ('sent','failed','cancelled','delivery_unknown')
          AND updated_at<=?`).run(time - this.historyDays * DAY);
        this.maintainAfter = time + 3600;
      }
      return recovered;
    });
  }
}
