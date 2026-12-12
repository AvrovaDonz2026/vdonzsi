// tests/chat-ordering.e2e.mjs — real-transport finite ordering matrix for
// P2P chat/history/file transfers. The scope is derived from the actual
// protocol, not from every interleaving:
//
//   * ctrl is ordered per direction: file-meta < file-accept/reject on the
//     receiver, and file-accept < file-done-ack (both receiver→sender).
//   * the fa1 capability gates binary on a successful accept, so
//     chunk-before-accept and done-ack-before-accept are NOT legal schedules
//     for a same-session transfer; neither is done/abort-before-meta.
//   * the four file lanes are independent of ctrl and of each other, so the
//     only real cross-channel classes are:
//
//       class                                  arm
//       done after finalize                    O1/O4/O5 (+ chat.e2e)
//       done before finalize, tail held        O2
//       done before finalize, middle held      O10
//       done-ack before sender's done dispatch O7
//       abort before finalize                  O6 (replay), fanout drop (live)
//       abort after finalize                   O8
//       zero-byte live: done triggers finalize O9 live phase (+ chat.e2e)
//       zero-byte replay: done→persist→ack     O9
//       history card/metadata before bytes     O1/O4
//       same-aid placeholder → live meta       O4
//       same-aid live meta/bytes → hist meta  O11
//       live meta + PARTIAL live bytes → same-aid hist meta while
//       live bytes are incomplete  O12
//
// Each arm is a deterministic real-browser schedule with native
// RTCDataChannel boundaries; impossible schedules are deliberately absent.
// O1-O12:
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
//   O11. Reverse of O4: the joiner's real live file-meta arrives first, and
//       its live bytes settle to Done BEFORE the same-aid history pull is
//       forwarded. The joiner's genuine chat-sync-request — created before
//       it knows the attachment, hence with an empty content cursor — is
//       held at the native ctrl send boundary until the live file-meta has
//       arrived, then released unchanged; the genuine chat-sync-pull that
//       the offer pick produces is held until the live seq is accepted, the
//       card is Done and its downloaded bytes hash-match, then released.
//       The deterministic donor replays the SAME
//       aid: the ctrl batch's file record is skipped by aid dedup and the
//       later hist:true file-meta is explicitly rejected. Asserted: at the
//       instant the hist meta arrives the live card/download are already
//       Done, exactly one card and one receive row, the live seq accepted,
//       the replayed seq rejected and never accepted/acked, and the
//       downloaded bytes hash-match the original.
//
// All arms use the REAL machinery end to end: local static server + local
// Nostr relay, three real Chromium peers, host-only ICE, deterministic
// peerId seeding at crypto.getRandomValues (same seam as chat.e2e.mjs's
// failover arm). No app internals are called and no synthetic MessageEvents
// are dispatched; index.html is untouched.
//
// O11 stages the reverse order where the live attachment settles first and
// the same-aid history meta arrives afterwards. O12 covers the other
// reachable reverse class: the same-aid history meta arrives while the live
// transfer is still partial (its final chunk held), using a replay donor
// whose retained bytes are ready independently of the live done-ack. The
// keepEstablished retention path is exercised by tests/signaling-media.e2e.mjs
// (same established session, no rebind).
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
const txRow = (page, name) => page.evaluate((fname) => {
  const el = Array.from(document.querySelectorAll('#transferList .transfer-item'))
    .find((row) => (row.querySelector('.transfer-name')?.textContent || '').includes(fname));
  if (!el) return null;
  return {
    found: true,
    pct: el.querySelector('[data-pct]')?.textContent || '',
    bytes: el.querySelector('[data-bytes]')?.textContent || '',
    speed: el.querySelector('[data-speed]')?.textContent || '',
    hasDl: !!el.querySelector('[data-dl]'),
  };
}, name).catch(() => null);

// Cross-direction observation on a ctrl channel (outbound type/seq order).
// Room-scoped so a wrapper never observes a later scenario's traffic.
function armAckProbeBody({ room }) {
  if (!location.hash.includes(room)) throw new Error(`ack probe: wrong document room ${location.hash}`);
  if (window.__ordAck) throw new Error('ack probe: stale probe still installed');
  const orig = RTCDataChannel.prototype.send;
  const st = window.__ordAck = { orig, out: [] };
  RTCDataChannel.prototype.send = function (data) {
    try {
      if (this.label === 'ctrl' && typeof data === 'string') {
        const m = JSON.parse(data);
        if (m && (m.type === 'file-accept' || m.type === 'file-reject' || m.type === 'file-done-ack')) {
          st.out.push({ type: m.type, seq: m.seq, at: performance.now() });
        }
      }
    } catch {}
    return orig.call(this, data);
  };
  st.restore = () => { RTCDataChannel.prototype.send = orig; delete window.__ordAck; };
}
async function armAckProbe(page, room) {
  await page.evaluate(armAckProbeBody, { room });
}
function ackProbeState(page) {
  return page.evaluate(() => {
    const st = window.__ordAck;
    return st ? st.out.slice() : null;
  });
}
async function restoreAckProbe(page) {
  await page.evaluate(() => { if (window.__ordAck && window.__ordAck.restore) window.__ordAck.restore(); }).catch(() => {});
}

// Sender-side hold of the ctrl file-done frame. Binary and file-accept still
// use the real channel; only the sender→receiver done dispatch is parked so
// the receiver's file-done-ack provably crosses it in the other direction.
function armDoneHoldBody({ room, name, size }) {
  if (!location.hash.includes(room)) throw new Error(`done hold: wrong document room ${location.hash}`);
  if (window.__ordDoneHold) throw new Error('done hold: stale hold still installed');
  const orig = RTCDataChannel.prototype.send;
  const st = window.__ordDoneHold = {
    orig, metaSeq: null, totalChunks: 0, held: null, doneHeld: false,
    doneReleased: false, doneSendAttempts: 0,
  };
  RTCDataChannel.prototype.send = function (data) {
    try {
      if (this.label === 'ctrl' && typeof data === 'string') {
        const m = JSON.parse(data);
        if (m && m.type === 'file-meta' && m.chat === true && m.hist !== true
          && m.name === name && m.size === size) {
          st.metaSeq = m.seq;
          st.totalChunks = m.totalChunks;
        }
        if (m && m.type === 'file-done' && st.metaSeq !== null && m.seq === st.metaSeq) {
          st.doneSendAttempts++;
          if (!st.doneReleased) {
            st.doneHeld = true;
            st.held = { ch: this, data };
            return undefined; // parked until release
          }
        }
      }
    } catch {}
    return orig.call(this, data);
  };
  st.release = () => {
    if (!st.held) return false;
    const held = st.held;
    st.doneReleased = true;
    st.held = null;
    orig.call(held.ch, held.data);
    return true;
  };
  st.restore = () => { RTCDataChannel.prototype.send = orig; delete window.__ordDoneHold; };
}
function doneHoldState(page) {
  return page.evaluate(() => {
    const st = window.__ordDoneHold;
    return st ? {
      metaSeq: st.metaSeq, totalChunks: st.totalChunks, doneHeld: st.doneHeld,
      doneReleased: st.doneReleased, doneSendAttempts: st.doneSendAttempts,
    } : null;
  });
}
async function restoreDoneHold(page) {
  await page.evaluate(() => { if (window.__ordDoneHold && window.__ordDoneHold.restore) window.__ordDoneHold.restore(); }).catch(() => {});
}

