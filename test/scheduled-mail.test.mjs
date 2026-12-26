import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpApp } from '../dist/http/app.js';
import { Store } from '../dist/http/store.js';
import { ConnectionPool } from '../dist/imap.js';
import { createServer } from '../dist/server.js';
import { ScheduledMail } from '../dist/scheduled-mail/index.js';
import { MAX_LATENESS_MS, RETENTION_MS, ScheduledQueue } from '../dist/scheduled-mail/queue.js';

const secretKey = 'scheduled-mail-test-key-with-32-chars';
const scopes = ['mail:read', 'mail:organize', 'mail:send'];
const limits = { maxPending: 100, maxPendingBytes: 64 * 1024 * 1024 };
const authorized = () => true;
const config = {
  mode: 'read-write', allowSend: true, allowDelete: false, secretKey,
  scheduledMail: { minSpacingMs: 1, ...limits }, maxAttachmentBytes: 1_000_000,
  maxBase64Bytes: 1_000_000, maxBodyChars: 10_000, extract: { enabled: false },
};
const meta = { account: 'work', subject: 'Private', recipients: ['dest@example.test'], messageId: '<fixture@example.test>' };
const payload = { raw: 'private-body-base64', envelope: { from: 'worker@example.test', to: meta.recipients },
  sender: 'worker@example.test', saveToSent: false, actor: 'test-client' };

function mailbox(host, port) {
  return {
    access: 'organize-send',
    imap: { host, port: 3143, secure: false, user: 'worker@localhost', password: 'test', tlsRejectUnauthorized: false },
    smtp: { host, port, secure: false, from: 'worker@localhost', tlsRejectUnauthorized: false, saveToSent: false },
  };
}

async function setup(store, settings = mailbox('127.0.0.1', 3025), resource = 'http://localhost/mcp') {
  const user = await store.createUser('scheduled-user', 'a scheduled test password');
  const accountId = store.saveMailAccount(user.id, undefined, 'work', settings);
  const grantId = store.createGrant(user.id, 'test-client', scopes, resource);
  const tokens = store.issueTokens(grantId, 3600, 86400);
  const binding = { userId: user.id, accountId, accountIdentity: store.getMailAccount(user.id, accountId).scheduleIdentity,
    grantId, grantIdentity: store.getActiveGrant(user.id, grantId).scheduleIdentity };
  return { binding, tokens };
}

