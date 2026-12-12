// tests/chat-ordering.e2e.mjs — real-transport partial-order regressions for
// P2P chat/history/file corner cases that the existing suites do not cover:
//
//   O1. History replay's card/text/metadata arrive BEFORE the replayed
//       attachment's bytes settle. Existing chat.e2e verifies successful
//       history replay and hash equality; O1 specifically gates attachment
//       byte reads and asserts the intermediate pending-card state: while
//       the donor-side blob reads are gated, the
//       record's card must stay a pending placeholder (hidden download
//       button, no "Done"), never fake-complete or render as failed, and
//       must reach Done + hash-equal bytes only after the gate is released.
//       This is NOT an assertion that the history protocol's done:true
//       precedes the bytes: done:true is sent after
//       sendChatHistoryAttachment resolves, which itself awaits the file
//       send and the ACK waiter to resolve (ACK or its bounded timeout);
//       the ACK confirmation is present only when the ACK arrived. Hold seam: donor-side
//       Blob.prototype.slice gate on the replay reads (chat.e2e.mjs
//       histSliceGate pattern), installed on BOTH offerers because the
//       donor pick is the smallest peerId among them.
//
//   O2. ctrl file-done arrives BEFORE the last binary chunk of the same
//       attachment is delivered to the receiver's app handler (the sender
//       dispatches file-done after its worker join, so on the wire the ctrl
//       frame can precede the final filePc chunk). DETERMINISTIC HOLD: the
//       receiver's app-handler entry is wrapped (audited seam: the callee's
//       datachannel listener runs the app fn first, then the instance
//       onmessage is captured and replaced), the last chunk of the file-meta
//       seq is delayed there, and the transfer CANNOT finalize until the
//       test releases it. Asserted: pending snapshot with all non-tail
//       chunks delivered + tail held + ctrl file-done seen + zero
//       file-done-acks + receiver row/card NOT Done; after release exactly
//       one finalize (1 ack, 1 file-done frame), one card, and a download
//       whose bytes hash-match the whole original.
//
// Both arms use the REAL machinery end to end: local static server + local
// Nostr relay, three real Chromium peers, host-only ICE, deterministic
// peerId seeding at crypto.getRandomValues (same seam as chat.e2e.mjs's
// failover arm). No app internals are called and no synthetic MessageEvents
// are dispatched; index.html is untouched.
//
// Local only. Run from tests/: npm run test:ordering

import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const allowed = rel === '/index.html' || rel === '/i18n.js' || rel === '/signaling.js' || rel === '/manual-code.js' || rel === '/file-transfer.js' || rel === '/app.js' || rel === '/styles.css' || rel.startsWith('/vendor/');
      if (!allowed) { res.writeHead(404); return res.end(); }
      const file = path.normalize(path.join(REPO_ROOT, rel));
      if (!file.startsWith(REPO_ROOT)) { res.writeHead(403); return res.end(); }
      const body = await fs.readFile(file);
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

// Minimal local Nostr relay (same shape chat-tombstone.e2e.mjs uses).
function startRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const subs = new Set();
  const trackerPeers = new Map();
  wss.on('connection', (ws) => {
    let entry = null;
    const ensureEntry = () => {
      if (!entry) { entry = { ws, subIds: new Map() }; subs.add(entry); }
      return entry;
    };
    let myHash = null, myId = null;
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg && !Array.isArray(msg) && msg.action === 'announce' && msg.info_hash && msg.peer_id) {
        myHash = String(msg.info_hash); myId = String(msg.peer_id);
        if (!trackerPeers.has(myHash)) trackerPeers.set(myHash, new Map());
        const room = trackerPeers.get(myHash);
        room.set(myId, ws);
        const fwd = (targetId, payload) => {
          const tws = room.get(targetId);
          if (tws && tws.readyState === 1) { try { tws.send(JSON.stringify(payload)); } catch {} }
        };
        if (Array.isArray(msg.offers)) {
          for (const [pid, pws] of room) {
            if (pid === myId || pws.readyState !== 1) continue;
            for (const offer of msg.offers) {
              if (offer && offer.offer_id && offer.offer) fwd(pid, { action: 'announce', info_hash: myHash, peer_id: myId, offer_id: offer.offer_id, offer: offer.offer });
            }
          }
        }
        if (msg.to_peer_id && msg.offer_id && msg.answer) {
          fwd(String(msg.to_peer_id), { action: 'announce', info_hash: myHash, peer_id: myId, to_peer_id: String(msg.to_peer_id), offer_id: msg.offer_id, answer: msg.answer });
        }
        return;
      }
      if (!Array.isArray(msg)) return;
      ensureEntry();
      if (msg[0] === 'REQ') {
        const subId = String(msg[1] || '');
        const filter = msg[2] || {};
        const topics = Array.isArray(filter['#t']) ? filter['#t'].map(String) : [];
        entry.subIds.set(subId, new Set(topics));
        try { ws.send(JSON.stringify(['EOSE', subId])); } catch {}
      } else if (msg[0] === 'EVENT') {
        const ev = msg[1];
        const tag = ev && Array.isArray(ev.tags) ? ev.tags.find((t) => Array.isArray(t) && t[0] === 't') : null;
        const topic = tag ? String(tag[1]) : null;
        for (const other of subs) {
          if (other.ws.readyState !== 1) continue;
          for (const [subId, topics] of other.subIds) {
            if (!topic || topics.size === 0 || topics.has(topic)) {
              try { other.ws.send(JSON.stringify(['EVENT', subId, ev])); } catch {}
            }
          }
        }
      } else if (msg[0] === 'CLOSE') {
        entry.subIds.delete(String(msg[1] || ''));
      }
    });
    ws.on('close', () => {
      if (entry) subs.delete(entry);
      if (myHash && myId && trackerPeers.has(myHash)) trackerPeers.get(myHash).delete(myId);
    });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({ wss, port: wss.address().port })));
}

const browsers = [];
let staticServer = null, wssHandle = null;

async function createPage(relayUrl, peerSeed) {
  const args = [
    '--no-sandbox', '--disable-dev-shm-usage',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--window-size=1280,900'
  ];
  const launchOpts = { headless: !process.env.VDS_HEADED, args, ignoreDefaultArgs: ['--use-fake-ui-for-media-stream'] };
  if (process.env.VDS_CHROME_PATH) launchOpts.executablePath = process.env.VDS_CHROME_PATH;
  else launchOpts.channel = 'chromium';
  const browser = await chromium.launch(launchOpts);
  browsers.push(browser);
  const context = await browser.newContext({
    permissions: ['camera', 'microphone'], acceptDownloads: true,
    viewport: { width: 1280, height: 900 }
  });
  // Host-only ICE locally: strip public STUN from every RTCPeerConnection.
  await context.addInitScript(() => {
    const OrigPC = window.RTCPeerConnection;
    if (!OrigPC) return;
    window.RTCPeerConnection = function (cfg, ...rest) {
      const cleaned = cfg ? { ...cfg, iceServers: (cfg.iceServers || []).filter((s) => !s || !String((s && s.urls) || '').includes('stun')) } : cfg;
      return new OrigPC(cleaned, ...rest);
    };
    window.RTCPeerConnection.prototype = OrigPC.prototype;
  });
  await context.addInitScript((url) => {
    try { localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify([url])); } catch {}
    try { localStorage.setItem('v_donz_si_trackers_v2', JSON.stringify([url])); } catch {}
  }, relayUrl);
  // Isolate offsite HTTP(S); signaling goes to the local relay only.
  await context.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1')) return route.continue();
    return route.abort();
  });
  // O2 seam: tag every file datachannel with its owning PC so the O2 arm can
  // wrap the RECEIVER side lane handlers at the channel delivery boundary
  // (file-fanout.e2e.mjs tagInit pattern, scope limited to chatord-* rooms).
  await context.addInitScript(() => {
    if (!location.hash.includes('chatord-')) return;
    const Orig = window.RTCPeerConnection;
    if (!Orig || Orig.__vdsOrdTag) return;
    function Tagged(...args) {
      const pc = new Orig(...args);
      const create = pc.createDataChannel.bind(pc);
      pc.createDataChannel = (...a) => {
        const dc = create(...a);
        if (/^file-\d+$/.test(String(dc.label || ''))) {
          window.__vdsO2Channels = window.__vdsO2Channels || [];
          window.__vdsO2Channels.push(dc);
        } else if (dc.label === 'ctrl') {
          window.__vdsO2CtrlChannels = window.__vdsO2CtrlChannels || [];
          window.__vdsO2CtrlChannels.push(dc);
        }
        return dc;
      };
      const add = pc.addEventListener.bind(pc);
      pc.addEventListener = (type, fn, opt) => {
        if (type !== 'datachannel' || typeof fn !== 'function') return add(type, fn, opt);
        return add(type, (ev) => {
          try {
            const lbl = String(ev.channel?.label || '');
            if (/^file-\d+$/.test(lbl)) {
              window.__vdsO2Channels = window.__vdsO2Channels || [];
              window.__vdsO2Channels.push(ev.channel);
            } else if (lbl === 'ctrl') {
              window.__vdsO2CtrlChannels = window.__vdsO2CtrlChannels || [];
              window.__vdsO2CtrlChannels.push(ev.channel);
            }
          } catch {}
          fn(ev);
        }, opt);
      };
      return pc;
    }
    Tagged.prototype = Orig.prototype;
    Tagged.__vdsOrdTag = true;
    window.RTCPeerConnection = Tagged;
  });
  // Deterministic peerId seeding (chat.e2e.mjs failover-arm seam): the app's
  // generatePeerId is the FIRST crypto.getRandomValues consumer at startup
  // (one 12-byte draw). Room-scoped: no-ops on any other document, so later
  // navigation between the two scenario rooms re-seeds per room token.
  if (peerSeed !== undefined) {
    await context.addInitScript((seed) => {
      // Any chatord-* room (push/view/file all carry the token in the hash).
      if (!location.hash.includes('chatord-')) return;
      if (window.__peerIdSeeded) return;
      window.__peerIdSeeded = true;
      const orig = crypto.getRandomValues.bind(crypto);
      let first = true;
      crypto.getRandomValues = (arr) => {
        if (first && arr && arr.length === 12) {
          first = false;
          arr.fill(seed);
          return arr;
        }
        return orig(arr);
      };
    }, peerSeed);
  }
  const page = await context.newPage();
  page.on('pageerror', (e) => log('pageerror', String((e && e.message) || e)));
  return { page, context };
}