// Sender-side lane lifecycle seam: forwards every target chunk, then closes
// the lane that carried the LAST one. The sender's post-worker used-lane
// sweep must observe the close before file-done and abort that recipient,
// while the receiver already has every byte and can finalize. The abort frame
// itself is parked at the ctrl boundary, so its DELIVERY is deterministically
// after the receiver's finalize (the late-abort class).
function armLateAbortBody({ room, name, size }) {
  if (!location.hash.includes(room)) throw new Error(`late abort: wrong document room ${location.hash}`);
  if (window.__ordLateAbort) throw new Error('late abort: stale seam still installed');
  const orig = RTCDataChannel.prototype.send;
  const st = window.__ordLateAbort = {
    orig, metaSeq: null, totalChunks: 0, sent: 0, closed: false,
    heldAbort: null, abortReleased: false, abortAttempts: 0, doneAttempts: 0,
  };
  RTCDataChannel.prototype.send = function (data) {
    try {
      if (this.label === 'ctrl' && typeof data === 'string') {
        const m = JSON.parse(data);
        if (m && m.type === 'file-meta' && m.chat === true && m.hist !== true
          && m.name === name && m.size === size) {
          st.metaSeq = m.seq;
          st.totalChunks = m.totalChunks;
        }
        if (m && m.type === 'file-done' && st.metaSeq !== null && m.seq === st.metaSeq) st.doneAttempts++;
        if (m && m.type === 'file-abort' && st.metaSeq !== null && m.seq === st.metaSeq) {
          st.abortAttempts++;
          if (!st.abortReleased) {
            st.heldAbort = { ch: this, data };
            return undefined; // parked until the receiver has finalized
          }
        }
      } else if (data instanceof ArrayBuffer && data.byteLength >= 8 && st.metaSeq !== null) {
        const dv = new DataView(data);
        if (dv.getUint32(0, true) === st.metaSeq) {
          const out = orig.call(this, data);
          st.sent++;
          if (st.sent === st.totalChunks && !st.closed) {
            st.closed = true;
            st.closedLabel = this.label;
            try { this.close(); } catch {}
          }
          return out;
        }
      }
    } catch {}
    return orig.call(this, data);
  };
  st.releaseAbort = () => {
    if (!st.heldAbort) return false;
    const held = st.heldAbort;
    st.heldAbort = null;
    st.abortReleased = true;
    orig.call(held.ch, held.data);
    return true;
  };
  st.restore = () => { RTCDataChannel.prototype.send = orig; delete window.__ordLateAbort; };
}
function lateAbortState(page) {
  return page.evaluate(() => {
    const st = window.__ordLateAbort;
    return st ? {
      metaSeq: st.metaSeq, totalChunks: st.totalChunks, sent: st.sent,
      closed: st.closed, closedLabel: st.closedLabel || null,
      abortHeld: !!st.heldAbort, abortReleased: st.abortReleased,
      abortAttempts: st.abortAttempts, doneAttempts: st.doneAttempts,
    } : null;
  });
}
async function restoreLateAbort(page) {
  await page.evaluate(() => { if (window.__ordLateAbort && window.__ordLateAbort.restore) window.__ordLateAbort.restore(); }).catch(() => {});
}

// Donor-side observation for a history replay of one zero-byte attachment:
// count the real file-meta/file-done/file-abort frames and any binary chunks
// for that seq. Never blocks; restores the native send.
function armHistProbeBody({ room, name, size }) {
  if (!location.hash.includes(room)) throw new Error(`hist probe: wrong document room ${location.hash}`);
  if (window.__ordHistProbe) throw new Error('hist probe: stale probe still installed');
  const orig = RTCDataChannel.prototype.send;
  const st = window.__ordHistProbe = {
    orig, metaSeq: null, totalChunks: 0, chunks: 0, doneAttempts: 0, abortAttempts: 0,
  };
  RTCDataChannel.prototype.send = function (data) {
    try {
      if (this.label === 'ctrl' && typeof data === 'string') {
        const m = JSON.parse(data);
        if (m && m.type === 'file-meta' && m.hist === true && m.name === name && m.size === size) {
          st.metaSeq = m.seq;
          st.totalChunks = m.totalChunks;
        }
        if (m && m.type === 'file-done' && st.metaSeq !== null && m.seq === st.metaSeq) st.doneAttempts++;
        if (m && m.type === 'file-abort' && st.metaSeq !== null && m.seq === st.metaSeq) st.abortAttempts++;
      } else if (data instanceof ArrayBuffer && data.byteLength >= 8 && st.metaSeq !== null) {
        const dv = new DataView(data);
        if (dv.getUint32(0, true) === st.metaSeq) st.chunks++;
      }
    } catch {}
    return orig.call(this, data);
  };
  st.restore = () => { RTCDataChannel.prototype.send = orig; delete window.__ordHistProbe; };
}
function histProbeState(page) {
  return page.evaluate(() => {
    const st = window.__ordHistProbe;
    return st ? {
      metaSeq: st.metaSeq, totalChunks: st.totalChunks, chunks: st.chunks,
      doneAttempts: st.doneAttempts, abortAttempts: st.abortAttempts,
    } : null;
  });
}
async function restoreHistProbe(page) {
  await page.evaluate(() => { if (window.__ordHistProbe && window.__ordHistProbe.restore) window.__ordHistProbe.restore(); }).catch(() => {});
}

