import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../dist/http/store.js';

const password = 'correct horse battery';

test('existing database migrates only admin, once, preserving identity and passwords', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mcp-imap-users-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'test.db');
  const seed = new Store(':memory:');
  await seed.createUser('admin', password);
  await seed.createUser('alice', password);
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL, created_at INTEGER NOT NULL
  )`);
  const insert = legacy.prepare('INSERT INTO users VALUES (?, ?, ?, ?)');
  for (const row of seed.db.prepare('SELECT id, username, password_hash, created_at FROM users').all()) {
    insert.run(row.id, row.username, row.password_hash, row.created_at);
  }
  legacy.close();
  seed.close();

  const store = new Store(path);
  const admin = await store.authenticate('admin', password);
  assert.equal(admin.id, 1);
  assert.equal(admin.role, 'ADMIN');
  assert.equal((await store.authenticate('alice', password)).role, 'USER');
  store.updateUser(admin.id, admin.id, 'operator', 'ADMIN');
  const regular = await store.createUser('admin', password);
  assert.equal(regular.role, 'USER');
  store.close();

  const reopened = new Store(path);
  try {
    assert.equal(reopened.findUser('operator').role, 'ADMIN');
    assert.equal(reopened.findUser('admin').role, 'USER');
  } finally {
    reopened.close();
  }
});

test('last active admin cannot be deleted, disabled or demoted', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const admin = await store.createUser('admin', password, 'ADMIN');
  const regular = await store.createUser('alice', password);
  await assert.rejects(store.createUser('another', password, 'ADMIN', regular.id), /Administrator access required/);
  assert.throws(() => store.deleteUser(admin.id), /active administrator/);
  assert.throws(() => store.setUserActive(admin.id, admin.id, false), /active administrator/);
  assert.throws(() => store.updateUser(admin.id, admin.id, 'admin', 'USER'), /active administrator/);
  const second = await store.createUser('second', password, 'ADMIN', admin.id);
  store.setUserActive(admin.id, second.id, false);
  assert.throws(() => store.deleteUser(admin.id, admin.id), /active administrator/);
  store.setUserActive(admin.id, second.id, true);
  store.updateUser(second.id, admin.id, 'admin', 'USER');
  assert.equal(store.getUser(admin.id).role, 'USER');
});

test('deactivation and deletion revoke access while preserving encrypted mailbox data', async t => {
  const store = new Store(':memory:', randomBytes(32).toString('base64'));
  t.after(() => store.close());
  const admin = await store.createUser('admin', password, 'ADMIN');
  const user = await store.createUser('alice', password);
  const settings = {
    access: 'organize',
    imap: { host: 'example.com', port: 993, secure: true, user: 'alice', password: 'mail-secret' },
  };
  store.saveMailAccount(user.id, undefined, 'inbox', settings);
  const encrypted = store.db.prepare('SELECT data FROM mail_accounts WHERE user_id = ?');
  const before = encrypted.get(user.id).data;
  const session = store.createSession(user.id);
  const api = store.createApiToken(user.id, 'testing', null);
  const resource = 'https://example.com/mcp';
  const grant = store.createGrant(user.id, 'client', ['mail:read'], resource);
  const { access, refresh } = store.issueTokens(grant, 60, 60);
  const code = store.createAuthCode({
    userId: user.id, clientId: 'client', codeChallenge: 'challenge',
    redirectUri: 'https://example.com/callback', scopes: ['mail:read'], resource,
  });

  store.setUserActive(admin.id, user.id, false);
  assert.equal(await store.authenticate('alice', password), undefined);
  assert.throws(() => store.createSession(user.id), /unavailable/);
  assert.throws(() => store.createApiToken(user.id, 'blocked', null), /not found/);
  store.setUserActive(admin.id, user.id, true);
  assert.equal(store.sessionUser(session), undefined);
  assert.equal(store.findApiToken(api), undefined);
  assert.equal(store.findToken(access, 'access'), undefined);
  assert.equal(store.findToken(refresh, 'refresh'), undefined);
  assert.equal(store.consumeAuthCode(code), undefined);
  assert.equal(store.listMailAccounts(user.id)[0].settings.imap.password, 'mail-secret');
  assert.equal(encrypted.get(user.id).data, before);

  const newSession = store.createSession(user.id);
  await store.setPassword(user.id, 'replacement password', admin.id);
  assert.equal(store.sessionUser(newSession), undefined);
  assert.equal(await store.authenticate('alice', password), undefined);
  assert.equal((await store.authenticate('alice', 'replacement password')).id, user.id);
  store.deleteUser(user.id, admin.id);
  assert.equal(encrypted.get(user.id).data, before);
  assert.equal(store.listUsers().some(candidate => candidate.id === user.id), false);
  const replacement = await store.createUser('alice', password);
  assert.notEqual(replacement.id, user.id);
  assert.deepEqual(store.listMailAccounts(replacement.id), []);
});