// O6 seam: observe a history-replay send through the native
// RTCDataChannel.send boundary and, on the replay's FINAL chunk, close the
// lanes that actually carried its chunks. Installed on EVERY possible
// replay donor: the pick is the smallest peerId among offers that arrive
// inside the async offer window, so the owner is not fixed a priori.
// Scoped by the O6 room token and the exact target file name/size.
async function installO6Seam(context, { roomTok, name, size }) {
  await context.addInitScript(({ roomTok, name, size }) => {
    if (!location.hash.includes(roomTok)) return;
    if (window.__ordO6) return;
    const st = window.__ordO6 = {
      matched: false, histSeq: null, totalChunks: 0, chunksSent: 0,
      usedLanes: [], doneSent: [], aborts: [], closedAt: 0, abortAt: 0,
    };
    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      let out;
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          if (m && m.type === 'file-meta' && m.hist === true
            && m.name === name && m.size === size) {
            st.matched = true;
            st.histSeq = m.seq;
            st.totalChunks = m.totalChunks;
          }
          if (m && m.type === 'file-done') st.doneSent.push(m.seq);
          if (m && m.type === 'file-abort') {
            st.aborts.push({ seq: m.seq, ctrlOpen: this.readyState === 'open' });
            if (!st.abortAt) st.abortAt = performance.now();
          }
        }
      } catch {}
      // Intercept BEFORE the native send: the FINAL replay chunk is withheld
      // (never forwarded) so the receiver can never assemble a transfer whose
      // sender is about to abort. Prior chunks use the real native send and
      // are the only ones counted as forwarded.
      try {
        if (/^file-\d+$/.test(String(this.label || ''))
          && st.histSeq !== null && data instanceof ArrayBuffer && data.byteLength >= 8) {
          const dv = new DataView(data);
          if (dv.getUint32(0, true) === st.histSeq) {
            const idx = dv.getUint32(4, true);
            st.attemptedChunks = (st.attemptedChunks || 0) + 1;
            if (!st.usedLanes.includes(this)) st.usedLanes.push(this);
            if (idx === st.totalChunks - 1 && !st.closedAt) {
              st.finalWithheld = { seq: st.histSeq, idx };
              st.closedAt = performance.now();
              // Native closure of the lanes this replay actually used; the
              // sender's post-worker sweep then aborts instead of file-done.
              for (const dc of st.usedLanes) { try { dc.close(); } catch {} }
              return undefined; // withheld: no native send for this chunk
            }
          }
        }
      } catch {}
      out = origSend.call(this, data);
      try {
        if (/^file-\d+$/.test(String(this.label || ''))
          && st.histSeq !== null && data instanceof ArrayBuffer && data.byteLength >= 8) {
          const dv = new DataView(data);
          if (dv.getUint32(0, true) === st.histSeq) st.chunksSent++;
        }
      } catch {}
      return out;
    };
  }, { roomTok, name, size });
}

