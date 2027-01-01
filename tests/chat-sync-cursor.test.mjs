// D02: run the production cursor, offer and pull paths against one immutable
// snapshot per case; assert exact cards and attachment dispatch, not just counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { encodeCtrlFrame, decodeCtrlFrame, CHAT_SYNC_BATCH_MAX_RECORDS } from '../ctrl-protocol.js';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`^      (?:async )?function ${name}\\(`, 'm'));
  assert.notEqual(start, -1, name);
  const tail = source.slice(start), end = tail.indexOf('\n      }');
  assert.notEqual(end, -1, name);
  return tail.slice(0, end + '\n      }'.length);
}
function constant(name) {
  const value = source.match(new RegExp(`const ${name} = ([^;]+);`));
  assert(value, name);
  return vm.runInNewContext(value[1]);
}
const limits = { CHAT_SYNC_BATCH_MAX_RECORDS, ...Object.fromEntries(['CHAT_SYNC_MAX_RECORDS', 'CHAT_SYNC_BATCH_MAX_BYTES',
  'CHAT_SYNC_MAX_ATTEMPTS', 'CHAT_SYNC_OFFER_WINDOW_MS'].map((name) => [name, constant(name)])) };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const target = 'attachment_target';
const file = (id = 'target-card', aid = target, ts = 1) => ({ id, from: 'author', ts, kind: 'file', text: '',
  file: { aid, name: 'retained.bin', mime: 'application/octet-stream', size: 4 } });
const filler = (n) => Array.from({ length: n }, (_, i) => `attachment_${String(i).padStart(6, '0')}`);
const invalid = [null, 1, {}, '', 'short', 'bad-aid-with-hyphens', 'bad aid with spaces', 'a'.repeat(49), '附件名称无效无效'];