test('queue persists encrypted data, limits users, supports cancellation and preserves SMTP uncertainty', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'scheduled-mail-'));
  const path = join(directory, 'queue.db');
  let store = new Store(path, secretKey);
  try {
    const { binding } = await setup(store);
    const outsider = await store.createUser('outsider', 'outside fixture password');
    const queue = new ScheduledQueue(store, secretKey);
    const otherStore = new Store(path, secretKey);
    const at = Date.now() + 60_000;
    const first = queue.add(binding, at, 'same', 'hash', meta, payload, limits, authorized);
    try {
      const other = new ScheduledQueue(otherStore, secretKey);
      assert.equal(other.add(binding, at, 'same', 'hash', meta, payload, limits, authorized).id, first.id);
      assert.throws(() => other.add(binding, at, undefined, 'hash', meta, payload,
        { ...limits, maxPending: 1 }, authorized), /queue limit/);
      assert.throws(() => other.add(binding, at, undefined, 'hash', meta, payload,
        { ...limits, maxPendingBytes: 1 }, authorized), /queue limit/);
    } finally {
      otherStore.close();
    }

    assert.throws(() => queue.existing(binding.userId, 'same', 'changed'), /different email/);
    assert.equal(queue.cancel(outsider.id, first.id), undefined);
    assert.equal(queue.list(outsider.id, null, null, null, null, 0).length, 0);
    const cancelled = queue.add(binding, at + 1, undefined, 'hash', meta, payload, limits, authorized);
    assert.equal(queue.cancel(binding.userId, cancelled.id).state, 'cancelled');
    assert.equal(queue.cancel(binding.userId, cancelled.id).payload, null);
    assert.ok(!first.payload.includes(payload.raw));
    assert.ok(!first.metadata.includes(meta.subject));

    store.close();
    store = new Store(path, secretKey);
    const worker = new ScheduledQueue(store, secretKey);
    assert.equal(worker.claim(at - 1, 60_000), undefined);
    const leased = worker.claim(at, 60_000);
    assert.equal(leased.id, first.id);
    assert.equal(worker.cancel(binding.userId, first.id).state, 'sending');
    assert.deepEqual(worker.payload(leased), payload);
    const next = worker.add(binding, at + 2000, undefined, 'hash', meta, payload, limits, authorized);
    assert.equal(worker.claim(at + 4000, 60_000), undefined);
    worker.finish(leased, 'sent', null);
    assert.equal(worker.claim(at + 59_999, 60_000), undefined);
    assert.equal(worker.claim(at + 60_000, 60_000).id, next.id);

    store.close();
    store = new Store(path, secretKey);
    const restarted = new ScheduledQueue(store, secretKey);
    restarted.recover(at + 16 * 60_000);
    assert.equal(restarted.get(binding.userId, next.id).state, 'uncertain');
    assert.equal(restarted.get(binding.userId, next.id).payload, null);
    assert.equal(restarted.claim(at + 1_000_000, 60_000), undefined);
    assert.equal(restarted.summary(restarted.get(binding.userId, first.id)).subject, 'Private');

    const expired = restarted.add(binding, at, undefined, 'hash', meta, payload, limits, authorized);
    assert.equal(restarted.claim(at + MAX_LATENESS_MS, 0), undefined);
    restarted.recover(at + MAX_LATENESS_MS);
    assert.equal(restarted.get(binding.userId, expired.id).state, 'failed');
    restarted.purge(at + MAX_LATENESS_MS + RETENTION_MS);
    assert.equal(restarted.get(binding.userId, expired.id), undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('authorization is checked at enqueue and queued jobs follow the original mailbox revision', async () => {
  const store = new Store(':memory:', secretKey);
  try {
    const { binding } = await setup(store);
    const queue = new ScheduledQueue(store, secretKey);
    const at = Date.now() + 60_000;
    const queued = queue.add(binding, at, 'original', 'hash', meta, payload, limits, authorized);
    store.saveMailAccount(binding.userId, binding.accountId, 'work', mailbox('127.0.0.1', 3025));
    const currentMailbox = () => store.getMailAccount(binding.userId, binding.accountId).scheduleIdentity === binding.accountIdentity;
    assert.equal(queue.get(binding.userId, queued.id).state, 'failed');
    assert.throws(() => queue.add(binding, at, 'stale', 'hash', meta, payload, limits, currentMailbox), /authorization or mailbox/);
    assert.equal(queue.existing(binding.userId, 'stale', 'hash'), undefined);

    store.deleteGrant(binding.userId, binding.grantId);
    const newGrantId = store.createGrant(binding.userId, 'new-client', scopes, 'http://localhost/mcp');
    store.issueTokens(newGrantId, 3600, 86400);
    assert.notEqual(store.getActiveGrant(binding.userId, newGrantId).scheduleIdentity, binding.grantIdentity);
  } finally {
    store.close();
  }
});

test('legacy queue migration preserves history and prevents pending or uncertain mail from being resent', async () => {
  const store = new Store(':memory:', secretKey);
  try {
    const { binding } = await setup(store);
    store.db.exec(`
      CREATE TABLE scheduled_mail (
        id TEXT PRIMARY KEY, user_id INTEGER, account_id INTEGER, grant_id INTEGER, send_at INTEGER,
        next_at INTEGER, state TEXT, claimed_at INTEGER, attempts INTEGER, payload TEXT,
        metadata TEXT, request_hash TEXT, idem_key TEXT, detail TEXT
      );
      CREATE INDEX scheduled_mail_due ON scheduled_mail(state,next_at,send_at);
      CREATE TRIGGER scheduled_mail_grant_revoked AFTER DELETE ON grants
      BEGIN UPDATE scheduled_mail SET state='failed' WHERE grant_id=OLD.id; END;
    `);
    for (const [id, state] of [['old-queued', 'queued'], ['old-sending', 'sending'], ['old-sent', 'sent']]) {
      store.db.prepare(`INSERT INTO scheduled_mail VALUES (?, ?, ?, ?, 1, 1, ?, 1, 1, ?, ?, 'hash', NULL, NULL)`)
        .run(id, binding.userId, binding.accountId, binding.grantId, state, 'legacy-payload', 'legacy-metadata');
    }
    const queue = new ScheduledQueue(store, secretKey);
    for (const [id, state] of [['old-queued', 'failed'], ['old-sending', 'uncertain'], ['old-sent', 'sent']]) {
      const row = queue.get(binding.userId, id);
      assert.equal(row.state, state);
      assert.equal(row.metadata, 'legacy-metadata');
      assert.equal(row.payload, null);
    }
    assert.equal(queue.claim(Date.now(), 0), undefined);
  } finally {
    store.close();
  }
});

test('the HTTP MCP endpoint gates scheduling on feature, consent and mailbox access', async () => {
  for (const [enabled, access, grantScopes, expected] of [
    [false, 'organize-send', scopes, false],
    [true, 'organize-send', ['mail:read', 'mail:organize'], false],
    [true, 'organize', scopes, false],
    [true, 'organize-send', scopes, true],
  ]) {
    const store = new Store(':memory:', secretKey);
    const server = createHttpServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
    const app = createHttpApp({ ...config, publicUrl: new URL('/', url),
      scheduledMail: enabled ? config.scheduledMail : undefined }, store);
    server.on('request', app.app);
    const client = new Client({ name: 'schedule-http-test', version: '1' });
    try {
      const { binding } = await setup(store, { ...mailbox('127.0.0.1', 3025), access }, url.href);
      const grantId = store.createGrant(binding.userId, 'http-client', grantScopes, url.href);
      const { access: token } = store.issueTokens(grantId, 3600, 86400);
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }));
      const { tools } = await client.listTools();
      for (const name of ['schedule_email', 'list_scheduled', 'cancel_scheduled']) {
        assert.equal(tools.some(tool => tool.name === name), expected, name);
      }
      if (expected) {
        const result = await client.callTool({ name: 'schedule_email', arguments: {
          to: 'recipient@example.test', text: 'HTTP fixture', send_at: new Date(Date.now() + 60_000).toISOString(),
        } });
        assert.ok(!result.isError, result.content?.[0]?.text);
        assert.equal(JSON.parse(result.content[0].text).state, 'queued');
      }
    } finally {
      await client.close();
      await new Promise(resolve => server.close(resolve));
      await app.close();
    }
  }
});

