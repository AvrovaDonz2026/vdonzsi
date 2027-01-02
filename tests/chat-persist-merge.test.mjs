// R01: exercise the production same-id merge without a browser or storage mocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`^      (?:async )?function ${name}\\(`, 'm'));
  assert.notEqual(start, -1, name);
  const tail = source.slice(start), end = tail.indexOf('\n      }');
  assert.notEqual(end, -1, name);
  return tail.slice(0, end + '\n      }'.length);
}
function createTab() {
  const tab = vm.createContext({ Map, Set, crypto: webcrypto, TextEncoder, TextDecoder,
    state: { peerId: 'same-browser-peer' }, MAX_BASE_PCS: 8,
    CHAT_RETENTION_MAX_RECORDS: 200, CHAT_TEXT_MAX_CODEPOINTS: 4000, CHAT_NAME_MAX_CODEPOINTS: 64,
    CHAT_REACTION_EMOJI: ['👍', '❤️', '😂', '😮', '😢', '🎉'], CHAT_REACTION_MAX_PEERS: 64,
    CHAT_REACTION_EMOJI_SET: new Set(['👍', '❤️', '😂', '😮', '😢', '🎉']) });
  // Run the production page-local initializer independently, not a test actor
  // override. Both simulated pages intentionally share the same peerId.
  const actor = source.match(/^      const chatEnhancementActor = .*;$/m);
  assert.ok(actor, 'production page-local operation actor');
  vm.runInContext([actor[0], ...['chatRecordAid', 'chatRecordSuppressedByExclusions',
    'sanitizeChatReactions', 'chatEnhancementRevision', 'sanitizeChatEnhancementClock',
    'compareChatEnhancementClocks', 'compactChatReactionState', 'chatEnhancementState',
    'nextChatEnhancementClock', 'advanceChatEditClock', 'chatReactionSnapshot',
    'chatVisibleReactionPeers', 'applyChatReaction', 'mergeChatPersistReceiptState',
    'mergeChatPersistContentState', 'mergeChatPersistRecords', 'sanitizeChatText',
    'sanitizeChatName', 'sanitizeChatReplyTo', 'chatReceiptEligible', 'persistedChatRecord',
    'sanitizeStoredChatRecord', 'encryptChatRecords', 'decryptChatRecords'].map(extract)].join('\n'), tab);
  return tab;
}
const context = createTab();
function edit(tab, rec, text) {
  rec.text = text;
  rec.edited = true;
  tab.advanceChatEditClock(rec);
}
const base = { id: 'concurrent', from: 'same-browser-peer', fromShort: 'same', name: 'Author',
  text: 'original', ts: 10, kind: 'text', mine: true, read: true };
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

test('legacy revisions upgrade without losing edits, reaction removals or durable non-content fields', () => {
  const original = { ...record, text: 'original', edited: false };
  delete original.reactions;
  const edited = { ...original, text: 'first edit', edited: true, enhancementRev: 1,
    replyTo: null, delivery: 'delivered' };
  const [upgraded] = merge([original], [edited]);
  assert.equal(upgraded.text, edited.text);
  assert.equal(upgraded.delivery, 'delivered');
  assert.deepEqual(upgraded.replyTo, original.replyTo);
  assert.ok(upgraded.enhancementState.edit);
  assert.deepEqual(merge([upgraded], [original]), [upgraded], 'an unedited flush cannot undo the edit');
  const second = { ...edited, text: 'second edit', enhancementRev: 2 };
  const [result] = merge([upgraded], [second]);
  assert.equal(result.text, second.text);
  assert.deepEqual(result.replyTo, record.replyTo, 'other durable content is retained');
  assert.equal(merge([result], [edited])[0].text, second.text, 'older legacy revisions cannot undo a newer edit');
  const legacy = { ...record, text: 'legacy edit' };
  assert.equal(merge([legacy], [record])[0].text, merge([record], [legacy])[0].text,
    'unversioned edits have a deterministic fallback');
  assert.equal(merge([upgraded], [legacy])[0].text, edited.text, 'unversioned text cannot erase versioned text');
});

