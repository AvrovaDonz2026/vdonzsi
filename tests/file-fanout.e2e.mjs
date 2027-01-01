// tests/file-fanout.e2e.mjs — one real P1 file fanned out to P2/P3/P4, plus
// isolated pressure / reject / lane-drop / same-session filePc-rebuild arms
// against P4. The rebuild arm runs after drop so it cannot disturb drop's old
// P1<->P4 filePc, and before the mixed-version leave arm.
// Harness contract: meeting.e2e.mjs owns browsers/relay/instrumentation
// (window.__vds pcs+traces, dataChannels, fileSend) and calls
// runFileFanout({ parts, baseUrl, relayUrl, scratchDir }) with four real
// { page, context, label } parts. Failure arms use the real transport:
// ctrl messages held/transformed at the RTCDataChannel.send seam,
// pressure via an explicitly simulated bufferedAmount getter, drop via
// one real receiver-lane close.
// App contract (fa1): per-recipient file-accept on ctrl gates payload,
// file-done-ack completes the sender, file-reject {seq,id} fails that
// recipient; a forced lane closure must fail sender + affected receiver.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  waitForBufferDrain, FILE_HIGH_WATERMARK, FILE_LOW_WATERMARK, FILE_CHUNK_SIZE,
  encodeFilePacket, readFileFrameHeader, readFileFramePayload, validFileGeometry,
  sanitizeIncomingFileName, sanitizeIncomingMime,
} from '../file-transfer.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const HIGH = 1024 * 1024; // app FILE_HIGH_WATERMARK
const FILE_RECEIVE_IDLE_MS = 30_000; // production checkReceiveIdle bound
const FAILED = /Failed|传输失败/;
const DONE = /完成|Done/;
const ok = (c, m) => { if (!c) throw new Error(m); };

// Finite, local contract check for the per-lane drain helper: a closed lane or
// a cancelled wait must never report success, a real close settles promptly,
// bufferedamountlow is honored only while the lane is open, and no listener is
// left behind. No browser, no network.
function drainLane({ state = 'open', buffered = 0 } = {}) {
  const listeners = new Map();
  return {
    readyState: state,
    bufferedAmount: buffered,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type) { for (const fn of Array.from(listeners.get(type) || [])) fn(); },
    get listenerCount() { let n = 0; for (const set of listeners.values()) n += set.size; return n; },
  };
}

async function assertDrainContract() {
  const closed = drainLane({ state: 'closed', buffered: FILE_HIGH_WATERMARK * 2 });
  ok((await waitForBufferDrain(closed, Date.now() + 1000)) === false,
    'drain: closed lane reported success');
  const canceled = drainLane({ state: 'open', buffered: 0 });
  ok((await waitForBufferDrain(canceled, Date.now() + 1000, () => true)) === false,
    'drain: canceled wait reported success');
  const low = drainLane({ state: 'open', buffered: 10 });
  ok((await waitForBufferDrain(low, Date.now() + 1000)) === true,
    'drain: already-low lane did not resolve true');

  const closing = drainLane({ state: 'open', buffered: FILE_HIGH_WATERMARK + 1 });
  const closeStart = Date.now();
  const closeWait = waitForBufferDrain(closing, closeStart + 5000);
  setTimeout(() => { closing.readyState = 'closed'; closing.emit('close'); }, 10);
  ok((await closeWait) === false, 'drain: close did not settle false');
  ok(Date.now() - closeStart < 1000, 'drain: close did not settle promptly');

  const lowEvent = drainLane({ state: 'open', buffered: FILE_HIGH_WATERMARK + 1 });
  const lowWait = waitForBufferDrain(lowEvent, Date.now() + 5000);
  setTimeout(() => {
    lowEvent.bufferedAmount = FILE_LOW_WATERMARK;
    lowEvent.emit('bufferedamountlow');
  }, 10);
  ok((await lowWait) === true, 'drain: bufferedamountlow did not succeed on an open lane');

  const lateClose = drainLane({ state: 'open', buffered: FILE_HIGH_WATERMARK + 1 });
  const lateWait = waitForBufferDrain(lateClose, Date.now() + 5000);
  setTimeout(() => {
    lateClose.readyState = 'closed';
    lateClose.emit('bufferedamountlow');
  }, 10);
  ok((await lateWait) === false, 'drain: closed lane succeeded via bufferedamountlow');
  ok(closing.listenerCount === 0 && lowEvent.listenerCount === 0 && lateClose.listenerCount === 0,
    'drain: event listeners leaked after settlement');
}

async function waitFor(probe, { timeout = 30000, interval = 400, label = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    try { const v = await probe(); if (v) return v; } catch {}
    if (Date.now() >= end) break;
    await sleep(interval);
  }
  throw new Error('timed out waiting for ' + label);
}

function makeBuf(size, seed) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed + ((i >> 12) & 31)) & 255;
  return b;
}

// Tag each channel with its owning PC index in window.__vds.pcs, so arms
// below can scope operations to the P1<->P4 file pair. Added per context
// before navigation; wraps the harness-instrumented constructor.
function tagInit() {
  const Orig = window.RTCPeerConnection;
  if (!Orig || Orig.__vdsFanoutTag) return;
  function Tagged(...args) {
    const pc = new Orig(...args);
    const idx = (window.__vds && window.__vds.pcs || []).indexOf(pc);
    const add = pc.addEventListener.bind(pc);
    pc.addEventListener = (type, fn, opt) => {
      if (type !== 'datachannel' || typeof fn !== 'function') return add(type, fn, opt);
      return add(type, (ev) => { try { ev.channel.__ffPc = idx; } catch {} fn(ev); }, opt);
    };
    const create = pc.createDataChannel.bind(pc);
    pc.createDataChannel = (...a) => { const dc = create(...a); dc.__ffPc = idx; return dc; };
    return pc;
  }
  Tagged.prototype = Orig.prototype;
  Tagged.__vdsFanoutTag = true;
  window.RTCPeerConnection = Tagged;
}

async function openRoomDetails(page) {
  const panel = page.locator('#roomDetailsPanel');
  if (await panel.isVisible().catch(() => false)) return;
  await page.click('#roomDetailsBtn');
  await panel.waitFor({ state: 'visible', timeout: 20000 });
}
async function showRoomMedia(page) {
  const panel = page.locator('#roomMediaPanel');
  // Media auto-opens for push/view at room entry (resetConversationUi) and
  // stays hidden for file mode; the header button toggles it. Wait for the
  // room to actually enter first: probing visibility during the async
  // entry (before enterMode runs) reads the pre-entry hidden panel and a
  // blind click then toggles the just-auto-opened panel back shut.
  await page.waitForSelector('#roomMediaBtn', { state: 'visible', timeout: 30000 });
  if (await panel.isVisible().catch(() => false)) return;
  await page.click('#roomMediaBtn');
  await panel.waitFor({ state: 'visible', timeout: 20000 });
}
async function laneCount(page) {
  try {
    return await page.evaluate(() => {
      const m = String(document.querySelector('#fileChannelStatus')?.textContent || '').match(/\d+/);
      return m ? Number.parseInt(m[0], 10) : -1;
    });
  } catch { return -1; }
}

async function row(page, name) {
  try {
    return await page.evaluate((fname) => {
      const el = Array.from(document.querySelectorAll('.transfer-item')).find((x) =>
        x.querySelector('.transfer-name')?.textContent.includes(fname));
      if (!el) return { found: false, bytes: 0, hasDl: false, speed: '' };
      const m = (el.querySelector('[data-bytes]')?.textContent || '').match(/^\s*([\d.]+)\s*(B|KB|MB|GB)/);
      const mult = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824 };
      return {
        found: true,
        bytes: m ? Math.round(parseFloat(m[1]) * mult[m[2]]) : 0,
        hasDl: !!el.querySelector('[data-dl]'),
        speed: el.querySelector('[data-speed]')?.textContent || '',
      };
    }, name);
  } catch { return { found: false, bytes: 0, hasDl: false, speed: '' }; }
}

const packets = (page) => page.evaluate(() => window.__vds?.fileSend?.packets || 0).catch(() => 0);
const traces = (page) => page.evaluate(() =>
  (window.__vds?.pcs || []).map((pc, idx) => ({
    idx,
    file: !!pc.__vdsTrace?.hasFileChannel,
    state: pc.connectionState,
    local: pc.__vdsTrace?.localUfragHash || null,
    remote: pc.__vdsTrace?.remoteUfragHash || null,
  })).filter((x) => x.file));
// All PCs (media and file), same idx numbering as __ffPc tagging.
const tracesAll = (page) => page.evaluate(() =>
  (window.__vds?.pcs || []).map((pc, idx) => ({
    idx,
    file: !!pc.__vdsTrace?.hasFileChannel,
    local: pc.__vdsTrace?.localUfragHash || null,
    remote: pc.__vdsTrace?.remoteUfragHash || null,
  })));

// The primary ctrl lives on each pair's non-file PC. Reciprocal native ICE
// ufrag hashes identify that exact pair; never pick the first ctrl seen in a
// four-peer mesh.
async function findMediaCtrlPair(aPage, bPage) {
  const [a, b] = await Promise.all([tracesAll(aPage), tracesAll(bPage)]);
  for (const x of a) for (const y of b) {
    if (!x.file && !y.file && x.remote && x.remote === y.local && y.remote === x.local) {
      return { a: x.idx, b: y.idx };
    }
  }
  return null;
}

async function filePcDescriptionType(page, idx) {
  return page.evaluate((i) => {
    const pc = (window.__vds?.pcs || [])[i];
    return pc && pc.__vdsTrace?.hasFileChannel ? (pc.localDescription?.type || null) : null;
  }, idx).catch(() => null);
}

const peerCount = (page) => page.evaluate(() => {
  const m = (document.getElementById('peerCountLabel')?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
}).catch(() => -1);

async function restoreRebuildCtrl(page) {
  await page.evaluate(() => {
    const st = window.__ffRebuildCtrl;
    if (!st) return;
    try { if (st.fpc) st.fpc.close(); } catch {}
    if (st.ctrl && st.ctrl.onmessage === st.wrapper) st.ctrl.onmessage = st.prev;
    delete window.__ffRebuildCtrl;
  }).catch(() => {});
}

async function downloadAndHashByName(page, card, name) {
  const pending = page.waitForEvent('download', { predicate: (dl) => dl.suggestedFilename() === name, timeout: 20000 });
  await card.locator('[data-chat-dl]').click();
  const dl = await pending;
  const stream = await dl.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function waitRowReady(part, name) {
  await part.page.locator('.transfer-item', { hasText: name })
    .locator('[data-dl]').first()
    .waitFor({ state: 'attached', timeout: 30000 });
}

async function downloadOk(part, fx, to, dir) {
  const page = part.page;
  // No forced automatic save: the row's own download button is the only
  // trigger. Count download events from before the row exists; previous
  // legitimate clicks in this part are the baseline, so only NEW events
  // between the baseline and this click would be automatic saves.
  if (!part.__dl) {
    part.__dl = { count: 0, base: 0 };
    page.on('download', () => { part.__dl.count++; });
  }
  if (part.__dl.count !== part.__dl.base) {
    throw new Error(`${to}: auto-saved ${part.__dl.count - part.__dl.base} ordinary file(s) before any click`);
  }
  const pending = page.waitForEvent('download', {
    predicate: (dl) => dl.suggestedFilename() === fx.name, timeout: 20000,
  });
  await openRoomDetails(page);
  await page.locator('.transfer-item', { hasText: fx.name }).locator('[data-dl]').first().click();
  const dl = await pending;
  part.__dl.base = part.__dl.count;
  const savePath = path.join(dir, `${to}-${fx.name}`);
  await dl.saveAs(savePath);
  const got = await fs.readFile(savePath);
  ok(got.length === fx.size && sha256(got) === fx.sha256, `${to}: download size/hash mismatch`);
  return { to, size: fx.size, hashMatch: true };
}

// One ctrl seam for both arms: held sends keep (channel, data) and are later
// re-sent through the real channel; reject mode rewrites the real accept
// payload's type before sending. restore() releases anything still held.
async function ctrlSeam(page, action) {
  return page.evaluate((act) => {
    if (act === 'install') {
      if (window.__ffCtrl) return true;
      const orig = RTCDataChannel.prototype.send;
      const st = { orig, holdAccept: true, holdAck: false, reject: false, heldAccept: null, heldAck: null, rejected: 0 };
      window.__ffCtrl = st;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const msg = JSON.parse(data);
            if (st.reject && msg?.type === 'file-accept') {
              msg.type = 'file-reject'; // seq/id preserved from the real accept
              st.rejected++;
              return orig.call(this, JSON.stringify(msg));
            }
            const holdType = st.holdAccept && msg?.type === 'file-accept' ? 'heldAccept'
              : st.holdAck && msg?.type === 'file-done-ack' ? 'heldAck' : null;
            if (holdType && !st[holdType]) {
              st[holdType] = { dc: this, data };
              return undefined;
            }
          }
        } catch {}
        return orig.call(this, data);
      };
      return true;
    }
    const st = window.__ffCtrl;
    if (!st) return null;
    if (act === 'releaseAccept') {
      st.holdAccept = false;
      st.holdAck = true; // arm the ack hold before payload can complete
      const h = st.heldAccept; st.heldAccept = null;
      if (h) st.orig.call(h.dc, h.data);
    } else if (act === 'releaseAck') {
      st.holdAck = false;
      const h = st.heldAck; st.heldAck = null;
      if (h) st.orig.call(h.dc, h.data);
    } else if (act === 'reject') {
      st.holdAccept = false;
      st.reject = true;
    } else if (act === 'restore') {
      for (const h of [st.heldAccept, st.heldAck]) if (h) { try { st.orig.call(h.dc, h.data); } catch {} }
      RTCDataChannel.prototype.send = st.orig;
      delete window.__ffCtrl;
    }
    return { acceptHeld: !!st.heldAccept, ackHeld: !!st.heldAck, rejected: st.rejected };
  }, action);
}