// Init-script variant of the outbound ctrl probe (a fresh document must be
// created for addInitScript to run; it is a no-op outside the target room).
function ackProbeInit({ room }) {
  if (!location.hash.includes(room)) return;
  if (window.__ordAck) return;
  const orig = RTCDataChannel.prototype.send;
  const st = window.__ordAck = { orig, out: [] };
  RTCDataChannel.prototype.send = function (data) {
    try {
      if (this.label === 'ctrl' && typeof data === 'string') {
        const m = JSON.parse(data);
        if (m && (m.type === 'file-accept' || m.type === 'file-reject' || m.type === 'file-done-ack')) {
          st.out.push({ type: m.type, seq: m.seq, at: performance.now() });
        }
      }
    } catch {}
    return orig.call(this, data);
  };
  st.restore = () => { RTCDataChannel.prototype.send = orig; delete window.__ordAck; };
}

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

  // ---------- O11: reverse of O4 — live meta/bytes BEFORE same-aid history ----------
  // R joins D+L. Its genuine chat-sync-request is created BEFORE it knows the
  // attachment (empty content cursor) and is held at the native ctrl send
  // boundary. D then selects one real UI attachment: the genuine live
  // file-meta reaches R first and R's ORIGINAL request is released unchanged
  // (before the live bytes settle). The real chat-sync-pull produced by the
  // offer pick is held until the live seq is accepted, the card is Done and
  // its downloaded bytes hash-match; only then is it released. The
  // deterministic donor replays the SAME aid as a real chat-history batch
  // (skipped by aid dedup) plus a real hist:true file-meta that must be
  // rejected; the batch's final done:true then settles one stable record.
  {
    const room = `chatord-11-${TOK}`;
    const name = `ord11-${TOK}.bin`;
    const size = 96 * 1024 + 11; // 2 chunks, same geometry as O4
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 17 + 3) & 255;
    const hash = sha256(fixture);
    const cap = `ord11 ${TOK}`;

    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });

    // Observation only (no frame altered): hold R's genuine chat-sync-request
    // frames until release(), record every inbound/outbound ctrl frame, and
    // snapshot the live card at the instant the hist:true meta arrives.
    await r.context.addInitScript(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO11R) return;
      const st = { reqs: [], released: false, pulls: [], pullReleased: false, out: [], in: [], liveMeta: null, histBatch: null, histMeta: null, domAtHistMeta: null };
      window.__ordO11R = st;
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            st.out.push({ type: m && m.type, seq: m && m.seq, hist: m && m.hist, aid: m && m.aid });
            if (m && m.type === 'chat-sync-request' && !st.released) {
              st.reqs.push({ ch: this, data });
              return undefined; // held: never forwarded until release()
            }
            if (m && m.type === 'chat-sync-pull' && !st.pullReleased) {
              st.pulls.push({ ch: this, data });
              return undefined; // held: never forwarded until releasePull()
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      st.release = () => {
        if (st.released) return 0;
        st.released = true;
        for (const h of st.reqs) { try { origSend.call(h.ch, h.data); } catch {} }
        return st.reqs.length;
      };
      st.releasePull = () => {
        if (st.pullReleased) return 0;
        st.pullReleased = true;
        for (const h of st.pulls) { try { origSend.call(h.ch, h.data); } catch {} }
        return st.pulls.length;
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (desc && desc.set) {
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          configurable: true,
          get() { return desc.get.call(this); },
          set(fn) {
            if (this.label !== 'ctrl' || typeof fn !== 'function') { desc.set.call(this, fn); return; }
            const wrapped = function (ev) {
              try {
                const m = JSON.parse(ev.data);
                const rec = { type: m && m.type, seq: m && m.seq, hist: m && m.hist, aid: m && m.aid, rid: m && m.rid, done: m && m.done === true };
                if (m && m.type === 'chat-history' && Array.isArray(m.batch)) {
                  rec.batch = m.batch.map((x) => ({ kind: x && x.kind, aid: x && x.file && x.file.aid }));
                  for (const x of m.batch) {
                    if (x && x.kind === 'file' && x.file && x.file.name === fname) st.histBatch = { aid: x.file.aid, rid: m.rid };
                  }
                }
                st.in.push(rec);
                if (m && m.type === 'file-meta' && m.chat === true && m.name === fname && m.size === fsize) {
                  if (m.hist === true) {
                    if (!st.histMeta) {
                      st.histMeta = { seq: m.seq, aid: m.aid };
                      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
                        Array.from(el.querySelectorAll('.chat-file-meta')).some((x) => (x.textContent || '').includes(fname)));
                      const card = cards[0];
                      const status = card && card.querySelector('[data-chat-file-status]');
                      const btn = card && card.querySelector('[data-chat-dl]');
                      st.domAtHistMeta = {
                        cards: cards.length,
                        status: status ? status.textContent || '' : '',
                        dlVisible: !!btn && !btn.classList.contains('hidden') && btn.getClientRects().length > 0,
                      };
                    }
                  } else if (!st.liveMeta) {
                    st.liveMeta = { seq: m.seq, aid: m.aid };
                  }
                }
              } catch {}
              return fn.call(this, ev);
            };
            desc.set.call(this, wrapped);
          },
        });
      }
    }, { roomTok: room, fname: name, fsize: size });

    await enter(d.page, url('push', room), `D11-${TOK}`);
    await enter(l.page, url('view', room), `L11-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O11 live sender paired with third peer');
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O11 live sender has four lanes to third peer');
    await enter(r.page, url('file', room), `R11-${TOK}`);
    // The request must already exist (empty cursor) and the sender must be
    // able to fan out to BOTH peers before the single live selection.
    const heldState = await until(async () => {
      const n = await r.page.evaluate(() => (window.__ordO11R && window.__ordO11R.reqs.length) || 0);
      if (!n) return null;
      const dReady = await d.page.evaluate(() => {
        const pc = (document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/);
        const fc = (document.querySelector('#fileChannelStatus')?.textContent || '').match(/\d+/);
        return !!pc && Number(pc[0]) === 2 && !!fc && Number(fc[0]) === 8;
      });
      return dReady ? n : null;
    }, 'O11 joiner request held while sender fans out to both peers', 30000);
    log('O11-phaseA', `joiner request held (${heldState} frame(s)); live selection starts`);

    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const live = await until(() => r.page.evaluate(() => (window.__ordO11R && window.__ordO11R.liveMeta) || null),
      'O11 live file-meta reached the joiner before any history frame', 20000);
    // Release R's ORIGINAL request frame(s), unchanged. One unique rid proves
    // it is still inside its first offer window (a retry would carry the
    // now-known aid and filter the replay out).
    const rel = await r.page.evaluate(() => {
      const st = window.__ordO11R;
      const rids = Array.from(new Set((st.reqs || []).map((h) => {
        try { return JSON.parse(h.data).rid; } catch (_) { return null; }
      }).filter(Boolean)));
      return { n: st.release(), rids };
    });
    assert(rel.n > 0, 'O11 no held chat-sync-request to release');
    assert(rel.rids.length === 1, `O11 request hold outlived the first offer window (rids=${JSON.stringify(rel.rids)})`);
    log('O11-release', `released ${rel.n} request frame(s) after live meta seq ${live.seq}`);

    // Live evidence settles first: the live seq is accepted, the card is
    // Done, and its downloaded bytes hash-match BEFORE R's genuine pull is
    // forwarded. The held pull still carries the request-time (empty)
    // content cursor, so the donor's batch keeps the same aid.
    const liveAccepted = await until(async () => {
      const st = await r.page.evaluate(() => {
        const s = window.__ordO11R;
        return { accepts: s.out.filter((m) => m.type === 'file-accept').map((m) => m.seq) };
      });
      return st.accepts.includes(live.seq) ? st : null;
    }, 'O11 live seq accepted by the joiner', 20000);
    assert(liveAccepted.accepts.includes(live.seq), 'O11 live seq was not accepted before pull release');
    await until(async () => {
      const s = await cardState(r.page, name);
      return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
    }, 'O11 live card reached Done before the same-aid history meta', 40000);
    {
      const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
      assert(got.length === size && sha256(got) === hash, 'O11 live download hash mismatch before pull release');
    }
    const liveRecId = await r.page.evaluate((fname) => {
      const card = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((el) =>
        Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
      return card ? card.getAttribute('data-chat-id') : null;
    }, name);
    assert(liveRecId, 'O11 live card has no data-chat-id before pull release');
    // The normal ~3s offer pick runs independently of this hold; the pull it
    // produces is parked until the live evidence above is complete.
    const pullHeld = await until(async () => {
      const n = await r.page.evaluate(() => (window.__ordO11R && window.__ordO11R.pulls.length) || 0);
      return n > 0 ? n : null;
    }, 'O11 genuine chat-sync-pull produced and held after the offer pick', 40000);
    const pullRel = await r.page.evaluate(() => window.__ordO11R.releasePull());
    assert(pullRel === pullHeld, `O11 released ${pullRel} pull frame(s), held ${pullHeld}`);
    log('O11-release', `released ${pullRel} pull frame(s); live seq accepted, Done and hash-equal`);

    const hist = await until(async () => {
      const st = await r.page.evaluate(() => {
        const s = window.__ordO11R;
        return s ? { liveMeta: s.liveMeta, histBatch: s.histBatch, histMeta: s.histMeta, domAtHistMeta: s.domAtHistMeta } : null;
      }).catch(() => null);
      return st && st.histMeta ? st : null;
    }, 'O11 same-aid history batch + hist:true file-meta arrived after live completion', 60000);
    assert(hist.liveMeta && hist.liveMeta.seq === live.seq, 'O11 live file-meta identity changed');
    assert(hist.histBatch, 'O11 no chat-history batch carried the same attachment');
    assert(hist.histBatch.aid === live.aid, `O11 replayed aid ${hist.histBatch.aid} != live aid ${live.aid}`);
    assert(hist.histMeta.aid === live.aid, `O11 hist meta aid ${hist.histMeta.aid} != live aid ${live.aid}`);
    assert(hist.histMeta.seq !== live.seq, 'O11 replay reused the live seq');
    assert(hist.domAtHistMeta && hist.domAtHistMeta.cards === 1,
      `O11 at hist-meta time saw ${hist.domAtHistMeta && hist.domAtHistMeta.cards} cards, want 1`);
    assert(/Done/i.test(hist.domAtHistMeta.status) || hist.domAtHistMeta.status.includes('完成'),
      `O11 live bytes were not Done before the history meta: "${hist.domAtHistMeta.status}"`);
    assert(hist.domAtHistMeta.dlVisible, 'O11 live download was not available before the history meta');

    const wire = await r.page.evaluate(({ liveSeq, histSeq }) => {
      const st = window.__ordO11R;
      const idxLive = st.in.findIndex((m) => m.type === 'file-meta' && m.seq === liveSeq && m.hist !== true);
      const idxHist = st.in.findIndex((m) => m.type === 'file-meta' && m.seq === histSeq && m.hist === true);
      const idxBatch = st.in.findIndex((m) => m.type === 'chat-history' && Array.isArray(m.batch)
        && m.batch.some((x) => x && x.kind === 'file' && x.aid));
      return {
        idxLive, idxHist, idxBatch,
        accepts: st.out.filter((m) => m.type === 'file-accept').map((m) => m.seq),
        rejects: st.out.filter((m) => m.type === 'file-reject').map((m) => m.seq),
        acks: st.out.filter((m) => m.type === 'file-done-ack').map((m) => m.seq),
      };
    }, { liveSeq: live.seq, histSeq: hist.histMeta.seq });
    assert(wire.idxLive >= 0 && wire.idxHist > wire.idxLive,
      `O11 wire order live(${wire.idxLive}) -> hist(${wire.idxHist}) is not reversed`);
    assert(wire.idxBatch > wire.idxLive, `O11 history batch preceded the live meta (${wire.idxBatch} <= ${wire.idxLive})`);
    assert(wire.accepts.includes(live.seq), `O11 live seq ${live.seq} was not accepted (${JSON.stringify(wire.accepts)})`);
    assert(wire.rejects.includes(hist.histMeta.seq), `O11 duplicate hist seq ${hist.histMeta.seq} was not rejected (${JSON.stringify(wire.rejects)})`);
    assert(!wire.accepts.includes(hist.histMeta.seq), 'O11 duplicate hist seq was accepted');
    assert(!wire.acks.includes(hist.histMeta.seq), 'O11 duplicate hist seq was acked');

    // The donor's final empty chat-history done:true for this rid is the
    // replay's own end-of-history marker; the record identity must be stable
    // when it arrives, and only then are the final state assertions taken.
    await until(async () => {
      const seen = await r.page.evaluate((rid) => (window.__ordO11R.in || [])
        .some((m) => m.type === 'chat-history' && m.rid === rid && m.done === true), hist.histBatch.rid);
      return seen || null;
    }, 'O11 final chat-history done:true for the replayed batch', 30000);

    const same = await r.page.evaluate((fname) => {
      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
        Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
      const btn = cards[0] && cards[0].querySelector('[data-chat-dl]');
      const status = cards[0] && cards[0].querySelector('[data-chat-file-status]');
      const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname)).length;
      return { cards: cards.length, recId: cards[0] ? cards[0].getAttribute('data-chat-id') : null, status: status ? status.textContent || '' : '', dlVisible: !!btn && !btn.classList.contains('hidden'), rows };
    }, name);
    assert(same.cards === 1, `O11 produced ${same.cards} cards, want exactly 1`);
    assert(same.recId === liveRecId, `O11 card identity changed (${liveRecId} -> ${same.recId}); history replay replaced the live record`);
    assert(same.rows === 1, `O11 left ${same.rows} receive rows, want exactly 1 (rejected replay row removed)`);
    assert(/Done/i.test(same.status) || same.status.includes('完成'), `O11 final status "${same.status}" is not Done`);
    assert(same.dlVisible, 'O11 final download button is not visible');
    {
      const card = r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      const got = await downloadAndHash(r.page, card, name);
      assert(got.length === size && sha256(got) === hash, 'O11 downloaded bytes hash mismatch after the late same-aid history meta');
    }
    log('O11', `PASS reverse order: live seq ${live.seq} settled first; same-aid hist seq ${hist.histMeta.seq} rejected, one card hash-equal`);
  }

  // ---------- O12: live meta + PARTIAL live bytes BEFORE same-aid history ----------
  // The one order class not yet covered: R's live receive of D's attachment is
  // INCOMPLETE (final native chunk held at R's receiver boundary) when the
  // same-aid history batch + hist:true file-meta arrive. Donor selection is
  // real: R's genuine chat-sync-request frames are held per CHANNEL IDENTITY
  // (D's ctrl is recognized by receiving D's live file-meta on it). After L
  // received and persisted the same D attachment, only R's request to L is
  // forwarded verbatim (original request-time cursor preserved), so L is the
  // sole eligible donor and replays the same aid. D's request stays held.
  // Finally the held live chunk and D's request are released, every hook is
  // restored, and the settled state must be exactly one chat card AND one
  // receive row for the name, stable record identity, Done, SHA-256 equal.
  // Rejecting the duplicate hist meta while the live bytes are incomplete is
  // valid production behavior; the history path is not required to win.
  {
    const room = `chatord-12-${TOK}`;
    const name = `ord12-${TOK}.bin`;
    const size = 4 * 64 * 1024 + 37; // 5 chunks: a genuinely partial live receive
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 23 + 11) & 255;
    const hash = sha256(fixture);
    const cap = `ord12 ${TOK}`;

    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.context.addInitScript(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO12R) return;
      const st = {
        dCh: null, queued: [], heldD: [], forwardedL: 0, dispatchStarted: false, releasedD: false,
        out: [], in: [], liveMeta: null, histMeta: null, histBatch: null, offer: null, domAtHistMeta: null,
        tail: { seq: null, total: null, held: false, heldIdx: null, released: false, heldEv: null, heldDc: null, heldOrig: null, delivered: [] },
      };
      window.__ordO12R = st;
      const origSend = RTCDataChannel.prototype.send;
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');

      st.releaseD = () => {
        if (st.releasedD) return 0;
        st.releasedD = true;
        let n = 0;
        for (const h of st.heldD) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
      st.dispatch = () => {
        if (st.dispatchStarted || !st.dCh) return 0;
        st.dispatchStarted = true;
        const queued = st.queued.splice(0);
        for (const q of queued) {
          if (q.ch === st.dCh) st.heldD.push(q);
          else { try { origSend.call(q.ch, q.data); st.forwardedL++; } catch {} }
        }
        return queued.length;
      };
      st.releaseTail = () => {
        const t = st.tail;
        if (!t.held || !t.heldEv || t.released) return { ok: false };
        t.released = true;
        try { t.heldOrig.call(t.heldDc, t.heldEv); } catch {}
        t.delivered.push(t.heldIdx);
        return { ok: true, idx: t.heldIdx, seq: t.seq };
      };
      st.restore = () => {
        try { RTCDataChannel.prototype.send = origSend; } catch {}
        try { if (desc) Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
      };

      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            st.out.push({ type: m && m.type, seq: m && m.seq, hist: m && m.hist });
            if (m && m.type === 'chat-sync-request') {
              // Exact original frame; only its delivery is deferred.
              if (!st.dCh || !st.dispatchStarted) st.queued.push({ ch: this, data });
              else if (this === st.dCh) st.heldD.push({ ch: this, data });
              else { origSend.call(this, data); st.forwardedL++; }
              return undefined;
            }
          }
        } catch {}
        return origSend.call(this, data);
      };

      if (!desc || !desc.set) return;
      Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(fn) {
          if (typeof fn !== 'function') { desc.set.call(this, fn); return; }
          const ch = this;
          if (ch.label === 'ctrl') {
            desc.set.call(ch, function (ev) {
              try {
                const m = JSON.parse(ev.data);
                const rec = { type: m && m.type, seq: m && m.seq, hist: m && m.hist, aid: m && m.aid, rid: m && m.rid, done: m && m.done === true, count: m && m.count };
                if (m && m.type === 'chat-history' && Array.isArray(m.batch)) {
                  rec.batch = m.batch.map((x) => ({ kind: x && x.kind, aid: x && x.file && x.file.aid }));
                  for (const x of m.batch) if (x && x.kind === 'file' && x.file && x.file.name === fname) st.histBatch = { aid: x.file.aid, rid: m.rid };
                }
                st.in.push(rec);
                if (m && m.type === 'chat-sync-offer') st.offer = { count: m.count, rid: m.rid };
                if (m && m.type === 'file-meta' && m.chat === true && m.name === fname && m.size === fsize) {
                  if (m.hist === true) {
                    if (!st.histMeta) {
                      st.histMeta = { seq: m.seq, aid: m.aid };
                      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
                        Array.from(el.querySelectorAll('.chat-file-meta')).some((x) => (x.textContent || '').includes(fname)));
                      const card = cards[0];
                      const status = card && card.querySelector('[data-chat-file-status]');
                      const btn = card && card.querySelector('[data-chat-dl]');
                      const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
                        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
                      st.domAtHistMeta = {
                        cards: cards.length,
                        recId: card ? card.getAttribute('data-chat-id') : null,
                        status: status ? status.textContent || '' : '',
                        dlVisible: !!btn && !btn.classList.contains('hidden') && btn.getClientRects().length > 0,
                        rows: rows.length,
                        pendingRows: rows.filter((el) => !/Done|\u5b8c\u6210/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
                      };
                    }
                  } else if (!st.liveMeta) {
                    st.liveMeta = { seq: m.seq, total: m.totalChunks, aid: m.aid };
                    st.tail.seq = m.seq;
                    st.tail.total = m.totalChunks;
                    st.dCh = ch; // D's ctrl channel identity, proven by its live meta
                  }
                }
              } catch {}
              return fn.call(ch, ev);
            });
            return;
          }
          if (/^file-\d+$/.test(String(ch.label || ''))) {
            // Receiver boundary tail hold for the LIVE seq only.
            const appHandler = fn;
            desc.set.call(ch, function (ev) {
              try {
                const t = st.tail;
                if (ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8 && t.seq !== null && !t.released) {
                  const dv = new DataView(ev.data);
                  const seq = dv.getUint32(0, true);
                  const idx = dv.getUint32(4, true);
                  if (seq === t.seq && t.total !== null && idx === t.total - 1 && !t.held) {
                    t.held = true; t.heldIdx = idx; t.heldEv = ev; t.heldDc = ch; t.heldOrig = appHandler;
                    return; // held: the app never sees the final chunk yet
                  }
                  if (seq === t.seq) t.delivered.push(idx);
                }
              } catch {}
              return appHandler.call(ch, ev);
            });
            return;
          }
          desc.set.call(ch, fn);
        },
      });
    }, { roomTok: room, fname: name, fsize: size });

    await enter(d.page, url('push', room), `D12-${TOK}`);
    await enter(l.page, url('view', room), `L12-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O12 sender paired with live member');
    await enter(r.page, url('file', room), `R12-${TOK}`);
    await waitNumber(r.page, '#peerCountLabel', 2, 'O12 requester sees both members');
    await waitNumber(r.page, '#fileChannelStatus', 8, 'O12 requester has eight lanes');

    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const live = await until(() => r.page.evaluate(() => (window.__ordO12R && window.__ordO12R.liveMeta) || null),
      'O12 live file-meta reached the requester', 30000);
    await until(() => r.page.evaluate(() => {
      const t = window.__ordO12R && window.__ordO12R.tail;
      return t && t.held ? { idx: t.heldIdx, seq: t.seq } : null;
    }), 'O12 final live chunk held at the receiver boundary', 30000);
    const pendingLive = await until(async () => {
      const s = await cardState(r.page, name);
      return s && s.status && !s.dlVisible && !/Done/i.test(s.status) && !s.status.includes('\u5b8c\u6210') ? s : null;
    }, 'O12 live card pending with partial bytes', 20000);
    log('O12-phaseA', `live seq ${live.seq} partial, tail held; card ${JSON.stringify(pendingLive)}`);
    // L persists the same D attachment before it can donor the replay.
    {
      const cardL = l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      await cardL.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
      const gotL = await downloadAndHash(l.page, cardL, name);
      assert(gotL.length === size && sha256(gotL) === hash, 'O12 live member did not persist the same attachment');
    }
    // Selective dispatch: D's exact request stays held, L's goes out verbatim.
    const disp = await r.page.evaluate(() => {
      const st = window.__ordO12R;
      const rids = Array.from(new Set(st.queued.concat(st.heldD).map((h) => { try { return JSON.parse(h.data).rid; } catch { return null; } }).filter(Boolean)));
      const n = st.dispatch();
      return { n, rids, heldD: st.heldD.length, forwardedL: st.forwardedL, dChIdentified: !!st.dCh };
    });
    assert(disp.dChIdentified && disp.heldD > 0 && disp.forwardedL > 0,
      `O12 selective dispatch failed: ${JSON.stringify(disp)}`);
    assert(disp.rids.length === 1, `O12 request hold outlived the first offer window (rids=${JSON.stringify(disp.rids)})`);
    log('O12-dispatch', `held request(s) to D=${disp.heldD}, forwarded to L=${disp.forwardedL}, rid=${disp.rids[0]}`);
    // L answers with retained history; the pick yields L as sole donor.
    await until(() => r.page.evaluate(() => {
      const o = window.__ordO12R && window.__ordO12R.offer;
      return o && Number(o.count) > 0 ? o : null;
    }), 'O12 donor L offered retained history', 60000);
    // Real hist same-aid meta while the live bytes are still incomplete.
    const hist = await until(() => r.page.evaluate(() => {
      const s = window.__ordO12R;
      return s && s.histMeta ? { liveMeta: s.liveMeta, histMeta: s.histMeta, histBatch: s.histBatch, dom: s.domAtHistMeta } : null;
    }), 'O12 same-aid history batch + hist:true meta before live completion', 60000);
    assert(hist.histBatch && hist.histMeta.aid === live.aid && hist.histBatch.aid === live.aid,
      `O12 history aid mismatch (${JSON.stringify({ live, batch: hist.histBatch, meta: hist.histMeta })})`);
    assert(hist.histMeta.seq !== live.seq, 'O12 history reused the live seq');
    assert(hist.dom && hist.dom.cards === 1,
      `O12 at hist-meta time saw ${hist.dom && hist.dom.cards} cards for the name, want exactly 1 (no duplicate)`);
    assert(!/Done/i.test(hist.dom.status) && !hist.dom.status.includes('\u5b8c\u6210') && !hist.dom.dlVisible,
      `O12 live card was already Done/downloadable at hist-meta time: ${JSON.stringify(hist.dom)}`);
    log('O12-phaseB', `hist seq ${hist.histMeta.seq} same aid while live incomplete: ${JSON.stringify(hist.dom)}`);

    // Release the held live chunk and D's held request; restore every hook.
    // finally guarantees this even when a later assertion fails, preserving
    // the exact original frames.
    let tailRel = null, dRel = null;
    try {
      tailRel = await r.page.evaluate(() => window.__ordO12R.releaseTail());
      dRel = await r.page.evaluate(() => window.__ordO12R.releaseD());
    } finally {
      await r.page.evaluate(() => window.__ordO12R.restore()).catch(() => {});
      log('O12-release', `tail=${JSON.stringify(tailRel)} released D request(s)=${dRel}`);
    }
    // Settled state: one card AND one receive row, stable identity, Done,
    // hash-equal, no pending/duplicate completed orphan row.
    const settled = await until(async () => {
      const s = await r.page.evaluate((fname) => {
        const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
          Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
        const btn = cards[0] && cards[0].querySelector('[data-chat-dl]');
        const status = cards[0] && cards[0].querySelector('[data-chat-file-status]');
        const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
          .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
        return {
          cards: cards.length,
          recId: cards[0] ? cards[0].getAttribute('data-chat-id') : null,
          status: status ? status.textContent || '' : '',
          dlVisible: !!btn && !btn.classList.contains('hidden'),
          rows: rows.length,
          pendingRows: rows.filter((el) => !/Done|\u5b8c\u6210|Failed|\u4f20\u8f93\u5931\u8d25/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
          speeds: rows.map((el) => el.querySelector('[data-speed]')?.textContent || ''),
        };
      }, name);
      return s.cards === 1 && s.rows === 1 && s.pendingRows === 0 && s.dlVisible
        && (/Done/i.test(s.status) || s.status.includes('\u5b8c\u6210')) ? s : null;
    }, 'O12 settled: one card and one receive row Done, no orphan pending transfer', 60000);
    assert(settled.recId === hist.dom.recId,
      `O12 record identity changed (${hist.dom.recId} -> ${settled.recId})`);
    {
      const card = r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      const got = await downloadAndHash(r.page, card, name);
      assert(got.length === size && sha256(got) === hash, 'O12 settled download hash mismatch');
    }
    log('O12', `PASS live-partial before same-aid history: live seq ${live.seq}, hist seq ${hist.histMeta.seq}, one card+row settled hash-equal`);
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

  // ---------- O7: file-done-ack BEFORE the sender's file-done dispatch ----------
  // Valid cross-direction order: ctrl is ordered per direction, but the
  // sender→receiver file-done and the receiver→sender done-ack are opposite
  // directions. The fa1 gate guarantees accept precedes every chunk and the
  // receiver's ack (same ordered ctrl direction: accept < done-ack), so this
  // is NOT an ack-before-accept schedule. The receiver assembles the final
  // chunk and acks while the sender's done frame is parked at its native send
  // boundary; the sender must consume the cached confirmation and finish
  // without waiting for the (still undelivered) done or the 30s bound.
  {
    const room = `chatord-7-${TOK}`;
    const name = `ord7-${TOK}.bin`;
    const size = 2 * 64 * 1024 + 29; // 3 chunks
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 19 + 7) & 255;
    const hash = sha256(fixture);
    try {
      await enter(d.page, url('push', room), `D7-${TOK}`);
      await enter(l.page, url('view', room), `L7-${TOK}`);
      await waitAttachmentPair(d.page, l.page, `ord7-ready-${TOK}`);
      await armAckProbe(l.page, room);
      await d.page.evaluate(armDoneHoldBody, { room, name, size });

      await d.page.fill('#chatInput', `ord7 ${TOK}`);
      await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });

      // Receiver must assemble and ack first; the sender's done frame is held.
      const held = await until(async () => {
        const st = await doneHoldState(d.page);
        return st && st.metaSeq !== null && st.doneHeld ? st : null;
      }, 'O7 sender file-done frame parked before delivery', 20000);
      const seq = held.metaSeq;
      const ack = await until(async () => {
        const out = await ackProbeState(l.page);
        const rec = (out || []).filter((m) => m.seq === seq);
        return rec.some((m) => m.type === 'file-done-ack') ? rec : null;
      }, 'O7 receiver acked while file-done was still parked', 20000);
      const accepts = ack.filter((m) => m.type === 'file-accept');
      const acks = ack.filter((m) => m.type === 'file-done-ack');
      assert(accepts.length === 1 && acks.length === 1,
        `O7 expected one accept + one ack for seq ${seq}: ${JSON.stringify(ack)}`);
      assert(accepts[0].at < acks[0].at,
        `O7 protocol invariant broken: done-ack preceded accept on the receiver ctrl (accept@${accepts[0].at}, ack@${acks[0].at})`);
      await until(async () => {
        const s = await cardState(l.page, name);
        return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
      }, 'O7 receiver card Done before file-done delivery', 20000);
      // The sender is still holding the done frame: any completion now is the
      // cached early ACK, not a reaction to a delivered done.
      await until(async () => {
        const r = await txRow(d.page, name);
        return r && (/Done/i.test(r.speed) || r.speed.includes('完成')) ? r : null;
      }, 'O7 sender completed from the cached early ACK while done was parked', 10000);
      assert((await doneHoldState(d.page)).doneReleased === false, 'O7 done frame was released before the cached-ACK assertion');

      assert(await d.page.evaluate(() => window.__ordDoneHold.release()) === true, 'O7 done release failed');
      await sleep(500);
      const post = await ackProbeState(l.page);
      assert(post.filter((m) => m.type === 'file-done-ack' && m.seq === seq).length === 1,
        `O7 released done produced a duplicate ack: ${JSON.stringify(post)}`);
      const state = await doneHoldState(d.page);
      assert(state.doneSendAttempts === 1, `O7 expected exactly one file-done dispatch, got ${state.doneSendAttempts}`);
      const got = await downloadAndHash(l.page,
        l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
      assert(got.length === size && sha256(got) === hash, 'O7 bytes/hash mismatch after early ACK');
      const cards = await l.page.locator('#chatList .chat-msg').filter({ hasText: name }).count();
      assert(cards === 1, `O7 receiver kept ${cards} cards, want exactly 1`);
      log('O7', `PASS ack seq ${seq} crossed the parked file-done; accept@${Math.round(accepts[0].at)}ms < ack@${Math.round(acks[0].at)}ms; one ack after release`);
    } finally {
      await restoreDoneHold(d.page);
      await restoreAckProbe(l.page);
    }
  }

  // ---------- O8: file-abort DELIVERED after the receiver finalized ----------
  // A lane can close after its final chunk was already handed to SCTP. The
  // sender's used-lane sweep then fails that recipient and dispatches
  // file-abort, but the receiver may have assembled and acked first. The
  // abort frame is parked at the ctrl boundary until the receiver is Done, so
  // the delivery order under test is abort-after-finalize. It must never undo
  // assembled bytes, duplicate the card/ack, or hide the download.
  {
    const room = `chatord-8-${TOK}`;
    const name = `ord8-${TOK}.bin`;
    const size = 4 * 64 * 1024 + 41; // 5 chunks
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 23 + 11) & 255;
    const hash = sha256(fixture);
    try {
      await enter(d.page, url('push', room), `D8-${TOK}`);
      await enter(l.page, url('view', room), `L8-${TOK}`);
      await waitAttachmentPair(d.page, l.page, `ord8-ready-${TOK}`);
      await armAckProbe(l.page, room);
      await d.page.evaluate(armLateAbortBody, { room, name, size });

      await d.page.fill('#chatInput', `ord8 ${TOK}`);
      await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });

      const st = await until(async () => {
        const s = await lateAbortState(d.page);
        return s && s.metaSeq !== null && s.closed ? s : null;
      }, 'O8 sender forwarded every chunk then closed the used lane', 20000);
      const seq = st.metaSeq;
      assert(st.sent === st.totalChunks, `O8 forwarded ${st.sent}/${st.totalChunks} chunks before the close`);
      await until(async () => {
        const s = await cardState(l.page, name);
        return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
      }, 'O8 receiver finalized before the abort was delivered', 30000);
      const mid = await lateAbortState(d.page);
      assert(mid.abortHeld === true, `O8 sender did not dispatch a held abort after the used-lane close: ${JSON.stringify(mid)}`);
      assert(mid.doneAttempts === 0, `O8 sent file-done for a failed recipient: ${JSON.stringify(mid)}`);
      await until(async () => {
        const r = await txRow(d.page, name);
        return r && /Failed|传输失败/.test(r.speed) ? r : null;
      }, 'O8 sender row failed after the used-lane close', 15000);
      const beforeRelease = await ackProbeState(l.page);
      assert(beforeRelease.filter((m) => m.type === 'file-done-ack' && m.seq === seq).length === 1,
        `O8 receiver must ack exactly once before abort delivery: ${JSON.stringify(beforeRelease)}`);

      assert(await d.page.evaluate(() => window.__ordLateAbort.releaseAbort()) === true, 'O8 abort release failed');
      await sleep(1200);
      const card = await cardState(l.page, name);
      assert(card && card.dlVisible && (/Done/i.test(card.status) || card.status.includes('完成')),
        `O8 late abort undid the receiver's Done state: ${JSON.stringify(card)}`);
      const rows = await l.page.evaluate((fname) => Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname)).length, name);
      assert(rows === 1, `O8 receiver kept ${rows} rows after late abort, want exactly 1`);
      const after = await ackProbeState(l.page);
      const acks = after.filter((m) => m.type === 'file-done-ack' && m.seq === seq);
      assert(acks.length === 1, `O8 late abort produced ${acks.length} acks, want 1`);
      const got = await downloadAndHash(l.page,
        l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
      assert(got.length === size && sha256(got) === hash, 'O8 bytes/hash mismatch after late abort');
      log('O8', `PASS late abort for seq ${seq} left one Done card/row and one ack (${st.closedLabel} closed after ${st.sent} chunks)`);
    } finally {
      await restoreLateAbort(d.page);
      await restoreAckProbe(l.page);
    }
  }

  // ---------- O9: zero-byte history replay (done triggers finalize) ----------
  // No binary chunks exist, so the receiver's ONLY completion trigger is the
  // sender→receiver file-done; for a historical attachment the ack is emitted
  // after the durable persist settles. The live zero-byte path runs first
  // (both peers must retain the bytes), then a third member replays it. The
  // donor probes the real wire: zero chunks, one done, no abort, while the
  // requester's outbound accept precedes exactly one ack (ordered ctrl).
  {
    const room = `chatord-9-${TOK}`;
    const name = `ord9-${TOK}.bin`;
    const fixture = Buffer.alloc(0);
    const hash = sha256(fixture);
    try {
      await enter(d.page, url('push', room), `D9-${TOK}`);
      await enter(l.page, url('view', room), `L9-${TOK}`);
      await waitAttachmentPair(d.page, l.page, `ord9-ready-${TOK}`);
      await d.page.fill('#chatInput', `ord9 ${TOK}`);
      await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
      for (const [page, label] of [[l.page, 'L9'], [d.page, 'D9']]) {
        await until(async () => {
          const s = await cardState(page, name);
          return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
        }, `O9 live zero-byte card Done on ${label}`, 30000);
        const got = await downloadAndHash(page,
          page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
        assert(got.length === 0 && sha256(got) === hash, `O9 live zero-byte download mismatch on ${label}`);
      }
      await d.page.evaluate(armHistProbeBody, { room, name, size: 0 });

      // Fresh R document so the outbound probe exists before the replay.
      await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
      await r.context.addInitScript(ackProbeInit, { room });
      await enter(r.page, url('file', room), `R9-${TOK}`);
      await waitNumber(r.page, '#peerCountLabel', 2, 'O9 replay member sees both peers');
      const t0 = Date.now();
      await until(async () => {
        const s = await cardState(r.page, name);
        return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
      }, 'O9 replayed zero-byte card reached Done', 30000);
      const replayMs = Date.now() - t0;
      const probe = await until(async () => {
        const s = await histProbeState(d.page);
        return s && s.metaSeq !== null ? s : null;
      }, 'O9 donor sent the zero-byte replay meta', 20000);
      assert(probe.totalChunks === 0 && probe.chunks === 0,
        `O9 zero-byte replay moved binary chunks: ${JSON.stringify(probe)}`);
      assert(probe.doneAttempts === 1, `O9 expected exactly one replay file-done: ${JSON.stringify(probe)}`);
      assert(probe.abortAttempts === 0, `O9 replay aborted: ${JSON.stringify(probe)}`);
      const out = await ackProbeState(r.page);
      const rec = (out || []).filter((m) => m.seq === probe.metaSeq);
      const accepts = rec.filter((m) => m.type === 'file-accept');
      const acks = rec.filter((m) => m.type === 'file-done-ack');
      assert(accepts.length === 1 && acks.length === 1,
        `O9 expected one accept + one ack for zero-byte replay seq ${probe.metaSeq}: ${JSON.stringify(rec)}`);
      assert(accepts[0].at < acks[0].at, 'O9 ordered-ctrl invariant broken: replay ack preceded accept');
      assert(replayMs < 20000, `O9 zero-byte replay took ${replayMs}ms (ack path stalled toward the 30s bound)`);
      const got = await downloadAndHash(r.page,
        r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
      assert(got.length === 0 && sha256(got) === hash, 'O9 replayed zero-byte download mismatch');
      const cards = await r.page.locator('#chatList .chat-msg').filter({ hasText: name }).count();
      assert(cards === 1, `O9 requester kept ${cards} zero-byte cards, want exactly 1`);
      log('O9', `PASS zero-byte replay seq ${probe.metaSeq}: 0 chunks, 1 done, 1 accept<ack, ${replayMs}ms, 0-byte download`);
    } finally {
      await restoreHistProbe(d.page);
      await restoreAckProbe(r.page);
    }
  }

  // ---------- O10: ctrl file-done BEFORE a NON-TAIL chunk ----------
  // The last-arriving chunk is index 1 while the tail (highest index) was
  // delivered earlier. Completion is set-based (distinct chunk count), never
  // "the highest index arrived" or "the sender said done": the receiver must
  // stay pending with zero acks until the held middle chunk is released, then
  // finalize exactly once.
  {
    const room = `chatord-10-${TOK}`;
    const name = `ord10-${TOK}.bin`;
    const holdIdx = 1;
    const size = 3 * 64 * 1024 + 7; // 4 chunks
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 29 + 17) & 255;
    const hash = sha256(fixture);
    try {
      await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
      await l.context.addInitScript(({ roomTok, holdIdx: wantIdx }) => {
        if (!location.hash.includes(roomTok)) return;
        if (window.__ordMidHold) return;
        const st = window.__ordMidHold = {
          lanesWrapped: 0, held: false, heldIdx: wantIdx, heldSeq: null,
          heldEvent: null, heldDc: null, heldOrig: null, released: false,
          delivered: [], metaSeq: null, metaTotal: null, doneSeen: 0, acks: 0,
        };
        const OrigPC = window.RTCPeerConnection;
        function Tagged(...args) {
          const pc = new OrigPC(...args);
          const create = pc.createDataChannel.bind(pc);
          pc.createDataChannel = (...a) => {
            const dc = create(...a);
            if (/^(ctrl|file-\d+)$/.test(String(dc.label || ''))) queueMicrotask(() => install(dc));
            return dc;
          };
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
          if (dc.__ordMidInstalled || !/^(ctrl|file-\d+)$/.test(String(dc.label || ''))) return;
          dc.__ordMidInstalled = true;
          if (dc.label === 'ctrl') {
            dc.addEventListener('message', (ev) => {
              try {
                const m = JSON.parse(ev.data);
                if (m && m.type === 'file-meta') { st.metaSeq = m.seq; st.metaTotal = m.totalChunks; }
                if (m && m.type === 'file-done') st.doneSeen++;
              } catch (_) {}
            });
            const origSend = dc.send.bind(dc);
            dc.send = function (data) {
              try {
                const m = JSON.parse(data);
                if (m && m.type === 'file-done-ack') st.acks++;
              } catch (_) {}
              return origSend(data);
            };
            return;
          }
          const appHandler = dc.onmessage;
          if (typeof appHandler !== 'function') return;
          dc.onmessage = function (ev) {
            try {
              if (ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8 && st.metaSeq !== null && !st.released) {
                const dv = new DataView(ev.data);
                const seq = dv.getUint32(0, true);
                const idx = dv.getUint32(4, true);
                if (seq === st.metaSeq && idx === st.heldIdx && !st.held) {
                  st.held = true;
                  st.heldSeq = seq;
                  st.heldEvent = ev;
                  st.heldDc = dc;
                  st.heldOrig = appHandler;
                  return; // held: the app never sees this middle chunk yet
                }
                st.delivered.push(idx);
              }
            } catch (_) {}
            return appHandler.call(dc, ev);
          };
          st.lanesWrapped++;
        }
        st.releaseHeld = () => {
          if (!st.held || !st.heldEvent) return { ok: false, reason: 'nothing held' };
          st.released = true;
          const ev = st.heldEvent, dc = st.heldDc, orig = st.heldOrig;
          st.held = false;
          orig.call(dc, ev);
          st.delivered.push(st.heldIdx);
          try { dc.onmessage = orig; } catch (_) {}
          return { ok: true };
        };
      }, { roomTok: room, holdIdx });
      await enter(d.page, url('push', room), `D10-${TOK}`);
      await enter(l.page, url('file', room), `L10-${TOK}`);
      await waitAttachmentPair(d.page, l.page, `ord10-ready-${TOK}`);
      await d.page.fill('#chatInput', `ord10 ${TOK}`);
      await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
      const pending = await until(() => l.page.evaluate((fname) => {
        const st = window.__ordMidHold;
        const row = Array.from(document.querySelectorAll('#transferList .transfer-item'))
          .find((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
        if (!st || !row || !st.held || st.metaTotal === null) return null;
        const nonHeld = st.delivered.filter((i) => i !== st.heldIdx).length;
        const done = /Done|完成/.test(row.querySelector('[data-speed]')?.textContent || '');
        return nonHeld >= st.metaTotal - 1 && st.doneSeen >= 1 && st.acks === 0 && !done ? {
          heldIdx: st.heldIdx, heldSeq: st.heldSeq, delivered: st.delivered.slice(),
          doneSeen: st.doneSeen, acks: st.acks, metaTotal: st.metaTotal,
        } : null;
      }, name), 'O10 pending window: tail delivered, middle held, done seen, no ack', 20000);
      assert(pending.delivered.includes(3), `O10 tail chunk 3 was not delivered before the hold: ${JSON.stringify(pending)}`);
      assert(!pending.delivered.includes(holdIdx), `O10 held middle chunk was delivered early: ${JSON.stringify(pending)}`);
      const released = await l.page.evaluate(() => window.__ordMidHold.releaseHeld());
      assert(released && released.ok === true, `O10 middle-chunk release failed: ${JSON.stringify(released)}`);
      await until(async () => {
        const s = await cardState(l.page, name);
        return s && s.dlVisible && (/Done/i.test(s.status) || s.status.includes('完成')) ? s : null;
      }, 'O10 receiver finalized after the held middle chunk', 30000);
      const post = await l.page.evaluate(() => ({
        acks: window.__ordMidHold.acks,
        delivered: window.__ordMidHold.delivered.slice(),
      }));
      assert(post.acks === 1, `O10 expected exactly one ack, got ${post.acks}`);
      assert(post.delivered.filter((i) => i === holdIdx).length === 1,
        `O10 held chunk delivered ${post.delivered.filter((i) => i === holdIdx).length} times`);
      const got = await downloadAndHash(l.page,
        l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
      assert(got.length === size && sha256(got) === hash, 'O10 bytes/hash mismatch after non-tail hold');
      log('O10', `PASS done+tail arrived while middle chunk ${holdIdx} was held; one finalize/ack, hash-equal`);
    } finally {
      await l.page.evaluate(() => {
        const st = window.__ordMidHold;
        if (st && st.held && st.releaseHeld) { try { st.releaseHeld(); } catch (_) {} }
      }).catch(() => {});
    }
  }

  ok = true;
  log('result', 'PASS ordering corner-case regressions (O1 card-before-bytes, O2 done-before-tail-chunk, O3 cross-room detach, O4 same-aid handoff, O5 early ACK + next attachment, O6 replay lane-close abort, O7 ack-before-done-dispatch, O8 late-abort-after-finalize, O9 zero-byte replay, O10 done-before-non-tail-chunk, O11 reverse live-before-history, O12 live-partial before same-aid history)');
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
