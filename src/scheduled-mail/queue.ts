import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SecretBox } from '../http/crypto.js';
import type { Store } from '../http/store.js';
import { ToolError } from '../imap.js';

export const states = ['queued', 'sending', 'sent', 'partial', 'cancelled', 'failed', 'uncertain'] as const;
export type State = typeof states[number];

export interface Binding {
  userId: number;
  accountId: number;
  accountIdentity: string;
  grantId: number;
  grantIdentity: string;
}

export interface Row {
  id: string;
  user_id: number;
  account_id: number;
  account_identity: string;
  grant_id: number;
  grant_identity: string;
  send_at: number;
  next_at: number;
  expires_at: number;
  state: State;
  claimed_at: number | null;
  attempts: number;
  payload: string | null;
  metadata: string;
  delivery: string | null;
  request_hash: string;
  detail: string | null;
}

export interface Metadata {
  account: string;
  subject: string;
  recipients: string[];
  messageId: string;
}

export interface Payload {
  raw: string;
  envelope: { from: string | false; to: string[] };
  sender: string;
  saveToSent: boolean;
  actor: string;
  reply?: { mailbox: string; uid: number; messageId?: string };
}

export interface Delivery {
  accepted: string[];
  rejected: string[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const MAX_SCHEDULE_MS = 30 * DAY;
export const MAX_LATENESS_MS = DAY;
export const RETENTION_MS = 30 * DAY;
const MAX_RECORDS_PER_USER = 1000;
const AUTHORIZATION_INVALID = 'The sending authorization or mailbox is no longer available.';
const WINDOW_EXPIRED = 'The delivery window expired.';
const TABLE = `
  CREATE TABLE IF NOT EXISTS scheduled_mail (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL,
    account_identity TEXT NOT NULL,
    grant_id INTEGER NOT NULL,
    grant_identity TEXT NOT NULL,
    send_at INTEGER NOT NULL,
    next_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','sent','partial','cancelled','failed','uncertain')),
    claimed_at INTEGER,
    finished_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    payload TEXT,
    metadata TEXT NOT NULL,
    delivery TEXT,
    request_hash TEXT NOT NULL,
    idem_key TEXT,
    detail TEXT,
    UNIQUE(user_id, idem_key)
  );
`;
const SCHEMA = `
  CREATE INDEX IF NOT EXISTS scheduled_mail_due ON scheduled_mail(state,next_at,send_at);
  CREATE INDEX IF NOT EXISTS scheduled_mail_expiry ON scheduled_mail(state,expires_at);
  CREATE INDEX IF NOT EXISTS scheduled_mail_retention ON scheduled_mail(finished_at);
  CREATE INDEX IF NOT EXISTS scheduled_mail_owner ON scheduled_mail(user_id,send_at,id);
  CREATE INDEX IF NOT EXISTS scheduled_mail_mailbox ON scheduled_mail(user_id,account_id,state,claimed_at);
  CREATE TRIGGER IF NOT EXISTS scheduled_mail_grant_revoked AFTER DELETE ON grants
  BEGIN
    UPDATE scheduled_mail SET state='failed',payload=NULL,finished_at=unixepoch()*1000,
      detail='Sending authorization revoked or expired.'
      WHERE user_id=OLD.user_id AND grant_id=OLD.id AND grant_identity=OLD.schedule_identity AND state='queued';
  END;
  CREATE TRIGGER IF NOT EXISTS scheduled_mail_mailbox_removed AFTER DELETE ON mail_accounts
  BEGIN
    UPDATE scheduled_mail SET state='failed',payload=NULL,finished_at=unixepoch()*1000,detail='Scheduled mailbox removed.'
      WHERE user_id=OLD.user_id AND account_id=OLD.id AND account_identity=OLD.schedule_identity AND state='queued';
  END;
  CREATE TRIGGER IF NOT EXISTS scheduled_mail_mailbox_changed AFTER UPDATE OF schedule_identity ON mail_accounts
  WHEN NEW.schedule_identity != OLD.schedule_identity
  BEGIN
    UPDATE scheduled_mail SET state='failed',payload=NULL,finished_at=unixepoch()*1000,detail='Scheduled mailbox settings changed.'
      WHERE user_id=OLD.user_id AND account_id=OLD.id AND account_identity=OLD.schedule_identity AND state='queued';
  END;
`;

export class ScheduledQueue {
  private readonly box: SecretBox;
  private readonly db: DatabaseSync;

  constructor(private readonly store: Store, secret: string) {
    this.db = store.db;
    this.box = new SecretBox(secret);
    store.tx(() => {
      const columns = this.db.prepare('PRAGMA table_info(scheduled_mail)').all();
      if (columns.length && !columns.some(column => column.name === 'grant_identity')) {
        // Old rows cannot prove which OAuth grant and mailbox authorized delivery.
        this.db.exec(`
          DROP TRIGGER IF EXISTS scheduled_mail_grant_revoked;
          DROP TRIGGER IF EXISTS scheduled_mail_mailbox_removed;
          ALTER TABLE scheduled_mail RENAME TO scheduled_mail_legacy;
          ${TABLE}
          INSERT INTO scheduled_mail(id,user_id,account_id,account_identity,grant_id,grant_identity,send_at,next_at,expires_at,
            state,claimed_at,finished_at,attempts,metadata,request_hash,idem_key,detail)
          SELECT id,user_id,account_id,'',grant_id,'',send_at,next_at,send_at,
            CASE state WHEN 'queued' THEN 'failed' WHEN 'sending' THEN 'uncertain' ELSE state END,
            claimed_at,unixepoch()*1000,attempts,metadata,request_hash,idem_key,
            CASE state
              WHEN 'queued' THEN 'Mail must be scheduled again after the authorization upgrade.'
              WHEN 'sending' THEN 'Delivery was in progress during an upgrade; check before resending.'
              ELSE detail END
          FROM scheduled_mail_legacy;
          DROP TABLE scheduled_mail_legacy;
        `);
      } else {
        this.db.exec(TABLE);
      }
      this.db.exec(SCHEMA);
    });
  }

  private aad(id: string, kind: string) { return `scheduled_mail:${kind}:${id}`; }

  hash(args: unknown) {
    return createHash('sha256').update(JSON.stringify(args)).digest('hex');
  }

  existing(userId: number, key: string | undefined, hash: string) {
    if (!key) return undefined;
    const row = this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND idem_key=?').get(userId, key) as unknown as Row | undefined;
    if (row && row.request_hash !== hash) throw new ToolError('Idempotency key already used for a different email.');
    return row;
  }

  add(binding: Binding, at: number, key: string | undefined, hash: string, metadata: Metadata, payload: Payload,
      limits: { maxPending: number; maxPendingBytes: number }, authorized: () => boolean): Row {
    const id = randomUUID();
    const encryptedPayload = this.box.encrypt(JSON.stringify(payload), this.aad(id, 'payload'));
    const encryptedMetadata = this.box.encrypt(JSON.stringify(metadata), this.aad(id, 'metadata'));
    return this.store.tx(() => {
      if (!authorized()) throw new ToolError(AUTHORIZATION_INVALID);
      const existing = this.existing(binding.userId, key, hash);
      if (existing) return existing;
      if (at <= Date.now()) throw new ToolError('send_at passed while preparing the email.');
      const usage = this.db.prepare(`
        SELECT count(*) AS total,
          count(*) FILTER (WHERE state IN ('queued','sending')) AS pending,
          coalesce(sum(length(payload) + length(metadata)) FILTER (WHERE state IN ('queued','sending')), 0) AS bytes
        FROM scheduled_mail WHERE user_id=?
      `).get(binding.userId) as { total: number; pending: number; bytes: number };
      if (usage.total >= MAX_RECORDS_PER_USER || usage.pending >= limits.maxPending
          || usage.bytes + encryptedPayload.length + encryptedMetadata.length > limits.maxPendingBytes) {
        throw new ToolError('The scheduled-mail queue limit for this user was reached.');
      }
      return this.db.prepare(`
        INSERT INTO scheduled_mail(id,user_id,account_id,account_identity,grant_id,grant_identity,send_at,next_at,
          expires_at,idem_key,request_hash,metadata,payload)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *
      `).get(id, binding.userId, binding.accountId, binding.accountIdentity, binding.grantId, binding.grantIdentity,
        at, at, at + MAX_LATENESS_MS, key ?? null, hash, encryptedMetadata, encryptedPayload) as unknown as Row;
    });
  }

  get(userId: number, id: string) {
    return this.db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND id=?').get(userId, id) as unknown as Row | undefined;
  }

  list(userId: number, accountId: number | null, state: State | null, from: number | null, to: number | null, offset: number) {
    return this.db.prepare(`
      SELECT id,send_at,state,metadata,attempts,detail,delivery FROM scheduled_mail
      WHERE user_id=? AND (? IS NULL OR account_id=?) AND (? IS NULL OR state=?)
        AND (? IS NULL OR send_at>=?) AND (? IS NULL OR send_at<=?)
      ORDER BY send_at,id LIMIT 51 OFFSET ?
    `).all(userId, accountId, accountId, state, state, from, from, to, to, offset) as unknown as Row[];
  }

  summary(row: Row) {
    const meta = JSON.parse(this.box.decrypt(row.metadata, this.aad(row.id, 'metadata'))) as Metadata;
    const delivery = row.delivery ? JSON.parse(this.box.decrypt(row.delivery, this.aad(row.id, 'delivery'))) as Delivery : undefined;
    return { id: row.id, send_at: new Date(row.send_at).toISOString(), state: row.state,
      attempts: row.attempts, ...meta, ...(delivery ? { delivery } : {}), ...(row.detail ? { detail: row.detail } : {}) };
  }

  payload(row: Row): Payload {
    return JSON.parse(this.box.decrypt(row.payload!, this.aad(row.id, 'payload'))) as Payload;
  }

  cancel(userId: number, id: string) {
    this.db.prepare(`
      UPDATE scheduled_mail SET state='cancelled',payload=NULL,finished_at=?
      WHERE user_id=? AND id=? AND state='queued'
    `).run(Date.now(), userId, id);
    return this.get(userId, id);
  }

  claim(now: number, spacing: number) {
    return this.db.prepare(`
      UPDATE scheduled_mail SET state='sending', claimed_at=?, attempts=attempts+1
      WHERE id=(
        SELECT job.id FROM scheduled_mail job
        WHERE job.state='queued' AND job.next_at<=? AND job.expires_at>? AND NOT EXISTS (
          SELECT 1 FROM scheduled_mail other
          WHERE other.user_id=job.user_id AND other.account_id=job.account_id
            AND (other.state='sending' OR other.claimed_at>?)
        )
        ORDER BY job.send_at,job.id LIMIT 1
      ) RETURNING *
    `).get(now, now, now, now - spacing) as unknown as Row | undefined;
  }

  recover(now: number) {
    this.db.prepare(`
      UPDATE scheduled_mail SET state='uncertain',payload=NULL,finished_at=?,
        detail='Interrupted during delivery; check SMTP/Sent before resending.'
      WHERE state='sending' AND claimed_at<=?
    `).run(now, now - 15 * MINUTE);
    this.db.prepare(`
      UPDATE scheduled_mail SET state='failed',payload=NULL,finished_at=?,detail=?
      WHERE state='queued' AND expires_at<=?
    `).run(now, WINDOW_EXPIRED, now);
  }

  purge(now: number) {
    this.db.prepare('DELETE FROM scheduled_mail WHERE finished_at<=?').run(now - RETENTION_MS);
  }

  finish(row: Row, state: State, detail: string | null, options: { nextAt?: number; delivery?: Delivery } = {}) {
    const delivery = options.delivery
      ? this.box.encrypt(JSON.stringify(options.delivery), this.aad(row.id, 'delivery')) : null;
    return this.db.prepare(`
      UPDATE scheduled_mail SET state=?,detail=?,next_at=?,delivery=?,finished_at=?,
        payload=CASE WHEN ?='queued' THEN payload ELSE NULL END
      WHERE id=? AND state='sending' AND attempts=?
    `).run(state, detail, options.nextAt ?? row.next_at, delivery, state === 'queued' ? null : Date.now(),
      state, row.id, row.attempts).changes;
  }

  retry(row: Row, detail: string, nextAt: number, authorized: () => boolean) {
    return this.store.tx(() => {
      if (!authorized()) return this.finish(row, 'failed', AUTHORIZATION_INVALID);
      if (nextAt >= row.expires_at) return this.finish(row, 'failed', WINDOW_EXPIRED);
      return this.finish(row, 'queued', detail, { nextAt });
    });
  }

  archiveWarning(id: string, warning: string) {
    this.db.prepare(`
      UPDATE scheduled_mail SET detail=CASE WHEN detail IS NULL THEN ? ELSE detail || ' ' || ? END
      WHERE id=? AND state IN ('sent','partial')
    `).run(warning, warning, id);
  }
}
