import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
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
    db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2);');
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
  } finally {
    db?.close();
    rmSync(directory,{recursive:true,force:true});
  }
});
