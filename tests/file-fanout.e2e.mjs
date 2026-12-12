// tests/file-fanout.e2e.mjs — one real P1 file fanned out to P2/P3/P4, plus
// isolated pressure / reject / lane-drop arms against P4.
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
import { waitForBufferDrain, FILE_HIGH_WATERMARK, FILE_LOW_WATERMARK } from '../file-transfer.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const HIGH = 1024 * 1024; // app FILE_HIGH_WATERMARK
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
    local: pc.__vdsTrace?.localUfragHash || null,
    remote: pc.__vdsTrace?.remoteUfragHash || null,
  })).filter((x) => x.file));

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
  const url = `${base}#file=${encodeURIComponent(room)}&signal=nostr`;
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
    const scoped = await pressure(p1.page, 'install', freshP1P4.p1);
    if (scoped !== 4) {
      const diag = await pressureDiag(p1.page);
      throw new Error(`pressure: expected 4 scoped lanes, got ${scoped} pcIdx=${freshP1P4.p1} openByPc=${JSON.stringify(diag)}`);
    }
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
    } finally {
      cases.pressure.nativeMaxAfterRelease = await pressure(p1.page, 'release', freshP1P4.p1).catch(() => null);
    }
    await Promise.all([p2, p3, p4].map((p) => waitRowReady(p, f.name)));
    // Release settles P4 without disturbing the already-complete recipients.
    await waitFor(async () => {
      const r4 = await row(p4.page, f.name);
      return DONE.test(r4.speed) ? r4 : null;
    }, { timeout: 30000, interval: 500, label: 'pressured recipient completes after release' });
    cases.pressure.downloads = [
      await downloadOk(p2, f, 'P2', scratchDir), await downloadOk(p3, f, 'P3', scratchDir), await downloadOk(p4, f, 'P4', scratchDir),
    ];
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

  // Drop: close ONE P4 receiver lane mid-flight; sender must observe the
  // close while still gated, then P4 fails terminally while P2/P3 match.
  {
    const f = fx.drop;
    await sliceGate(p1.page, 'install');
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
    } finally {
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
    cases.drop.downloads = [await downloadOk(p2, f, 'P2', scratchDir), await downloadOk(p3, f, 'P3', scratchDir)];
  }

  // Mixed version + partial delivery: P4 (old non-chat) never gets this
  // attachment; P3 rejects its real accept; P2 receives it exactly. P1's own
  // result is failed/partial, but its locally persisted card still downloads
  // the exact bytes - also after every replay donor left and P1 re-entered.
  {
    const f = fx.partial;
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
      const p4State = await p4.page.evaluate(({ fname, pcIdx }) => {
        // Same validated channel list for both probes (there is no
        // __vdsCtrlChannels in this harness).
        const channels = window.__vds?.dataChannels || [];
        return {
          rows: Array.from(document.querySelectorAll('#transferList .transfer-item'))
            .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname)).length,
          cards: Array.from(document.querySelectorAll('#chatList .chat-msg'))
            .filter((el) => (el.textContent || '').includes(fname)).length,
          ctrlOpen: channels.some((dc) => dc.label === 'ctrl' && dc.readyState === 'open'),
          openLanes: channels.filter((dc) => dc.__ffPc === pcIdx && /^file-\d+$/.test(dc.label || '') && dc.readyState === 'open').length,
        };
      }, { fname: f.name, pcIdx: p1p4.p4 });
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