async function waitForJob(queue, userId, id, predicate) {
  const deadline = Date.now() + 12_000;
  do {
    const row = queue.get(userId, id);
    if (predicate(row)) return row;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the scheduled job.');
}

async function smtpFixture(t, onMessage) {
  const server = createTcpServer(socket => {
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.write('220 localhost fixture SMTP\r\n');
    let body = false;
    let pending = '';
    socket.on('data', chunk => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\r\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (body && line === '.') {
          body = false;
          onMessage(socket);
        } else if (!body) {
          if (line.startsWith('EHLO') || line.startsWith('HELO')) socket.write('250 localhost\r\n');
          else if (line.startsWith('RCPT') && line.includes('reject@')) socket.write('550 recipient rejected\r\n');
          else if (line === 'DATA') {
            body = true;
            socket.write('354 start mail input\r\n');
          } else if (line === 'QUIT') socket.end('221 closing\r\n');
          else socket.write('250 OK\r\n');
        }
      }
    });
  });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return server.address().port;
}

test('SMTP worker records partial delivery, retries explicit temporary rejection and preserves uncertainty', async t => {
  const cases = [
    { recipients: ['accept@example.test', 'reject@example.test'], expected: 'partial',
      respond: socket => socket.write('250 accepted\r\n') },
    { recipients: ['accept@example.test'], expected: 'uncertain', respond: socket => socket.destroy() },
    { recipients: ['accept@example.test'], expected: 'queued', respond: socket => socket.write('450 retry later\r\n') },
  ];
  for (const { recipients, expected, respond } of cases) {
    await t.test(expected, async t => {
      const port = await smtpFixture(t, respond);
      const store = new Store(':memory:', secretKey);
      const { binding } = await setup(store, mailbox('127.0.0.1', port));
      const pool = new ConnectionPool();
      const worker = new ScheduledMail(config, store, () => pool);
      try {
        const queue = new ScheduledQueue(store, secretKey);
        const row = queue.add(binding, Date.now() + 100, undefined, 'hash', meta,
          { ...payload, sender: 'worker@localhost', envelope: { from: 'worker@localhost', to: recipients },
            raw: Buffer.from('Subject: SMTP fixture\r\n\r\nHello\r\n').toString('base64') }, limits, authorized);
        const result = await waitForJob(queue, binding.userId, row.id, job => job.state === expected && job.attempts === 1);
        assert.equal(result.attempts, 1);
        if (expected === 'partial') {
          assert.deepEqual(queue.summary(result).delivery, { accepted: [recipients[0]], rejected: [recipients[1]] });
          assert.equal(result.payload, null);
        }
        if (expected === 'queued') assert.ok(result.payload && result.next_at > row.next_at);
        if (expected === 'uncertain') assert.equal(result.payload, null);
      } finally {
        await worker.close();
        await pool.closeAll();
        store.close();
      }
    });
  }
});