// Simulated pressure: instance getter on the sender lanes of one PC reports
// above the high watermark until released. Not natural congestion.
async function pressure(page, action, pcIdx) {
  return page.evaluate((arg) => {
    const chans = window.__vds?.dataChannels || [];
    if (arg.act === 'install') {
      const lanes = chans.filter((dc) => dc.__ffPc === arg.idx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open');
      window.__ffPress = { lanes, reads: 0, released: false };
      for (const dc of lanes) {
        Object.defineProperty(dc, 'bufferedAmount', {
          configurable: true,
          get() {
            const s = window.__ffPress;
            if (!s || s.released) return 0;
            s.reads++;
            return arg.high;
          },
        });
      }
      return lanes.length;
    }
    const s = window.__ffPress;
    if (!s) return 0;
    s.released = true;
    for (const dc of s.lanes) { try { delete dc.bufferedAmount; } catch {} }
    // Native queue sample after release (real getter again): max buffered.
    return Math.max(0, ...s.lanes.map((dc) => dc.bufferedAmount || 0));
  }, { act: action, idx: pcIdx, high: 2 * HIGH });
}

async function findPair(aPage, bPage) {
  const [a, b] = await Promise.all([traces(aPage), traces(bPage)]);
  for (const x of a) for (const y of b) {
    if (x.state === 'connected' && y.state === 'connected'
      && x.remote && x.remote === y.local && y.remote === x.local) return { a: x.idx, b: y.idx };
  }
  return null;
}

// The sender's ctrl channel (which carries the receiver's file-done-ack) lives
// on the MEDIA PC, not the dedicated file PC: attribute acks by that pair.
// Prefer the non-file pair; each PC has distinct ufrags so mutual match is unique.
async function findCtrlPair(aPage, bPage) {
  const [a, b] = await Promise.all([tracesAll(aPage), tracesAll(bPage)]);
  let fallback = null;
  for (const x of a) for (const y of b) {
    if (x.remote && x.remote === y.local && y.remote === x.local) {
      if (!x.file && !y.file) return { a: x.idx, b: y.idx };
      fallback = fallback || { a: x.idx, b: y.idx };
    }
  }
  return fallback;
}

// One real, complete inbound file from a remote peer's own file lanes: the
// shipped wire frames (file-meta, chunks via file-transfer's encoder,
// file-done) over the real ctrl/file DataChannels. Nothing in the app is
// stubbed; this stands in for a sender app instance when the shipped client
// has no way to re-send a retained file itself.
async function originateInboundFile(page, { pcIdx, seq, name, size, buf }) {
  return page.evaluate(async ({ idx, fseq, fname, fsize, bytes }) => {
    const { encodeFilePacket } = await import('/file-transfer.js');
    const chans = window.__vds?.dataChannels || [];
    const ctrl = chans.find((dc) => dc.__ffPc === idx && dc.label === 'ctrl' && dc.readyState === 'open');
    const lanes = chans.filter((dc) => dc.__ffPc === idx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open')
      .sort((a, b) => Number(a.label.split('-')[1]) - Number(b.label.split('-')[1]));
    if (!ctrl || !lanes.length) return { ok: false, ctrl: !!ctrl, lanes: lanes.length };
    const data = new Uint8Array(bytes);
    const chunk = 64 * 1024;
    const total = Math.ceil(data.length / chunk);
    ctrl.send(JSON.stringify({ type: 'file-meta', seq: fseq, id: 'in_' + fseq, name: fname, size: fsize, mime: 'application/octet-stream', totalChunks: total }));
    let idxChunk = 0;
    for (let off = 0; off < data.length; off += chunk) {
      const lane = lanes[idxChunk % lanes.length];
      lane.send(encodeFilePacket(fseq, idxChunk, data.subarray(off, Math.min(off + chunk, data.length))));
      idxChunk++;
      await new Promise((r) => setTimeout(r, 5));
    }
    ctrl.send(JSON.stringify({ type: 'file-done', seq: fseq, id: 'in_' + fseq }));
    return { ok: true, chunks: total, lanes: lanes.length };
  }, { idx: pcIdx, fseq: seq, fname: name, fsize: size, bytes: Array.from(buf) });
}

async function findP1P4(p1Page, p4Page) {
  const [a, b] = await Promise.all([traces(p1Page), traces(p4Page)]);
  for (const x of a) for (const y of b) {
    if (x.remote && x.remote === y.local && y.remote === x.local) return { p1: x.idx, p4: y.idx };
  }
  return null;
}

async function pressureDiag(page) {
  return page.evaluate(() => {
    const counts = {};
    for (const dc of window.__vds?.dataChannels || []) {
      if (!/^file-\d+$/.test(dc.label || '') || dc.readyState !== 'open') continue;
      const key = String(dc.__ffPc);
      counts[key] = (counts[key] || 0) + 1;
    }
    return Object.entries(counts)
      .map(([pcIdx, open]) => ({ pcIdx: Number(pcIdx), open }))
      .sort((x, y) => x.pcIdx - y.pcIdx)
      .slice(0, 16);
  }).catch(() => []);
}

// Gate sender slice reads above 256 KiB so a transfer pauses mid-flight.
async function sliceGate(page, action) {
  await page.evaluate((act) => {
    if (act === 'install') {
      if (window.__ffSlice) return;
      const orig = File.prototype.slice;
      const gate = Promise.withResolvers();
      window.__ffSlice = { orig, gate, released: false };
      File.prototype.slice = function (start, end, type) {
        const blob = orig.call(this, start, end, type);
        if (!window.__ffSlice.released && start >= 256 * 1024) {
          const read = blob.arrayBuffer.bind(blob);
          blob.arrayBuffer = () => gate.promise.then(read);
        }
        return blob;
      };
    } else {
      const s = window.__ffSlice;
      if (!s) return;
      s.released = true;
      s.gate.resolve();
      if (act === 'restore') { File.prototype.slice = s.orig; delete window.__ffSlice; }
    }
  }, action);
}

// Receiver-side timer seam for the production inactivity bound: park ONLY the
// named checkReceiveIdle timeout (heartbeat/ICE timers stay native), then fire
// that exact callback once with a test-local performance.now offset. No frame
// or app state is touched; the real callback performs the teardown.
async function armReceiveIdleSeam(page) {
  await page.evaluate(() => {
    if (window.__ffIdle) throw new Error('receive idle seam: stale seam still installed');
    const origSet = window.setTimeout;
    const origClear = window.clearTimeout;
    const st = window.__ffIdle = { origSet, origClear, parked: null, parkedCount: 0, nextId: 1000000000 };
    window.setTimeout = function (fn, delay, ...args) {
      try {
        const src = typeof fn === 'function' ? String(fn) : '';
        // Production arms the inactivity bound as an anonymous arrow
        // (armReceiveInactivity), so match by its unique 30s delay plus the
        // body that fails the receive; heartbeat/ICE timers stay native.
        if (typeof fn === 'function' && delay === 30000 && (src.includes('inactivityTimer') || src.includes('failIncomingFile'))) {
          const id = st.nextId++;
          st.parked = { fn, delay, args, id };
          st.parkedCount++;
          return id;
        }
      } catch {}
      return origSet.call(window, fn, delay, ...args);
    };
    window.clearTimeout = function (id) {
      if (st.parked && id === st.parked.id) { st.parked = null; return; }
      return origClear.call(window, id);
    };
    st.fire = (offsetMs) => {
      const p = st.parked;
      if (!p) return { fired: false, parkedCount: st.parkedCount };
      st.parked = null;
      const hadOwn = Object.prototype.hasOwnProperty.call(performance, 'now');
      const origNow = performance.now;
      const offset = Number.isFinite(offsetMs) ? offsetMs : 65000;
      performance.now = function () { return origNow.call(performance) + offset; };
      try { p.fn.call(window, ...(p.args || [])); }
      finally {
        if (hadOwn) performance.now = origNow;
        else delete performance.now;
      }
      return { fired: true, delay: p.delay, parkedCount: st.parkedCount };
    };
    st.restore = () => {
      window.setTimeout = origSet;
      window.clearTimeout = origClear;
      delete window.__ffIdle;
    };
  });
}
function receiveIdleSeamState(page) {
  return page.evaluate(() => {
    const st = window.__ffIdle;
    return st ? { parked: !!st.parked, parkedCount: st.parkedCount, delay: st.parked ? st.parked.delay : null } : null;
  }).catch(() => null);
}
async function restoreReceiveIdleSeam(page) {
  await page.evaluate(() => { if (window.__ffIdle && window.__ffIdle.restore) window.__ffIdle.restore(); }).catch(() => {});
}

// Observation-only counter for APP-originated filePc (re)negotiation frames
// (offer / reinit request). It never generates or blocks a frame; it exists to
// prove the post-restoration recovery is bounded (no retry storm).
async function installRecoveryCount(page) {
  await page.evaluate(() => {
    if (window.__ffRecoveryCount) return;
    const orig = RTCDataChannel.prototype.send;
    const st = window.__ffRecoveryCount = { offers: 0, requests: 0, offerUfrags: new Set(), invalidOfferUfrag: 0, orig, wrapper: null };
    st.wrapper = function (data) {
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          if (m && m.type === 'file-pc-offer') {
            st.offers++;
            // Negotiation scope: one replacement filePc = one ICE ufrag.
            const uf = /a=ice-ufrag:(\S+)/.exec(String(m.sdp || ''))?.[1] || '';
            if (uf) st.offerUfrags.add(uf);
            else st.invalidOfferUfrag++;
          }
          if (m && m.type === 'file-pc-reinit') st.requests++;
        }
      } catch {}
      return orig.call(this, data);
    };
    RTCDataChannel.prototype.send = st.wrapper;
  });
}
async function restoreRecoveryCount(page) {
  await page.evaluate(() => {
    const st = window.__ffRecoveryCount;
    if (!st) return;
    if (RTCDataChannel.prototype.send === st.wrapper) RTCDataChannel.prototype.send = st.orig;
    delete window.__ffRecoveryCount;
  }).catch(() => {});
}

// Synthetic-peer rebuild arm only: the shipped app now performs its own
// bounded same-session recovery. Suppress those app-originated recovery
// frames so the external protocol peer's genuine offer/answer is the one
// exercised; all non-recovery ctrl and file traffic is untouched.
async function suppressAppRecoveryFrames(page) {
  await page.evaluate(() => {
    if (window.__ffNoRecovery) return;
    const orig = RTCDataChannel.prototype.send;
    const st = { orig, wrapper: null };
    st.wrapper = function (data) {
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          if (m && (m.type === 'file-pc-reinit' || m.type === 'file-pc-offer')) return undefined;
        }
      } catch {}
      return orig.call(this, data);
    };
    RTCDataChannel.prototype.send = st.wrapper;
    window.__ffNoRecovery = st;
  });
}
async function restoreAppRecoveryFrames(page) {
  await page.evaluate(() => {
    const st = window.__ffNoRecovery;
    if (!st) return;
    if (RTCDataChannel.prototype.send === st.wrapper) RTCDataChannel.prototype.send = st.orig;
    delete window.__ffNoRecovery;
  }).catch(() => {});
}

// Sender-side observation: wrap the REAL ctrl handlers (app fn runs first),
// record done-acks and aborts for the fixture seq. Nothing is forwarded or
// withheld here.
async function armSenderAckProbe(page, { name, size }) {
  await page.evaluate(({ fname, fsize }) => {
    if (window.__ffAckProbe) throw new Error('ack probe: stale seam still installed');
    const origSend = RTCDataChannel.prototype.send;
    // One seq per recipient: the same fixture fans out to P2/P3/P4, so a
    // single last-writer metaSeq would attribute every ack to one recipient.
    const st = window.__ffAckProbe = { origSend, seqs: [], acks: [], aborts: 0, handlers: [] };
    RTCDataChannel.prototype.send = function (data) {
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          if (m && m.type === 'file-meta' && m.name === fname && m.size === fsize && m.hist !== true && !st.seqs.includes(m.seq)) st.seqs.push(m.seq);
          if (m && m.type === 'file-abort' && st.seqs.includes(m.seq)) st.aborts++;
        }
      } catch {}
      return origSend.call(this, data);
    };
    for (const dc of (window.__vds?.dataChannels || [])) {
      if (dc.label !== 'ctrl' || typeof dc.onmessage !== 'function') continue;
      const prev = dc.onmessage;
      const wrapped = function (ev) {
        const ret = prev.call(this, ev);
        try {
          const m = JSON.parse(ev.data);
          if (m && m.type === 'file-done-ack' && st.seqs.includes(m.seq)) {
            st.acks.push({ seq: m.seq, pc: this.__ffPc, at: performance.now() });
          }
        } catch {}
        return ret;
      };
      st.handlers.push({ dc, prev });
      dc.onmessage = wrapped;
    }
    st.restore = () => {
      RTCDataChannel.prototype.send = origSend;
      for (const h of st.handlers) { try { h.dc.onmessage = h.prev; } catch {} }
      delete window.__ffAckProbe;
    };
  }, { fname: name, fsize: size });
}
function senderAckProbeState(page) {
  return page.evaluate(() => {
    const st = window.__ffAckProbe;
    return st ? { seqs: st.seqs.slice(), acks: st.acks.slice(), aborts: st.aborts } : null;
  }).catch(() => null);
}
async function restoreSenderAckProbe(page) {
  await page.evaluate(() => { if (window.__ffAckProbe && window.__ffAckProbe.restore) window.__ffAckProbe.restore(); }).catch(() => {});
}