test('legacy reaction snapshots join distinct peer sets without duplicating reactors', () => {
  const latest = { ...record, reactions: { '👍': ['alice', 'alice'], '❤️': ['carol'] } };
  const page = { ...record, reactions: { '👍': ['alice', 'bob'], '🎉': ['bob'] } };
  const before = structuredClone([latest, page]);
  const expected = { '👍': ['alice', 'bob'], '❤️': ['carol'], '🎉': ['bob'] };
  assert.deepEqual(merge([latest], [page])[0].reactions, expected);
  assert.deepEqual([latest, page], before, 'reaction snapshots are not mutated');
});

test('legacy versioned reactions preserve peer removals and empty removals during upgrade', () => {
  const latest = { ...record, enhancementRev: 1, reactions: { '👍': ['alice', 'bob'], '❤️': ['bob'] } };
  const removed = { ...latest, enhancementRev: 2, reactions: { '👍': ['bob'], '❤️': ['bob'] } };
  const [result] = merge([latest], [removed]);
  assert.deepEqual(result.reactions, removed.reactions);
  assert.deepEqual(merge([result], [latest]), [result], 'stale peers cannot reintroduce a removed reactor');
  const empty = { ...removed, enhancementRev: 3 };
  delete empty.reactions;
  const [cleared] = merge([result], [empty]);
  assert.equal(Object.hasOwn(cleared, 'reactions'), false);
  assert.deepEqual(merge([cleared], [result]), [cleared], 'last-reaction removal survives a stale flush');
  const added = { ...empty, enhancementRev: 4, reactions: { '🎉': ['carol'] } };
  const [newest] = merge([cleared], [added]);
  assert.deepEqual(newest.reactions, added.reactions);
  assert.deepEqual(merge([added], [cleared]), [newest]);
});

test('independent tabs preserve concurrent edit and reaction snapshots in both flush orders', () => {
  const tabA = createTab(), tabB = createTab();
  assert.equal(tabA.state.peerId, tabB.state.peerId, 'tabs share the real stable peer identity');
  const a = structuredClone(base), b = structuredClone(base);
  edit(tabA, a, 'edited in tab A');
  assert.equal(tabB.applyChatReaction(b, '👍', tabB.state.peerId, 'add'), true);
  const editClock = a.enhancementState.edit;
  const reactionClock = b.enhancementState.reactions['👍'].peers[0].clock;
  assert.equal(editClock[0], reactionClock[0], 'the operations genuinely tie their local counters');
  assert.notEqual(editClock[1], reactionClock[1], 'operation actors are page-local, not peerId');
  const [joined] = merge([a], [b]);
  assert.equal(joined.text, a.text);
  assert.deepEqual(joined.reactions, structuredClone(b.reactions));
  assert.deepEqual(merge([b], [a]), [joined]);
  const legacy = { ...base, edited: true, text: 'stale legacy edit', enhancementRev: 1000 };
  const [withLegacy] = merge([joined], [legacy]);
  assert.equal(withLegacy.text, joined.text, 'a large old whole-record counter is not an edit operation clock');
  assert.deepEqual(withLegacy.reactions, joined.reactions, 'a legacy revision cannot erase a versioned reaction');
  assert.deepEqual(withLegacy.enhancementState.edit, joined.enhancementState.edit);
  assert.deepEqual(merge([legacy], [joined]), [withLegacy]);
  for (const stale of [base, a, b]) {
    assert.deepEqual(merge([joined], [stale]), [joined]);
    assert.deepEqual(merge([stale], [joined]), [joined]);
  }
  const laterEdit = structuredClone(a);
  edit(tabA, laterEdit, 'another edit from a reaction-unaware tab');
  const [later] = merge([joined], [laterEdit]);
  assert.equal(later.text, laterEdit.text);
  assert.deepEqual(later.reactions, structuredClone(b.reactions), 'a newer edit must not erase a concurrent reaction');
  tabB.applyChatReaction(b, '❤️', 'another-peer', 'add');
  const [withReaction] = merge([later], [b]);
  assert.equal(withReaction.text, laterEdit.text, 'a newer reaction must not erase a concurrent edit');
  assert.deepEqual(withReaction.reactions, structuredClone(b.reactions));
});

