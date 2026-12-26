import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ImapFlow } from 'imapflow';
import { createHttpApp } from '../dist/http/app.js';
import { Store } from '../dist/http/store.js';
import { deliverScheduled, enqueueScheduled } from '../dist/scheduled-mail/module.js';
import { ScheduledMailQueue } from '../dist/scheduled-mail/queue.js';

const secret = 'test-secret-at-least-32-characters-long';
const timestamp = () => Math.floor(Date.now() / 1000);
const binding = { mailboxId: 1, mailboxIdentity: 'fixture', origin: { kind: 'web' }, actor: 'fixture' };
const authorized = () => true;
const config = { maxBodyChars: 50_000, maxAttachmentBytes: 10 * 1024 * 1024 };
const scopes = ['mail:read', 'mail:organize', 'mail:send', 'mail:schedule'];

function database() {
  const store = new Store(':memory:', secret);
  store.db.exec("INSERT INTO users (username,password_hash,created_at) VALUES ('alice','',0),('bob','',0)");
  return store.db;
}

test('scheduled queue persists, isolates users, and cancels pending jobs', () => {
  const db = database();
  const queue = new ScheduledMailQueue(db, 'test-secret-at-least-32-characters-long');
  const due = Math.floor(Date.now()/1000) + 60;
  const job = queue.schedule(1,'mailbox',due,{to:'recipient@example.com',text:'private'},binding,authorized);
  assert.equal(queue.list(2).length,0);
  assert.equal(queue.get(2,job.id),undefined);
  assert.equal(queue.list(1).length,1);
  assert.equal(queue.cancel(2,job.id),false);
  assert.doesNotMatch(db.prepare('SELECT payload FROM scheduled_mail WHERE id=?').get(job.id).payload, /private|recipient@example.com/);
  assert.equal(queue.cancel(1,job.id),true);
  assert.equal(queue.cancel(1,job.id),false);
  assert.equal(queue.get(1,job.id)?.status,'cancelled');
  assert.equal(queue.claim(),undefined);
  const row=db.prepare('SELECT payload FROM scheduled_mail WHERE id=?').get(job.id);
  assert.doesNotMatch(String(row.payload),/private|recipient@example.com/);
  db.close();
});

