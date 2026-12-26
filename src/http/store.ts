import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { type AccessLevel, type AccountConfig, accessLevelOf, type ImapSettings, type SmtpSettings } from '../config.js';
import { hashPassword, hashToken, randomToken, SecretBox, verifyPassword } from './crypto.js';

export type UserRole = 'ADMIN' | 'USER';

const USER_FIELDS = 'id, username, created_at, role, active';

export interface User {
  id: number;
  username: string;
  role: UserRole;
  active: 0 | 1;
  created_at: number;
}

export interface MailAccountSettings {
  imap: ImapSettings;
  smtp?: SmtpSettings;
  access: AccessLevel;
}

export interface MailAccount {
  id: number;
  name: string;
  scheduleIdentity: string;
  settings: MailAccountSettings;
}

export interface AuthRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  resource: string;
}

export interface AuthCode extends AuthRequest {
  userId: number;
}

export interface Grant {
  id: number;
  user_id: number;
  client_id: string;
  scopes: string[];
  resource: string;
  created_at: number;
  last_used_at: number | null;
  scheduleIdentity: string;
}

export interface TokenRecord {
  grant: Grant;
  expiresAt: number;
}

export const MIN_PASSWORD_LENGTH = 10;

const now = () => Math.floor(Date.now() / 1000);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_accounts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, name)
);
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_requests (
  id_hash TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id INTEGER NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_grant ON tokens(grant_id);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens(user_id);
CREATE TABLE IF NOT EXISTS web_sessions (
  id_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
`;

type Row = Record<string, unknown>;
type MailAccountRow = { id: number; name: string; data: string; schedule_identity: string };

export class Store {
  readonly db: DatabaseSync;
  private readonly box?: SecretBox;

  constructor(path: string, secretKey?: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.tx(() => {
      this.db.exec(SCHEMA);
      for (const table of ['grants', 'api_tokens', 'mail_accounts']) {
        if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'schedule_identity')) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN schedule_identity TEXT NOT NULL DEFAULT ''`);
        }
        this.db.exec(`UPDATE ${table} SET schedule_identity = lower(hex(randomblob(16))) WHERE schedule_identity = ''`);
      }
      if (!this.db.prepare('PRAGMA table_info(users)').all().some(column => column.name === 'role')) {
        this.db.exec(`
          ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('ADMIN', 'USER'));
          ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1));
          ALTER TABLE users ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1));
          UPDATE users SET role = 'ADMIN' WHERE username COLLATE BINARY = 'admin';
        `);
      }
    });
    if (secretKey) this.box = new SecretBox(secretKey);
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Removes expired rows. */
  cleanup(): void {
    const t = now();
    this.db.prepare('DELETE FROM auth_requests WHERE expires_at < ?').run(t);
    this.db.prepare('DELETE FROM auth_codes WHERE expires_at < ?').run(t);
    this.db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(t);
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at < ?').run(t);
    this.db.prepare('DELETE FROM api_tokens WHERE expires_at IS NOT NULL AND expires_at < ?').run(t);
    // Grants without any remaining token are dead.
    this.db.prepare('DELETE FROM grants WHERE id NOT IN (SELECT DISTINCT grant_id FROM tokens)').run();
  }

  // ---- users -------------------------------------------------------------------------------

  private username(value: string): string {
    const name = value.trim();
    if (!/^[A-Za-z0-9._@+-]{2,100}$/.test(name)) {
      throw new Error('Username must be 2-100 characters: letters, digits and . _ @ + -');
    }
    return name;
  }

  private async passwordHash(password: string): Promise<string> {
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`);
    }
    return hashPassword(password);
  }

  private requireAdmin(actorId: number): void {
    if (this.getUser(actorId)?.role !== 'ADMIN') throw new Error('Administrator access required.');
  }

  async createUser(username: string, password: string, role: UserRole = 'USER', actorId?: number): Promise<User> {
    const name = this.username(username);
    const hash = await this.passwordHash(password);
    return this.tx(() => {
      if (actorId !== undefined) this.requireAdmin(actorId);
      if (this.findUser(name)) throw new Error(`User "${name}" already exists.`);
      const result = this.db
        .prepare('INSERT INTO users (username, password_hash, created_at, role) VALUES (?, ?, ?, ?)')
        .run(name, hash, now(), role);
      return this.getUser(Number(result.lastInsertRowid))!;
    });
  }

  findUser(username: string): User | undefined {
    return this.db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE username = ? AND deleted = 0`)
      .get(username.trim()) as User | undefined;
  }

  getUser(id: number): User | undefined {
    return this.db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE id = ? AND active = 1`)
      .get(id) as User | undefined;
  }

  listUsers(): User[] {
    return this.db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE deleted = 0 ORDER BY username`)
      .all() as unknown as User[];
  }

  countUsers(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM users WHERE deleted = 0').get() as Row).n);
  }

  async authenticate(username: string, password: string): Promise<User | undefined> {
    const sql = 'SELECT id, password_hash FROM users WHERE username = ? AND active = 1';
    const name = username.trim();
    const row = this.db.prepare(sql).get(name) as { id: number; password_hash: string } | undefined;
    const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    const current = this.db.prepare(sql).get(name);
    return row && ok && current?.id === row.id && current.password_hash === row.password_hash
      ? this.getUser(row.id)
      : undefined;
  }

  async setPassword(userId: number, password: string, actorId?: number): Promise<void> {
    const hash = await this.passwordHash(password);
    this.tx(() => {
      if (actorId !== undefined) this.requireAdmin(actorId);
      const result = this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND deleted = 0').run(hash, userId);
      if (!result.changes) throw new Error('User not found.');
      if (actorId !== undefined) this.revokeUserAccess(userId);
    });
  }

  private requireManagedUser(id: number): User {
    const user = this.db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE id = ? AND deleted = 0`)
      .get(id) as User | undefined;
    if (!user) throw new Error('User not found.');
    return user;
  }

  private protectLastAdmin(user: User): void {
    if (user.active && user.role === 'ADMIN' && !this.db
      .prepare("SELECT 1 FROM users WHERE role = 'ADMIN' AND active = 1 AND id != ?").get(user.id)) {
      throw new Error('At least one active administrator is required.');
    }
  }

  private revokeUserAccess(userId: number): void {
    this.deleteSessionsOfUser(userId);
    this.db.prepare('DELETE FROM auth_codes WHERE json_extract(data, \'$.userId\') = ?').run(userId);
    this.db.prepare('DELETE FROM grants WHERE user_id = ?').run(userId);
    this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now(), userId);
  }

  updateUser(actorId: number, id: number, username: string, role: UserRole): void {
    const name = this.username(username);
    this.tx(() => {
      this.requireAdmin(actorId);
      const user = this.requireManagedUser(id);
      if (role !== 'ADMIN') this.protectLastAdmin(user);
      const existing = this.findUser(name);
      if (existing && existing.id !== id) throw new Error(`User "${name}" already exists.`);
      this.db.prepare('UPDATE users SET username = ?, role = ? WHERE id = ?').run(name, role, id);
    });
  }

  setUserActive(actorId: number, id: number, active: boolean): void {
    this.tx(() => {
      this.requireAdmin(actorId);
      const user = this.requireManagedUser(id);
      if (!active) this.protectLastAdmin(user);
      this.db.prepare('UPDATE users SET active = ? WHERE id = ?').run(Number(active), id);
      if (!active) this.revokeUserAccess(id);
    });
  }

  deleteUser(id: number, actorId?: number): void {
    this.tx(() => {
      if (actorId !== undefined) this.requireAdmin(actorId);
      this.protectLastAdmin(this.requireManagedUser(id));
      this.revokeUserAccess(id);
      // Retain the owner ID used by the mailbox foreign keys and credential encryption.
      this.db.prepare(`
        UPDATE users SET username = ?, role = 'USER', active = 0, deleted = 1, password_hash = '' WHERE id = ?
      `).run(`#deleted-${id}`, id);
    });
  }

  // ---- mail accounts -----------------------------------------------------------------------

  private secretBox(): SecretBox {
    if (!this.box) throw new Error('Secret key is required to access mail account data.');
    return this.box;
  }

  private mailAccountFromRow(userId: number, row: MailAccountRow): MailAccount {
    const stored = JSON.parse(this.secretBox().decrypt(row.data, `mail_account:${userId}`));
    // Accounts saved before v0.3.1 have a readOnly flag instead of an access level.
    const { readOnly: _legacy, ...settings } = stored;
    return { id: row.id, name: row.name, scheduleIdentity: row.schedule_identity,
      settings: { ...settings, access: accessLevelOf(stored) } as MailAccountSettings };
  }

  listMailAccounts(userId: number): MailAccount[] {
    const rows = this.db.prepare('SELECT id, name, data, schedule_identity FROM mail_accounts WHERE user_id = ? ORDER BY id')
      .all(userId) as MailAccountRow[];
    return rows.map(row => this.mailAccountFromRow(userId, row));
  }

  getMailAccount(userId: number, id: number): MailAccount | undefined {
    const row = this.db.prepare('SELECT id, name, data, schedule_identity FROM mail_accounts WHERE user_id = ? AND id = ?')
      .get(userId, id) as MailAccountRow | undefined;
    return row && this.mailAccountFromRow(userId, row);
  }

  saveMailAccount(userId: number, id: number | undefined, name: string, settings: MailAccountSettings): number {
    const data = this.secretBox().encrypt(JSON.stringify(settings), `mail_account:${userId}`);
    try {
      if (id === undefined) {
        const result = this.db
          .prepare('INSERT INTO mail_accounts (user_id, name, data, created_at, updated_at, schedule_identity) VALUES (?, ?, ?, ?, ?, ?)')
          .run(userId, name, data, now(), now(), randomUUID());
        return Number(result.lastInsertRowid);
      }
      const result = this.db
        .prepare('UPDATE mail_accounts SET name = ?, data = ?, updated_at = ?, schedule_identity = ? WHERE id = ? AND user_id = ?')
        .run(name, data, now(), randomUUID(), id, userId);
      if (result.changes === 0) throw new Error('Mail account not found.');
      return id;
    } catch (err) {
      if (String((err as Error).message).includes('UNIQUE')) throw new Error(`An account named "${name}" already exists.`);
      throw err;
    }
  }

  deleteMailAccount(userId: number, id: number): void {
    this.db.prepare('DELETE FROM mail_accounts WHERE id = ? AND user_id = ?').run(id, userId);
  }

  accountConfigs(userId: number): AccountConfig[] {
    return this.listMailAccounts(userId).map((a) => ({ name: a.name, ...a.settings }));
  }

  // ---- Long-lived personal API tokens ------------------------------------------------------

  createApiToken(userId: number, name: string, lifetimeSeconds: number | null, scopes: string[] = ['mail:read']): string {
    const label = name.trim();
    if (!label || label.length > 100) throw new Error('Token name must be 1–100 characters.');
    if (lifetimeSeconds !== null && (!Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds <= 0)) {
      throw new Error('Invalid token lifetime.');
    }
    return this.tx(() => {
      if (!this.getUser(userId)) throw new Error('User not found.');
      const allowed = new Set(['mail:read', 'mail:organize', 'mail:send', 'mail:delete', 'mail:schedule']);
      if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => !allowed.has(scope))) {
        throw new Error('Invalid API token permissions.');
      }
      const granted = new Set(['mail:read', ...scopes]);
      if (granted.has('mail:schedule')) granted.add('mail:send');
      if (granted.has('mail:send') || granted.has('mail:delete')) granted.add('mail:organize');
      const normalized = ['mail:read', 'mail:organize', 'mail:delete', 'mail:send', 'mail:schedule'].filter((scope) => granted.has(scope));
      const token = 'mcpim_' + randomToken(32);
      this.db.prepare(
        'INSERT INTO api_tokens (user_id, name, token_hash, scopes, expires_at, created_at, schedule_identity) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(userId, label, hashToken(token), normalized.join(' '), lifetimeSeconds === null ? null : now() + lifetimeSeconds, now(), randomUUID());
      return token;
    });
  }

  listApiTokens(userId: number): Array<{ id: number; name: string; scopes: string; created_at: number; expires_at: number | null; last_used_at: number | null; revoked_at: number | null }> {
    return this.db.prepare(
      'SELECT id, name, scopes, created_at, expires_at, last_used_at, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC',
    ).all(userId) as Array<{ id: number; name: string; scopes: string; created_at: number; expires_at: number | null; last_used_at: number | null; revoked_at: number | null }>;
  }

  findApiToken(token: string): { id: number; userId: number; scopes: string[]; expiresAt: number; scheduleIdentity: string } | undefined {
    if (!/^mcpim_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const row = this.db.prepare(
      `SELECT id, user_id, scopes, expires_at, schedule_identity FROM api_tokens
       WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    ).get(hashToken(token), now()) as { id: number; user_id: number; scopes: string; expires_at: number | null; schedule_identity: string } | undefined;
    if (!row || !this.getUser(row.user_id)) return undefined;
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now(), row.id);
    return { id: row.id, userId: row.user_id, scopes: row.scopes.split(' '), expiresAt: row.expires_at ?? 253402300799, scheduleIdentity: row.schedule_identity };
  }

  getActiveApiToken(userId: number, id: number): { scheduleIdentity: string; scopes: string[] } | undefined {
    const row = this.db.prepare(`
      SELECT schedule_identity, scopes FROM api_tokens
      WHERE user_id = ? AND id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
    `).get(userId, id, now()) as { schedule_identity: string; scopes: string } | undefined;
    return row && { scheduleIdentity: row.schedule_identity, scopes: row.scopes.split(' ') };
  }

  revokeApiToken(userId: number, id: number): void {
    this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').run(now(), id, userId);
  }

  // ---- OAuth clients -----------------------------------------------------------------------

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.db.prepare('SELECT data FROM oauth_clients WHERE client_id = ?').get(clientId) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as OAuthClientInformationFull) : undefined;
  }

  saveClient(client: OAuthClientInformationFull): void {
    this.db
      .prepare('INSERT OR REPLACE INTO oauth_clients (client_id, data, created_at) VALUES (?, ?, ?)')
      .run(client.client_id, JSON.stringify(client), now());
  }

  // ---- authorization requests & codes -------------------------------------------------------

  createAuthRequest(request: AuthRequest, ttl = 600): string {
    const id = randomToken(24);
    this.db
      .prepare('INSERT INTO auth_requests (id_hash, data, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(id), JSON.stringify(request), now() + ttl);
    return id;
  }

  getAuthRequest(id: string): AuthRequest | undefined {
    const row = this.db
      .prepare('SELECT data FROM auth_requests WHERE id_hash = ? AND expires_at >= ?')
      .get(hashToken(id), now()) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as AuthRequest) : undefined;
  }

  deleteAuthRequest(id: string): void {
    this.db.prepare('DELETE FROM auth_requests WHERE id_hash = ?').run(hashToken(id));
  }

  createAuthCode(code: AuthCode, ttl = 300): string {
    return this.tx(() => {
      if (!this.getUser(code.userId)) throw new Error('User is unavailable.');
      const value = randomToken(32);
      this.db
        .prepare('INSERT INTO auth_codes (code_hash, data, expires_at) VALUES (?, ?, ?)')
        .run(hashToken(value), JSON.stringify(code), now() + ttl);
      return value;
    });
  }

  getAuthCode(code: string): AuthCode | undefined {
    const row = this.db
      .prepare('SELECT data FROM auth_codes WHERE code_hash = ? AND expires_at >= ?')
      .get(hashToken(code), now()) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as AuthCode) : undefined;
  }

  /** Returns and deletes the code atomically, so a code can only be redeemed once. */
  consumeAuthCode(code: string): AuthCode | undefined {
    return this.tx(() => {
      const found = this.getAuthCode(code);
      if (found) this.db.prepare('DELETE FROM auth_codes WHERE code_hash = ?').run(hashToken(code));
      return found;
    });
  }

  // ---- grants & tokens ---------------------------------------------------------------------

  createGrant(userId: number, clientId: string, scopes: string[], resource: string): number {
    return this.tx(() => {
      if (!this.getUser(userId)) throw new Error('User is unavailable.');
      const result = this.db
        .prepare('INSERT INTO grants (user_id, client_id, scopes, resource, created_at, schedule_identity) VALUES (?, ?, ?, ?, ?, ?)')
        .run(userId, clientId, scopes.join(' '), resource, now(), randomUUID());
      return Number(result.lastInsertRowid);
    });
  }

  private grantFromRow(row: Row): Grant {
    return {
      id: Number(row.id),
      user_id: Number(row.user_id),
      client_id: String(row.client_id),
      scopes: String(row.scopes).split(' ').filter(Boolean),
      resource: String(row.resource),
      created_at: Number(row.created_at),
      last_used_at: row.last_used_at === null ? null : Number(row.last_used_at),
      scheduleIdentity: String(row.schedule_identity),
    };
  }

  issueTokens(grantId: number, accessTtl: number, refreshTtl: number) {
    const access = randomToken(32);
    const refresh = randomToken(32);
    const insert = this.db.prepare('INSERT INTO tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)');
    this.tx(() => {
      insert.run(hashToken(access), grantId, 'access', now() + accessTtl);
      insert.run(hashToken(refresh), grantId, 'refresh', now() + refreshTtl);
    });
    return { access, refresh };
  }

  findToken(token: string, kind: 'access' | 'refresh'): TokenRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT g.*, t.expires_at AS token_expires_at FROM tokens t JOIN grants g ON g.id = t.grant_id
         WHERE t.token_hash = ? AND t.kind = ? AND t.expires_at >= ?`,
      )
      .get(hashToken(token), kind, now()) as Row | undefined;
    if (!row || !this.getUser(Number(row.user_id))) return undefined;
    return { grant: this.grantFromRow(row), expiresAt: Number(row.token_expires_at) };
  }

  /** Atomically deletes a refresh token; returns false if it was already used (rotation). */
  consumeRefreshToken(token: string): boolean {
    const result = this.db.prepare("DELETE FROM tokens WHERE token_hash = ? AND kind = 'refresh'").run(hashToken(token));
    return result.changes > 0;
  }

  touchGrant(grantId: number, scopes?: string[]): void {
    if (scopes) {
      this.db.prepare('UPDATE grants SET last_used_at = ?, scopes = ? WHERE id = ?').run(now(), scopes.join(' '), grantId);
    } else {
      this.db.prepare('UPDATE grants SET last_used_at = ? WHERE id = ?').run(now(), grantId);
    }
  }

  /** Revokes the grant that a token belongs to (all its access and refresh tokens). */
  revokeByToken(token: string, clientId: string): void {
    const row = this.db
      .prepare('SELECT g.id FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND g.client_id = ?')
      .get(hashToken(token), clientId) as { id: number } | undefined;
    if (row) this.db.prepare('DELETE FROM grants WHERE id = ?').run(row.id);
  }

  getActiveGrant(userId: number, id: number): Grant | undefined {
    const row = this.db.prepare(`
      SELECT g.* FROM grants g WHERE g.user_id = ? AND g.id = ?
        AND EXISTS (SELECT 1 FROM tokens t WHERE t.grant_id = g.id AND t.expires_at >= ?)
    `).get(userId, id, now());
    return row && this.grantFromRow(row);
  }

  listGrants(userId: number): (Grant & { client_name?: string })[] {
    const rows = this.db
      .prepare(
        `SELECT g.*, c.data AS client_data FROM grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id
         WHERE g.user_id = ? AND EXISTS (SELECT 1 FROM tokens t WHERE t.grant_id = g.id AND t.expires_at >= ?)
         ORDER BY g.created_at DESC`,
      )
      .all(userId, now()) as Row[];
    return rows.map((row) => ({
      ...this.grantFromRow(row),
      client_name: row.client_data ? (JSON.parse(String(row.client_data)) as OAuthClientInformationFull).client_name : undefined,
    }));
  }

  deleteGrant(userId: number, grantId: number): void {
    this.db.prepare('DELETE FROM grants WHERE id = ? AND user_id = ?').run(grantId, userId);
  }

  // ---- web sessions ------------------------------------------------------------------------

  createSession(userId: number, ttl = 7 * 24 * 3600): string {
    return this.tx(() => {
      if (!this.getUser(userId)) throw new Error('User is unavailable.');
      const id = randomToken(32);
      this.db
        .prepare('INSERT INTO web_sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(hashToken(id), userId, now() + ttl);
      return id;
    });
  }

  sessionUser(id: string): User | undefined {
    const row = this.db
      .prepare('SELECT user_id FROM web_sessions WHERE id_hash = ? AND expires_at >= ?')
      .get(hashToken(id), now()) as { user_id: number } | undefined;
    return row ? this.getUser(row.user_id) : undefined;
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM web_sessions WHERE id_hash = ?').run(hashToken(id));
  }

  deleteSessionsOfUser(userId: number, exceptId?: string): void {
    this.db
      .prepare('DELETE FROM web_sessions WHERE user_id = ? AND id_hash != ?')
      .run(userId, exceptId ? hashToken(exceptId) : '');
  }
}

// scrypt hash of a random password, used to equalize timing for unknown users.
const DUMMY_HASH =
  'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(64, 1).toString('base64');
