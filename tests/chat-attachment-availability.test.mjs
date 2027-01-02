// R09: execute the production eviction, reload, cursor, offer/pull and card
// reuse functions with a small deterministic IDB replacement. No large blobs.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`^      (?:async )?function ${name}\\(`, 'm'));
  assert.notEqual(start, -1, name);
  const tail = source.slice(start), end = tail.indexOf('\n      }');
  assert.notEqual(end, -1, name);
  return tail.slice(0, end + '\n      }'.length);
}
const cap = Number(source.match(/const CHAT_RETENTION_MAX_FILE_BYTES = (\d+) \* 1024 \* 1024/)[1]) * 1024 * 1024;
const aid = 'attachment_old';
const original = { id: 'retained-card', from: 'alice', name: 'Alice', text: 'caption', ts: 1,
  kind: 'file', file: { aid, name: 'old.bin', size: 4, mime: 'application/octet-stream' } };
const stored = { records: [original], exclusions: [], expiresAt: Date.now() + 86400000 };
const files = new Map(), sent = [], replayed = [];
let serial = 0, encryptGate = null;
const no = () => {};
const state = { mode: 'file', roomId: 'room', roomEpoch: 1, peerId: 'bob', chatClearGenerations: new Map(),
  chatRoomCtx: null, chatRecords: [], chatExclusions: new Map(), transfers: new Map(),
  chatPendingInserts: new WeakSet(), chatClearBoundaries: new Map(),
  peers: new Map(), chatRestoreFailed: new Set(), chatSyncOut: new Map() };
const peer = { remotePeerId: 'donor', chatCapable: true,
  dcCtrl: { readyState: 'open', send: (frame) => sent.push(JSON.parse(frame)) } };
state.peers.set('donor', peer);
const db = { transaction(storeName) {
  let finish;
  const tx = { done: new Promise((resolve) => { finish = resolve; }), abort() { throw Error('unexpected abort'); } };
  const store = {
    get(key) { return storeName === 'msgs' ? 'sealed-records' : files.get(key); },
    getKey(key) { return files.has(key) ? key : undefined; },
    delete(key) { files.delete(key); }, put(value, key) { files.set(key, value); },
    index() { return { openKeyCursor() {
      const request = {}, rows = [...files].sort((a, b) => a[1].at - b[1].at);
      let i = 0;
      const next = () => queueMicrotask(() => {
        const row = rows[i++];
        request.result = row ? { key: [row[1].at, row[1].total], primaryKey: row[0], continue: next } : null;
        request.onsuccess();
        if (!row) finish();
      });
      next(); return request;
    } }; },
  };
  tx.objectStore = () => store; return tx;
} };
const material = { fp: 'room-fp', key: {}, attachmentKey: {}, clearGeneration: 0 };
const globals = { state, Map, Set, Blob, Uint8Array, Number, Array, Date, Promise, TextEncoder,
  console, performance, CHAT_RETENTION_MAX_FILE_BYTES: cap, CHAT_FILE_ENCRYPT_CHUNK: 1024 * 1024,
  CHAT_ATTACHMENT_ROW_VERSION: 4, CHAT_SYNC_ATTACHMENT_MAX: cap, CHAT_IDB_FILES: 'files', CHAT_IDB_MSGS: 'msgs',
  CHAT_EXCLUSIONS_MAX: 1000, CHAT_RETENTION_MAX_RECORDS: 200, CHAT_SYNC_MAX_RECORDS: 200,
  CHAT_SYNC_MAX_ATTEMPTS: 3, CHAT_SYNC_OFFER_WINDOW_MS: 3000, MAX_BASE_PCS: 8,
  CHAT_SYNC_BATCH_MAX_BYTES: 12288, CHAT_SYNC_BATCH_MAX_RECORDS: 50,
  crypto: { getRandomValues: (b) => b, subtle: { encrypt: async () => {
    if (encryptGate) await encryptGate;
    return new ArrayBuffer(16);
  } } },
  chatAttachmentAad: () => new Uint8Array(), withChatPersistLock: (fn) => fn(), openChatDb: async () => db,
  idbRequest: async (value) => value, idbTxComplete: (tx) => tx.done,
  deriveChatRoomFingerprint: async () => material.fp, deriveChatRoomMaterial: async () => ({ ...material }),
  decryptChatRecords: async () => structuredClone(stored),
  pruneChatRetention: async () => {}, beginChatLoadStatus: () => state.chatLoadStatusId = ++serial,
  finishChatLoadStatus: no, restoreChatPinForRoom: no, syncChatSelectionUI: no, syncChatExpirySidecar: no,
  renderChatMessages: no, renderTransfers: no, updateChatStatus: no, scheduleChatPersist: no,
  migrateLegacyCookieRoom: async () => {},
  randomString: (n) => 'x'.repeat(n - String(serial).length) + serial++,
  sanitizeIncomingFileName: (x) => x, sanitizeIncomingMime: (x) => x, sanitizeChatName: (x) => x || '',
  sanitizeChatText: (x) => x || '', sanitizeChatReplyTo: () => null, sanitizeChatReactions: () => null,
  chatPeerShort: (x) => x, validPeerId: () => true,
  openCtrlSessions: () => [peer], encodeCtrlFrame: JSON.stringify, setChatStatus: no,
  setTimeout: () => ({ fake: true }), clearTimeout: no, armChatSyncSilence: no,
  isCurrentPeerSession: () => true, t: (x) => x,
  sendChatHistoryAttachments: async (_session, _ctx, records) => { replayed.push(...records.map((rec) => rec.file.aid)); },
  bindChatRecordTransferId: (rec, tid) => { rec.file.transferId = tid; },
  cleanupReplacedHistoryTransfer: (item) => { state.transfers.delete(item.id); },
  appendChatRecord: (rec) => { state.chatRecords.push(rec); state.chatSeen.add(rec.id); return true; },
};
const f = vm.createContext(globals);
const names = ['persistChatAttachmentBytes', 'chatAttachmentByteAids', 'hasChatAttachmentBytes',
  'chatAttachmentTransferHasBytes', 'chatAttachmentLocallyOwned', 'loadChatForRoom',
  'sanitizeStoredChatRecord', 'chatEnhancementState', 'chatEnhancementRevision',
  'chatExclusionTimestamp', 'mergeChatExclusions', 'chatExclusionsFromRoom',
  'chatAidExcluded', 'chatRecordExcluded', 'maybeRequestChatHistory', 'requestChatHistoryFromPeers',
  'normalizeChatSyncAid', 'normalizeChatSyncCursor', 'chatSyncReplayPlan',
  'pickChatSyncDonor', 'handleChatSyncRequest', 'handleChatSyncPull', 'handleChatHistoryBatch',
  'ensureHistoryRetryPlaceholder', 'restoreChatRecordForLocal', 'historySyncBytesSettled', 'refreshChatFileCards'];