// Withhold only the genuine abort for this fixture seq (the receiver must
// self-settle). The held frame is never forwarded; restore drops it.
async function armDropAbortHold(page, { name, size }) {
  await page.evaluate(({ fname, fsize }) => {
    if (window.__ffDropAbort) throw new Error('drop abort hold: stale seam still installed');
    const origSend = RTCDataChannel.prototype.send;
    const st = window.__ffDropAbort = { origSend, metaSeq: null, abortAttempts: 0, held: null };
    RTCDataChannel.prototype.send = function (data) {
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          if (m && m.type === 'file-meta' && m.name === fname && m.size === fsize) st.metaSeq = m.seq;
          if (m && m.type === 'file-abort' && st.metaSeq !== null && m.seq === st.metaSeq) {
            st.abortAttempts++;
            if (!st.held) { st.held = { dc: this, data }; return undefined; }
          }
        }
      } catch {}
      return origSend.call(this, data);
    };
    st.restore = () => {
      RTCDataChannel.prototype.send = origSend;
      delete window.__ffDropAbort;
    };
  }, { fname: name, fsize: size });
}
function dropAbortHoldState(page) {
  return page.evaluate(() => {
    const st = window.__ffDropAbort;
    return st ? { metaSeq: st.metaSeq, abortAttempts: st.abortAttempts, held: !!st.held } : null;
  }).catch(() => null);
}
async function restoreDropAbortHold(page) {
  await page.evaluate(() => { if (window.__ffDropAbort && window.__ffDropAbort.restore) window.__ffDropAbort.restore(); }).catch(() => {});
}

