import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ConnectionPool } from '../dist/imap.js';
import { Store } from '../dist/http/store.js';
import { createServer } from '../dist/server.js';
import { ScheduledMail } from '../dist/scheduled-mail/index.js';
import { ScheduledQueue } from '../dist/scheduled-mail/queue.js';

test('scheduled messages survive restart, keep owner boundaries and preserve SMTP uncertainty', () => {
  const directory = mkdtempSync(join(tmpdir(),'scheduled-mail-'));
  let db;
  try {
    const path = join(directory,'queue.db');
    const open = () => {
      db = new DatabaseSync(path);
      return new ScheduledQueue(db,'unit-test-key');
    };
    db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE users(id INTEGER PRIMARY KEY);
      CREATE TABLE grants(id INTEGER PRIMARY KEY,user_id INTEGER);
      CREATE TABLE mail_accounts(id INTEGER PRIMARY KEY,user_id INTEGER);
      INSERT INTO users VALUES (1),(2);
      INSERT INTO grants VALUES (8,1);
    `);
    db.close();
    const queue = open();
    const meta = { account:'work',subject:'Private',recipients:['dest@example.com'],messageId:'<fixture@example.com>' };
    const payload = { raw:'private-body-base64', envelope:{ from:'a@example.com',to:meta.recipients },
      sender:'a@example.com',saveToSent:false };
    const first = queue.add(1,1,8,1000,'same','hash',meta,payload);
    assert.equal(queue.add(1,1,8,1000,'same','hash',meta,payload).id,first.id);
    assert.throws(() => queue.existing(1,'same','changed'));
    assert.equal(queue.cancel(2,first.id),undefined);
    assert.equal(queue.list(2,null,null,null,null,0).length,0);
    const cancelled = queue.add(1,1,8,1001,undefined,'hash',meta,payload);
    assert.equal(queue.cancel(1,cancelled.id).state,'cancelled');
    assert.equal(queue.cancel(1,cancelled.id).payload,null);
    assert.ok(!first.payload.includes(payload.raw));
    assert.ok(!first.metadata.includes(meta.subject));
    db.close();

    const worker = open();
    assert.equal(worker.claim(999,60_000),undefined);
    const leased = worker.claim(1000,60_000);
    assert.equal(leased.id,first.id);
    assert.equal(worker.cancel(1,first.id).state,'sending');
    assert.deepEqual(worker.payload(leased),payload);
    const next = worker.add(1,1,8,2000,undefined,'hash',meta,payload);
    assert.equal(worker.claim(4000,60_000),undefined);
    worker.finish(leased,'sent',null);
    assert.equal(worker.claim(60_999,60_000),undefined);
    assert.equal(worker.claim(61_000,60_000).id,next.id);

    db.close();
    const restarted = open();
    restarted.recover(61_000+15*60_000);
    assert.equal(restarted.get(1,next.id).state,'uncertain');
    assert.equal(restarted.get(1,next.id).payload,null);
    assert.equal(restarted.claim(1_000_000,60_000),undefined);
    assert.equal(restarted.summary(restarted.get(1,first.id)).subject,'Private');
    const revoked = restarted.add(1,1,8,1_000_001,undefined,'hash',meta,payload);
    db.exec('DELETE FROM grants WHERE id=8; INSERT INTO grants VALUES (8,1);');
    assert.equal(restarted.get(1,revoked.id).state,'failed');
    assert.equal(restarted.claim(2_000_000,60_000),undefined);
  } finally {
    db?.close();
    rmSync(directory,{recursive:true,force:true});
  }
});

test('MCP schedules and the server sends after the client disconnects', { skip: !process.env.IMAP_TEST_HOST }, async () => {
  const secretKey = 'scheduled-mail-test-key-with-32-chars';
  const store = new Store(':memory:',secretKey);
  const pool = new ConnectionPool();
  const user = await store.createUser('scheduled-user','a scheduled test password');
  const grantId = store.createGrant(user.id,'test-client',['mail:read','mail:organize','mail:send'],'http://localhost/mcp');
  store.issueTokens(grantId,3600,86400);
  const host = process.env.IMAP_TEST_HOST;
  const account = { name:'work',access:'organize-send',
    imap:{ host,port:3143,secure:false,user:'worker@localhost',password:'test',tlsRejectUnauthorized:false },
    smtp:{ host,port:3025,secure:false,from:'worker@localhost',tlsRejectUnauthorized:false,saveToSent:false } };
  const { name,...settings } = account;
  store.saveMailAccount(user.id,undefined,name,settings);
  const config = { mode:'read-write',allowSend:true,allowDelete:false,accounts:store.accountConfigs(user.id),secretKey,
    scheduledMail:{ minSpacingMs:1000 },maxAttachmentBytes:1_000_000,maxBase64Bytes:1_000_000,maxBodyChars:10_000,
    extract:{ enabled:false } };
  const { server,accounts } = createServer(config,{ pool });
  const module = new ScheduledMail(config,store,() => pool);
  const client = new Client({ name:'schedule-test',version:'1' });
  const [clientTransport,serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    module.register(server,accounts,user.id,grantId);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name:'schedule_email',arguments:{
      account:name,to:'scheduled-destination@localhost',subject:'Server delivery',text:'Sent after disconnect',
      send_at:new Date(Date.now()+2500).toISOString(),idempotency_key:'one',
    } });
    assert.ok(!result.isError,result.content?.[0]?.text);
    const scheduled = JSON.parse(result.content[0].text);
    assert.equal(scheduled.state,'queued');
    await client.close();
    const queue = new ScheduledQueue(store.db,secretKey);
    const deadline = Date.now()+12_000;
    let sent;
    while (Date.now()<deadline) {
      sent = queue.get(user.id,scheduled.id);
      if (!['queued','sending'].includes(sent.state)) break;
      await new Promise((resolve) => setTimeout(resolve,100));
    }
    assert.equal(sent.state,'sent',sent.detail);
    assert.equal(sent.attempts,1);
  } finally {
    await client.close();
    await server.close();
    await module.close();
    await pool.closeAll();
    store.close();
  }
});