vm.runInContext(names.map(extract).join('\n'), f);
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function request(retry) {
  sent.length = 0;
  await f.requestChatHistoryFromPeers(retry);
  const frame = sent.find((x) => x.type === 'chat-sync-request');
  assert(frame, 'request sent after availability probe');
  return frame;
}
async function reload() {
  state.chatRecords = []; state.chatRoomCtx = null; state.chatSyncIn = null;
  state.transfers.clear(); state.chatExclusions.clear(); peer.chatSyncRequested = false; sent.length = 0;
  await f.loadChatForRoom(); await tick();
  assert.equal(state.chatRecords.length, 1);
  return sent.find((x) => x.type === 'chat-sync-request');
}
async function offer(frame) {
  sent.length = 0; f.handleChatSyncRequest(peer, frame); await tick();
  return sent.find((x) => x.type === 'chat-sync-offer')?.count;
}
async function card() {
  const tid = state.chatRecords[0].file.transferId;
  const button = { hidden: true, classList: { toggle: (_, on) => button.hidden = on, add: () => button.hidden = true } };
  const progress = { hidden: false }, row = { querySelector: (s) => s === '[data-chat-dl]' ? button : progress, removeAttribute: no };
  const el = { dataset: { chatFileStatus: tid }, parentElement: row, isConnected: true, getAttribute: () => tid };
  f.els = { chatList: { querySelectorAll: () => [el] } };
  f.refreshChatFileCards(); await tick();
  return { state: el.dataset.state, download: !button.hidden };
}
for (const writerRoom of ['room-fp', 'other-room']) {
  for (const donorId of ['retained-card', 'donor-local-id']) {
    files.clear(); stored.records = [structuredClone(original)]; stored.exclusions = [];
    files.set('room-fp|' + aid, { at: 1, total: cap - 2, packed: new Blob(['old']) });
    const held = await reload();
    assert.deepEqual(held.knownAids, [aid]); assert.equal(held.wantAids, undefined);
    assert.deepEqual(await card(), { state: 'done', download: true });
    assert.equal(await offer(held), 0);
    assert.equal(await f.persistChatAttachmentBytes({ ...material, fp: writerRoom }, 'attachment_new', new Blob(['1234']), true), true);
    assert.equal(files.has('room-fp|' + aid), false, 'actual quota path evicts old bytes');
    const missing = await reload();
    assert.equal(state.transfers.size, 0, 'reload has no transfer evidence');
    assert.deepEqual(await card(), { state: 'unavailable', download: false });
    assert.deepEqual(missing.knownAids, []); assert.deepEqual(missing.wantAids, [aid]);
    assert(missing.known.includes(original.id));
    stored.records[0].id = donorId;
    assert.equal(await offer(missing), 1, 'same or donor-local record id must offer missing bytes');
    const sync = state.chatSyncIn;
    sync.offers.set(peer.remotePeerId, 1); sent.length = 0;
    f.pickChatSyncDonor();
    const pull = sent.find((x) => x.type === 'chat-sync-pull');
    assert.deepEqual(pull.wantAids, [aid]);
    replayed.length = 0; sent.length = 0; f.handleChatSyncPull(peer, pull); await tick();
    assert.deepEqual(replayed, [aid], 'pull replays exactly one missing attachment');
    const history = sent.find((x) => x.type === 'chat-history' && x.batch.length);
    const cardId = state.chatRecords[0].id;
    f.handleChatHistoryBatch(peer, history);
    f.handleChatHistoryBatch(peer, history);
    assert.equal(state.chatRecords.length, 1, 'same aid reuses one original card');
    assert.equal(state.chatRecords[0].id, cardId);
    assert.equal(state.transfers.size, 1, 'one byte placeholder, no duplicate record/transfer');
  }
}
// Initial byte recovery is not a byte-only allowlist: unseen history from
// the same donor must still be ingested in the same round.
files.clear(); stored.records = [structuredClone(original)];
const mixed = await reload();
const unseen = { ...structuredClone(original), id: 'unseen-card', file: { ...original.file, aid: 'attachment_unseen' } };
stored.records.push(unseen);
assert.equal(await offer(mixed), 2);
state.chatSyncIn.donorPeerId = peer.remotePeerId;
sent.length = 0;
f.handleChatSyncPull(peer, { ...mixed, type: 'chat-sync-pull' }); await tick();
f.handleChatHistoryBatch(peer, sent.find((x) => x.type === 'chat-history' && x.batch.length));
assert.deepEqual(Array.from(state.chatRecords, (rec) => rec.id), [original.id, unseen.id]);

