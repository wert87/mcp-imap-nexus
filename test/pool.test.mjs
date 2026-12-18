import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionPool } from '../dist/imap.js';

const account = { name: 'a', imap: { host: 'imap.example.test', port: 993, secure: true, user: 'u', password: 'p' } };

function fakeClient() {
  const client = { usable: true, loggedOut: 0, closed: 0 };
  client.logout = async () => { client.loggedOut++; client.usable = false; };
  client.close = () => { client.closed++; client.usable = false; };
  return client;
}

test('closeIdle logs out only connections idle longer than the limit', async () => {
  const pool = new ConnectionPool();
  const state = pool.state(account);
  const client = fakeClient();
  state.client = client;

  pool.touch(state);
  await pool.closeIdle(60_000);
  assert.equal(client.loggedOut, 0);
  assert.equal(state.client, client);

  state.lastUsed = Date.now() - 61_000;
  await pool.closeIdle(60_000);
  assert.equal(client.loggedOut, 1);
  assert.equal(state.client, undefined);
});

test('closeIdle never closes a connection while an operation holds it', async () => {
  const pool = new ConnectionPool();
  const state = pool.state(account);
  const client = fakeClient();
  state.client = client;
  state.lastUsed = Date.now() - 61_000;

  let release;
  const busy = state.mutex.run(() => new Promise((resolve) => (release = resolve)));
  const closing = pool.closeIdle(60_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(client.loggedOut, 0);

  // The operation ends and records activity: the connection is no longer idle.
  pool.touch(state);
  release();
  await busy;
  await closing;
  assert.equal(client.loggedOut, 0);
  assert.equal(state.client, client);
});

test('closeIdle falls back to close() when logout fails', async () => {
  const pool = new ConnectionPool();
  const state = pool.state(account);
  const client = fakeClient();
  client.logout = async () => { throw new Error('connection reset'); };
  state.client = client;
  state.lastUsed = Date.now() - 61_000;
  await pool.closeIdle(60_000);
  assert.equal(client.closed, 1);
  assert.equal(state.client, undefined);
});
