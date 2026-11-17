import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../dist/http/store.js';

test('personal API tokens are user-scoped, hashed, expiring and revocable', async () => {
  const store = new Store(':memory:', 'x'.repeat(40));
  try {
    const alice = await store.createUser('alice', 'strong-password-alice');
    const bob = await store.createUser('bob', 'strong-password-bob');
    const token = store.createApiToken(alice.id, 'Grok Bot', 3600);
    assert.match(token, /^mcpim_[A-Za-z0-9_-]{43}$/);
    assert.equal(store.findApiToken(token)?.userId, alice.id);
    assert.deepEqual(store.findApiToken(token)?.scopes, ['mail:read']);
    assert.equal(store.listApiTokens(bob.id).length, 0);
    assert.equal(store.listApiTokens(alice.id).length, 1);
    assert.ok(!JSON.stringify(store.listApiTokens(alice.id)).includes(token));
    assert.equal(store.findApiToken('invalid'), undefined);
    store.revokeApiToken(bob.id, store.listApiTokens(alice.id)[0].id);
    assert.ok(store.findApiToken(token), 'other users cannot revoke');
    store.revokeApiToken(alice.id, store.listApiTokens(alice.id)[0].id);
    assert.equal(store.findApiToken(token), undefined);
    const noExpiry = store.createApiToken(alice.id, 'Long lived', null);
    assert.equal(store.findApiToken(noExpiry)?.userId, alice.id);
    store.deleteUser(alice.id);
    assert.equal(store.findApiToken(noExpiry), undefined);
  } finally {
    store.close();
  }
});