async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let err = '';
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { err = e && e.message || String(e); }
    if (Date.now() >= end) break;
    await sleep(450);
  }
  throw new Error(`timed out waiting for ${label}${err ? ` (${err})` : ''}`);
}
const waitNumber = (page, sel, n, label, timeout = 30000) => until(async () => {
  const m = (String(await page.textContent(sel)) || '').match(/\d+/);
  return (m && Number(m[0]) === n) || null;
}, label, timeout);
const enter = async (page, url, name) => {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  if (name) { await page.fill('#displayNameInput', name); await page.click('#displayNameSaveBtn'); }
};
const send = async (page, text) => { await page.fill('#chatInput', text); await page.click('#chatSendBtn'); };
const texts = (page) => page.evaluate(() =>
  Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'), (el) => el.textContent || ''));
const textCount = async (page, t) => (await texts(page)).filter((x) => x === t).length;
const waitText = (page, t, n = 1, label, timeout = 30000) => until(async () => (await textCount(page, t)) === n || null, label, timeout);

async function downloadAndHash(page, card, name, timeout = 25000) {
  const pending = page.waitForEvent('download', { timeout, predicate: (d) => d.suggestedFilename() === name });
  await card.locator('[data-chat-dl]').click();
  const dl = await pending;
  const stream = await dl.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

// Card status snapshot (public DOM only): percent / Done / unavailable text
// plus whether the download button is currently visible.
const cardState = (page, name) => page.evaluate((fname) => {
  const card = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((el) =>
    Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
  if (!card) return null;
  const status = card.querySelector('[data-chat-file-status]');
  const btn = card.querySelector('[data-chat-dl]');
  return {
    found: true,
    status: status ? status.textContent || '' : '',
    // Element.isVisible is a Playwright Locator API, not available inside
    // the page: visible here = present, not display:none/hidden-class, and
    // has a non-empty client rect.
    dlVisible: !!btn && !btn.classList.contains('hidden')
      && btn.offsetParent !== null && btn.getClientRects().length > 0,
  };
}, name).catch(() => null);

// Deterministic replay gate on the DONOR'S transport (chat.e2e.mjs
// histSliceGate seam, Blob-level so it also covers the stored-Blob path).
// Arm keys the gate on a GENUINE outgoing `file-meta` with hist:true and
// the EXACT target name+size (either O1 donor candidate, or O4's D only).
// Pre-meta reads (the donor's own IDB decrypt/persist of the live copy)
// pass through undelayed — only reads AFTER the matched meta arm the hold:
// transport blob.arrayBuffer parks on the gate promise until release, so
// the replayed card/metadata is already delivered while its chunks wait.
//
// Lifecycle (current document only): D and L keep their documents across a
// gated arm (O1/O4 enter the room BEFORE arming), so no future-document
// seam is needed. Release restores BOTH captured Blob.prototype.slice and
// RTCDataChannel.prototype.send and clears the slot, so a later arm on a
// reused document (hash-only room change; observed same docId 877970 across
// O1→O4) cannot meet a stale released gate and silently no-op. Room-keyed
// state: arm/release on the wrong room is an explicit error, never a no-op.
function gateBody(arg) {
  const { room, wantName, wantSize, donorOnly } = arg;
  if (!location.hash.includes(room)) throw new Error(`replay gate arm: wrong document room ${location.hash}`);
  if (window.__ordBlobGate) throw new Error('replay gate arm: stale gate still installed (release must clear it)');
  const origSlice = Blob.prototype.slice;
  const origSend = RTCDataChannel.prototype.send;
  const gate = Promise.withResolvers();
  window.__ordBlobGate = { origSlice, origSend, gate, room, wantName, wantSize, donorOnly,
    metaMatched: false, donorLabel: null, delayed: 0, released: false };
  Blob.prototype.slice = function (start, end, type) {
    const blob = origSlice.call(this, start, end, type);
    const s = window.__ordBlobGate;
    if (s && s.metaMatched && !s.released && blob.size > 0) {
      const read = blob.arrayBuffer.bind(blob);
      blob.arrayBuffer = () => { s.delayed++; return s.gate.promise.then(read); };
    }
    return blob;
  };
  RTCDataChannel.prototype.send = function (data) {
    const s = window.__ordBlobGate;
    try {
      if (s && !s.released && !s.metaMatched && this.label === 'ctrl' && typeof data === 'string') {
        const m = JSON.parse(data);
        if (m && m.type === 'file-meta' && m.hist === true
          && m.name === s.wantName && m.size === s.wantSize) {
          s.metaMatched = true;
          s.donorLabel = location.hash;
        }
      }
    } catch {}
    return origSend.call(this, data);
  };
}
function gateReleaseBody(room) {
  const s = window.__ordBlobGate;
  if (!s) throw new Error('replay gate release: no gate installed');
  if (s.room !== room) throw new Error(`replay gate release: gate room ${s.room} != ${room}`);
  s.released = true;
  s.gate.resolve();
  Blob.prototype.slice = s.origSlice;
  RTCDataChannel.prototype.send = s.origSend;
  delete window.__ordBlobGate;
}
function gateState(page, label) {
  return page.evaluate((lbl) => {
    const s = window.__ordBlobGate;
    return { label: lbl, room: s ? s.room : null, present: !!s,
      metaMatched: s ? s.metaMatched : null, donorLabel: s ? s.donorLabel : null,
      released: s ? s.released : null, delayed: s ? s.delayed : null };
  }, label).catch((e) => ({ label, error: String(e && e.message || e) }));
}
async function armBlobGate(page, roomToken, wantName, wantSize, donorOnly) {
  return page.evaluate(gateBody, { room: roomToken, wantName, wantSize, donorOnly: !!donorOnly });
}
async function releaseBlobGate(page, roomToken) {
  return page.evaluate(gateReleaseBody, roomToken);
}

let ok = false;
let d = null, r = null, l = null; // scenario peers, kept for failure evidence
try {
  const stat = await startStaticServer();
  staticServer = stat.server;
  const relay = await startRelay();
  wssHandle = relay.wss;
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;
  const url = (mode, room) => `${baseUrl}#${mode}=${encodeURIComponent(room)}&signal=nostr`;

  // Peers: D (donor, smallest peerId — deterministic replay donor), R
  // (replaying member), L (live member for the O2 arm). Assigned to the
  // scenario-scope bindings so the failure-evidence block can snapshot them.
  d = await createPage(relayUrl, 0);
  r = await createPage(relayUrl, 1);
  l = await createPage(relayUrl, 2);
  log('launch', 'three browsers up');

  // ---------- O1: history replay card/metadata BEFORE attachment bytes settle ----------
  {
    const room = `chatord-1-${TOK}`;
    const cap = `ord1 ${TOK}`;
    const name = `ord1-${TOK}.bin`;
    const size = 192 * 1024 + 25; // 3 chunks; replay slices flow through the gate
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 37 + 9) & 255;
    const hash = sha256(fixture);

    // Donor builds room O1; live member joins so a chat file lane exists.
    await enter(d.page, url('push', room), `D-${TOK}`);
    await enter(l.page, url('view', room), `L-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O1 donor sees live member');
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O1 donor ready lanes');
    await send(d.page, `ord1-text-${TOK}`);
    await waitText(l.page, `ord1-text-${TOK}`, 1, 'O1 text reached live member');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', {
      name, mimeType: 'application/octet-stream', buffer: fixture,
    });
    {
      const card = l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      await card.waitFor({ state: 'visible', timeout: 40000 });
      await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    }
    await waitText(d.page, cap, 1, 'O1 sender echo');
    // Both sides retain the bytes before the replay phase (persist settle).
    await until(async () => {
      const got = await downloadAndHash(l.page,
        l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
      return got.length === size && sha256(got) === hash || null;
    }, 'O1 live member downloaded byte-equal copy', 40000);

    // Gate the donor's replay blob reads BEFORE R enters. The donor persists
    // its sender-side copy with a window before/while R joins; the gate
    // patches Blob.prototype.slice at document level, so the live-phase
    // sends already finished are unaffected and the replay is held.
    // The replay donor is the smallest peerId among offerers (both existing
    // members offer), so BOTH D and L carry the room's blob gate: no matter
    // which member wins the deterministic pick, its replay reads are held.
    await armBlobGate(d.page, room, name, size);
    await armBlobGate(l.page, room, name, size);
    assert(await d.page.evaluate(() => !!window.__ordBlobGate), 'O1 donor gate missing on D');
    assert(await l.page.evaluate(() => !!window.__ordBlobGate), 'O1 donor gate missing on L');
    await enter(r.page, url('file', room), `R-${TOK}`);
    await waitNumber(r.page, '#peerCountLabel', 2, 'O1 replay member sees two peers');
    await waitNumber(r.page, '#fileChannelStatus', 8, 'O1 replay member ready lanes');

    // Phase A — replay card/text/meta FIRST: the text and the file card
    // (with metadata) are delivered while every blob read is still held.
    // This does not assert protocol done:true ordering; done:true waits for
    // the file send and the ACK waiter to resolve (ACK or bounded timeout);
    // only an arrived ACK means receiver confirmation.
    await waitText(r.page, `ord1-text-${TOK}`, 1, 'O1 text replayed exactly once');
    await waitText(r.page, cap, 1, 'O1 caption card replayed exactly once');
    {
      const n = await r.page.locator('#chatList .chat-msg').filter({ hasText: name }).count();
      assert(n === 1, `O1 replay produced ${n} file cards, want exactly 1`);
    }
    // While bytes are pending the card must NOT fake-complete: the transfer
    // row exists (not in IndexedDB yet) but is unfinished — it must show a
    // partial percent with the download button hidden, never Done, never
    // the failed/unavailable wording, and never a bogus restore. The gate's
    // delayed counter proves the replay reads actually parked (an undelayed
    // fast replay would complete Done, which is NOT pending).
    const beforeRelease = await until(async () => {
      const s = await cardState(r.page, name);
      if (!s || !s.status || s.dlVisible || /Done/i.test(s.status) || s.status.includes('完成')
        || s.status.includes('文件通道不可用') || s.status.includes('File channel unavailable')) return null;
      // The deterministic donor is the smallest peerId among BOTH offerers,
      // so EITHER armed gate may be picked: require SOME gate whose genuine
      // hist:true file-meta matched AND whose transport reads actually
      // parked (delayed > 0) — pre-meta storage reads never arm the hold.
      const gates = [await gateState(d.page, 'O1 D'), await gateState(l.page, 'O1 L')];
      // The recorded donor is the page that actually emitted the genuine
      // hist:true meta for the EXACT target name+size — assert THAT peer's
      // parked reads, never any arbitrary hit.
      const donor = gates.filter((g) => g && g.present && !g.released && g.metaMatched
        && typeof g.donorLabel === 'string' && g.donorLabel.length > 0);
      if (donor.length > 1) throw new Error(`multiple O1 donors matched the same hist meta: ${JSON.stringify(gates)}`);
      if (!donor.length || donor[0].delayed < 1) return null; // keep polling
      return { ...s, donor: donor[0] };
    }, 'O1 placeholder stays in-flight (no Done/failed, no DL button) while bytes gated', 20000);
    log('O1-phaseA', `card/metadata arrived first; card still pending: ${JSON.stringify(beforeRelease)}`);

    // Phase B — release the held blob reads: the replayed bytes assemble and
    // link to the SAME card, which flips to Done with a working download
    // whose bytes hash-match the ORIGINAL fixture.
    for (const [lbl, page] of [['D', d.page], ['L', l.page]]) {
      const before = await gateState(page, `O1 ${lbl}`);
      await releaseBlobGate(page, room);
      log('O1-release', `${lbl} pre-release=${JSON.stringify(before)}`);
    }
    {
      const card = r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
      const got = await downloadAndHash(r.page, card, name);
      assert(got.length === size && sha256(got) === hash, 'O1 replayed bytes hash mismatch after card-before-bytes ordering');
    }
    const afterRelease = await cardState(r.page, name);
    log('O1-phaseB', `bytes settled after card/metadata arrived: ${JSON.stringify(afterRelease)}`);
    // R leaves so the O2 arm starts from clean rooms.
    await r.page.locator('#leaveRoomBtn').click();
    await waitNumber(r.page, '#peerCountLabel', 0, 'O1 replay member left');
  }

  // ---------- O3: leaving a room detaches logically at once ----------
  // A ctrl frame from the OLD room arriving after a new room was entered
  // must not resurrect the old peer/room state; the bounded peer-leave flush
  // (150ms) may keep the transport draining, but the logical detach is
  // immediate. Observed only through public UI + real channels.
  {
    const roomOld = `chatord-3a-${TOK}`;
    const roomNew = `chatord-3b-${TOK}`;
    // D and L pair in the OLD room first.
    await enter(d.page, url('push', roomOld), `D3-${TOK}`);
    await enter(l.page, url('view', roomOld), `L3-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O3 old room paired on D');
    await waitNumber(l.page, '#peerCountLabel', 1, 'O3 old room paired on L');
    // L leaves the old room and immediately enters a NEW room.
    await l.page.locator('#leaveRoomBtn').click();
    await enter(l.page, url('view', roomNew), `L3-${TOK}`);
    await waitNumber(l.page, '#peerCountLabel', 0, 'O3 new room starts with zero remote peers');
    // D stays in the OLD room and keeps chatting: those frames must NOT
    // appear in L's NEW room (cross-room ctrl isolation).
    const oldText = `ord3-old-${TOK}`;
    await send(d.page, oldText);
    await sleep(2500);
    assert((await textCount(l.page, oldText)) === 0, 'O3 old-room chat leaked into the new room');
    assert((await l.page.locator('#chatList .chat-msg').count()) === 0, 'O3 new room chat list must stay empty');
    // And the reverse direction: L's new-room message never reaches D's old room.
    const newText = `ord3-new-${TOK}`;
    await send(l.page, newText);
    await sleep(2500);
    assert((await textCount(d.page, newText)) === 0, 'O3 new-room chat leaked into the old room');
    log('O3', 'PASS cross-room ctrl frames isolated after immediate leave/re-enter');
    // D joins the new room so the O2 arm can reuse both pages cleanly.
    await d.page.goto(url('push', roomNew), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await d.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await waitNumber(d.page, '#peerCountLabel', 1, 'O3 D re-paired in the new room');
  }

  // ---------------- O2: ctrl file-done BEFORE the LAST binary chunk ---------
  // Receiver-side hold at the app-handler entry, installed by a context
  // addInitScript BEFORE navigation. Two channel hooks:
  //   - callee path: pc.addEventListener('datachannel') is wrapped so the
  //     app's fn(ev) runs FIRST (setupFileLane assigns dc.onmessage
  //     synchronously), then that instance handler is captured and the
  //     instance onmessage is REPLACED;
  //   - initiator path: pc.createDataChannel is wrapped and the same
  //     capture/replace runs in a queueMicrotask.
  // The replacement forwards every binary message to the captured app
  // handler immediately EXCEPT the one matching the observed file-meta seq
  // with chunkIdx === totalChunks - 1, which is held (event + original
  // handler saved). ctrl frames are never held; the app sees file-done
  // BEFORE the held tail. The pending snapshot asserts that exact state
  // (all non-tail chunks delivered, tail held, file-done seen, zero
  // file-done-acks, row/card NOT Done); releaseHeld then calls the saved
  // original with the SAME dc/event exactly once and restores the instance
  // property, and the completion assertions require a single finalize
  // (1 ack, 1 file-done frame), one card, and a hash-equal download.
  {
    const room = `chatord-2-${TOK}`;
    const cap = `ord2 ${TOK}`;
    const name = `ord2-${TOK}.bin`;
    // 4 full chunks + a 37-byte tail chunk: chunkIdx 4 is the LAST chunk
    // (its payload length is the only 37-byte one on the wire).
    const size = 4 * 64 * 1024 + 37;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 51 + 13 + ((i >> 9) & 15)) & 255;
    const hash = sha256(fixture);

    // The receiver context installs this wrapper so that, per channel, the
    // app's handler is registered first and then captured/replaced: the
    // holder delays the tail and forwards everything else with an explicit
    // dc receiver (never `this`, which is undefined under module strict
    // mode); release calls the saved original with the same dc/event and
    // restores the instance property. Init scripts only run on a NEW
    // document, so the receiver page is reset to about:blank before the
    // wrapper is registered and the O2 room is entered.
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    // Room-scoped: the init script persists in R's context, so without this
    // check it would also wrap lanes in LATER order permutations (it leaked
    // into O4's room). O2 assertions/evidence are unchanged.
    await r.context.addInitScript((roomTok) => {
      if (!location.hash.includes(roomTok)) return;
      const st = {
        lanesWrapped: 0, held: false, heldIdx: null, heldSeq: null,
        heldEvent: null, heldDc: null, heldOrig: null, heldAt: null,
        delivered: [], byIdx: {}, release: false, forwardErr: null,
        doneSeen: 0, doneSeqs: [], doneAcks: 0, ackTime: null,
        metaSeq: null, metaTotal: null, snapshot: null,
      };
      window.__ordTailHold = st;
      const OrigPC = window.RTCPeerConnection;
      function Tagged(...args) {
        const pc = new OrigPC(...args);
        // Receiver-created lanes (initiator side): queueMicrotask after
        // createDataChannel — the app assigns onmessage synchronously in
        // setupFileLane for channels it creates, so a microtask sees it.
        const create = pc.createDataChannel.bind(pc);
        pc.createDataChannel = (...a) => {
          const dc = create(...a);
          if (/^(ctrl|file-\d+)$/.test(String(dc.label || ''))) {
            queueMicrotask(() => install(dc));
          }
          return dc;
        };
        // Callee side (the O2 receiver's actual path): wrap the app's
        // datachannel listener — call it FIRST (app assigns dc.onmessage
        // synchronously), then capture + replace.
        const add = pc.addEventListener.bind(pc);
        pc.addEventListener = (type, fn, opt) => {
          if (type !== 'datachannel' || typeof fn !== 'function') return add(type, fn, opt);
          return add(type, (ev) => { fn(ev); install(ev.channel); }, opt);
        };
        return pc;
      }
      Tagged.prototype = OrigPC.prototype;
      window.RTCPeerConnection = Tagged;
      function install(dc) {
        if (dc.__ordInstalled || !/^(ctrl|file-\d+)$/.test(String(dc.label || ''))) return;
        dc.__ordInstalled = true;
        if (dc.label === 'ctrl') {
          // Inbound observation only (file-meta/file-done): never blocks.
          dc.addEventListener('message', (ev) => {
            try {
              const m = JSON.parse(ev.data);
              if (m && m.type === 'file-meta') { st.metaSeq = m.seq; st.metaTotal = m.totalChunks; }
              if (m && m.type === 'file-done') { st.doneSeen++; st.doneSeqs.push(m.seq); }
            } catch (_) {}
          });
          // Outbound ack observation: the receiver SENDS the ack on its own
          // ctrl channel — count at the send boundary, always forwarding.
          const origSend = dc.send.bind(dc);
          dc.send = function (data) {
            try {
              const m = JSON.parse(data);
              if (m && m.type === 'file-done-ack') { st.doneAcks++; st.ackTime = performance.now(); }
            } catch (_) {}
            return origSend(data);
          };
          return;
        }
        // File lane: the app assigned dc.onmessage synchronously inside the
        // datachannel callback (audited path). Capture + replace.
        const appHandler = dc.onmessage;
        if (typeof appHandler !== 'function') return;
        dc.onmessage = function (ev) {
          try {
            if (ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8
              && st.metaSeq !== null && !st.release) {
              const dv = new DataView(ev.data);
              const seq = dv.getUint32(0, true);
              const idx = dv.getUint32(4, true);
              const isTarget = seq === st.metaSeq && idx === st.metaTotal - 1;
              if (isTarget && !st.held) {
                st.held = true;
                st.heldIdx = idx;
                st.heldSeq = seq;
                st.heldEvent = ev;
                st.heldDc = this && this.label ? this : dc;
                st.heldOrig = appHandler;
                st.heldAt = performance.now();
                return; // HELD: the app handler does not see this message yet
              }
              st.delivered.push(idx);
            }
          } catch (_) { /* fall through: forward unchanged */ }
          return appHandler.call(dc, ev);
        };
        st.lanesWrapped++;
      }
      st.releaseHeld = () => {
        if (!st.held || !st.heldEvent) return { ok: false, reason: 'nothing held' };
        st.release = true;
        const ev = st.heldEvent, dc = st.heldDc, orig = st.heldOrig;
        st.held = false;
        try { orig.call(dc, ev); } catch (e) { st.forwardErr = String(e && e.message || e); }
        st.delivered.push(st.heldIdx);
        try { dc.onmessage = orig; } catch (_) {}
        return { ok: true };
      };
    }, room);

    await enter(l.page, url('push', room), `S-${TOK}`);
    await enter(r.page, url('file', room), `R2-${TOK}`);
    await waitNumber(l.page, '#peerCountLabel', 1, 'O2 sender sees receiver');
    await waitNumber(l.page, '#fileChannelStatus', 4, 'O2 sender ready lanes');
    await waitNumber(r.page, '#peerCountLabel', 1, 'O2 receiver sees sender');
    await waitNumber(r.page, '#fileChannelStatus', 4, 'O2 receiver ready lanes');
    {
      const broken = await r.page.evaluate(() => window.__ordSeamBroken || null);
      assert(!broken, `O2 receiver seam unavailable: ${broken}`);
      assert(await r.page.evaluate(() => !!window.__ordTailHold), 'O2 wrapper state missing on receiver document');
    }

    await l.page.fill('#chatInput', cap);
    await l.page.setInputFiles('#chatFileInput', {
      name, mimeType: 'application/octet-stream', buffer: fixture,
    });

    // O2 window (deterministic hold): the wrapper DELAYS the last binary
    // chunk at the receiver's app-handler entry. The transfer cannot
    // finalize until the tail is released, so the ctrl file-done (which the
    // sender dispatches after its worker join) arrives at the receiver while
    // the tail is STILL held. Wait for that exact pending state, snapshot
    // it, assert it, then release and require a single clean completion.
    await until(async () => {
      const s = await r.page.evaluate((fname) => {
        const st = window.__ordTailHold;
        const row = Array.from(document.querySelectorAll('#transferList .transfer-item')).find((el) =>
          el.querySelector('.transfer-name')?.textContent?.includes(fname));
        if (!st || !row) return null;
        return {
          lanesWrapped: st.lanesWrapped,
          held: st.held, heldIdx: st.heldIdx, heldSeq: st.heldSeq,
          delivered: st.delivered.slice(), doneSeen: st.doneSeen,
          doneSeqs: st.doneSeqs.slice(), metaTotal: st.metaTotal,
          pct: row.querySelector('[data-pct]')?.textContent || '',
          bytes: row.querySelector('[data-bytes]')?.textContent || '',
          speed: row.querySelector('[data-speed]')?.textContent || '',
        };
      }, name);
      if (!s || !s.metaTotal) return null;
      // Pending window: all non-tail chunks delivered (metaTotal-1 entries
      // in `delivered`), tail HELD (not forwarded), ctrl file-done already
      // seen, receiver NOT Done (no finalize possible without the tail).
      const nonTail = s.delivered.filter((i) => i !== s.heldIdx).length;
      return s.lanesWrapped > 0 && s.held === true && s.doneSeen >= 1
        && nonTail >= s.metaTotal - 1
        && !/Done/i.test(s.speed) && !s.speed.includes('完成') ? s : null;
    }, 'O2 pending window: non-tail chunks delivered + tail held + ctrl file-done seen + receiver not Done', 20000);
    // Pending snapshot BEFORE release: the deterministic O2 evidence.
    const snapshot = await r.page.evaluate((fname) => {
      const st = window.__ordTailHold;
      const row = Array.from(document.querySelectorAll('#transferList .transfer-item')).find((el) =>
        el.querySelector('.transfer-name')?.textContent?.includes(fname));
      const card = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((el) =>
        Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
      return {
        at: Date.now(),
        tail: st ? {
          lanesWrapped: st.lanesWrapped,
          held: st.held, heldIdx: st.heldIdx, heldSeq: st.heldSeq,
          delivered: st.delivered.slice(),
          doneSeen: st.doneSeen, doneSeqs: st.doneSeqs.slice(),
          doneAcks: st.doneAcks, metaSeq: st.metaSeq, metaTotal: st.metaTotal,
        } : null,
        row: row ? {
          pct: row.querySelector('[data-pct]')?.textContent || '',
          bytes: row.querySelector('[data-bytes]')?.textContent || '',
          speed: row.querySelector('[data-speed]')?.textContent || '',
        } : null,
        card: card ? {
          status: card.querySelector('[data-chat-file-status]')?.textContent || '',
          dlHidden: card.querySelector('[data-chat-dl]')?.classList.contains('hidden') ?? null,
        } : null,
      };
    }, name);
    assert(snapshot.tail && snapshot.tail.lanesWrapped > 0 && snapshot.tail.held === true
      && snapshot.tail.doneSeen >= 1,
      `O2 pending snapshot invalid (lanes wrapped, tail held, file-done seen required): ${JSON.stringify(snapshot)}`);
    assert(snapshot.tail.doneSeqs.includes(snapshot.tail.heldSeq),
      `O2 ctrl file-done seq mismatch (want the held transfer seq): ${JSON.stringify(snapshot.tail)}`);
    // The receiver must NOT have acked while the tail was still undelivered:
    // finalize (and only finalize) sends the ack, so doneAcks must be 0 in
    // the pending window — a nonzero count would mean the app completed the
    // transfer without the last chunk.
    assert(snapshot.tail.doneAcks === 0,
      `O2 receiver acked while the tail was still held (${snapshot.tail.doneAcks} acks) — completion without the last chunk: ${JSON.stringify(snapshot)}`);
    assert(snapshot.row && !/Done/i.test(snapshot.row.speed) && !snapshot.row.speed.includes('完成'),
      `O2 receiver row finished while the tail was still held: ${JSON.stringify(snapshot.row)}`);
    assert(snapshot.card && snapshot.card.dlHidden === true
      && !/Done/i.test(snapshot.card.status) && !snapshot.card.status.includes('完成'),
      `O2 receiver card faked completion while the tail was held: ${JSON.stringify(snapshot.card)}`);
    log('O2-pending', `held window snapshot: ${JSON.stringify({ tail: snapshot.tail, row: snapshot.row, card: snapshot.card })}`);

    // Release the tail: the saved original app handler is invoked with the
    // SAME dc/event exactly once, the instance property is restored, and the
    // receiver finalizes (Done card, single download, hash-equal bytes).
    const releaseHeld = () => r.page.evaluate(() => {
      const st = window.__ordTailHold;
      return st && st.releaseHeld ? st.releaseHeld() : { ok: false, reason: 'no wrapper' };
    });
    let released = null;
    try {
      released = await releaseHeld();
      assert(released && released.ok === true,
        `O2 tail release failed: ${JSON.stringify(released)}`);
      assert(!released.reason && released.ok,
        `O2 release precondition failed: ${JSON.stringify(released)}`);
      await until(async () => {
        const s = await cardState(r.page, name);
        return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
      }, 'O2 receiver card reached Done exactly once after tail release', 40000);
      {
        const n = await r.page.locator('#chatList .chat-msg').filter({ hasText: name }).count();
        assert(n === 1, `O2 receiver kept ${n} cards, want exactly 1`);
        const got = await downloadAndHash(r.page,
          r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
        assert(got.length === size && sha256(got) === hash, 'O2 final bytes hash mismatch (done-before-last-chunk ordering)');
      }
      // Exactly ONE file-done frame and ONE file-done-ack: the receiver
      // acks only at finalize, which ran exactly once after the release.
      const postState = await r.page.evaluate(() => {
        const st = window.__ordTailHold;
        return {
          acks: st.doneAcks, ackTime: st.ackTime, doneSeqs: st.doneSeqs.slice(),
          held: st.held, release: st.release, forwardErr: st.forwardErr,
          delivered: st.delivered.slice(), heldIdx: st.heldIdx,
        };
      });
      assert(postState.acks === 1, `O2 expected exactly 1 file-done-ack, got ${postState.acks}`);
      assert(postState.doneSeqs.length === 1, `O2 expected exactly 1 file-done frame, got ${JSON.stringify(postState.doneSeqs)}`);
      assert(!postState.forwardErr, `O2 held-message forward errored: ${postState.forwardErr}`);
      assert(postState.delivered.filter((i) => i === postState.heldIdx).length === 1,
        `O2 tail chunk was delivered more than once: ${JSON.stringify(postState.delivered)}`);
      log('O2-done', `single finalize + 1 ack + hash-equal; post state ${JSON.stringify(postState)}`);
    } finally {
      // Belt-and-braces: if any assertion above failed while the tail was
      // still held, release it so the transfer settles and the failure
      // snapshot shows the post-release state too.
      await r.page.evaluate(() => {
        const st = window.__ordTailHold;
        if (st && st.held && st.releaseHeld) st.releaseHeld();
      }).catch(() => {});
    }
  }

  // A provisional peer binding cannot accept a chat file. With only this
  // pair in the room, bidirectional live chat also proves that both current
  // ctrl channels work. Require file lanes separately before selecting bytes.
  async function waitAttachmentPair(a, b, marker) {
    await Promise.all([a, b].map((page) => waitNumber(page, '#fileChannelStatus', 4, `${marker}: four ready lanes`)));
    await send(a, `${marker}-a`);
    await waitText(b, `${marker}-a`, 1, `${marker}: A chat reaches B`);
    await send(b, `${marker}-b`);
    await waitText(a, `${marker}-b`, 1, `${marker}: B chat reaches A`);
  }

  // ---------- O5: early ACK + the immediately next history attachment ----------
  // An ACK that arrives before the donor starts waiting must remain effective:
  // the next attachment in the serialized replay must not stall for the first
  // attachment's 30s timeout. Verify both real ACKs, timings and download hashes.
  {
    const room = `chatord-5-${TOK}`;
    const names = [`ord5-a-${TOK}.bin`, `ord5-b-${TOK}.bin`];
    const fixtures = [Buffer.alloc(64 * 1024 + 3), Buffer.alloc(128 * 1024 + 9)];
    fixtures.forEach((f, i) => { for (let j = 0; j < f.length; j++) f[j] = (j * (11 + i) + 3) & 255; });
    const hashes = fixtures.map(sha256);
    const cap = `ord5 ${TOK}`;
    // D sends BOTH attachments live to L first, so both are retained.
    await enter(d.page, url('push', room), `D5-${TOK}`);
    await enter(l.page, url('view', room), `L5-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O5 donor sees member');
    await waitAttachmentPair(d.page, l.page, `ord5-ready-${TOK}`);
    for (let i = 0; i < 2; i++) {
      await d.page.fill('#chatInput', `${cap} ${i}`);
      await d.page.setInputFiles('#chatFileInput', { name: names[i], mimeType: 'application/octet-stream', buffer: fixtures[i] });
      await waitText(l.page, `${cap} ${i}`, 1, `O5 live card ${i} reached member`);
      // The fixture must actually reach Done/downloadable on the member
      // before the replay member joins (no false absent bytes).
      await until(async () => {
        const s = await cardState(l.page, names[i]);
        return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
      }, `O5 live card ${i} reached Done on member`, 40000);
    }
    // Hash-only room changes reuse R's O2 document. Install before joining,
    // but filter at send time, when the URL identifies the actual room.
    function observeReplayAcks(targetHash) {
      const acks = window.__ordReplayAcks = [];
      const send = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        const result = send.call(this, data);
        if (location.hash === targetHash && this.label === 'ctrl' && typeof data === 'string' && data.includes('"file-done-ack"')) {
          const msg = JSON.parse(data);
          if (msg.type === 'file-done-ack') acks.push(msg.seq);
        }
        return result;
      };
    }
    const targetHash = new URL(url('file', room)).hash;
    await r.page.evaluate(observeReplayAcks, targetHash);
    await r.context.addInitScript(observeReplayAcks, targetHash);
    // R joins: the replay donor sends both attachments one after another.
    await enter(r.page, url('file', room), `R5-${TOK}`);
    await waitNumber(r.page, '#peerCountLabel', 2, 'O5 replay member sees both peers');
    const tReplay = Date.now();
    for (let i = 0; i < 2; i++) {
      const card = r.page.locator('#chatList .chat-msg').filter({ hasText: names[i] }).first();
      await card.waitFor({ state: 'visible', timeout: 40000 });
      await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 30000 });
      const got = await downloadAndHash(r.page, card, names[i]);
      assert(got.length === fixtures[i].length && sha256(got) === hashes[i], `O5 attachment ${i} bytes/hash mismatch`);
    }
    const replayMs = Date.now() - tReplay;
    const acks = await r.page.evaluate(() => window.__ordReplayAcks);
    assert(new Set(acks).size >= 2, `O5 receiver must ack both replayed attachments, saw ${JSON.stringify(acks)}`);
    // Well below FILE_DONE_TIMEOUT_MS (30s): the second attachment cannot
    // have waited on the first's timeout, i.e. the early ACK was sticky.
    assert(replayMs < 25000, `O5 two replayed attachments took ${replayMs}ms (early ACK not sticky / next attachment stalled)`);
    log('O5', `PASS both replays completed in ${replayMs}ms (early ACK reused, next attachment flowed)`);
  }

  // ---------- O4: same-aid live/history handoff (genuine frames only) ----------
  // D enters ALONE. R joins normally on the REAL clock with its first real
  // chat-sync-request held at the RTCDataChannel boundary; only after R has
  // real ctrl+4
  // file lanes does D select one honest UI attachment, whose FIRST live
  // file-meta is held (exact frame kept, never modified). D's record persist
  // is scheduled synchronously, so the donor's real offer handler queues its
  // IDB read behind it. Once R has actually RECEIVED D's chat-sync-offer, R's
  // clock advances through the 3s donor pick; the genuine history card creates
  // a metadata-only placeholder. Releasing D's ORIGINAL live meta delivers the
  // bytes to that SAME record (linkHistoryBytesToRecord). The later hist:true
  // duplicate must be rejected, never replace the completed receive.
  // NOTE: the plain replay pending->complete path is covered by O1.
  {
    const room = `chatord-4-${TOK}`;
    const name = `ord4-${TOK}.bin`;
    const size = 96 * 1024 + 11; // 2 chunks
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 13 + 5) & 255;
    const hash = sha256(fixture);
    const cap = `ord4 ${TOK}`;

    // D alone retains history (no other member needed yet).
    await enter(d.page, url('push', room), `D4-${TOK}`);

    // R: hold its FIRST real chat-sync-request; record real ctrl traffic.
    await r.context.addInitScript((roomTok) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO4) return;
      const st = { reqHeld: null, released: false, out: [], in: [] };
      window.__ordO4 = st;
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            st.out.push({ type: m && m.type, seq: m && m.seq, hist: m && m.hist });
            if (!st.reqHeld && m && m.type === 'chat-sync-request') {
              const ch = this;
              st.reqHeld = { rid: m.rid, data };
              st.release = () => {
                if (st.released) return false;
                st.released = true;
                origSend.call(ch, st.reqHeld.data);
                return true;
              };
              return; // held: never forwarded
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      // Inbound ctrl recorder: the app assigns dc.onmessage, so wrap the
      // prototype setter (test-only observation; messages untouched).
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (desc && desc.set) {
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          configurable: true,
          get() { return desc.get.call(this); },
          set(fn) {
            if (this.label === 'ctrl' && typeof fn === 'function') {
              const wrapped = function (ev) {
                try { const m = JSON.parse(ev.data); st.in.push({ type: m && m.type, seq: m && m.seq, hist: m && m.hist, done: m && m.done }); } catch {}
                return fn.call(this, ev);
              };
              desc.set.call(this, wrapped);
              return;
            }
            desc.set.call(this, fn);
          },
        });
      }
    }, room);
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    // R joins on the REAL clock (pausing it would freeze Trickle ICE during the
    // handshake). Its genuine 3s donor-pick window runs naturally; only D's
    // clock is controlled, and only AFTER both peers are fully connected.
    await enter(r.page, url('file', room), `R4-${TOK}`);
    await waitNumber(r.page, '#peerCountLabel', 1, 'O4 replay member sees donor');
    await waitNumber(r.page, '#fileChannelStatus', 4, 'O4 replay member has four file lanes');
    const reqHeld = await until(() => r.page.evaluate(() => window.__ordO4 && window.__ordO4.reqHeld ? { rid: window.__ordO4.reqHeld.rid } : null),
      'O4 chat-sync-request actually held', 20000);

    // Both ctrl and 4 file lanes are ready, and R's request is genuinely
    // held. D: pause its clock BEFORE selecting so the 5s accept deadline
    // cannot expire while R's real 3s pick runs (IDB/persist work is
    // promise-driven and continues; native RTC is unaffected).
    await d.page.evaluate(({ name, size }) => {
      if (window.__ordLiveHold) throw new Error('O4 live hold already installed');
      const orig = RTCDataChannel.prototype.send;
      const st = { held: null, released: false, sentFrame: null };
      window.__ordLiveHold = st;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (!st.held && this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-meta' && m.chat === true && m.hist !== true && m.name === name && m.size === size) {
              const ch = this;
              st.held = { seq: m.seq, aid: m.aid, data };
              st.release = () => {
                if (st.released) return false;
                st.released = true;
                st.sentFrame = st.held.data;
                orig.call(ch, st.held.data);
                return true;
              };
              return; // held: never forwarded
            }
          }
        } catch {}
        return orig.call(this, data);
      };
      st.restore = () => { RTCDataChannel.prototype.send = orig; };
    }, { name, size });
    await d.page.clock.install();
    await d.page.clock.pauseAt(new Date());
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const liveHeld = await until(() => d.page.evaluate(() => {
      const st = window.__ordLiveHold;
      return st && st.held ? { seq: st.held.seq, aid: st.held.aid } : null;
    }), 'O4 live file-meta held at ctrl boundary', 20000);
    // D's sender card exists locally (record persisted independently of bytes).
    await d.page.locator('#chatList .chat-msg').filter({ hasText: name }).first().waitFor({ state: 'visible', timeout: 20000 });

    // Release R's request right after D's meta is captured: R's REAL 3s pick
    // runs, and the observed wire offer must arrive before the pick resolves.
    const releasedReq = await r.page.evaluate(() => window.__ordO4.release());
    assert(releasedReq === true, 'O4 chat-sync-request release failed');
    await until(() => r.page.evaluate(() => (window.__ordO4.in || []).some((m) => m.type === 'chat-sync-offer')),
      'O4 real chat-sync-offer arrived on R', 20000);
    // Metadata-only placeholder: card present, pending, no download, never
    // Done/unavailable, and bound to a record id we capture for later.
    const pending = await until(async () => {
      const s = await r.page.evaluate((fname) => {
        const card = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((el) =>
          Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
        if (!card) return null;
        const status = card.querySelector('[data-chat-file-status]');
        const btn = card.querySelector('[data-chat-dl]');
        return {
          recId: card.getAttribute('data-chat-id'),
          dlId: btn ? btn.getAttribute('data-chat-dl') : null,
          status: status ? status.textContent || '' : '',
          dlVisible: !!btn && !btn.classList.contains('hidden') && btn.getClientRects().length > 0,
        };
      }, name);
      if (!s || !s.status || s.dlVisible || /Done/i.test(s.status) || s.status.includes('完成')
        || s.status.includes('文件通道不可用') || s.status.includes('File channel unavailable')) return null;
      return s;
    }, 'O4 metadata-only placeholder pending while live meta is held', 20000);
    log('O4-phaseA', `same-aid placeholder pending: ${JSON.stringify(pending)}`);

    // Release D's ORIGINAL held live frame and resume D's clock.
    const released = await d.page.evaluate(() => window.__ordLiveHold.release());
    assert(released === true, 'O4 live file-meta release failed');
    const sameFrame = await d.page.evaluate(() => window.__ordLiveHold.sentFrame === window.__ordLiveHold.held.data);
    assert(sameFrame, 'O4 released frame differs from the held original');
    await d.page.clock.resume();

    // The SAME record/card is adopted by the live bytes: one card, one receive
    // row, Done, hash-equal, and the original seq was accepted + acked.
    {
      const card = r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      await until(async () => {
        const s = await cardState(r.page, name);
        return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
      }, 'O4 card adopted live bytes and reached Done', 40000);
      const after = await r.page.evaluate((fname) => {
        const card = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((el) =>
          Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
        const btn = card && card.querySelector('[data-chat-dl]');
        return { recId: card && card.getAttribute('data-chat-id'), dlId: btn ? btn.getAttribute('data-chat-dl') : null };
      }, name);
      assert(after.recId === pending.recId, `O4 record id changed (${pending.recId} -> ${after.recId}); placeholder was replaced instead of adopted`);
      assert(after.dlId && after.dlId !== pending.dlId, 'O4 download binding was not repointed from the placeholder to the live transfer');
      const rows = await r.page.evaluate((fname) => Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname)).length, name);
      assert(rows === 1, `O4 left ${rows} receive rows, want exactly 1 (no orphan placeholder)`);
      const got = await downloadAndHash(r.page, card, name);
      assert(got.length === size && sha256(got) === hash, 'O4 adopted bytes hash mismatch');
      const n = await r.page.locator('#chatList .chat-msg').filter({ hasText: name }).count();
      assert(n === 1, `O4 produced ${n} cards, want exactly 1`);
      const traffic = await r.page.evaluate(() => ({
        accepts: (window.__ordO4.out || []).filter((m) => m.type === 'file-accept').map((m) => m.seq),
        acks: (window.__ordO4.out || []).filter((m) => m.type === 'file-done-ack').map((m) => m.seq),
      }));
      assert(traffic.accepts.includes(liveHeld.seq), `O4 original seq ${liveHeld.seq} was never accepted (accepts=${JSON.stringify(traffic.accepts)})`);
      assert(traffic.acks.includes(liveHeld.seq), `O4 original seq ${liveHeld.seq} was never acked (acks=${JSON.stringify(traffic.acks)})`);
    }

    await d.page.evaluate(() => window.__ordLiveHold && window.__ordLiveHold.restore());
    log('O4', `PASS same-aid handoff: held seq ${liveHeld.seq} adopted, rid ${reqHeld.rid}, one card hash-equal`);
  }

  // ---------- O6: history-replay sender cancels on a used-lane close ----------
  // D retains one attachment and L receives it live (proving the live path
  // still completes); a fresh requester then joins and the real replay
  // starts. The replay donor is the smallest peerId among offers that
  // arrive inside the async offer window, so EITHER existing member can own
  // the replay — the seam is installed on both and the assertions run
  // against whichever page actually emitted the matching hist:true
  // file-meta. On that owner, the FINAL chunk is withheld (not forwarded)
  // and every lane that carried a replay chunk is closed natively,
  // synchronously inside that send call — after the last send check, before
  // workers join — so the post-worker used-lane sweep must fire: no
  // file-done, file-abort only while ctrl is live, own transfer row removed
  // without the 30s timeout, and the requester must never falsely report
  // completion.
  {
    const room = `chatord-6-${TOK}`;
    const name = `ord6-${TOK}.bin`;
    const size = 150000; // 3 chunks => laneCount 3: closed used lanes are in sweep range
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 19 + 7) & 255;
    const hash = sha256(fixture);
    const cap = `ord6 ${TOK}`;

    // Fresh documents for BOTH potential donors so the room-scoped init
    // script runs before the app in each; the seam is scoped by room token
    // and the exact target file name/size.
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await installO6Seam(d.context, { roomTok: room, name, size });
    await installO6Seam(l.context, { roomTok: room, name, size });

    await enter(d.page, url('push', room), `D6-${TOK}`);
    await enter(l.page, url('view', room), `L6-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O6 donor sees live member');
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O6 donor ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', {
      name, mimeType: 'application/octet-stream', buffer: fixture,
    });
    {
      const card = l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      await card.waitFor({ state: 'visible', timeout: 40000 });
      await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
      const got = await downloadAndHash(l.page, card, name);
      assert(got.length === size && sha256(got) === hash, 'O6 live copy bytes/hash mismatch');
    }

    // Fresh requester: real ctrl + 4 lanes, then the real history request.
    await enter(r.page, url('file', room), `R6-${TOK}`);
    await waitNumber(r.page, '#peerCountLabel', 2, 'O6 replay member sees two peers');
    await waitNumber(r.page, '#fileChannelStatus', 8, 'O6 replay member ready lanes');

    // The close happens inside the final replay chunk send on the REAL
    // donor. Poll both possible owners; the one whose seam recorded the
    // matching hist meta and closed its used lanes owns every assertion.
    const seamPages = [['D', d.page], ['L', l.page]];
    const readSeam = (page) => page.evaluate(() => {
      const st = window.__ordO6;
      if (!st) return null;
      return {
        matched: st.matched, histSeq: st.histSeq, chunksSent: st.chunksSent,
        attemptedChunks: st.attemptedChunks || 0, finalWithheld: st.finalWithheld || null,
        usedLanes: st.usedLanes.length, closedAt: st.closedAt,
        abortAt: st.abortAt, aborts: st.aborts.slice(), doneSent: st.doneSent.slice(),
      };
    }).catch(() => null);
    const o6 = await until(async () => {
      for (const [label, page] of seamPages) {
        const st = await readSeam(page);
        if (st && st.closedAt) return { label, page, ...st };
      }
      return null;
    }, 'O6 deterministic replay lane close observed on the actual donor', 60000);
    assert(o6.attemptedChunks > 0, 'O6 replay attempted no chunk before the lane close');
    const o6After = await until(() => o6.page.evaluate((fname) => {
      const st = window.__ordO6;
      const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
      const nonDone = rows.filter((el) => !/Done|完成/.test(el.querySelector('[data-speed]')?.textContent || ''));
      return st.abortAt && nonDone.length === 0 ? {
        abortAt: st.abortAt, aborts: st.aborts.slice(), doneSent: st.doneSent.slice(),
        rows: rows.length,
      } : null;
    }, name), 'O6 donor aborted and removed its replay row', 15000);
    assert(o6After.doneSent.every((s) => s !== o6.histSeq), `O6 sent file-done for the failed replay seq ${o6.histSeq}`);
    assert(o6After.aborts.some((a) => a.seq === o6.histSeq && a.ctrlOpen === true), `O6 missing live-ctrl file-abort for seq ${o6.histSeq}: ${JSON.stringify(o6After.aborts)}`);
    assert(o6After.abortAt - o6.closedAt < 5000, `O6 abort took ${Math.round(o6After.abortAt - o6.closedAt)}ms after the lane close (30s-style wait)`);
    // The live member row for this name is the only remaining row and is Done.
    assert(o6After.rows === 1, `O6 donor transfer list kept ${o6After.rows} rows for the name, want the single live Done row`);
    // Requester must never falsely complete: bounded 3s check after the abort.
    const recDeadline = Date.now() + 3000;
    let recState = null;
    while (Date.now() < recDeadline) {
      recState = await r.page.evaluate((fname) => {
        const card = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((el) =>
          Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
        if (!card) return { card: false };
        const status = card.querySelector('[data-chat-file-status]');
        const btn = card.querySelector('[data-chat-dl]');
        const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
          .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
        return {
          card: true,
          status: status ? status.textContent || '' : '',
          dlVisible: !!btn && !btn.classList.contains('hidden') && btn.getClientRects().length > 0,
          rowDone: rows.some((el) => /Done|完成/.test(el.querySelector('[data-speed]')?.textContent || '')),
        };
      }, name);
      assert(!recState.card || (!/Done|完成/.test(recState.status) && !recState.dlVisible && !recState.rowDone),
        `O6 requester falsely marked the aborted replay complete: ${JSON.stringify(recState)}`);
      await sleep(300);
    }
    assert(recState && recState.card, 'O6 requester never received the replayed card metadata');
    log('O6', `PASS replay lane close (${o6.label} donor): ${o6.usedLanes} used lane(s), forwarded=${o6.chunksSent}, final chunk withheld, abort ${Math.round(o6After.abortAt - o6.closedAt)}ms after close with live ctrl, no file-done, donor row cleaned, requester not Done`);
  }

  ok = true;
  log('result', 'PASS ordering corner-case regressions (O1 card-before-bytes, O2 done-before-tail-chunk, O3 cross-room detach, O4 same-aid handoff, O5 early ACK + next attachment, O6 replay lane-close abort)');
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
  process.exitCode = 1;
  // Full failure evidence (never tail-truncated): browser/page + transfer +
  // chat-card + hold-state snapshots from every peer still alive.
  try {
    // Gate state on every page at failure (compact, once — not per poll).
    const gateSnap = {};
    for (const [lbl, pp] of [['D', d], ['R', r], ['L', l]]) {
      if (pp && pp.page) gateSnap[lbl] = await gateState(pp.page, lbl);
    }
    const snap = async (label, p) => {
      if (!p || !p.page) return { label, error: 'page unavailable' };
      try {
        return await p.page.evaluate(() => ({
          hash: location.hash,
          rows: Array.from(document.querySelectorAll('#transferList .transfer-item')).map((el) => ({
            name: el.querySelector('.transfer-name')?.textContent || '',
            pct: el.querySelector('[data-pct]')?.textContent || '',
            bytes: el.querySelector('[data-bytes]')?.textContent || '',
            speed: el.querySelector('[data-speed]')?.textContent || '',
          })),
          cards: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((el) => ({
            name: el.querySelector('.chat-name')?.textContent || '',
            meta: el.querySelector('.chat-file-meta')?.textContent || '',
            status: el.querySelector('[data-chat-file-status]')?.textContent || '',
            dlHidden: el.querySelector('[data-chat-dl]')?.classList.contains('hidden') ?? null,
          })),
          fileChannels: (window.__vdsO2Channels || []).map((dc) => ({ label: dc.label, state: dc.readyState })),
          ctrlChannels: (window.__vdsO2CtrlChannels || []).map((dc) => ({ state: dc.readyState })),
          o6: window.__ordO6 ? {
            matched: window.__ordO6.matched, histSeq: window.__ordO6.histSeq,
            totalChunks: window.__ordO6.totalChunks, chunksSent: window.__ordO6.chunksSent,
            attemptedChunks: window.__ordO6.attemptedChunks || 0,
            finalWithheld: window.__ordO6.finalWithheld || null,
            usedLanes: (window.__ordO6.usedLanes || []).length,
            closedAt: window.__ordO6.closedAt, abortAt: window.__ordO6.abortAt,
            aborts: window.__ordO6.aborts, doneSent: window.__ordO6.doneSent,
          } : null,
          tailHold: window.__ordTailHold ? {
            held: window.__ordTailHold.held, heldIdx: window.__ordTailHold.heldIdx,
            heldSeq: window.__ordTailHold.heldSeq, forwarded: window.__ordTailHold.forwarded,
            byIdx: window.__ordTailHold.byIdx, release: window.__ordTailHold.release,
            heldTime: window.__ordTailHold.heldIdxTime || null,
            doneTime: window.__ordTailHold.doneTime || null,
            doneSeen: window.__ordTailHold.doneSeen,
            doneSeqs: window.__ordTailHold.doneSeqs,
            acks: window.__ordTailHold.doneAcks,
            ackTime: window.__ordTailHold.ackTime || null,
          } : null,
          doneSeen: window.__ordDoneSeen || null,
        }));
      } catch (err) {
        return { label, error: String(err && err.message || err) };
      }
    };
    const evidenceOut = {
      error: String(e && e.message || e),
      elapsedMs: Date.now() - t0,
      gates: gateSnap,
      pages: await Promise.all([
        snap('D', d), snap('R', r), snap('L', l),
      ]),
    };
    console.error('O2-EVIDENCE ' + JSON.stringify(evidenceOut));
  } catch (diagErr) { console.error('O2-EVIDENCE-ERROR ' + String(diagErr && diagErr.message || diagErr)); }
} finally {
  for (const b of browsers) { try { await b.close(); } catch {} }
  try { if (wssHandle) await new Promise((r) => wssHandle.close(() => r())); } catch {}
  try { if (staticServer) await new Promise((r) => staticServer.close(() => r())); } catch {}
}
process.exit(ok ? 0 : 1);
