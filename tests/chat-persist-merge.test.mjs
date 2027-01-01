// R01: exercise the production same-id merge without a browser or storage mocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`^      function ${name}\\(`, 'm'));
  assert.notEqual(start, -1, name);
  const tail = source.slice(start), end = tail.indexOf('\n      }');
  assert.notEqual(end, -1, name);
  return tail.slice(0, end + '\n      }'.length);
}
const context = vm.createContext({ Map, Set, CHAT_RETENTION_MAX_RECORDS: 200 });
vm.runInContext(['chatRecordAid', 'chatRecordSuppressedByExclusions', 'mergeChatPersistReceiptState',
  'mergeChatPersistRecords'].map(extract).join('\n'), context);
function merge(latest, page, exclusions = new Map(), mode = 'merge', clearAt = 0) {
  return structuredClone(context.mergeChatPersistRecords(latest, page, exclusions, mode, clearAt));
}
const record = { id: 'message', from: 'author', text: 'durable edited text', ts: 10, kind: 'text',
  mine: true, read: false, delivery: 'sent', recipientCount: 2, readers: [], pendingReaders: ['alice', 'bob'],
  edited: true, reactions: { '👍': ['alice'] }, replyTo: { id: 'parent', text: 'quoted text' } };

test('R01 same-id page read ACK survives persist and a later stale flush without replacing durable fields', () => {
  const page = { ...record, text: 'stale text', edited: false, reactions: null, replyTo: null,
    read: true, delivery: 'delivered', readers: [{ id: 'alice', name: 'Alice', at: 20 }], pendingReaders: ['bob'] };
  const latestBefore = structuredClone(record), pageBefore = structuredClone(page);
  const expected = { ...record, read: true, delivery: 'delivered', readers: page.readers, pendingReaders: ['bob'] };
  const result = merge([record], [page]);
  assert.deepEqual(result, [expected]);
  assert.deepEqual(merge(result, [record]), [expected], 'a stale leave cannot roll the receipt back');
  assert.deepEqual(record, latestBefore, 'the durable snapshot is not mutated');
  assert.deepEqual(page, pageBefore, 'the in-flight page snapshot is not mutated');
});

test('R01 readers merge by peer and newest timestamp, audience unions, and read peers leave pending', () => {
  const latest = { ...record, delivery: 'delivered', readers: [{ id: 'alice', name: 'old', at: 20 }],
    pendingReaders: ['bob'] };
  const page = { ...record, recipientCount: 3, readers: [
    { id: 'alice', name: 'Alice', at: 30 }, { id: 'bob', name: 'Bob', at: 25 },
  ], pendingReaders: ['alice', 'carol', 'carol'] };
  const [result] = merge([latest], [page]);
  assert.equal(result.delivery, 'delivered');
  assert.equal(result.recipientCount, 3);
  assert.deepEqual(result.readers, page.readers);
  assert.deepEqual(result.pendingReaders, ['carol']);
  const [reverse] = merge([page], [latest]);
  assert.equal(reverse.recipientCount, 3);
  assert.deepEqual(reverse.readers, page.readers);
  assert.deepEqual(reverse.pendingReaders, ['carol']);
  const [allRead] = merge([result], [{ ...page, readers: [{ id: 'carol', name: 'Carol', at: 40 }] }]);
  assert.equal(Object.hasOwn(allRead, 'pendingReaders'), false);
  assert.deepEqual(allRead.readers.map((r) => r.id), ['alice', 'bob', 'carol']);
  const [union] = merge([{ ...record, recipientCount: 1, pendingReaders: ['alice'] }],
    [{ ...record, recipientCount: 1, pendingReaders: ['bob'] }]);
  assert.equal(union.recipientCount, 2, 'distinct known recipients must not exceed the stored audience');
});

test('R01 incoming read state and its local reader identity survive pending snapshots in either order', () => {
  const pending = { id: 'incoming', ts: 10, mine: false, read: false, readReceipt: 'pending', readerId: 'local' };
  const read = { ...pending, read: true, readReceipt: 'read' };
  assert.deepEqual(merge([pending], [read]), [read]);
  assert.deepEqual(merge([read], [pending]), [read]);
  const [adopted] = merge([{ id: 'incoming', ts: 10, read: false }], [read]);
  assert.equal(adopted.readReceipt, 'read');
  assert.equal(adopted.readerId, 'local');
  assert.equal(adopted.read, true);
});

test('R01 delete, attachment exclusions and clear outrank even newer same-id receipts', () => {
  const page = { ...record, read: true, delivery: 'delivered', readers: [{ id: 'alice', at: 20 }] };
  assert.deepEqual(merge([record], [page], new Map([[record.id, { ts: 30 }]])), []);
  const file = { id: 'file', ts: 10, kind: 'file', file: { aid: 'attachment' } };
  assert.deepEqual(merge([file], [{ ...file, read: true }],
    new Map([['deleted-alias', { ts: 30, aid: 'attachment' }]])), []);
  assert.deepEqual(merge([record], [page], new Map(), 'clear', 10), []);
  const later = { id: 'post-clear', ts: 11, text: 'new message' };
  assert.deepEqual(merge([record, later], [page], new Map(), 'clear', 10), [later]);
});

test('R01 stale tab still appends only absent ids and retention keeps the newest tail', () => {
  const latest = Array.from({ length: 200 }, (_, i) => ({ id: String(i), text: 'latest', ts: i + 1 }));
  const added = { id: 'new', text: 'new message', ts: 201 };
  const result = merge(latest, [{ ...latest[199], text: 'stale' }, added]);
  assert.deepEqual(result, [...latest.slice(1), added]);
});