function harness(snapshot = { records: [file()], exclusions: [] }) {
  const sent = [], attachments = [], timers = new Map(), statuses = [], ended = [];
  let serial = 0;
  const ctx = { fp: 'room' };
  const state = { chatRoomCtx: ctx, chatSyncOut: new Map(), chatExclusions: new Map(),
    chatRecords: [], peers: new Map(), mode: 'file', roomId: 'room' };
  const db = { transaction: () => ({ objectStore: () => ({ get: () => snapshot }) }) };
  const f = vm.createContext({ ...limits, state, Map, Set, Array, Number, Date, Promise, TextEncoder,
    CHAT_IDB_MSGS: 'records', encodeCtrlFrame,
    chatExclusionsFromRoom: (entries) => new Map((entries || []).map((e) => [e.id, e])),
    withChatPersistLock: (fn) => Promise.resolve().then(fn), openChatDb: async () => db,
    idbRequest: async (x) => x, decryptChatRecords: async (_ctx, bytes) => structuredClone(bytes),
    isCurrentPeerSession: (se) => state.peers.get(se.remotePeerId) === se,
    sendChatHistoryAttachments: async (se, _ctx, records) => {
      attachments.push(...records.map((r) => ({ peer: se.remotePeerId, id: r.id, aid: r.file.aid })));
    },
    openCtrlSessions: () => [...state.peers.values()].filter((se) => se.dcCtrl.readyState === 'open'),
    chatAttachmentByteAids: async () => new Set(), chatRecordExcluded: () => false,
    chatAttachmentLocallyOwned: () => false,
    setTimeout: (fn, ms) => { const id = ++serial; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timers.delete(id), randomString: () => String(++serial).padStart(32, 'r'),
    setChatStatus: (value) => statuses.push(value), armChatSyncSilence: () => {},
    endChatSyncIn: (reason) => { ended.push(reason); state.chatSyncIn = null; },
  });
  vm.runInContext(['normalizeChatSyncAid', 'normalizeChatSyncCursor', 'chatSyncReplayPlan',
    'handleChatSyncRequest', 'handleChatSyncPull', 'handleChatSyncOffer',
    'requestChatHistoryFromPeers', 'pickChatSyncDonor'].map(extract).join('\n'), f);
  function peer(id) {
    const se = { remotePeerId: id, dcCtrl: { readyState: 'open', send(data) {
      const frame = decodeCtrlFrame(data);
      assert(frame, 'production frame must satisfy the unchanged protocol');
      sent.push({ peer: id, ...frame });
    } } };
    state.peers.set(id, se); return se;
  }
  return { f, state, ctx, peer, sent, attachments, timers, statuses, ended, snapshot };
}
async function assertReplay(h, cursor, ids) {
  const before = structuredClone(h.snapshot);
  const se = h.state.peers.get('requester') || h.peer('requester');
  const rid = 'r'.repeat(32);
  // Round-trip the same untrusted cursor through the real wire validator for
  // both phases, preserving legacy fields and the existing 256 KiB frame cap.
  const wire = (type) => decodeCtrlFrame(encodeCtrlFrame({ type, v: 1, rid, ...cursor }));
  h.sent.length = 0; h.attachments.length = 0;
  h.f.handleChatSyncRequest(se, wire('chat-sync-request')); await tick();
  const offer = h.sent.find((frame) => frame.type === 'chat-sync-offer');
  assert(offer, 'offer returned');
  assert.equal(offer.count, ids.length, 'quoted count');
  h.f.handleChatSyncPull(se, wire('chat-sync-pull')); await tick();
  const batches = h.sent.filter((frame) => frame.type === 'chat-history');
  assert(batches.length, 'even an empty pull returns completion');
  const cards = batches.flatMap((frame) => frame.batch);
  assert.equal(offer.count, cards.length, 'offer exactly matches delivered cards');
  assert.deepEqual(cards.map((r) => r.id), ids, 'exact card identities and chronological order');
  const wantedFiles = ids.map((id) => h.snapshot.records.find((r) => r.id === id)).filter((r) => r.kind === 'file');
  assert.deepEqual(h.attachments, wantedFiles.map((r) => ({ peer: 'requester', id: r.id, aid: r.file.aid })),
    'attachment dispatch exactly matches file cards in batches');
  assert.equal(batches.at(-1).done, true);
  assert.equal(batches.filter((frame) => frame.done).length, 1);
  for (const batch of batches) {
    assert(batch.batch.length <= limits.CHAT_SYNC_BATCH_MAX_RECORDS);
    const bytes = batch.batch.reduce((sum, r) => sum + new TextEncoder().encode(JSON.stringify(r)).length, 0);
    assert(bytes <= limits.CHAT_SYNC_BATCH_MAX_BYTES);
    for (const r of batch.batch) assert.equal(Object.hasOwn(r, 'readers'), false, 'private receipts never replay');
  }
  assert.deepEqual(h.snapshot, before, 'offer and pull never mutate their common storage snapshot');
  assert.equal(h.state.chatSyncOut.size, 0, 'requester replay released');
}

test('D02 canonical aid parsing, valid unique boundaries and wanted overrides agree in both phases', async () => {
  assert.equal(limits.CHAT_SYNC_MAX_RECORDS, 200);
  const cases = [
    ['no cursor', {}, true],
    ['lowercase wanted', { known: ['target-card'], knownAids: [target], wantAids: [target] }, true],
    ['uppercase wanted', { known: ['target-card'], knownAids: [target.toUpperCase()], wantAids: [target.toUpperCase()] }, true],
    ['uppercase known aid', { knownAids: [target.toUpperCase()] }, false],
    ['record ids retain case', { known: ['TARGET-CARD'] }, true],
    ['400th wanted', { known: ['target-card'], wantAids: [...filler(399), target] }, true],
    ['401st wanted', { known: ['target-card'], wantAids: [...filler(400), target] }, false],
    ['invalid raw prefix before 400 valid wants', { known: ['target-card'], wantAids: [...Array(801).fill(null), ...invalid, ...filler(399), target.toUpperCase()] }, true],
    ['duplicates do not consume wanted budget', { known: ['target-card'], wantAids: [...Array(801).fill('ATTACHMENT_DUPLICATE'), ...filler(398), target] }, true],
    ['800th known aid', { knownAids: [...filler(799), target.toUpperCase()] }, false],
    ['801st known aid', { knownAids: [...filler(800), target] }, true],
    ['invalid raw prefix before 800 valid known aids', { knownAids: [...Array(801).fill(null), ...invalid, ...filler(799), target] }, false],
    ['duplicates do not consume known aid budget', { knownAids: [...Array(801).fill('ATTACHMENT_DUPLICATE'), ...filler(798), target] }, false],
    ['800th known record', { known: [...filler(799), 'target-card'] }, false],
    ['801st known record', { known: [...filler(800), 'target-card'] }, true],
    ['invalid and duplicate known records do not consume budget', { known: [...Array(801).fill(''), ...Array(801).fill('duplicate'), ...filler(798), 'target-card'] }, false],
    ['invalid wants cannot request known content', { known: ['target-card'], wantAids: invalid }, false],
  ];
  const h = harness();
  for (const [label, cursor, expected] of cases) {
    try { await assertReplay(h, cursor, expected ? ['target-card'] : []); }
    catch (error) { error.message = `${label}: ${error.message}`; throw error; }
  }
});

test('D02 persistent, current and in-flight deletion wins over uppercase wanted bytes', async () => {
  for (const deletion of ['stored-rid', 'stored-aid', 'current-rid', 'current-aid', 'pending-aid']) {
    const h = harness();
    if (deletion === 'stored-rid') h.snapshot.exclusions = [{ id: 'target-card', ts: 1 }];
    if (deletion === 'stored-aid') h.snapshot.exclusions = [{ id: 'other-card', aid: target.toUpperCase(), ts: 1 }];
    if (deletion === 'current-rid') h.state.chatExclusions.set('target-card', { ts: 1 });
    if (deletion === 'current-aid') h.state.chatExclusions.set('other-card', { aid: target.toUpperCase(), ts: 1 });
    if (deletion === 'pending-aid') h.ctx.deletedAids = new Set([target.toUpperCase()]);
    await assertReplay(h, { wantAids: [target.toUpperCase()] }, []);
  }
});

test('D02 quotation shares the 200 record retention and 50 record / 12 KiB batch plan', async () => {
  const records = Array.from({ length: 205 }, (_, i) => i % 2 ?
    { id: `text-${i}`, kind: 'text', from: 'author', ts: i, text: '界'.repeat(300), readers: [{ id: 'private' }] } :
    { ...file(`file-${i}`, `attachment_${i}`, i), readers: [{ id: 'private' }] }).reverse();
  const h = harness({ records, exclusions: [] });
  await assertReplay(h, {}, [...records].reverse().slice(-200).map((r) => r.id));
  // A file card too large for ctrl cannot be quoted or dispatched for bytes.
  const oversized = { ...file('oversized'), text: 'x'.repeat(limits.CHAT_SYNC_BATCH_MAX_BYTES + 1) };
  const malformed = file('invalid-aid', 'invalid-aid');
  await assertReplay(harness({ records: [oversized, malformed, file()], exclusions: [] }), {}, ['target-card']);
});

test('D02 requester canonicalizes retry wants, removes deleted targets before the 400 limit and sends identical pull', async () => {
  const h = harness(), se = h.peer('donor');
  h.state.chatExclusions.set('removed-card', { aid: target.toUpperCase(), ts: 1 });
  await h.f.requestChatHistoryFromPeers({ wantAids: new Set([target.toUpperCase(), ...filler(400)]) });
  const request = h.sent.find((frame) => frame.type === 'chat-sync-request');
  assert.deepEqual(request.wantAids, filler(400));
  assert(request.knownAids.includes(target));
  h.f.handleChatSyncOffer(se, { rid: request.rid, count: 1 });
  h.f.pickChatSyncDonor();
  const pull = h.sent.find((frame) => frame.type === 'chat-sync-pull');
  assert.deepEqual(pull.wantAids, request.wantAids);
  assert.deepEqual(pull.knownAids, request.knownAids);
  assert.deepEqual(pull.known, request.known);
});

test('D02 explicit empty, unanswered and disconnected positive providers exhaust exactly three bounded rounds', async () => {
  for (const response of ['empty', 'silent', 'gone', 'closed']) {
    const h = harness({ records: [], exclusions: [] });
    let se = h.peer('donor');
    await h.f.requestChatHistoryFromPeers();
    for (let attempt = 0; attempt < 3; attempt++) {
      const sync = h.state.chatSyncIn;
      assert(sync, response); assert.equal(sync.attempt, attempt);
      if (response !== 'silent') h.f.handleChatSyncOffer(se, { rid: sync.rid, count: response === 'empty' ? 0 : 1 });
      if (response === 'empty') {
        assert(sync.offerZero.has('donor')); assert.equal(sync.offers.size, 0);
      } else if (response === 'silent') {
        assert.equal(sync.offerZero.size, 0); assert.equal(sync.offers.size, 0);
      } else if (response === 'gone') h.state.peers.delete('donor');
      else se.dcCtrl.readyState = 'closed';
      h.f.pickChatSyncDonor(); await tick();
      if (attempt < 2) { se = h.state.peers.get('donor') || h.peer('donor'); se.dcCtrl.readyState = 'open'; }
    }
    assert.equal(h.state.chatSyncIn, null, response);
    assert.equal(h.ended.length, 3, response);
    assert.equal(h.sent.some((frame) => frame.type === 'chat-sync-pull'), false, response);
    assert.equal(h.statuses.at(-1), 'chat.sync.none', response);
    assert.equal(h.timers.size, 0, response);
  }
});

test('D02 unanswered peers extend a positive pick once; explicit zero does not', async () => {
  for (const silent of [false, true]) {
    const h = harness(), first = h.peer('a'), donor = h.peer('b');
    await h.f.requestChatHistoryFromPeers();
    const sync = h.state.chatSyncIn;
    h.f.handleChatSyncOffer(donor, { rid: sync.rid, count: 1 });
    if (!silent) h.f.handleChatSyncOffer(first, { rid: sync.rid, count: 0 });
    h.f.pickChatSyncDonor();
    assert.equal(h.sent.some((frame) => frame.type === 'chat-sync-pull'), !silent);
    if (silent) {
      assert.equal(sync.pickExt, 1);
      h.f.pickChatSyncDonor();
    }
    assert.deepEqual(h.sent.filter((frame) => frame.type === 'chat-sync-pull').map((frame) => frame.peer), ['b']);
  }
});