// Held durable bytes win even if an old transfer failed; missing transfers
// and metadata-only placeholders instead explicitly request bytes.
files.clear(); stored.records = [structuredClone(original)]; await reload();
const ctx = state.chatRoomCtx, rec = state.chatRecords[0], tid = rec.file.transferId;
state.transfers.set(tid, { id: tid, failed: true, histAid: aid });
files.set(ctx.fp + '|' + aid, { at: 1, total: 4 });
assert.equal((await request({ wantAids: new Set([aid]) })).wantAids, undefined);
files.clear();
assert.deepEqual((await request()).wantAids, [aid]);
state.transfers.set(tid, { id: tid, histAwait: true, histAid: aid });
assert.deepEqual((await request()).wantAids, [aid]);
state.transfers.set(tid, { id: tid, histAwait: false, histAid: aid });
assert.equal((await request()).wantAids, undefined, 'active receive owns aid');
state.transfers.clear();
// Actual persistence pauses before the durable tx: no transfer row is needed
// to prove that bytes are still being encrypted/written in this room.
let release;
encryptGate = new Promise((resolve) => { release = resolve; });
const writing = f.persistChatAttachmentBytes(ctx, aid, new Blob(['1234']), true);
assert.equal(ctx.pendingAttachmentWrites.has(aid), true);
const pending = await request({ wantAids: new Set([aid]) });
assert.deepEqual(pending.knownAids, [aid]); assert.equal(pending.wantAids, undefined);
assert.equal(await offer(pending), 0);
release(); await writing; encryptGate = null;
assert.equal(ctx.pendingAttachmentWrites.size, 0);
// Tombstones defeat both same-id and alternate-id donors and stale retry wants.
files.clear(); state.chatExclusions.set(original.id, { ts: Date.now(), aid });
const deleted = await request({ wantAids: new Set([aid]) });
assert.equal(deleted.wantAids, undefined); assert(deleted.knownAids.includes(aid));
assert.equal(await offer(deleted), 0);
stored.records[0].id = 'another-donor-id'; assert.equal(await offer(deleted), 0);
// A clear/leave while the IDB probe is pending cannot emit a stale request.
const open = f.openChatDb;
let resume;
f.openChatDb = () => new Promise((resolve) => { resume = () => resolve(db); });
state.chatExclusions.clear(); sent.length = 0;
const stale = f.requestChatHistoryFromPeers();
state.chatSyncIn = null; resume(); await stale; f.openChatDb = open;
assert.equal(sent.some((x) => x.type === 'chat-sync-request'), false);
console.log('PASS R09 functions: same/cross-room eviction × same/new record ID; one original card; retained, writing, receiving, failed, excluded and stale-probe controls.');
