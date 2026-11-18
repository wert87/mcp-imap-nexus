import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ScheduledMailQueue } from '../dist/scheduled-mail/queue.js';

test('scheduled queue persists, isolates users, and cancels pending jobs', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users(id) VALUES(1),(2);");
  const queue = new ScheduledMailQueue(db, 'test-secret-at-least-32-characters-long');
  const due = Math.floor(Date.now()/1000) + 60;
  const job = queue.schedule(1,'mailbox',due,{to:'recipient@example.com',text:'private'});
  assert.equal(queue.list(2).length,0);
  assert.equal(queue.get(2,job.id),undefined);
  assert.equal(queue.list(1).length,1);
  assert.equal(queue.cancel(2,job.id),false);
  assert.equal(queue.cancel(1,job.id),true);
  assert.equal(queue.cancel(1,job.id),false);
  assert.equal(queue.get(1,job.id)?.status,'cancelled');
  assert.equal(queue.claim(),undefined);
  const row=db.prepare('SELECT payload FROM scheduled_mail WHERE id=?').get(job.id);
  assert.doesNotMatch(String(row.payload),/private|recipient@example.com/);
  db.close();
});

test('worker claim is atomic and stale sending jobs become delivery_unknown', () => {
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users(id) VALUES(1)");
  const queue=new ScheduledMailQueue(db,'test-secret-at-least-32-characters-long');
  const job=queue.schedule(1,'mailbox',Math.floor(Date.now()/1000)+60,{subject:'Test'});
  db.prepare('UPDATE scheduled_mail SET send_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-1,job.id);
  const claimed=queue.claim();
  assert.equal(claimed?.job.id,job.id);
  assert.deepEqual(claimed?.payload,{subject:'Test'});
  assert.equal(queue.claim(),undefined);
  assert.equal(queue.cancel(1,job.id),false);
  db.prepare('UPDATE scheduled_mail SET lease_until=0 WHERE id=?').run(job.id);
  assert.equal(queue.recoverUncertain(),1);
  assert.equal(queue.get(1,job.id)?.status,'delivery_unknown');
  db.close();
});