test('concurrent edits are ordered by operation identity and stale edited flushes cannot win ties', () => {
  const tabA = createTab(), tabB = createTab();
  const a = structuredClone(base), b = structuredClone(base);
  edit(tabA, a, 'edit A');
  edit(tabB, b, 'edit B');
  assert.equal(a.enhancementState.edit[0], b.enhancementState.edit[0]);
  const winner = a.enhancementState.edit[1] > b.enhancementState.edit[1] ? a : b;
  const loser = winner === a ? b : a;
  const [joined] = merge([a], [b]);
  assert.equal(joined.text, winner.text);
  assert.deepEqual(merge([b], [a]), [joined]);
  assert.deepEqual(merge([joined], [loser]), [joined]);
  assert.deepEqual(merge([loser], [joined]), [joined]);
  edit(tabA, joined, 'edit after observing the winner');
  assert.equal(merge([joined], [winner])[0].text, joined.text, 'causally newer edits beat either concurrent ancestor');
});

test('reaction tombstones survive empty sets, stale adds and independent edits or other reactors', () => {
  const tabA = createTab(), tabB = createTab();
  const added = structuredClone(base);
  tabA.applyChatReaction(added, '👍', 'alice', 'add');
  const removed = structuredClone(added), other = structuredClone(added);
  tabA.applyChatReaction(removed, '👍', 'alice', 'remove');
  assert.equal(Object.hasOwn(removed, 'reactions'), false);
  assert.equal(removed.enhancementState.reactions['👍'].peers[0].present, false);
  tabB.applyChatReaction(other, '👍', 'bob', 'add');
  edit(tabB, other, 'concurrent edit');
  const [joined] = merge([removed], [other]);
  assert.deepEqual(joined.reactions, { '👍': ['bob'] });
  assert.equal(joined.text, other.text);
  assert.deepEqual(merge([other], [removed]), [joined]);
  for (const stale of [base, added, other]) assert.deepEqual(merge([joined], [stale]), [joined]);
  const legacy = { ...base, reactions: { '👍': ['alice'] } };
  assert.deepEqual(merge([removed], [legacy]), [structuredClone(removed)], 'an unversioned stale add cannot erase an explicit remove');
  const readded = structuredClone(joined);
  tabB.applyChatReaction(readded, '👍', 'alice', 'add');
  assert.deepEqual(merge([removed], [readded])[0].reactions, { '👍': ['alice', 'bob'] });
  assert.deepEqual(merge([readded], [removed])[0].reactions, { '👍': ['alice', 'bob'] });
});

test('concurrent add/remove of the same emoji and peer resolves identically in either order', () => {
  const tabA = createTab(), tabB = createTab();
  const a = structuredClone(base), b = structuredClone(base);
  tabA.applyChatReaction(a, '👍', 'alice', 'add');
  assert.equal(tabB.applyChatReaction(b, '👍', 'alice', 'remove'), true, 'an unseen remove must persist');
  const addClock = a.enhancementState.reactions['👍'].peers[0].clock;
  const removeClock = b.enhancementState.reactions['👍'].peers[0].clock;
  const [joined] = merge([a], [b]);
  assert.deepEqual(joined.reactions, addClock[1] > removeClock[1] ? { '👍': ['alice'] } : undefined);
  assert.deepEqual(merge([b], [a]), [joined]);
  assert.deepEqual(merge([joined], [a]), [joined]);
  assert.deepEqual(merge([joined], [b]), [joined]);
});

test('reaction operations retain explicit absent-peer removals and ignore duplicate operations', () => {
  const tab = createTab(), rec = structuredClone(base);
  assert.equal(tab.applyChatReaction(rec, '👍', 'alice', 'add'), true);
  const first = structuredClone(rec.enhancementState);
  assert.equal(tab.applyChatReaction(rec, '👍', 'alice', 'add'), false);
  assert.deepEqual(structuredClone(rec.enhancementState), first);
  assert.equal(tab.applyChatReaction(rec, '👍', 'alice', 'remove'), true);
  const second = structuredClone(rec.enhancementState);
  assert.equal(second.reactions['👍'].peers[0].clock[0], 2);
  assert.equal(tab.applyChatReaction(rec, '👍', 'alice', 'remove'), false);
  assert.deepEqual(structuredClone(rec.enhancementState), second);
  assert.equal(tab.applyChatReaction(rec, '❤️', 'absent-peer', 'remove'), true);
  assert.equal(Object.hasOwn(rec, 'reactions'), false);
  for (const invalid of [-1, Infinity, Number.MAX_SAFE_INTEGER + 1, '4']) {
    assert.equal(tab.chatEnhancementRevision({ enhancementRev: invalid }), 0);
  }
});