export async function runFileFanout({ parts, baseUrl, relayUrl, scratchDir } = {}) {
  ok(Array.isArray(parts) && parts.length === 4, 'runFileFanout: need four parts');
  ok(baseUrl && scratchDir, 'runFileFanout: need baseUrl and scratchDir');
  ok(typeof relayUrl === 'string' || relayUrl == null, 'runFileFanout: relayUrl must be a string');
  for (let i = 0; i < 4; i++) ok(parts[i]?.page && parts[i]?.context, `runFileFanout: parts[${i}] needs page+context`);
  await fs.mkdir(scratchDir, { recursive: true });
  await assertDrainContract();

  const [p1, p2, p3, p4] = parts;
  const tok = randomBytes(3).toString('hex');
  const room = `fanout-${randomBytes(6).toString('hex')}`;
  const fx = {
    receipt: { name: `vdsFan-rec-${tok}.bin`, size: 384 * 1024 + 123, seed: 41 },
    pressure: { name: `vdsFan-press-${tok}.bin`, size: 768 * 1024 + 4567, seed: 53 },
    reject: { name: `vdsFan-rej-${tok}.bin`, size: 200 * 1024 + 777, seed: 67 },
    drop: { name: `vdsFan-drop-${tok}.bin`, size: 1536 * 1024 + 8901, seed: 79 },
    partial: { name: `vdsFan-part-${tok}.bin`, size: 256 * 1024 + 321, seed: 97 },
  };
  for (const f of Object.values(fx)) { f.buf = makeBuf(f.size, f.seed); f.sha256 = sha256(f.buf); }
  const cases = {};

  for (const p of parts) await p.context.addInitScript(tagInit);
  // P4 is modelled as an OLD non-chat client: its own outgoing `chat-*` ctrl
  // frames (chat-hello, chat-sync-request/pull, ...) are suppressed from init
  // before it joins, while ordinary file frames and peer-leave pass through.
  // Nothing is synthesized - only this page's own sends are filtered.
  await p4.context.addInitScript(() => {
    const orig = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          if (m && String(m.type || '').startsWith('chat-')) return;
        }
      } catch {}
      return orig.call(this, data);
    };
  });
  // tagInit must run on a fresh document: pages already sit in a room, and
  // the goto below only swaps the hash, which would leave lanes untagged.
  await Promise.all(parts.map((p) => p.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 })));
  const base = new URL(baseUrl);
  base.hash = '';
  base.search = '';
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const url = `${base}?embed=1#file=${encodeURIComponent(room)}&signal=nostr`;
  await Promise.all(parts.map((p) => p.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })));
  const lanes = await Promise.all(parts.map((p) => waitFor(
    async () => ((await laneCount(p.page)) === 12 ? 12 : null),
    { timeout: 60000, interval: 700, label: '12 file lanes' })));
  cases.lanesPerPeer = lanes;

  const p1p4 = await waitFor(async () => {
    const [a, b] = await Promise.all([traces(p1.page), traces(p4.page)]);
    for (const x of a) for (const y of b) {
      if (x.remote && x.remote === y.local && y.remote === x.local) return { p1: x.idx, p4: y.idx };
    }
    return null;
  }, { timeout: 20000, interval: 500, label: 'P1<->P4 file PC pair' });

  // Receipt: P4 accept held -> no payload moves; ack held -> sender pending.
  {
    const f = fx.receipt;
    const before = await packets(p1.page);
    await ctrlSeam(p4.page, 'install');
    try {
      await p1.page.setInputFiles('#fileInput', { name: f.name, mimeType: 'application/octet-stream', buffer: f.buf });
      await p4.page.waitForFunction(() => !!window.__ffCtrl?.heldAccept, null, { polling: 200, timeout: 20000 });
      await sleep(800);
      ok((await packets(p1.page)) === before, 'receipt: payload moved while accept held');
      await ctrlSeam(p4.page, 'releaseAccept');
      await p4.page.waitForFunction(() => !!window.__ffCtrl?.heldAck, null, { polling: 200, timeout: 30000 });
      await Promise.all([p2, p3, p4].map((p) => waitRowReady(p, f.name)));
      await sleep(600);
      const s = await row(p1.page, f.name);
      ok(s.found && !DONE.test(s.speed) && !FAILED.test(s.speed), 'receipt: sender finished while ack held');
      await ctrlSeam(p4.page, 'releaseAck');
      await waitFor(async () => { const r = await row(p1.page, f.name); return DONE.test(r.speed) ? r : null; },
        { timeout: 20000, interval: 500, label: 'sender done after ack release' });
    } finally {
      await ctrlSeam(p4.page, 'restore').catch(() => {});
    }
    cases.receipt = { downloads: [
      await downloadOk(p2, f, 'P2', scratchDir), await downloadOk(p3, f, 'P3', scratchDir), await downloadOk(p4, f, 'P4', scratchDir),
    ] };
  }

  // Pressure (simulated): the pressured recipient's lanes park at the fake
  // watermark, but per-recipient cursors keep the other recipients moving
  // (no cross-recipient head-of-line blocking). After release the native
  // sender queue is sampled (no WAN claim).
  {
    const f = fx.pressure;
    const freshP1P4 = await waitFor(() => findP1P4(p1.page, p4.page), { timeout: 20000, interval: 500, label: 'P1<->P4 file PC pair (pressure rediscovery)' });
    const freshP1P2 = await waitFor(() => findPair(p1.page, p2.page), { timeout: 20000, interval: 500, label: 'P1<->P2 file PC pair (confirmed-ack lane close)' });
    // The done-ack arrives on P1's ctrl channel, which belongs to the media PC.
    const ctrlPair = await waitFor(() => findCtrlPair(p1.page, p2.page), { timeout: 20000, interval: 500, label: 'P1<->P2 ctrl (media) PC pair' });
    const scoped = await pressure(p1.page, 'install', freshP1P4.p1);
    if (scoped !== 4) {
      const diag = await pressureDiag(p1.page);
      throw new Error(`pressure: expected 4 scoped lanes, got ${scoped} pcIdx=${freshP1P4.p1} openByPc=${JSON.stringify(diag)}`);
    }
    await armSenderAckProbe(p1.page, { name: f.name, size: f.size });
    const before = await packets(p1.page);
    cases.pressure = { simulated: true };
    try {
      await p1.page.setInputFiles('#fileInput', { name: f.name, mimeType: 'application/octet-stream', buffer: f.buf });
      await waitFor(async () => {
        const r = await p1.page.evaluate(() => window.__ffPress?.reads || 0).catch(() => 0);
        return r >= 4 ? r : null;
      }, { timeout: 20000, interval: 200, label: 'workers parked on simulated watermark' });
      const mid = await packets(p1.page);
      // Fast recipients (P2/P3) must finish while P4's lanes stay parked.
      await waitFor(async () => {
        const [r2, r3] = await Promise.all([row(p2.page, f.name), row(p3.page, f.name)]);
        return DONE.test(r2.speed) && DONE.test(r3.speed) ? { r2: r2.speed, r3: r3.speed } : null;
      }, { timeout: 30000, interval: 500, label: 'fast recipients finish while the pressured recipient is parked' });
      const afterFast = await packets(p1.page);
      // The fast recipients may already have completed before `mid` was
      // sampled; their DONE rows above are the progress evidence. Only a
      // regressed packet count would be wrong.
      ok(afterFast >= mid, 'pressure: packet count regressed while the pressured recipient was parked');
      const p4Parked = await row(p4.page, f.name);
      ok(p4Parked.found && !DONE.test(p4Parked.speed),
        `pressure: pressured recipient finished while its lanes were parked: ${JSON.stringify(p4Parked)}`);
      Object.assign(cases.pressure, { fastCompleted: true, parkedRecipientDone: false, heldPacketDelta: afterFast - before });

      // The sender must have PROCESSED P2's genuine done-ack (the probe calls
      // the real handler first) before the lane close. Close one used P2 lane
      // remotely and await the sender observing it, while P4 stays parked so
      // the used-lane sweep cannot run yet.
      const ack = await waitFor(async () => {
        const s = await senderAckProbeState(p1.page);
        if (!s || !s.seqs.length) return null;
        return s.acks.find((a) => a.pc === ctrlPair.a) || null;
      }, { timeout: 20000, interval: 200, label: 'sender processed P2 done-ack' });
      const closed = await p2.page.evaluate((pcIdx) => {
        const lane = (window.__vds?.dataChannels || [])
          .filter((dc) => dc.__ffPc === pcIdx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open')
          .sort((a, b) => Number(a.label.split('-')[1]) - Number(b.label.split('-')[1]))[0];
        if (!lane) return 0;
        lane.close();
        return 1;
      }, freshP1P2.b);
      ok(closed === 1, 'pressure: no open P2 lane to close');
      await p1.page.waitForFunction((idx) =>
        (window.__vds?.dataChannels || []).some((dc) =>
          dc.__ffPc === idx && /^file-\d+$/.test(dc.label || '') && dc.readyState !== 'open'),
      freshP1P2.a, { polling: 200, timeout: 15000 });
      const p4StillParked = await row(p4.page, f.name);
      ok(p4StillParked.found && !DONE.test(p4StillParked.speed),
        'pressure: P4 finished before the confirmed-ack lane close could reach the sweep');
      Object.assign(cases.pressure, {
        confirmedAck: { seq: ack.seq, pc: ack.pc, at: ack.at },
        confirmedRecipientLaneClosed: true,
      });
    } finally {
      cases.pressure.nativeMaxAfterRelease = await pressure(p1.page, 'release', freshP1P4.p1).catch(() => null);
    }
    await Promise.all([p2, p3, p4].map((p) => waitRowReady(p, f.name)));
    // Release settles P4 without disturbing the already-complete recipients.
    await waitFor(async () => {
      const r4 = await row(p4.page, f.name);
      return DONE.test(r4.speed) ? r4 : null;
    }, { timeout: 30000, interval: 500, label: 'pressured recipient completes after release' });
    // The closed used lane belongs to a recipient that already sent its
    // genuine done-ack: the sender's terminal result must stay Done and it
    // must not abort that recipient.
    await waitFor(async () => { const r = await row(p1.page, f.name); return DONE.test(r.speed) ? r : null; },
      { timeout: 30000, interval: 500, label: 'sender terminal Done after confirmed-recipient lane close' });
    const ackState = await senderAckProbeState(p1.page);
    ok(ackState && ackState.aborts === 0,
      `pressure: sender aborted a confirmed recipient's completed transfer: ${JSON.stringify(ackState)}`);
    cases.pressure.senderDone = true;
    cases.pressure.downloads = [
      await downloadOk(p2, f, 'P2', scratchDir), await downloadOk(p3, f, 'P3', scratchDir), await downloadOk(p4, f, 'P4', scratchDir),
    ];
    await restoreSenderAckProbe(p1.page).catch(() => {});
  }

  // Reject: P4's real accept becomes file-reject; sender fails, P2/P3 match.
  {
    const f = fx.reject;
    await ctrlSeam(p4.page, 'install');
    try {
      await ctrlSeam(p4.page, 'reject');
      await p1.page.setInputFiles('#fileInput', { name: f.name, mimeType: 'application/octet-stream', buffer: f.buf });
      await p4.page.waitForFunction(() => (window.__ffCtrl?.rejected || 0) >= 1, null, { polling: 200, timeout: 20000 });
      await Promise.all([p2, p3].map((p) => waitRowReady(p, f.name)));
      await waitFor(async () => { const r = await row(p1.page, f.name); return FAILED.test(r.speed) ? r : null; },
        { timeout: 20000, interval: 500, label: 'sender failed after reject' });
      const blocked = await row(p4.page, f.name);
      const rejectedCount = await p4.page.evaluate(() => window.__ffCtrl?.rejected || 0).catch(() => 0);
      cases.reject = { senderFailed: true, rejectTransformed: rejectedCount === 1, blockedHasDownload: blocked.hasDl, downloads: [
        await downloadOk(p2, f, 'P2', scratchDir), await downloadOk(p3, f, 'P3', scratchDir),
      ] };
      ok(!blocked.hasDl, 'reject: P4 has a download after rejecting');
    } finally {
      await ctrlSeam(p4.page, 'restore').catch(() => {});
    }
  }

  // Recovery (real UI lifecycle, SAME session/ctrl) on the P1<->P2 pair (both
  // chat-capable): the receiver app's filePc is closed for real (only that PC;
  // ctrl/session/voice stay alive) while a real partial receive is in flight.
  // The app's own bounded recovery must restore lanes with NO synthetic
  // protocol from this arm, the old row must stay an honest Failed (no
  // resend, no duplicate), and a subsequent real #fileInput send plus a real
  // chat attachment must complete hash-exact.
  // Both directions of the deterministic offerer rule are covered: once with
  // the receiver as the offerer, once as the answerer (which sends the
  // single file-pc-reinit request).
  {
    const recoveryCase = async (label, opts) => {
      const { f } = opts;
      const pair = await waitFor(() => findPair(p1.page, p2.page), {
        timeout: 20000, interval: 500, label: `recovery ${label}: P1<->P2 pair`,
      });
      const [descP1, descP2] = await Promise.all([
        filePcDescriptionType(p1.page, pair.a),
        filePcDescriptionType(p2.page, pair.b),
      ]);
      ok((descP1 === 'offer' && descP2 === 'answer') || (descP1 === 'answer' && descP2 === 'offer'),
        `recovery ${label}: unexpected filePc descriptions P1=${descP1} P2=${descP2}`);
      // The receiver is the side whose filePc we close; run once in each
      // direction so both the offerer and the answerer side are exercised.
      const receiver = opts.receiverIsOfferer ? (descP1 === 'offer' ? p1 : p2) : (descP1 === 'answer' ? p1 : p2);
      const receiverIsOfferer = receiver === (descP1 === 'offer' ? p1 : p2);
      const donor = receiver === p1 ? p2 : p1;
      const receiverFileIdx = receiver === p1 ? pair.a : pair.b;
      const donorFileIdx = donor === p1 ? pair.a : pair.b;
      const ctrlPair = await waitFor(() => findCtrlPair(donor.page, receiver.page), {
        timeout: 20000, interval: 500, label: `recovery ${label}: donor ctrl (media) pair`,
      });
      const peersBefore = await peerCount(receiver.page);
      ok(peersBefore > 0, `recovery ${label}: receiver has no established peer`);
      await installRecoveryCount(receiver.page);

      // Real partial receive first: real meta from the donor's old lanes, the
      // receiver's real accept, then one real chunk of a multi-chunk file so
      // the receive stays incomplete (no file-done).
      const oldSeq = opts.oldSeq;
      const oldName = `recovery-old-${label}-${f.name}`;
      const partialBuf = Buffer.from(f.buf.subarray(0, Math.floor(f.size / 2)));
      const partialMeta = await donor.page.evaluate(({ idx, seq, name, size }) => {
        const ctrl = (window.__vds?.dataChannels || []).find((dc) => dc.__ffPc === idx && dc.label === 'ctrl' && dc.readyState === 'open');
        if (!ctrl) return { ok: false };
        ctrl.send(JSON.stringify({ type: 'file-meta', seq, id: 'in_' + seq, name, size, mime: 'application/octet-stream', totalChunks: Math.ceil(size / 65536) }));
        return { ok: true };
      }, { idx: ctrlPair.a, seq: oldSeq, name: oldName, size: partialBuf.length });
      ok(partialMeta.ok, `recovery ${label}: could not send partial meta`);
      const partialChunk = await donor.page.evaluate(async ({ idx, seq, bytes }) => {
        const { encodeFilePacket } = await import('/file-transfer.js');
        const lanes = (window.__vds?.dataChannels || [])
          .filter((dc) => dc.__ffPc === idx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open')
          .sort((a, b) => Number(a.label.split('-')[1]) - Number(b.label.split('-')[1]));
        if (!lanes.length) return { ok: false };
        lanes[0].send(encodeFilePacket(seq, 0, new Uint8Array(bytes)));
        return { ok: true, lanes: lanes.length };
      }, { idx: donorFileIdx, seq: oldSeq, bytes: Array.from(partialBuf.subarray(0, 65536)) });
      ok(partialChunk.ok, `recovery ${label}: could not send partial chunk`);
      const partialRow = await waitFor(async () => {
        const r = await row(receiver.page, oldName);
        return r.found && r.bytes > 0 && !DONE.test(r.speed) && !FAILED.test(r.speed) ? r : null;
      }, { timeout: 30000, interval: 300, label: `recovery ${label}: real partial bytes observed` });
      ok(partialRow.bytes > 0 && partialRow.bytes < partialBuf.length,
        `recovery ${label}: partial row not partial: ${JSON.stringify(partialRow)}`);

      // Active ordinary send from the receiver app while the same filePc is
      // about to be lost. The slice gate holds it in flight across the close.
      const activeName = `recovery-sendold-${label}-${f.name}`;
      const activeBuf = makeBuf(384 * 1024 + 29, 173 + label.length);
      await sliceGate(receiver.page, 'install');
      await receiver.page.setInputFiles('#fileInput', { name: activeName, mimeType: 'application/octet-stream', buffer: activeBuf });
      const activeRow = await waitFor(async () => {
        const r = await row(receiver.page, activeName);
        return r.found && !DONE.test(r.speed) && !FAILED.test(r.speed) ? r : null;
      }, { timeout: 30000, interval: 300, label: `recovery ${label}: active send in flight before close` });
      ok(await receiver.page.evaluate(() => !!window.__ffSlice && !window.__ffSlice.released),
        `recovery ${label}: active send was not gated before close`);

      // Snapshot the old filePc's local ufrag, then close ONLY that PC.
      const oldUfrag = await receiver.page.evaluate((idx) => (window.__vds?.pcs || [])[idx]?.__vdsTrace?.localUfragHash || null, receiverFileIdx);
      const offerer = receiverIsOfferer ? receiver : donor;
      const answerer = receiverIsOfferer ? donor : receiver;
      const offererFileIdx = receiverIsOfferer ? receiverFileIdx : donorFileIdx;
      const answererFileIdx = receiverIsOfferer ? donorFileIdx : receiverFileIdx;
      const closeOldFilePc = async (part, idx) => {
        await part.page.evaluate((i) => {
          const pc = (window.__vds?.pcs || [])[i];
          if (pc) pc.close();
        }, idx);
        await part.page.waitForFunction((i) => {
          const pc = (window.__vds?.pcs || [])[i];
          return !!pc && pc.connectionState === 'closed';
        }, idx, { polling: 200, timeout: 15000 });
      };
      // Reproduce the harder ordering: the deterministic offerer detects the
      // loss first and replaces its PC while the answerer still looks
      // connected. The genuine replacement offer must be deferred, not
      // discarded; the later answerer close must adopt it or trigger exactly
      // one reinit/reoffer pair.
      await closeOldFilePc(offerer, offererFileIdx);
      await sleep(800);
      await closeOldFilePc(answerer, answererFileIdx);

      // Wait for the APP's own recovery (no synthetic offer here): 12 open
      // lanes on a NEW connected filePc (fresh local ufrag), same session.
      const restored = await waitFor(() => receiver.page.evaluate(({ idx, oldU }) => {
        const open = (window.__vds?.dataChannels || []).filter((dc) => /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open').length;
        const ctrlOpen = (window.__vds?.dataChannels || []).some((dc) => dc.label === 'ctrl' && dc.readyState === 'open');
        const pcs = (window.__vds?.pcs || []).filter((pc) => pc.__vdsTrace?.hasFileChannel);
        const connected = pcs.filter((pc) => pc.connectionState === 'connected').length;
        const fresh = pcs.find((pc) => pc.__vdsTrace?.localUfragHash && pc.__vdsTrace.localUfragHash !== oldU && pc.connectionState === 'connected');
        return open === 12 && ctrlOpen && connected >= 1 && !!fresh ? { open, connected } : null;
      }, { idx: receiverFileIdx, oldU: oldUfrag }), { timeout: 90000, interval: 500, label: `recovery ${label}: app restored 12 lanes on a fresh filePc without synthetic protocol` });
      const sameSession = await peerCount(receiver.page);
      ok(sameSession === peersBefore, `recovery ${label}: recovery changed the peer session (${peersBefore} -> ${sameSession})`);

      // Snapshot helper: counters plus the ufrag scope of every recovery offer.
      const recSnap = () => receiver.page.evaluate(() => {
        const s = window.__ffRecoveryCount;
        return s ? {
          offers: s.offers, requests: s.requests,
          ufrags: s.offerUfrags.size, invalidUfrag: s.invalidOfferUfrag,
        } : null;
      });
      const c1 = await recSnap();
      await sleep(3000);
      const c2 = await recSnap();
      ok(c2.offers === c1.offers && c2.requests === c1.requests,
        `recovery ${label}: recovery frames still arriving after restoration: ${JSON.stringify({ c1, c2 })}`);
      // Offerer-first ordering is bounded: one initial replacement offer,
      // plus at most one resend if the answerer only surfaced its failure
      // after the first offer. A deferred-offer adoption produces no reinit.
      if (receiverIsOfferer) {
        ok(c2.offers >= 1 && c2.offers <= 2 && c2.requests === 0,
          `recovery ${label}: offerer-side recovery frames wrong: ${JSON.stringify(c2)}`);
        ok(c2.ufrags === 1 && c2.invalidUfrag === 0,
          `recovery ${label}: offerer recovery offers not one valid ufrag: ${JSON.stringify(c2)}`);
      } else {
        ok(c2.offers === 0 && c2.requests <= 1,
          `recovery ${label}: answerer-side recovery frames wrong: ${JSON.stringify(c2)}`);
      }
      await restoreRecoveryCount(receiver.page).catch(() => {});

      // Release the parked slice only after recovery: the OLD active send must
      // fail on the old lanes, never resume on the replacement transport.
      await sliceGate(receiver.page, 'restore');
      const activeFailed = await waitFor(async () => {
        const r = await row(receiver.page, activeName);
        return r.found && FAILED.test(r.speed) ? r : null;
      }, { timeout: 30000, interval: 300, label: `recovery ${label}: old active send failed` });

      // Old file: honest Failed, single row, no download, never Done later.
      const oldFailed = await waitFor(async () => {
        const r = await row(receiver.page, oldName);
        return r.found && FAILED.test(r.speed) && !r.hasDl ? r : null;
      }, { timeout: 20000, interval: 300, label: `recovery ${label}: old receive Failed` });
      await sleep(1000);
      const oldAfter = await receiver.page.evaluate((name) => Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(name))
        .map((el) => ({ speed: el.querySelector('[data-speed]')?.textContent || '', hasDl: !!el.querySelector('[data-dl]') })), oldName);
      ok(oldAfter.length === 1 && FAILED.test(oldAfter[0].speed) && !oldAfter[0].hasDl,
        `recovery ${label}: old row duplicated/resumed/downloadable: ${JSON.stringify(oldAfter)}`);

      // Subsequent ordinary file via the real picker: completes on the
      // recovered lanes with exact bytes and exactly one row.
      const nextFx = opts.nextFx;
      const nextDownload = receiver.page.waitForEvent('download', { predicate: (dl) => dl.suggestedFilename() === nextFx.name, timeout: 30000 });
      await donor.page.setInputFiles('#fileInput', { name: nextFx.name, mimeType: 'application/octet-stream', buffer: nextFx.buf });
      await waitRowReady(receiver, nextFx.name);
      await openRoomDetails(receiver.page);
      await receiver.page.locator('.transfer-item', { hasText: nextFx.name }).locator('[data-dl]').first().click();
      const nextDl = await nextDownload;
      const nextChunks = [];
      for await (const chunk of await nextDl.createReadStream()) nextChunks.push(Buffer.from(chunk));
      const nextGot = Buffer.concat(nextChunks);
      if (receiver.__dl) receiver.__dl.base = receiver.__dl.count;
      ok(nextGot.length === nextFx.buf.length && sha256(nextGot) === nextFx.sha256,
        `recovery ${label}: subsequent file bytes/hash mismatch`);
      const nextRows = await receiver.page.evaluate((name) => Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(name)).length, nextFx.name);
      ok(nextRows === 1, `recovery ${label}: subsequent file has ${nextRows} transfer rows (duplicate/orphan)`);

      // Real chat attachment through the UI, downloaded from the card.
      const chatFx = opts.chatFx;
      await donor.page.fill('#chatInput', `recovery ${label}`);
      await donor.page.setInputFiles('#chatFileInput', { name: chatFx.name, mimeType: 'application/octet-stream', buffer: chatFx.buf });
      const chatCard = receiver.page.locator('#chatList .chat-msg').filter({ hasText: chatFx.name }).first();
      await chatCard.waitFor({ state: 'visible', timeout: 30000 });
      const chatGot = await downloadAndHashByName(receiver.page, chatCard, chatFx.name);
      if (receiver.__dl) receiver.__dl.base = receiver.__dl.count;
      ok(chatGot.length === chatFx.buf.length && sha256(chatGot) === chatFx.sha256,
        `recovery ${label}: chat attachment bytes/hash mismatch`);

      return {
        label, receiver: receiver.label, donor: donor.label,
        receiverWasOfferer: receiverIsOfferer,
        partialBytes: partialRow.bytes, activeSendFailed: activeFailed.speed,
        restored, oldFailed: oldFailed.speed,
        nextBytes: nextGot.length, nextHashMatch: true,
        chatBytes: chatGot.length, chatHashMatch: true,
      };
    };
    // Fixtures: the partial receive is multi-chunk; keeps two browser
    // lifecycles small.
    const recFx = { name: `vdsRec-${tok}.bin`, size: 160 * 1024 + 11, seed: 151 };
    recFx.buf = makeBuf(recFx.size, recFx.seed);
    const nextFx = { name: `vdsRecNext-${tok}.bin`, size: 80 * 1024 + 7, seed: 157 };
    nextFx.buf = makeBuf(nextFx.size, nextFx.seed);
    nextFx.sha256 = sha256(nextFx.buf);
    const chatFx = { name: `vdsRecChat-${tok}.bin`, size: 40 * 1024 + 3, seed: 163 };
    chatFx.buf = makeBuf(chatFx.size, chatFx.seed);
    chatFx.sha256 = sha256(chatFx.buf);
    const recoveryNext = (label) => ({ ...nextFx, name: `vdsRecNext-${label}-${tok}.bin` });
    const recoveryChat = (label) => ({ ...chatFx, name: `vdsRecChat-${label}-${tok}.bin` });
    cases.recovery = [];
    cases.recovery.push(await recoveryCase('offerer', {
      f: recFx, oldSeq: 92001,
      nextFx: recoveryNext('offerer'), chatFx: recoveryChat('offerer'),
      receiverIsOfferer: true,
    }));
    cases.recovery.push(await recoveryCase('answerer', {
      f: recFx, oldSeq: 92002,
      nextFx: recoveryNext('answerer'), chatFx: recoveryChat('answerer'),
      receiverIsOfferer: false,
    }));
  }

  // Drop: close ONE P4 receiver lane mid-flight; sender must observe the
  // close while still gated, then P4 fails terminally while P2/P3 match.
  {
    const f = fx.drop;
    await sliceGate(p1.page, 'install');
    await armDropAbortHold(p1.page, { name: f.name, size: f.size });
    await armReceiveIdleSeam(p4.page);
    try {
      await p1.page.setInputFiles('#fileInput', { name: f.name, mimeType: 'application/octet-stream', buffer: f.buf });
      const partial = await waitFor(async () => {
        const r = await row(p4.page, f.name);
        return r.found && r.bytes > 0 && r.bytes < f.size ? r : null;
      }, { timeout: 30000, interval: 400, label: 'P4 partial row' });
      cases.drop = { partialBytesBeforeClose: partial.bytes, size: f.size, lanesClosed: 0 };
      const closed = await p4.page.evaluate((idx) => {
        const lane = (window.__vds?.dataChannels || []).find((dc) =>
          dc.__ffPc === idx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open');
        if (!lane) return 0;
        lane.close();
        return 1;
      }, p1p4.p4);
      ok(closed === 1, 'drop: no open P4 lane to close');
      cases.drop.lanesClosed = closed;
      // Sender (still gated) observes its matched lane leaving open.
      await p1.page.waitForFunction((idx) =>
        (window.__vds?.dataChannels || []).some((dc) =>
          dc.__ffPc === idx && /^file-\d+$/.test(dc.label || '') && dc.readyState !== 'open'),
      p1p4.p1, { polling: 200, timeout: 15000 });
      cases.drop.senderObservedClose = true;

      // The close alone must not settle the receive: while the sender is
      // still gated no abort exists, and P4 stays pending with ctrl and
      // surviving lanes open. Delayed chunks on surviving lanes are allowed.
      const abortBefore = await dropAbortHoldState(p1.page);
      ok(abortBefore && abortBefore.abortAttempts === 0,
        `drop: sender aborted before the receiver idle check: ${JSON.stringify(abortBefore)}`);
      const idleArmed = await receiveIdleSeamState(p4.page);
      ok(idleArmed && idleArmed.parked && idleArmed.parkedCount > 0,
        `drop: receiver idle timer not armed: ${JSON.stringify(idleArmed)}`);
      await sleep(700);
      const pending = await row(p4.page, f.name);
      ok(pending.found && !FAILED.test(pending.speed) && !pending.hasDl,
        `drop: single lane close failed the receive before the idle bound: ${JSON.stringify(pending)}`);
      cases.drop.pendingAfterClose = { bytes: pending.bytes, speed: pending.speed, hasDl: pending.hasDl };

      // Fire ONLY the parked checkReceiveIdle callback, with a test-local
      // performance.now offset past the production 30s bound.
      const firedAt = Date.now();
      const fired = await p4.page.evaluate((offset) => window.__ffIdle.fire(offset), FILE_RECEIVE_IDLE_MS + 5000);
      ok(fired && fired.fired, `drop: receiver idle timer did not fire: ${JSON.stringify(fired)}`);
      const p4Failed = await waitFor(async () => {
        const r = await row(p4.page, f.name);
        return r.found && FAILED.test(r.speed) && !r.hasDl ? r : null;
      }, { timeout: 10000, interval: 200, label: 'P4 self-settled failed on the idle bound' });
      const p4Health = await p4.page.evaluate((pcIdx) => {
        const channels = window.__vds?.dataChannels || [];
        return {
          ctrlOpen: channels.some((dc) => dc.label === 'ctrl' && dc.readyState === 'open'),
          openLanes: channels.filter((dc) => dc.__ffPc === pcIdx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open').length,
        };
      }, p1p4.p4);
      ok(p4Health.ctrlOpen && p4Health.openLanes > 0,
        `drop: P4 idle failure is indistinguishable from a disconnect: ${JSON.stringify(p4Health)}`);
      const abortAtFailure = await dropAbortHoldState(p1.page);
      ok(abortAtFailure && abortAtFailure.abortAttempts === 0,
        `drop: P4 failure coincided with a sender abort: ${JSON.stringify(abortAtFailure)}`);
      cases.drop.idle = {
        fired, parkedCount: idleArmed.parkedCount, text: p4Failed.speed,
        failedAfterMs: Date.now() - firedAt,
        ctrlOpen: p4Health.ctrlOpen, openLanes: p4Health.openLanes,
      };
    } finally {
      await restoreReceiveIdleSeam(p4.page).catch(() => {});
      await sliceGate(p1.page, 'restore').catch(() => {});
    }
    await Promise.all([p2, p3].map((p) => waitRowReady(p, f.name)));
    await waitFor(async () => {
      const r = await row(p4.page, f.name);
      return r.found && FAILED.test(r.speed) && !r.hasDl ? r : null;
    }, { timeout: 25000, interval: 500, label: 'P4 failed terminal row' });
    await waitFor(async () => { const r = await row(p1.page, f.name); return FAILED.test(r.speed) ? r : null; },
      { timeout: 25000, interval: 500, label: 'sender failed after lane drop' });
    cases.drop.senderFailed = true;
    cases.drop.senderAbort = await dropAbortHoldState(p1.page);
    ok(cases.drop.senderAbort && cases.drop.senderAbort.abortAttempts >= 1 && cases.drop.senderAbort.held,
      `drop: matching abort was not withheld: ${JSON.stringify(cases.drop.senderAbort)}`);
    const p4After = await row(p4.page, f.name);
    ok(p4After.found && FAILED.test(p4After.speed) && !p4After.hasDl,
      `drop: gate release / withheld abort changed P4's terminal state: ${JSON.stringify(p4After)}`);
    await restoreDropAbortHold(p1.page).catch(() => {});
    cases.drop.downloads = [await downloadOk(p2, f, 'P2', scratchDir), await downloadOk(p3, f, 'P3', scratchDir)];
  }

  // FilePc rebuild (SAME peer session/ctrl, real native transport): the
  // receiver app's old filePc dies while its primary ctrl stays open. A new
  // native filePc owned by the test-side donor sends a real file-pc-offer over
  // the genuine donor->receiver ctrl; the receiver app accepts it through
  // handleFilePcOffer and answers on that same ctrl. The test-side donor hooks
  // that answer + ICE into its new PC. The shipped client has no automatic
  // same-session re-offer, so the donor acts as a real protocol peer using
  // native SDP/ICE, shipped encodeFilePacket and genuine ctrl frames; no app
  // state is mocked.
  {
    const pair = await waitFor(() => findP1P4(p1.page, p4.page), {
      timeout: 20000, interval: 500, label: 'P1<->P4 old filePc pair (rebuild)',
    });
    const [descP1, descP4] = await Promise.all([
      filePcDescriptionType(p1.page, pair.p1),
      filePcDescriptionType(p4.page, pair.p4),
    ]);
    ok((descP1 === 'offer' && descP4 === 'answer') || (descP1 === 'answer' && descP4 === 'offer'),
      `rebuild: old filePc descriptions are not offer/answer: P1=${descP1} P4=${descP4}`);
    // handleFilePcOffer accepts only when the receiving peer's local peerId is
    // SMALLER than the remote's; the shipped initiator is the larger peerId.
    // The old filePc localDescription therefore identifies the donor (offerer)
    // and the receiver app (answerer) without assuming P1/P4 roles.
    const donor = descP1 === 'offer' ? p1 : p4;
    const receiver = donor === p1 ? p4 : p1;
    const donorOldFileIdx = donor === p1 ? pair.p1 : pair.p4;
    const receiverOldFileIdx = receiver === p1 ? pair.p1 : pair.p4;
    const ctrlPair = await waitFor(() => findMediaCtrlPair(donor.page, receiver.page), {
      timeout: 20000, interval: 500, label: `${donor.label}<->${receiver.label} primary ctrl pair`,
    });
    const donorCtrlIdx = ctrlPair.a;
    const receiverCtrlIdx = ctrlPair.b;
    const peersBefore = await peerCount(receiver.page);
    ok(peersBefore > 0, `rebuild: receiver had no established peer: ${peersBefore}`);
    const ctrlMarked = await receiver.page.evaluate((idx) => {
      const ctrl = (window.__vds?.dataChannels || []).find((dc) =>
        dc.__ffPc === idx && dc.label === 'ctrl' && dc.readyState === 'open');
      if (!ctrl) return false;
      ctrl.__ffRebuildSessionCtrl = true;
      return true;
    }, receiverCtrlIdx);
    ok(ctrlMarked, 'rebuild: receiver primary ctrl not found');

    const f = fx.partial;
    const sendName = `rebuild-sendold-${f.name}`;
    const sendFx = { name: sendName, size: f.size, sha256: f.sha256, buf: f.buf };
    const staleName = `rebuild-old-${f.name}`;
    const freshBuf = makeBuf(160 * 1024 + 17, 131);
    const freshName = `rebuild-fresh-${tok}.bin`;
    const freshFx = { name: freshName, size: freshBuf.length, sha256: sha256(freshBuf), buf: freshBuf };
    const oldSeq = 91001;
    const freshSeq = 91002;

    // Genuine-ctrl seam: observe real accepts/acks and route file-pc-answer /
    // file-pc-ice from THIS pair's ctrl into the test-side replacement PC.
    // Every other frame still runs the app's own ctrl handler unchanged.
    const ctrlReady = await donor.page.evaluate((idx) => {
      if (window.__ffRebuildCtrl) throw new Error('rebuild ctrl seam already installed');
      const ctrl = (window.__vds?.dataChannels || []).find((dc) =>
        dc.__ffPc === idx && dc.label === 'ctrl' && dc.readyState === 'open');
      if (!ctrl) return { ok: false, why: 'no genuine ctrl' };
      const st = {
        ctrl, prev: ctrl.onmessage, wrapper: null, fpc: null, lanes: [],
        pendingIce: [], answerApplied: false, answerError: null,
        accepts: [], rejects: [], acks: [], errors: [],
      };
      st.wrapper = function (ev) {
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch {}
        try {
          if (msg && msg.type === 'file-accept') st.accepts.push(msg.seq);
          else if (msg && msg.type === 'file-reject') st.rejects.push(msg.seq);
          else if (msg && msg.type === 'file-done-ack') st.acks.push(msg.seq);
          else if (msg && msg.type === 'file-pc-answer' && st.fpc) {
            st.answerApplied = false;
            (async () => {
              try {
                await st.fpc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
                st.answerApplied = true;
                for (const candidate of st.pendingIce.splice(0)) {
                  try { await st.fpc.addIceCandidate(candidate); } catch (err) { st.errors.push(String(err)); }
                }
              } catch (err) { st.answerError = String(err); }
            })();
            return undefined; // this answer belongs to the replacement PC
          } else if (msg && msg.type === 'file-pc-ice' && st.fpc) {
            if (st.answerApplied) st.fpc.addIceCandidate(msg.candidate).catch((err) => st.errors.push(String(err)));
            else st.pendingIce.push(msg.candidate);
            return undefined;
          }
        } catch (err) { st.errors.push(String(err)); }
        return st.prev ? st.prev.call(this, ev) : undefined;
      };
      ctrl.onmessage = st.wrapper;
      window.__ffRebuildCtrl = st;
      return { ok: true };
    }, donorCtrlIdx);
    ok(ctrlReady.ok, `rebuild: genuine-ctrl seam not installed: ${JSON.stringify(ctrlReady)}`);

    try {
      // 1. Active sender: the RECEIVER app sends a real UI file to every ready
      // recipient and parks on the gated slice read before the replacement.
      await sliceGate(receiver.page, 'install');
      await receiver.page.setInputFiles('#fileInput', { name: sendName, mimeType: 'application/octet-stream', buffer: sendFx.buf });
      await waitFor(async () => {
        const r = await row(receiver.page, sendName);
        return r.found && !DONE.test(r.speed) && !FAILED.test(r.speed) ? r : null;
      }, { timeout: 30000, interval: 300, label: 'receiver active UI send in flight before rebuild' });
      ok(await receiver.page.evaluate(() => !!window.__ffSlice && !window.__ffSlice.released),
        'rebuild: gated slice read was not installed before replacement');

      // 2. Partial receive on the receiver app from the donor's OLD file
      // lanes: real meta, wait for the receiver's real accept, then one chunk
      // only. No file-done.
      const partialBuf = Buffer.from(f.buf.subarray(0, Math.floor(f.size / 2)));
      const partialMeta = await donor.page.evaluate(({ seq, name, bytes }) => {
        const st = window.__ffRebuildCtrl;
        if (!st || !st.ctrl || st.ctrl.readyState !== 'open') return { ok: false, why: 'ctrl closed' };
        const data = new Uint8Array(bytes);
        st.ctrl.send(JSON.stringify({
          type: 'file-meta', seq, id: 'in_' + seq, name, size: data.length,
          mime: 'application/octet-stream', totalChunks: Math.ceil(data.length / 65536),
        }));
        return { ok: true };
      }, { seq: oldSeq, name: staleName, bytes: Array.from(partialBuf) });
      ok(partialMeta.ok, `rebuild: old partial meta not sent: ${JSON.stringify(partialMeta)}`);
      const oldAccepted = await waitFor(() => donor.page.evaluate((seq) =>
        (window.__ffRebuildCtrl?.accepts || []).includes(seq), oldSeq),
      { timeout: 15000, interval: 100, label: 'receiver accepted old partial meta' });
      ok(oldAccepted === true, 'rebuild: receiver never accepted the old partial meta');
      const partialChunk = await donor.page.evaluate(async ({ idx, seq, bytes }) => {
        const { encodeFilePacket } = await import('/file-transfer.js');
        const lanes = (window.__vds?.dataChannels || [])
          .filter((dc) => dc.__ffPc === idx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open')
          .sort((a, b) => Number(a.label.split('-')[1]) - Number(b.label.split('-')[1]));
        if (!lanes.length) return { ok: false, lanes: 0 };
        const data = new Uint8Array(bytes);
        lanes[0].send(encodeFilePacket(seq, 0, data.subarray(0, Math.min(65536, data.length))));
        return { ok: true, lane: lanes[0].label, lanes: lanes.length };
      }, { idx: donorOldFileIdx, seq: oldSeq, bytes: Array.from(partialBuf.subarray(0, 65536)) });
      ok(partialChunk.ok, `rebuild: old partial chunk not sent: ${JSON.stringify(partialChunk)}`);
      const oldPartialLive = await waitFor(async () => {
        const r = await row(receiver.page, staleName);
        return r.found && r.bytes > 0 && !DONE.test(r.speed) && !FAILED.test(r.speed) ? r : null;
      }, { timeout: 30000, interval: 300, label: 'receiver old partial receive row' });
      ok(oldPartialLive.bytes > 0 && oldPartialLive.bytes < f.size,
        `rebuild: real partial bytes were not observed before transport loss: ${JSON.stringify(oldPartialLive)}`);

      // 3. Kill only the receiver app's old filePc; the primary ctrl stays up.
      await suppressAppRecoveryFrames(donor.page);
      await suppressAppRecoveryFrames(receiver.page);
      await receiver.page.evaluate((idx) => {
        const pc = (window.__vds?.pcs || [])[idx];
        if (pc) pc.close();
      }, receiverOldFileIdx);
      await receiver.page.waitForFunction((idx) => {
        const pc = (window.__vds?.pcs || [])[idx];
        return !!pc && pc.connectionState === 'closed';
      }, receiverOldFileIdx, { polling: 200, timeout: 15000 });

      // 4. NEW native filePc on the donor; real offer over the genuine ctrl.
      // The test-side PC's ICE goes over that same ctrl; the answer/ICE coming
      // back is routed by the seam above into this PC.
      const replacement = await donor.page.evaluate(async () => {
        const st = window.__ffRebuildCtrl;
        if (!st || !st.ctrl || st.ctrl.readyState !== 'open') return { ok: false, why: 'ctrl closed' };
        const fpc = new RTCPeerConnection({ iceServers: [] });
        const lanes = [];
        for (let i = 0; i < 4; i++) lanes.push(fpc.createDataChannel('file-' + i, { ordered: true }));
        fpc.addEventListener('icecandidate', (ev) => {
          if (!ev.candidate || st.ctrl.readyState !== 'open') return;
          try { st.ctrl.send(JSON.stringify({ type: 'file-pc-ice', candidate: ev.candidate })); } catch {}
        });
        st.fpc = fpc;
        st.lanes = lanes;
        const offer = await fpc.createOffer();
        await fpc.setLocalDescription(offer);
        const sendOffer = (window.__ffNoRecovery && window.__ffNoRecovery.orig) || st.ctrl.send;
        sendOffer.call(st.ctrl, JSON.stringify({ type: 'file-pc-offer', sdp: fpc.localDescription.sdp, sup: 'fa1' }));
        return { ok: true, idx: (window.__vds?.pcs || []).indexOf(fpc), lanes: lanes.length };
      });
      ok(replacement.ok && Number.isInteger(replacement.idx) && replacement.idx >= 0,
        `rebuild: donor replacement filePc not created: ${JSON.stringify(replacement)}`);
      const donorConnected = await waitFor(() => donor.page.evaluate(() => {
        const st = window.__ffRebuildCtrl;
        if (!st || !st.fpc) return null;
        if (st.answerError) return { error: st.answerError };
        if (!st.answerApplied || st.lanes.some((dc) => dc.readyState !== 'open')) return null;
        if (st.fpc.connectionState !== 'connected') return null;
        return { connected: true, ice: st.fpc.iceConnectionState, errors: st.errors.slice() };
      }), { timeout: 30000, interval: 200, label: 'donor replacement PC connected to receiver app' });
      ok(!donorConnected.error, `rebuild: receiver answer failed: ${donorConnected.error}`);

      // The receiver app's new filePc is the reciprocal peer of the new donor
      // PC (reciprocal native ICE hashes), never an arbitrary PC in the mesh.
      const newPair = await waitFor(async () => {
        const [donorPcs, receiverPcs] = await Promise.all([tracesAll(donor.page), tracesAll(receiver.page)]);
        const dx = donorPcs.find((x) => x.idx === replacement.idx);
        if (!dx || !dx.local) return null;
        const ry = receiverPcs.find((y) =>
          y.file && y.idx !== receiverOldFileIdx && y.remote === dx.local && dx.remote === y.local);
        return ry ? { donor: dx.idx, receiver: ry.idx } : null;
      }, { timeout: 30000, interval: 300, label: 'receiver app new filePc reciprocal pair' });
      const rebuiltReceiver = await waitFor(() => receiver.page.evaluate((idx) => {
        const pc = (window.__vds?.pcs || [])[idx];
        const lanes = (window.__vds?.dataChannels || [])
          .filter((dc) => dc.__ffPc === idx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open');
        if (!pc || !pc.__vdsTrace?.hasFileChannel || pc.connectionState !== 'connected' || lanes.length < 4) return null;
        return { idx, lanes: lanes.length, ice: pc.iceConnectionState };
      }, newPair.receiver), { timeout: 30000, interval: 200, label: 'receiver app accepted native file-pc-offer' });
      await waitFor(() => laneCount(receiver.page).then((n) => n === 12 ? n : null),
        { timeout: 20000, interval: 300, label: 'receiver app lane count restored to 12' });
      const sameSession = await receiver.page.evaluate((idx) => {
        const ctrls = (window.__vds?.dataChannels || [])
          .filter((dc) => dc.label === 'ctrl' && dc.__ffPc === idx && dc.__ffRebuildSessionCtrl && dc.readyState === 'open');
        const peers = Number((document.getElementById('peerCountLabel')?.textContent || '').match(/\d+/)?.[0] || -1);
        return { ctrls: ctrls.length, peers };
      }, receiverCtrlIdx);
      ok(sameSession.ctrls === 1 && sameSession.peers === peersBefore,
        `rebuild: receiver did not accept the offer on the SAME session/ctrl: ${JSON.stringify(sameSession)}`);
      ok(await donor.page.evaluate(() => {
        const st = window.__ffRebuildCtrl;
        return !!st && !!st.ctrl && st.ctrl.readyState === 'open';
      }), 'rebuild: donor genuine ctrl closed during rebuild');

      // Old partial receive and old active send settle without false Done.
      const oldPartial = await waitFor(async () => {
        const r = await row(receiver.page, staleName);
        return r.found && FAILED.test(r.speed) && !r.hasDl ? r : null;
      }, { timeout: 20000, interval: 300, label: 'old partial receive failed after filePc rebuild' });

      // Release the active sender: other recipients complete; the donor
      // recipient (old lanes) fails and the receiver's overall row is Failed.
      await sliceGate(receiver.page, 'restore');
      await waitFor(async () => {
        const [r2, r3] = await Promise.all([row(p2.page, sendName), row(p3.page, sendName)]);
        return DONE.test(r2.speed) && DONE.test(r3.speed) ? { p2: r2.speed, p3: r3.speed } : null;
      }, { timeout: 30000, interval: 300, label: 'unaffected recipients complete after rebuild' });
      const oldSend = await waitFor(async () => {
        const r = await row(receiver.page, sendName);
        return r.found && FAILED.test(r.speed) ? r : null;
      }, { timeout: 30000, interval: 300, label: 'old active send failed after filePc rebuild' });
      await sleep(800);
      const oldPartialLate = await row(receiver.page, staleName);
      const oldSendLate = await row(receiver.page, sendName);
      ok(!DONE.test(oldPartialLate.speed) && !oldPartialLate.hasDl,
        `rebuild: old partial receive completed late: ${JSON.stringify(oldPartialLate)}`);
      ok(!DONE.test(oldSendLate.speed), `rebuild: old active send completed late: ${JSON.stringify(oldSendLate)}`);
      // The failed receive keeps exactly one row (no orphan/duplicate) and no
      // download; its partial bytes were real before the rebuild (above).
      const oldRecvRows = await receiver.page.evaluate((name) => Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(name))
        .map((el) => ({
          speed: el.querySelector('[data-speed]')?.textContent || '',
          hasDl: !!el.querySelector('[data-dl]'),
        })), staleName);
      ok(oldRecvRows.length === 1 && FAILED.test(oldRecvRows[0].speed) && !oldRecvRows[0].hasDl,
        `rebuild: old receive row is duplicated, orphaned or downloadable: ${JSON.stringify(oldRecvRows)}`);
      const unaffectedDownloads = [
        await downloadOk(p2, sendFx, 'P2', scratchDir),
        await downloadOk(p3, sendFx, 'P3', scratchDir),
      ];

      // 5. A chunk for the OLD failed seq over the NEW lanes must be inert.
      const staleSent = await donor.page.evaluate(async (seq) => {
        const { encodeFilePacket } = await import('/file-transfer.js');
        const st = window.__ffRebuildCtrl;
        const lane = st && st.lanes.find((dc) => dc.readyState === 'open');
        if (!lane) return { ok: false };
        lane.send(encodeFilePacket(seq, 0, new Uint8Array(1024)));
        return { ok: true };
      }, oldSeq);
      ok(staleSent.ok, 'rebuild: stale old-seq chunk could not be sent');
      await sleep(800);
      const staleRows = await receiver.page.evaluate((name) => Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(name))
        .map((el) => ({
          speed: el.querySelector('[data-speed]')?.textContent || '',
          hasDl: !!el.querySelector('[data-dl]'),
        })), staleName);
      ok(staleRows.length === 1 && FAILED.test(staleRows[0].speed) && !staleRows[0].hasDl,
        `rebuild: stale old-seq chunk changed the failed row: ${JSON.stringify(staleRows)}`);

      // 6. Fresh file over the NEW native lanes. The donor waits for the
      // receiver's REAL file-accept before any chunk, then uses the shipped
      // encoder and the genuine ctrl for file-done.
      const freshMeta = await donor.page.evaluate(({ seq, name, size }) => {
        const st = window.__ffRebuildCtrl;
        if (!st || !st.ctrl || st.ctrl.readyState !== 'open') return { ok: false };
        st.ctrl.send(JSON.stringify({
          type: 'file-meta', seq, id: 'in_' + seq, name, size,
          mime: 'application/octet-stream', totalChunks: Math.ceil(size / 65536),
        }));
        return { ok: true };
      }, { seq: freshSeq, name: freshName, size: freshFx.size });
      ok(freshMeta.ok, 'rebuild: fresh meta not sent on genuine ctrl');
      const freshAccepted = await waitFor(() => donor.page.evaluate((seq) =>
        (window.__ffRebuildCtrl?.accepts || []).includes(seq), freshSeq),
      { timeout: 15000, interval: 100, label: 'receiver accepted fresh meta before chunks' });
      ok(freshAccepted === true, 'rebuild: receiver never accepted the fresh meta');
      const freshSend = await donor.page.evaluate(async ({ seq, bytes }) => {
        const { encodeFilePacket } = await import('/file-transfer.js');
        const st = window.__ffRebuildCtrl;
        const lanes = st.lanes.filter((dc) => dc.readyState === 'open');
        if (!lanes.length) return { ok: false, lanes: 0 };
        const data = new Uint8Array(bytes);
        let chunk = 0;
        for (let off = 0; off < data.length; off += 65536) {
          lanes[chunk % lanes.length].send(encodeFilePacket(seq, chunk, data.subarray(off, Math.min(off + 65536, data.length))));
          chunk++;
          await new Promise((r) => setTimeout(r, 5));
        }
        st.ctrl.send(JSON.stringify({ type: 'file-done', seq, id: 'in_' + seq }));
        return { ok: true, chunks: chunk, lanes: lanes.length };
      }, { seq: freshSeq, bytes: Array.from(freshFx.buf) });
      ok(freshSend.ok, `rebuild: fresh chunks not sent: ${JSON.stringify(freshSend)}`);
      await waitFor(() => donor.page.evaluate((seq) =>
        (window.__ffRebuildCtrl?.acks || []).includes(seq), freshSeq),
      { timeout: 30000, interval: 100, label: 'receiver done-acked fresh transfer' });
      await waitRowReady(receiver, freshName);
      const freshDone = await waitFor(async () => {
        const r = await row(receiver.page, freshName);
        return DONE.test(r.speed) && !FAILED.test(r.speed) ? r : null;
      }, { timeout: 20000, interval: 300, label: 'receiver UI fresh row Done' });
      const freshDownload = await downloadOk(receiver, freshFx, 'receiver', scratchDir);
      // downloadOk already enforces exact length + SHA-256 for the UI click.
      // Per-filePc capability is reset by initFilePeerConnection and only
      // restored by the replacement offer's sup: a fresh accept AND done-ack
      // on the new lanes proves the new negotiation, while the OLD seq must
      // never gain a new accept or done-ack after the rebuild.
      const seqTrace = await donor.page.evaluate(({ oldSeq: os, freshSeq: fs }) => {
        const st = window.__ffRebuildCtrl;
        return {
          oldAccepts: st.accepts.filter((s) => s === os).length,
          oldAcks: st.acks.filter((s) => s === os).length,
          freshAccepts: st.accepts.filter((s) => s === fs).length,
          freshAcks: st.acks.filter((s) => s === fs).length,
        };
      }, { oldSeq, freshSeq });
      ok(seqTrace.oldAcks === 0, `rebuild: old seq got a done-ack after rebuild: ${JSON.stringify(seqTrace)}`);
      ok(seqTrace.freshAccepts === 1 && seqTrace.freshAcks === 1,
        `rebuild: new filePc did not re-negotiate capability (accept/done-ack): ${JSON.stringify(seqTrace)}`);

      cases.rebuild = {
        donor: donor.label,
        receiver: receiver.label,
        sameSessionCtrl: true,
        receiverLanes: rebuiltReceiver.lanes,
        oldPartialBytesBeforeLoss: oldPartialLive.bytes,
        oldPartialFailed: oldPartial.speed,
        oldReceiveSingleRow: true,
        oldSeqNoNewAck: true,
        freshCapabilityRenegotiated: true,
        oldActiveSendFailed: oldSend.speed,
        unaffectedRecipients: unaffectedDownloads,
        staleOldSeqInert: true,
        acceptedBeforeChunks: true,
        freshBytes: freshDownload.size,
        freshHashMatch: freshDownload.hashMatch,
        freshRow: freshDone.speed,
      };
    } finally {
      await restoreAppRecoveryFrames(donor.page).catch(() => {});
      await restoreAppRecoveryFrames(receiver.page).catch(() => {});
      await restoreRebuildCtrl(donor.page).catch(() => {});
      await sliceGate(receiver.page, 'restore').catch(() => {});
    }
  }

  // Mixed version + partial delivery: P4 (old non-chat) never gets this
  // attachment; P3 rejects its real accept; P2 receives it exactly. P1's own
  // result is failed/partial, but its locally persisted card still downloads
  // the exact bytes - also after every replay donor left and P1 re-entered.
  {
    const f = { ...fx.partial, name: `mixed-${fx.partial.name}` };
    await ctrlSeam(p3.page, 'install');
    try {
      await ctrlSeam(p3.page, 'reject');
      // Chat attachment: the ordinary #fileInput path is a different transfer
      // (P4 is a real file peer there and MUST receive).
      await p1.page.fill('#chatInput', `partial ${tok}`);
      await p1.page.setInputFiles('#chatFileInput', { name: f.name, mimeType: 'application/octet-stream', buffer: f.buf });
      await p3.page.waitForFunction(() => (window.__ffCtrl?.rejected || 0) >= 1, null, { polling: 200, timeout: 20000 });
      // P2's real receive (chat card): hash-equal.
      const p2Card = p2.page.locator('#chatList .chat-msg').filter({ hasText: f.name }).first();
      await p2Card.waitFor({ state: 'visible', timeout: 40000 });
      await p2Card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
      const p2Bytes = await downloadAndHashByName(p2.page, p2Card, f.name);
      ok(p2Bytes.length === f.size && sha256(p2Bytes) === f.sha256, 'P2 chat receive bytes/hash mismatch');
      // P1's result is failed/partial. At that terminal state dispatch is done:
      // P4 (non-chat) has neither the transfer row nor a chat card, while its
      // ctrl link and remaining file lanes are still genuinely there (so the
      // absence is not a disconnected-peer false negative).
      await waitFor(async () => { const r = await row(p1.page, f.name); return FAILED.test(r.speed) ? r : null; },
        { timeout: 25000, interval: 500, label: 'sender partial/failed result' });
      const p4State = await p4.page.evaluate(({ fname }) => {
        // Same validated channel list for both probes (there is no
        // __vdsCtrlChannels in this harness).
        const channels = window.__vds?.dataChannels || [];
        return {
          rows: Array.from(document.querySelectorAll('#transferList .transfer-item'))
            .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname)).length,
          cards: Array.from(document.querySelectorAll('#chatList .chat-msg'))
            .filter((el) => (el.textContent || '').includes(fname)).length,
          ctrlOpen: channels.some((dc) => dc.label === 'ctrl' && dc.readyState === 'open'),
          // Any surviving open file lanes prove P4 is not disconnected; after
          // the rebuild its old P1 filePc may be gone while P2/P3 remain.
          openLanes: channels.filter((dc) => /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open').length,
        };
      }, { fname: f.name });
      ok(p4State.rows === 0 && p4State.cards === 0, `mixed-version: non-chat P4 received the attachment (${JSON.stringify(p4State)})`);
      ok(p4State.ctrlOpen && p4State.openLanes > 0, `mixed-version: P4 was disconnected, absence proves nothing (${JSON.stringify(p4State)})`);
      // P1's own retained bytes: the card must be downloadable NOW.
      const ownCard = p1.page.locator('#chatList .chat-msg').filter({ hasText: f.name }).first();
      await ownCard.waitFor({ state: 'visible', timeout: 30000 });
      await ownCard.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 30000 });
      const ownBytes = await downloadAndHashByName(p1.page, ownCard, f.name);
      ok(ownBytes.length === f.size && sha256(ownBytes) === f.sha256, 'sender own retained bytes mismatch before leaving');
      cases.partial = { p2: { size: p2Bytes.length, hashMatch: true }, p4Received: false, p4State, senderFailed: true };
      // Replay donors leave, then P1 refreshes/re-enters: its durable copy
      // must still download the exact bytes with no donor available.
      await Promise.all([p2, p3, p4].map((p) => p.page.locator('#leaveRoomBtn').click().catch(() => {})));
      await waitFor(() => p1.page.locator('#peerCountLabel').textContent().then((t) => /(^|\D)0(\D|$)/.test(t) ? true : null).catch(() => null),
        { timeout: 25000, interval: 500, label: 'all other peers left' });
      await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
      const afterCard = p1.page.locator('#chatList .chat-msg').filter({ hasText: f.name }).first();
      await afterCard.waitFor({ state: 'visible', timeout: 30000 });
      await afterCard.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 30000 });
      const gotAfter = await downloadAndHashByName(p1.page, afterCard, f.name);
      ok(gotAfter.length === f.size && sha256(gotAfter) === f.sha256, 'sender persisted bytes mismatch after donors left');
      cases.partial.afterReenter = { size: gotAfter.length, hashMatch: true };
    } finally {
      await ctrlSeam(p3.page, 'restore').catch(() => {});
    }
  }

  return cases;
}