test('worker claim is atomic and stale sending jobs become delivery_unknown', () => {
  const db=database();
  const queue=new ScheduledMailQueue(db,'test-secret-at-least-32-characters-long');
  const job=queue.schedule(1,'mailbox',Math.floor(Date.now()/1000)+60,{subject:'Test'},binding,authorized);
  db.prepare('UPDATE scheduled_mail SET send_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-1,job.id);
  const claimed=queue.claim();
  assert.equal(claimed?.job.id,job.id);
  assert.deepEqual(claimed?.payload,{subject:'Test'});
  assert.equal(queue.claim(),undefined);
  assert.equal(queue.cancel(1,job.id),false);
  db.prepare('UPDATE scheduled_mail SET lease_until=0 WHERE id=?').run(job.id);
  assert.equal(queue.maintain(),1);
  assert.equal(queue.get(1,job.id)?.status,'delivery_unknown');
  db.close();
});

test('idempotency keys deduplicate jobs and quota limits active queue', () => {
  const db=database();
  const queue=new ScheduledMailQueue(db,'test-secret-at-least-32-characters-long');
  const due=Math.floor(Date.now()/1000)+3600;
  const first=queue.schedule(1,'default',due,{subject:'Hello'},binding,authorized,'campaign-001');
  const repeat=queue.schedule(1,'default',due,{subject:'Hello'},binding,authorized,'campaign-001');
  assert.equal(first.id,repeat.id);
  assert.throws(() => queue.schedule(1, 'default', due, { subject: 'Changed' }, binding, authorized, 'campaign-001'), /Idempotency/);
  assert.equal(queue.list(1).length,1);
  for(let i=1;i<200;i++)queue.schedule(1,'default',due,{subject:String(i)},binding,authorized);
  assert.throws(()=>queue.schedule(1,'default',due,{subject:'over limit'},binding,authorized),/quota exceeded/);
  assert.equal(queue.cancel(1,first.id),true);
  assert.doesNotThrow(()=>queue.schedule(1,'default',due,{subject:'one more'},binding,authorized));
  db.close();
});

test('job history records scheduled, claimed and final delivery state', () => {
  const db=database();
  const queue=new ScheduledMailQueue(db,'test-secret-at-least-32-characters-long');
  const job=queue.schedule(1,'default',Math.floor(Date.now()/1000)+60,{subject:'History'},binding,authorized);
  db.prepare('UPDATE scheduled_mail SET send_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-1,job.id);
  assert.equal(queue.claim()?.job.id,job.id);
  queue.complete(job.id,'sent');
  assert.deepEqual(queue.history(1,job.id).map(e=>e.event),['scheduled','sending','sent']);
  assert.deepEqual(queue.history(2,job.id),[]);
  db.close();
});

test('administrator pause is durable, blocks new jobs and preserves existing jobs', () => {
  const db=database();
  const queue=new ScheduledMailQueue(db,secret);
  const job=queue.schedule(1,'default',Math.floor(Date.now()/1000)+60,{subject:'Preserve'},binding,authorized);
  queue.setEnabled(false);
  assert.equal(queue.isEnabled(),false);
  assert.throws(()=>queue.schedule(1,'default',Math.floor(Date.now()/1000)+120,{subject:'Blocked'},binding,authorized),/paused/);
  assert.equal(queue.get(1,job.id)?.status,'scheduled');
  assert.equal(queue.claim(),undefined);
  assert.equal(new ScheduledMailQueue(db,secret).isEnabled(),false);
  queue.setEnabled(true);
  assert.equal(queue.isEnabled(),true);
  assert.equal(queue.get(1,job.id)?.status,'scheduled');
  db.close();
});
test('upgrade preserves the existing queue, settings and history without reactivating legacy messages', () => {
  const db = database();
  try {
    db.exec(`
      CREATE TABLE scheduled_mail (
        id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account TEXT NOT NULL, send_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('scheduled','sending','retry_wait','sent','failed','cancelled','delivery_unknown')),
        payload TEXT NOT NULL, message_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        lease_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        origin_token_id INTEGER, origin_grant_id INTEGER, idempotency_key TEXT
      );
      CREATE TABLE scheduled_mail_events (
        id INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES scheduled_mail(id) ON DELETE CASCADE,
        event TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE scheduled_mail_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO scheduled_mail_settings VALUES ('enabled','false');
      INSERT INTO scheduled_mail(id,user_id,account,send_at,status,payload,message_id,lease_until,created_at,updated_at)
      VALUES ('queued',1,'mail',1,'scheduled','old-payload','<queued>',NULL,1,1),
        ('sending',1,'mail',1,'sending','old-payload','<sending>',0,1,1),
        ('sent',1,'mail',1,'sent','old-payload','<sent>',NULL,1,1);
      INSERT INTO scheduled_mail_events(job_id,event,created_at) VALUES ('queued','scheduled',1),('sent','sent',1);
    `);
    const queue = new ScheduledMailQueue(db, secret);
    assert.equal(queue.isEnabled(), false);
    assert.equal(queue.get(1, 'queued').status, 'failed');
    assert.equal(queue.get(1, 'sent').status, 'sent');
    assert.equal(queue.maintain(), 1);
    assert.equal(queue.get(1, 'sending').status, 'delivery_unknown');
    assert.equal(db.prepare("SELECT payload FROM scheduled_mail WHERE id='queued'").get().payload, 'old-payload');
    assert.deepEqual(queue.history(1, 'queued').map(event => event.event), ['scheduled', 'failed']);
    assert.deepEqual(queue.history(1, 'sent').map(event => event.event), ['sent']);
    assert.equal(new ScheduledMailQueue(db, secret).history(1, 'queued').length, 2);
    queue.setEnabled(true);
    assert.equal(queue.claim(), undefined);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

async function createFixture(port = 3025) {
  const store = new Store(':memory:', secret);
  const user = await store.createUser('scheduler-test', 'long fixture password');
  const account = {
    access: 'organize-send',
    imap: { host: '127.0.0.1', port: 3143, secure: false, user: 'worker@localhost', password: 'test', tlsRejectUnauthorized: false },
    smtp: { host: '127.0.0.1', port, secure: false, from: 'worker@localhost', tlsRejectUnauthorized: false, saveToSent: false },
  };
  const id = store.saveMailAccount(user.id, undefined, 'work', account);
  const queue = new ScheduledMailQueue(store.db, secret);
  return { store, user, queue, account, id };
}

function grantFor(store, userId) {
  const id = store.createGrant(userId, 'fixture', scopes, 'http://localhost/mcp');
  store.issueTokens(id, 3600, 3600);
  return { kind: 'oauth', id, identity: store.getActiveGrant(userId, id).scheduleIdentity };
}

function enqueue(fixture, origin, to = ['allow@example.test']) {
  const { store, user, queue } = fixture;
  return enqueueScheduled(store, queue, config, user.id, store.listMailAccounts(user.id), origin, 'test', {
    account: 'work', to, text: 'fixture', send_at: new Date(Date.now() + 60_000).toISOString(),
  });
}

test('OAuth, API token and mailbox revocation invalidate pending mail and reject stale grants', async () => {
  const fixture = await createFixture();
  const { store, user, queue, account, id } = fixture;
  try {
    const origin = grantFor(store, user.id);
    const oauthJob = await enqueue(fixture, origin);
    store.deleteGrant(user.id, origin.id);
    grantFor(store, user.id);
    assert.equal(queue.get(user.id, oauthJob.id).status, 'failed');
    await assert.rejects(enqueue(fixture, origin), /authorization or mailbox/);

    const token = store.findApiToken(store.createApiToken(user.id, 'scheduler', null, ['mail:schedule']));
    const apiJob = await enqueue(fixture, { kind: 'api', id: token.id, identity: token.scheduleIdentity });
    store.revokeApiToken(user.id, token.id);
    assert.equal(queue.get(user.id, apiJob.id).status, 'failed');

    const webJob = await enqueue(fixture, { kind: 'web' });
    store.saveMailAccount(user.id, id, 'work', account);
    assert.equal(queue.get(user.id, webJob.id).status, 'failed');
  } finally {
    store.close();
  }
});

test('delivery deadline and optional history cleanup leave active jobs intact', () => {
  const db = database();
  try {
    const queue = new ScheduledMailQueue(db, secret, 30);
    const first = queue.schedule(1, 'mailbox', timestamp() + 60, {}, binding, authorized);
    const next = queue.schedule(1, 'mailbox', timestamp() + 120, {}, binding, authorized);
    db.prepare('UPDATE scheduled_mail SET send_at=1,delivery_deadline=1 WHERE id=?').run(first.id);
    assert.equal(queue.claim(), undefined);
    assert.equal(queue.get(1, first.id).status, 'failed');
    db.prepare('UPDATE scheduled_mail SET updated_at=1 WHERE id=?').run(first.id);
    queue.maintain();
    assert.equal(queue.get(1, first.id), undefined);
    assert.equal(queue.history(1, first.id).length, 0);
    assert.equal(queue.get(1, next.id).status, 'scheduled');
  } finally {
    db.close();
  }
});

async function localSmtp(t, handleData) {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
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
          handleData(socket);
        } else if (!body) {
          if (line.startsWith('RCPT') && line.includes('reject@')) socket.write('550 recipient rejected\r\n');
          else if (line === 'DATA') {
            body = true;
            socket.write('354 start mail input\r\n');
          } else if (line === 'QUIT') socket.end('221 closing\r\n');
          else socket.write('250 OK\r\n');
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return server.address().port;
}

test('SMTP worker preserves partial results and only retries explicit temporary rejection', async t => {
  for (const scenario of ['partial', 'temporary', 'unknown', 'revoked']) {
    await t.test(scenario, async t => {
      let onData;
      const port = await localSmtp(t, socket => onData(socket));
      const fixture = await createFixture(port);
      const { store, user, queue } = fixture;
      try {
        const origin = grantFor(store, user.id);
        const job = await enqueue(fixture, origin, scenario === 'partial' ? ['allow@example.test', 'reject@example.test'] : undefined);
        store.db.prepare('UPDATE scheduled_mail SET send_at=? WHERE id=?').run(timestamp() - 1, job.id);
        onData = socket => {
          if (scenario === 'partial') socket.write('250 accepted\r\n');
          else if (scenario === 'unknown') socket.destroy();
          else {
            if (scenario === 'revoked') {
              store.deleteGrant(user.id, origin.id);
              grantFor(store, user.id);
            }
            socket.write('450 retry later\r\n');
          }
        };
        assert.equal(await deliverScheduled(store, queue, {}), true);
        const updated = queue.get(user.id, job.id);
        const status = { partial: 'sent', temporary: 'retry_wait', unknown: 'delivery_unknown', revoked: 'failed' };
        assert.equal(updated.status, status[scenario]);
        if (scenario === 'partial') {
          assert.deepEqual(updated.delivery, { outcome: 'partial', accepted: ['allow@example.test'], rejected: ['reject@example.test'] });
          assert.equal(queue.history(user.id, job.id).at(-1).event, 'partial');
          assert.doesNotMatch(store.db.prepare('SELECT delivery FROM scheduled_mail WHERE id=?').get(job.id).delivery, /example/);
        }
        if (scenario === 'unknown') assert.equal(await deliverScheduled(store, queue, {}), false);
      } finally {
        store.close();
      }
    });
  }
});

test('the release HTTP and web entry points preserve scheduling consent and mailbox binding', async () => {
  const fixture = await createFixture();
  const { store, user, queue } = fixture;
  const prior = process.env.MCP_IMAP_SCHEDULED_MAIL_ENABLED;
  process.env.MCP_IMAP_SCHEDULED_MAIL_ENABLED = 'true';
  const server = createHttpServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const publicUrl = new URL(`http://127.0.0.1:${server.address().port}/`);
  const app = createHttpApp({ ...config, mode: 'read-write', allowSend: true, allowDelete: false, publicUrl, secretKey: secret,
    extract: { enabled: false } }, store);
  server.on('request', app.app);
  const clients = [];
  try {
    for (const granted of [['mail:send'], ['mail:schedule']]) {
      const token = store.createApiToken(user.id, 'http-fixture', null, granted);
      const client = new Client({ name: 'schedule-http-test', version: '1' });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', publicUrl), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }));
      const { tools } = await client.listTools();
      const scheduled = tools.some(tool => tool.name === 'schedule_email');
      assert.equal(scheduled, granted.includes('mail:schedule'));
      if (scheduled) {
        const response = await client.callTool({ name: 'schedule_email', arguments: {
          account: 'work', to: 'recipient@example.test', text: 'MCP fixture', send_at: new Date(Date.now() + 60_000).toISOString(),
        } });
        assert.ok(!response.isError, response.content?.[0]?.text);
        assert.equal(response.structuredContent.status, 'scheduled');
      }
    }

    const sid = store.createSession(user.id);
    const csrf = 'csrf-scheduled-mail-test-fixture';
    const response = await fetch(new URL('/scheduled-mail/new', publicUrl), {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `mcpimap_session=${sid}; mcpimap_csrf=${csrf}` },
      body: new URLSearchParams({ csrf, account: 'work', to: 'recipient@example.test', subject: 'Web fixture', text: 'Hello',
        send_at: new Date((timestamp() + 60) * 1000).toISOString().replace('.000Z', 'Z') }),
    });
    assert.equal(response.status, 303, response.status === 303 ? undefined : await response.text());
    assert.equal(queue.counts(user.id).find(entry => entry.status === 'scheduled')?.total, 2);
    assert.ok(queue.list(user.id).some(job => job.originTokenId === null));
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await new Promise(resolve => server.close(resolve));
    await app.close();
    if (prior === undefined) delete process.env.MCP_IMAP_SCHEDULED_MAIL_ENABLED;
    else process.env.MCP_IMAP_SCHEDULED_MAIL_ENABLED = prior;
  }
});

test('successful scheduled SMTP delivery records the actor in the configured IMAP audit folder',
  { skip: !process.env.IMAP_TEST_HOST }, async () => {
    const smtpPort = Number(process.env.SMTP_TEST_PORT ?? 3025);
    const imapPort = Number(process.env.IMAP_TEST_PORT ?? 3143);
    const fixture = await createFixture(smtpPort);
    const { store, user, id, account, queue } = fixture;
    const host = process.env.IMAP_TEST_HOST;
    const recipient = `audit-scheduled-${Date.now()}@localhost`;
    const settings = { ...account, imap: { ...account.imap, host, user: recipient, port: imapPort }, smtp: { ...account.smtp, host } };
    store.saveMailAccount(user.id, id, 'work', settings);
    const imap = new ImapFlow({ host, port: imapPort, secure: false, auth: { user: recipient, pass: 'test' }, logger: false });
    try {
      const job = await enqueue(fixture, { kind: 'web' }, [recipient]);
      store.db.prepare('UPDATE scheduled_mail SET send_at=? WHERE id=?').run(timestamp() - 1, job.id);
      assert.equal(await deliverScheduled(store, queue, { logFolder: 'MCP Log' }), true);
      assert.equal(queue.get(user.id, job.id).status, 'sent');
      assert.deepEqual(queue.get(user.id, job.id).delivery?.accepted, [recipient]);
      await imap.connect();
      const lock = await imap.getMailboxLock('MCP Log', { readOnly: true });
      try {
        const message = await imap.fetchOne('*', { source: true });
        assert.match(message.source.toString(), /X-MCP-IMAP-Action: schedule_email/i);
        assert.match(message.source.toString(), /X-MCP-IMAP-Actor: test/i);
      } finally {
        lock.release();
      }
    } finally {
      await imap.logout().catch(() => undefined);
      store.close();
    }
  });