test('bounded reaction tombstones retain a frontier that suppresses evicted stale operations', () => {
  const tab = createTab(), rec = structuredClone(base);
  let stale;
  for (let i = 0; i < 80; i++) {
    tab.applyChatReaction(rec, '👍', `peer-${i}`, 'add');
    if (i === 0) stale = structuredClone(rec);
    tab.applyChatReaction(rec, '👍', `peer-${i}`, 'remove');
  }
  const value = rec.enhancementState.reactions['👍'];
  assert.equal(value.peers.length, 64);
  assert.ok(value.floor);
  assert.equal(Object.hasOwn(rec, 'reactions'), false);
  assert.deepEqual(merge([rec], [stale]), [structuredClone(rec)]);
  assert.deepEqual(merge([stale], [rec]), [structuredClone(rec)]);
  tab.applyChatReaction(rec, '👍', 'peer-0', 'add');
  assert.deepEqual(structuredClone(rec.reactions), { '👍': ['peer-0'] }, 'a new operation beyond the frontier can re-add an evicted peer');
});

test('N01 compacting 65 withdrawals preserves a long-lived reactor without reviving stale adds', () => {
  const tab = createTab(), rec = structuredClone(base);
  const emoji = tab.CHAT_REACTION_EMOJI[0];
  tab.applyChatReaction(rec, emoji, 'original', 'add');
  const stale = [];
  for (let i = 0; i < 65; i++) {
    const id = `visitor-${i}`;
    assert.equal(tab.applyChatReaction(rec, emoji, id, 'add'), true);
    if (i === 0 || i === 64) stale.push(structuredClone(rec));
    assert.equal(tab.applyChatReaction(rec, emoji, id, 'remove'), true);
    assert.deepEqual(structuredClone(rec.reactions), { [emoji]: ['original'] }, `withdrawal ${i + 1}`);
  }
  const restored = tab.sanitizeStoredChatRecord(tab.persistedChatRecord(rec), true);
  for (const snapshot of stale) {
    for (const [left, right] of [[restored, snapshot], [snapshot, restored]]) {
      const [joined] = merge([left], [right]);
      assert.deepEqual(joined.reactions, { [emoji]: ['original'] });
      assert.equal(tab.applyChatReaction(joined, emoji, 'original', 'remove'), true);
      assert.equal(merge([joined], [snapshot])[0].reactions, undefined);
    }
  }
});

test('concurrent reaction unions stay bounded and stable under stale snapshot flushes', () => {
  const tabA = createTab(), tabB = createTab();
  const a = structuredClone(base), b = structuredClone(base);
  for (let i = 0; i < 64; i++) {
    tabA.applyChatReaction(a, '👍', `a-${i}`, 'add');
    tabB.applyChatReaction(b, '👍', `b-${i}`, 'add');
  }
  assert.equal(tabA.applyChatReaction(a, '👍', 'over-cap', 'add'), false);
  const [joined] = merge([a], [b]);
  assert.equal(joined.reactions['👍'].length, 64);
  assert.ok(joined.enhancementState.reactions['👍'].floor);
  assert.deepEqual(merge([b], [a]), [joined]);
  assert.deepEqual(merge([joined], [a]), [joined]);
  assert.deepEqual(merge([joined], [b]), [joined]);
});