test('an in-flight attempt cannot return to the queue after its grant was revoked', async t => {
  let messageReceived;
  const received = new Promise(resolve => { messageReceived = resolve; });
  const port = await smtpFixture(t, messageReceived);
  const store = new Store(':memory:', secretKey);
  const { binding } = await setup(store, mailbox('127.0.0.1', port));
  const pool = new ConnectionPool();
  const worker = new ScheduledMail(config, store, () => pool);
  let socket;
  try {
    const queue = new ScheduledQueue(store, secretKey);
    const row = queue.add(binding, Date.now() + 100, undefined, 'hash', meta,
      { ...payload, sender: 'worker@localhost', envelope: { from: 'worker@localhost', to: ['accept@example.test'] },
        raw: Buffer.from('Subject: SMTP fixture\r\n\r\nHello\r\n').toString('base64') }, limits, authorized);
    socket = await Promise.race([received, new Promise((_, reject) => {
      setTimeout(() => reject(new Error('SMTP fixture did not receive mail')), 12_000).unref();
    })]);
    store.deleteGrant(binding.userId, binding.grantId);
    const replacement = store.createGrant(binding.userId, 'another-client', scopes, 'http://localhost/mcp');
    store.issueTokens(replacement, 3600, 86400);
    socket.write('450 retry later\r\n');
    const result = await waitForJob(queue, binding.userId, row.id, job => job.state === 'failed');
    assert.equal(result.payload, null);
    assert.equal(result.attempts, 1);
  } finally {
    socket?.destroy();
    await worker.close();
    await pool.closeAll();
    store.close();
  }
});

test('MCP schedules and the server sends after the client disconnects', { skip: !process.env.IMAP_TEST_HOST }, async () => {
  const store = new Store(':memory:', secretKey);
  const pool = new ConnectionPool();
  const settings = mailbox(process.env.IMAP_TEST_HOST, Number(process.env.SMTP_TEST_PORT ?? 3025));
  settings.imap.user = 'scheduled-destination@localhost';
  settings.imap.port = Number(process.env.IMAP_TEST_PORT ?? 3143);
  const { binding } = await setup(store, settings);
  const mailboxes = store.listMailAccounts(binding.userId);
  const mailConfig = { ...config, logFolder: 'MCP Log', accounts: mailboxes.map(({ name, settings }) => ({ name, ...settings })) };
  const { server, accounts } = createServer(mailConfig, { pool });
  const worker = new ScheduledMail(mailConfig, store, () => pool);
  const client = new Client({ name: 'schedule-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    worker.register(server, accounts, mailboxes, binding.userId, binding.grantId, binding.grantIdentity, 'schedule-test');
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: 'schedule_email', arguments: {
      account: 'work', to: 'scheduled-destination@localhost', subject: 'Server delivery', text: 'Sent after disconnect',
      send_at: new Date(Date.now() + 2500).toISOString(), idempotency_key: 'one',
    } });
    assert.ok(!result.isError, result.content?.[0]?.text);
    const scheduled = JSON.parse(result.content[0].text);
    assert.equal(scheduled.state, 'queued');
    await client.close();
    const queue = new ScheduledQueue(store, secretKey);
    const sent = await waitForJob(queue, binding.userId, scheduled.id, job => !['queued', 'sending'].includes(job.state));
    assert.equal(sent.state, 'sent', sent.detail);
    assert.deepEqual(queue.summary(sent).delivery, { accepted: ['scheduled-destination@localhost'], rejected: [] });
    assert.equal(sent.attempts, 1);
    await worker.close();
    assert.equal(queue.get(binding.userId, scheduled.id).detail, null);
    await accounts.withClient('work', async imap => {
      const lock = await imap.getMailboxLock('MCP Log', { readOnly: true });
      try {
        const message = await imap.fetchOne('*', { source: true });
        const source = message.source.toString();
        assert.match(source, /X-MCP-IMAP-Action: schedule_email/i);
        assert.match(source, /X-MCP-IMAP-Actor: schedule-test/i);
      } finally {
        lock.release();
      }
    });
  } finally {
    await client.close();
    await server.close();
    await worker.close();
    await pool.closeAll();
    store.close();
  }
});