// R12 runs the real fa1 sender, ctrl dispatch, receive assembly, PC-failure
// fencing and UI renderer. Only transport, clock and durable-store boundaries
// are controlled: no browser startup or large fixture is needed for this race.
export async function runEmptyReceiptRegression() {
  const { default: vm } = await import('node:vm');
  const assert = (await import('node:assert/strict')).default;
  const source = await fs.readFile(new URL('../app.js', import.meta.url), 'utf8');
  const extract = (name) => {
    const start = source.search(new RegExp(`^      (?:async )?function ${name}\\(`, 'm'));
    assert(start >= 0, `R12 missing production function ${name}`);
    const tail = source.slice(start), end = tail.indexOf('\n      }');
    assert(end >= 0, `R12 incomplete production function ${name}`);
    return tail.slice(0, end + '\n      }'.length);
  };
  const functions = [
    'resolveFileWaiter', 'installFileWaiter', 'deleteFileReceipt', 'cancelFileReceipt', 'handleFileReceipt',
    'settleAllFileReceipts', 'filePcRecoveryState', 'filePcAllKnownLanesClosed', 'onFilePcHardFailure',
    'setupCtrlChannel', 'setupFileLane', 'tObjForChatFile', 'sendFileDoneAck',
    'clearReceiveInactivity', 'armReceiveInactivity', 'finalizeIncomingFile', 'failIncomingFile', 'failIncomingFiles',
    'getReadyFileSessions', 'isChatFileTarget', 'getFileSendTargets', 'fileSendTargets', 'isCurrentFileSend',
    'persistOwnChatFile', 'sendSingleFileParallel', 'getRemoteTileLabel',
    'transferDoneBytes', 'transferTotalBytes', 'transferPct', 'transferSpeed', 'transferState', 'transferStateText',
    'fileSendFailureMembers', 'renderTransfers', 'escapeHtml',
  ].map(extract).join('\n');
  const cases = [];
  for (const size of [0, 37]) for (const order of [['A', 'B'], ['B', 'A']]) {
    for (const mode of ['normal', 'partial', 'all-failed', 'reject', 'done-reject', 'unconfirmed',
      'all-unconfirmed', 'no-accept', 'confirmed-close', 'legacy', 'legacy-partial', 'legacy-only']) {
      let now = 0, serial = 0;
      const timers = new Map(), frames = [], io = [], nodes = new Map(), pairs = new Map();
      const first = order[0], second = order[1];
      const label = `${size}B/${order.join('')}/${mode}`;
      const bytes = makeBuf(size, 19), aid = 'attachment_r12';
      const legacy = new Set(mode === 'legacy-only' ? order
        : mode === 'legacy' ? [first] : mode === 'legacy-partial' ? [second] : []);
      const silentAcks = new Set(mode === 'all-unconfirmed' ? order
        : ['unconfirmed', 'done-reject'].includes(mode) ? [first] : []);
      const flush = async () => {
        // Bounded microtask drain: packet reads, ctrl handlers and persistence.
        for (let i = 0; i < 40; i++) await Promise.resolve();
        await Promise.all(io.splice(0));
      };
      const makeNode = (id) => {
        const rows = [], stored = new Map(), blobs = new Map(), toasts = [];
        const state = { peerId: id, roomEpoch: 1, peers: new Map(), transfers: new Map(),
          chatRecords: [], chatSyncOut: new Map(), chatRoomCtx: { roomId: 'r12' }, chatRestoreFailed: new Set() };
        const list = { set innerHTML(_value) { rows.length = 0; }, appendChild: (row) => rows.push(row) };
        const no = () => {};
        const f = vm.createContext({ state, Blob, Uint8Array, ArrayBuffer, Map, Set, Promise,
          Number, Array, Math, Date: { now: () => now }, performance: { now: () => now },
          FILE_CHUNK_SIZE, FILE_HIGH_WATERMARK, FILE_LOW_WATERMARK,
          FILE_ACCEPT_TIMEOUT_MS: 5000, FILE_DONE_TIMEOUT_MS: 30000, FILE_RECV_INACTIVITY_MS: 30000,
          FILE_RECEIVE_MAX_COUNT: 64, FILE_RECEIVE_MAX_TOTAL: 1024 * 1024,
          FILE_PC_DEFERRED_OFFER_MS: 30000,
          encodeCtrlFrame: JSON.stringify, decodeCtrlFrame: JSON.parse,
          encodeFilePacket, readFileFrameHeader, readFileFramePayload, validFileGeometry,
          sanitizeIncomingFileName, sanitizeIncomingMime, waitForBufferDrain,
          setTimeout: (fn, delay) => { const key = ++serial; timers.set(key, { fn, at: now + delay }); return key; },
          clearTimeout: (key) => timers.delete(key),
          isCurrentPeerSession: (session) => state.peers.get(session.remotePeerId) === session,
          resetReadSync: no, armCtrlHeartbeat: no,
          beginFilePcRecovery: no, requestFilePcReinit: no,
          refreshChatFileCards: no, scheduleTransferProgress: no,
          sanitizeChatName: (x) => x || '', sanitizeChatText: (x) => x || '', sanitizeChatReplyTo: () => null,
          chatPeerShort: (x) => x, shortPeerId: (x) => x, chatAidExcluded: () => false,
          randomString: () => String(++serial).padStart(10, '0'),
          appendChatRecord: (rec) => { state.chatRecords.push(rec); return true; },
          persistChatAttachmentBytes: async (_ctx, key, blob) => { stored.set(key, blob); return true; },
          URL: { createObjectURL: (blob) => { const key = 'blob:' + ++serial; blobs.set(key, blob); return key; } },
          CSS: { escape: (x) => x },
          document: { createElement: () => ({ dataset: {}, innerHTML: '' }) },
          els: { transferList: list, chatList: { querySelector: () => null } },
          formatBytes: (n) => `${n} B`, t: (key, vars) => key + (vars?.name ? `:${vars.name}` : ''),
          showToast: (text, kind) => toasts.push({ text, kind }),
        });
        vm.runInContext(functions, f);
        const node = { id, state, f, rows, stored, blobs, toasts };
        nodes.set(id, node);
        return node;
      };
      const sender = makeNode('sender');
      const dispatch = (ctrl, frame) => { io.push(ctrl.onmessage({ data: JSON.stringify(frame) })); };
      const hardFail = (id) => {
        const pair = pairs.get(id);
        for (const [node, session, lane] of [[sender, pair.out, pair.tx], [pair.receiver, pair.incoming, pair.rx]]) {
          session.filePc.connectionState = 'failed';
          lane.readyState = 'closed';
          node.f.onFilePcHardFailure(session, session.filePc);
        }
        assert.equal(pair.out.dcCtrl.readyState, 'open', label + ' ctrl must survive filePc loss');
      };
      for (const id of order) {
        const receiver = makeNode(id);
        const out = { remotePeerId: id, remoteDisplayName: `Member ${id}`, fileAckCapable: !legacy.has(id),
          chatCapable: true, fileChannels: new Map(), fileReceipts: new Map(), incomingFiles: new Map(),
          filePc: { connectionState: 'connected' }, pingTimer: 1 };
        const incoming = { ...out, remotePeerId: 'sender', fileChannels: new Map(), fileReceipts: new Map(),
          incomingFiles: new Map(), filePc: { connectionState: 'connected' } };
        const pair = { receiver, out, incoming, accept: null, ack: null, packets: 0, aborted: 0 };
        pairs.set(id, pair);
        sender.state.peers.set(id, out);
        receiver.state.peers.set('sender', incoming);
        out.dcCtrl = { readyState: 'connecting', send: (text) => {
          const frame = JSON.parse(text);
          frames.push({ to: id, ...frame });
          if (frame.type === 'file-abort') pair.aborted++;
          dispatch(incoming.dcCtrl, frame);
        } };
        incoming.dcCtrl = { readyState: 'connecting', send: (text) => {
          const frame = JSON.parse(text);
          frames.push({ from: id, ...frame });
          if (frame.type === 'file-accept') { pair.accept = frame; return; }
          if (frame.type === 'file-done-ack') {
            if (silentAcks.has(id) || (mode === 'confirmed-close' && id === second)) { pair.ack = frame; return; }
            dispatch(out.dcCtrl, frame);
            if (mode === 'confirmed-close' && id === first) hardFail(id);
            return;
          }
          dispatch(out.dcCtrl, frame);
        } };
        sender.f.setupCtrlChannel(out);
        receiver.f.setupCtrlChannel(incoming);
        out.dcCtrl.readyState = incoming.dcCtrl.readyState = 'open';
        pair.rx = { readyState: 'open', label: 'file-0' };
        pair.tx = { readyState: 'open', label: 'file-0', bufferedAmount: 0, send: (packet) => {
          assert.equal(pair.tx.readyState, 'open', label + ' sent on closed lane');
          pair.packets++;
          pair.rx.onmessage({ data: packet });
        } };
        out.fileChannels.set(0, pair.tx);
        incoming.fileChannels.set(0, pair.rx);
        receiver.f.setupFileLane(incoming, pair.rx, incoming.filePc);
      }
      const file = new Blob([bytes]);
      const transfer = { id: 'send_r12', seq: 71, name: `r12-${size}.bin`, mime: 'application/octet-stream',
        size, totalChunks: Math.ceil(size / FILE_CHUNK_SIZE), epoch: 1, dir: 'send', sent: 0,
        done: false, file, chat: true, chatAid: aid, chatCtx: sender.state.chatRoomCtx };
      sender.state.transfers.set(transfer.id, transfer);
      let finished = false;
      const task = sender.f.sendSingleFileParallel(transfer).then(() => { finished = true; });
      await flush();
      const receipts = new Map(order.map((id) => [id, pairs.get(id).out.fileReceipts.get(transfer.seq)]));
      for (const id of order) {
        const pair = pairs.get(id);
        assert.equal(pair.receiver.state.transfers.size, 1, label + ' exactly one receive card');
        if (!legacy.has(id)) assert(pair.accept, label + ' receiver must accept metadata');
      }
      const release = (id) => {
        const pair = pairs.get(id);
        if (pair.accept) dispatch(pair.out.dcCtrl, pair.accept);
      };
      if (mode !== 'no-accept') release(first);
      // A legacy second recipient has no accept gate: fail the capable peer
      // after its synchronous accept, before the sender resumes its microtask.
      if (mode === 'legacy-partial') hardFail(first);
      await flush();
      if (['partial', 'all-failed'].includes(mode)) hardFail(first);
      if (mode === 'reject') dispatch(pairs.get(first).out.dcCtrl, { type: 'file-reject', seq: transfer.seq });
      release(second);
      if (mode === 'all-failed') hardFail(second);
      await flush();
      if (mode === 'done-reject') {
        assert.equal(receipts.get(first).stage, 'done', label + ' must reject the completion stage');
        dispatch(pairs.get(first).out.dcCtrl, { type: 'file-reject', seq: transfer.seq });
      }
      if (mode === 'confirmed-close') {
        assert.equal(receipts.get(first).confirmed, true, label + ' genuine ACK before PC loss');
        const pair = pairs.get(second);
        assert(pair.ack, label + ' second ACK held until first PC loss');
        dispatch(pair.out.dcCtrl, pair.ack);
      }
      await flush();
      while (!finished) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        assert(next && next[1].at <= 35000, label + ' send must settle within receipt bounds');
        now = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
        await flush();
      }
      await task;
      await flush();
      const failedIds = ['all-failed', 'all-unconfirmed'].includes(mode) ? order
        : ['partial', 'reject', 'done-reject', 'unconfirmed', 'no-accept', 'legacy-partial'].includes(mode) ? [first] : [];
      const receiverFailed = ['partial', 'all-failed', 'reject', 'no-accept', 'legacy-partial'].includes(mode);
      assert.equal(!!transfer.failed, failedIds.length > 0, label + ' sender failed/partial result');
      assert.equal(transfer.done, failedIds.length === 0, label + ' no false all-complete');
      assert.equal(transfer.file, null, label + ' release selected File after settlement');
      assert.equal(transfer.confirming, false, label + ' leave confirming state');
      assert.equal(transfer.recipientResults.length, 2, label + ' per-member summary');
      for (const id of order) {
        const pair = pairs.get(id), receipt = receipts.get(id);
        const failed = failedIds.includes(id);
        const result = transfer.recipientResults.find((r) => r.peerId === id);
        assert.equal(result.failed, failed, label + '/' + id + ' receipt outcome');
        assert.equal(result.confirmed, !legacy.has(id) && !failed, label + '/' + id + ' confirmation truth');
        assert.equal(result.accepted, !legacy.has(id) && !(mode === 'no-accept' && id === first), label + '/' + id + ' acceptance truth');
        const expectedStatus = !failed ? (legacy.has(id) ? 'sent' : 'confirmed')
          : ['unconfirmed', 'all-unconfirmed', 'no-accept'].includes(mode) ? 'unconfirmed'
          : ['reject', 'done-reject'].includes(mode) ? 'rejected' : 'canceled';
        assert.equal(result.status, expectedStatus, label + '/' + id + ' explicit settlement state');
        if (receipt) {
          assert.equal(receipt.confirmed, result.confirmed, label + '/' + id + ' summary matches actual ACK');
          assert.equal(receipt.waiter, null, label + '/' + id + ' no dangling waiter');
          assert.equal(receipt.timer, null, label + '/' + id + ' no dangling deadline');
        }
        assert.equal(pair.out.fileReceipts.size, 0, label + '/' + id + ' receipt registration cleared');
        const received = [...pair.receiver.state.transfers.values()][0];
        const recvFailed = failed && receiverFailed;
        assert.equal(!!received.failed, recvFailed, label + '/' + id + ' receiver terminal failure');
        assert.equal(received.done, !recvFailed, label + '/' + id + ' receiver assembly result');
        assert.equal(pair.incoming.incomingFiles.size, 0, label + '/' + id + ' receive registration cleared');
        if (!recvFailed) {
          assert.deepEqual(Buffer.from(await pair.receiver.blobs.get(received.blobUrl).arrayBuffer()), bytes,
            label + '/' + id + ' received bytes');
        } else {
          assert(!received.blobUrl, label + '/' + id + ' failed member has no downloadable blob');
          assert.equal(pair.packets, 0, label + '/' + id + ' canceled before payload dispatch');
        }
        const receiveUi = pair.receiver.rows[0].innerHTML;
        assert(receiveUi.includes(recvFailed ? 'file.tx.failed' : 'file.tx.done'), label + '/' + id + ' receiver UI');
        assert.equal(pair.aborted > 0, failed, label + '/' + id + ' abort only unconfirmed/failed members');
      }
      const retained = failedIds.length < order.length;
      assert.equal(sender.stored.has(aid), retained, label + ' retain local copy iff any confirmed/legacy delivered');
      if (retained) assert.deepEqual(Buffer.from(await sender.stored.get(aid).arrayBuffer()), bytes, label + ' local copy bytes');
      const summary = sender.f.transferStateText(transfer);
      assert(sender.rows[0].innerHTML.includes(summary), label + ' transfer UI uses recipient summary');
      for (const id of order) assert.equal(summary.includes(`Member ${id}`), failedIds.includes(id), label + '/' + id + ' UI names only failed members');
      assert.equal(sender.toasts.length, 1, label + ' one terminal toast');
      const toast = sender.toasts[0];
      assert.equal(toast.kind, failedIds.length ? 'err' : 'ok', label + ' toast outcome');
      assert(toast.text.includes(failedIds.length ? 'file.send.aborted' : 'file.send.done'), label + ' no false success toast');
      for (const id of order) assert.equal(toast.text.includes(`Member ${id}`), failedIds.includes(id), label + '/' + id + ' toast names failed members');
      assert.equal(timers.size, 0, label + ' no leaked timers');
      cases.push({ size, order: order.join(''), mode, failed: failedIds, retained });
    }
  }
  return { cases, receiptTruth: true, failedMembersVisible: true, partialLocalCopyRetained: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--r12')) {
  console.log(JSON.stringify(await runEmptyReceiptRegression()));
}