test('operation clocks and empty removals survive encrypted persistence, sanitization and reload', async () => {
  const tab = createTab(), rec = structuredClone(base);
  edit(tab, rec, 'encrypted edited text');
  tab.applyChatReaction(rec, '👍', 'alice', 'add');
  tab.applyChatReaction(rec, '👍', 'alice', 'remove');
  tab.applyChatReaction(rec, '❤️', 'bob', 'add');
  const material = { key: await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
  const stored = tab.persistedChatRecord(rec);
  const bytes = await tab.encryptChatRecords(material, { records: [stored], expiresAt: Date.now() + 1000 });
  const loaded = await tab.decryptChatRecords(material, bytes);
  const freshTab = createTab();
  const reloaded = freshTab.sanitizeStoredChatRecord(loaded.records[0], true);
  assert.deepEqual(structuredClone(reloaded.enhancementState), structuredClone(rec.enhancementState));
  assert.equal(reloaded.text, rec.text);
  assert.deepEqual(structuredClone(reloaded.reactions), { '❤️': ['bob'] });
  const [joined] = merge([reloaded], [{ ...base, reactions: { '👍': ['alice'] } }]);
  assert.deepEqual(joined.reactions, { '❤️': ['bob'] });
  assert.equal(joined.text, rec.text);
  freshTab.applyChatReaction(reloaded, '👍', 'alice', 'add');
  assert.deepEqual(merge([joined], [reloaded])[0].reactions, { '👍': ['alice'], '❤️': ['bob'] });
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
  const page = { ...record, text: 'newest edit', enhancementRev: 100, reactions: { '🎉': ['bob'] },
    read: true, delivery: 'delivered', readers: [{ id: 'alice', at: 20 }] };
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
  const result = structuredClone(context.mergeChatPersistRecords(latest,
    [{ ...latest[199], text: 'stale' }, added], new Map(), 'merge', 0, new Set([added.id])));
  assert.deepEqual(result, [...latest.slice(1), added]);
});

for (const staleCount of [1, 200]) {
  test(`R01 a stale m1..m${staleCount} window cannot displace the latest 200 records`, () => {
    const make = (n) => ({ id: `m${n}`, text: `message ${n}`, ts: n });
    const stale = Array.from({ length: staleCount }, (_, i) => make(i + 1));
    const latest = Array.from({ length: 200 }, (_, i) => make(staleCount + i + 1));
    const result = merge(latest, stale);
    assert.deepEqual(result, latest, 'leave refreshes expiry without re-inserting evicted loaded ids');
    assert.deepEqual(merge(result, stale), latest, 'repeated queued stale flushes preserve ids and order');
  });
}

test('R01 genuine unsaved old-timestamp inserts survive alongside same-id edits and receipts', () => {
  const latest = Array.from({ length: 200 }, (_, i) => ({ ...base, id: `m${i + 2}`, ts: i + 2 }));
  const unsaved = { ...base, id: 'local-unsaved', ts: 1, text: 'valid delayed local insert' };
  const stale = { ...base, id: 'm1', ts: 1 };
  const changed = { ...latest[199], read: true, delivery: 'delivered', readers: [{ id: 'reader', at: 300 }] };
  edit(context, changed, 'local edit');
  context.applyChatReaction(changed, '👍', 'reader', 'add');
  const result = structuredClone(context.mergeChatPersistRecords(latest, [stale, changed, unsaved],
    new Map(), 'merge', 0, new Set([unsaved.id])));
  assert.deepEqual(result.map((r) => r.id), [...latest.slice(1).map((r) => r.id), unsaved.id]);
  assert.equal(result.at(-2).text, 'local edit');
  assert.deepEqual(result.at(-2).reactions, { '👍': ['reader'] });
  assert.deepEqual(result.at(-2).readers, changed.readers);
  assert.equal(result.at(-1).text, unsaved.text, 'sender timestamp does not determine insertion intent');
});

test('R01 explicit clear ids preserve post-click cross-tab sends despite older or equal sender clocks', () => {
  const old = { ...base, id: 'old', ts: 100 };
  const postClick = [{ ...base, id: 'new-equal-clock', ts: 100 }, { ...base, id: 'new-old-clock', ts: 1 }];
  const result = structuredClone(context.mergeChatPersistRecords([old, ...postClick], [],
    new Map([[old.id, { ts: 100 }]]), 'clear', 100, new Set(), new Set([old.id])));
  assert.deepEqual(result, postClick);
  assert.deepEqual(merge(result, [old], new Map([[old.id, { ts: 100 }]])), postClick);
});
