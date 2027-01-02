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
//       history bytes before live tail        O12
//       accept-stage / zero-chunk abort       O13
//       finalize → abort → done-ack           O14
//       history complete → live meta          O15
//       history in-flight → live meta         O16
//       current legacy/no-fa1 branch          O17
//       stale old-donor overlap during failover O18
//       capability-unknown at pull -> answer O19
//       in-flight old replay overlap        O20
//
// Each arm is a deterministic real-browser schedule with native
// RTCDataChannel boundaries; impossible schedules are deliberately absent.
// O1-O20:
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
//   O12. Live meta/bytes are already partial when the same-aid history
//       batch/meta arrives; the history path may complete while the live
//       final chunk is still held. After both settle: one card, no pending
//       orphan, downloaded bytes hash-match.
//
//   O13. Receiver holds the genuine accept; the sender's bounded accept wait
//       aborts with zero binary chunks; a late accept must not revive it.
//
//   O14. Receiver finalizes all chunks and its done-ack is held; the sender
//       closes the used lane after its final chunk and its abort is delivered
//       before the ack. Receiver stays Done; one ack/row; hash-equal.
//
//   O15. Genuine live file-meta is held at the receiver boundary while a
//       third peer's same-aid history completes. Releasing the live meta
//       after history Done must leave one card/no pending live row.
//
//   O16. Same as O15, but genuine history file-lane chunks are held so the
//       history transfer is in flight when the live meta is released; live
//       is rejected, then held history settles one card/hash-equal.
//
//   O17. Current legacy/no-fa1 branch only: the real outbound
//       file-pc-answer is rewritten to omit sup:'fa1'; the receiver's
//       done-ack is withheld. Completion proves the current fallback path,
//       not interoperability with a real historical build.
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
import { startStaticServer } from './static-assets.mjs';
import { createHash, randomBytes } from 'node:crypto';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);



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
    // Host-only ICE on one runner: allow a native path independent of its external NICs.
    '--allow-loopback-in-peer-connection',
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
    // Shared ctrl capture for both push sites. In O20's push room only,
    // witness the peer's chat-hello passively on the real channel, record
    // that open channel and stop listening (readiness signal, not a proxy).
    const trackCtrl = (dc) => {
      window.__vdsO2CtrlChannels = window.__vdsO2CtrlChannels || [];
      window.__vdsO2CtrlChannels.push(dc);
      if (!location.hash.startsWith('#push=chatord-20-')) return;
      const st = window.__ordO20Cap = window.__ordO20Cap || { hello: 0, dc: null };
      const onHello = (ev) => {
        try {
          if (st.dc || typeof ev.data !== 'string') return;
          if (JSON.parse(ev.data)?.type !== 'chat-hello') return;
          st.hello++;
          st.dc = dc;
          dc.removeEventListener('message', onHello);
        } catch {}
      };
      dc.addEventListener('message', onHello);
    };
    function Tagged(...args) {
      const pc = new Orig(...args);
      const create = pc.createDataChannel.bind(pc);
      pc.createDataChannel = (...a) => {
        const dc = create(...a);
        if (/^file-\d+$/.test(String(dc.label || ''))) {
          window.__vdsO2Channels = window.__vdsO2Channels || [];
          window.__vdsO2Channels.push(dc);
        } else if (dc.label === 'ctrl') {
          trackCtrl(dc);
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
              trackCtrl(ev.channel);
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
      allMetas: [], ctrlSends: 0, wrapper: 'o6-seam-1', installedAt: location.hash,
      capsOut: [], capsIn: [], pulls: [], metasIn: [],
    };
    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      let out;
      st.ctrlSends++;
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          if (m && (m.type === 'file-pc-offer' || m.type === 'file-pc-answer')) {
            st.capsOut.push({ hash: location.hash, type: m.type, sup: m.sup, at: performance.now() });
          }
          if (m && m.type === 'file-meta') {
            st.allMetas.push({ hash: location.hash, name: m.name, size: m.size, hist: m.hist, seq: m.seq, totalChunks: m.totalChunks, label: this.label });
          }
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
    const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
    if (desc && desc.set) {
      Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(fn) {
          if (typeof fn !== 'function') { desc.set.call(this, fn); return; }
          const ch = this;
          if (ch.label !== 'ctrl') { desc.set.call(ch, fn); return; }
          desc.set.call(ch, function (ev) {
            try {
              const m = JSON.parse(ev.data);
              if (m && (m.type === 'file-pc-offer' || m.type === 'file-pc-answer')) {
                st.capsIn.push({ hash: location.hash, type: m.type, sup: m.sup, at: performance.now() });
              }
              if (m && m.type === 'file-meta') {
                st.metasIn.push({ hash: location.hash, name: m.name, size: m.size, hist: m.hist, seq: m.seq, label: ch.label });
              }
              if (m && m.type === 'chat-sync-pull') st.pulls.push({ hash: location.hash, rid: m.rid, at: performance.now() });
            } catch {}
            return fn.call(ch, ev);
          });
        },
      });
    }
  }, { roomTok, name, size });
}

// Native seam for the two reverse history/live orders: hold the genuine
// live meta (so no live receive exists yet) and defer R's chat-hello delivery
// until L has the attachment. Queueing requests instead lets their offer
// windows expire during D's real accept timeout and L's live transfer.
// Once discovery starts, only L gets R's request. Optionally hold the
// genuine history file-lane chunks to keep history in flight.
async function installHistoryLiveSeam(context, { roomTok, name, size, holdHistory }) {
  await context.addInitScript(({ roomTok, name, size, holdHistory }) => {
    if (!location.hash.includes(roomTok)) return;
    if (window.__ordHL) return;
    const st = window.__ordHL = {
      dCh: null, liveEv: null, liveMeta: null, liveReleased: false,
      hellos: [], releasedHellos: 0, heldD: [], forwardedL: 0, firstLRid: null, dReleased: false,
      histSeq: null, histMeta: null, histBatch: null, histChunks: [], histReleased: false,
      out: [], in: [],
    };
    const origSend = RTCDataChannel.prototype.send;
    const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
    st.releaseLive = () => {
      if (st.liveReleased || !st.liveEv) return 0;
      st.liveReleased = true;
      const h = st.liveEv;
      h.app.call(h.ch, h.ev);
      return 1;
    };
    st.dispatch = () => {
      if (!st.releasedHellos) {
        const ready = st.hellos.filter((h) => h.ch.readyState === 'open');
        if (!ready.some((h) => h.ch === st.dCh) || !ready.some((h) => h.ch !== st.dCh)) return null;
        st.hellos.length = 0;
        st.releasedHellos = ready.length;
        for (const h of ready) h.app.call(h.ch, h.ev);
      }
      return st.forwardedL ? { hellos: st.releasedHellos, forwarded: st.forwardedL, rid: st.firstLRid } : null;
    };
    st.releaseD = () => {
      if (st.dReleased) return 0;
      st.dReleased = true;
      let n = 0;
      for (const h of st.heldD) { try { origSend.call(h.ch, h.data); n++; } catch {} }
      return n;
    };
    st.restore = () => {
      try { RTCDataChannel.prototype.send = origSend; } catch {}
      try { if (desc) Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
    };
    st.releaseHist = () => {
      if (st.histReleased) return 0;
      st.histReleased = true;
      let n = 0;
      for (const h of st.histChunks) { try { h.app.call(h.ch, h.ev); n++; } catch {} }
      return n;
    };
    RTCDataChannel.prototype.send = function (data) {
      let requestRid = null;
      try {
        if (this.label === 'ctrl' && typeof data === 'string') {
          const m = JSON.parse(data);
          const fromD = this === st.dCh;
          st.out.push({ type: m && m.type, seq: m && m.seq, rid: m && m.rid, fromD, at: performance.now() });
          if (m && m.type === 'chat-sync-request') {
            if (fromD) { st.heldD.push({ ch: this, data }); return; }
            requestRid = m.rid;
          }
        }
      } catch {}
      const result = origSend.call(this, data);
      if (requestRid) {
        st.forwardedL++;
        st.firstLRid ??= requestRid;
      }
      return result;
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
              st.in.push({ type: m && m.type, seq: m && m.seq, rid: m && m.rid,
                count: m && m.count, fromD: ch === st.dCh, at: performance.now() });
              if (m && m.type === 'chat-hello' && !st.releasedHellos) {
                st.hellos.push({ ch, ev, app: fn });
                return;
              }
              if (m && m.type === 'chat-history' && Array.isArray(m.batch)) {
                for (const x of m.batch) {
                  if (x && x.kind === 'file' && x.file && x.file.name === name) st.histBatch = { aid: x.file.aid, rid: m.rid };
                }
              }
              if (m && m.type === 'file-meta' && m.chat === true && m.name === name && m.size === size) {
                if (m.hist === true) {
                  st.histSeq = m.seq;
                  st.histMeta = { seq: m.seq, aid: m.aid, fromD: ch === st.dCh, totalChunks: m.totalChunks };
                  fn.call(ch, ev);
                  return;
                }
                if (!st.liveMeta) {
                  st.liveMeta = { seq: m.seq, aid: m.aid, fromD: true };
                  st.dCh = ch;
                  st.liveEv = { ch, ev, app: fn };
                  return; // hold the genuine live meta until history state is set
                }
              }
            } catch {}
            return fn.call(ch, ev);
          });
          return;
        }
        if (/^file-\d+$/.test(String(ch.label || ''))) {
          desc.set.call(ch, function (ev) {
            try {
              if (holdHistory && st.histSeq !== null && !st.histReleased
                && ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8) {
                const dv = new DataView(ev.data);
                if (dv.getUint32(0, true) === st.histSeq) {
                  st.histChunks.push({ ch, ev, app: fn });
                  return;
                }
              }
            } catch {}
            return fn.call(ch, ev);
          });
          return;
        }
        desc.set.call(ch, fn);
      },
    });
  }, { roomTok, name, size, holdHistory });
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
const enter = async (page, url, name) => {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  if (name) { await openRoomDetails(page); await page.fill('#displayNameInput', name); await page.click('#displayNameSaveBtn'); }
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
  const url = (mode, room) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;

  // Peers: D (donor, smallest peerId — deterministic replay donor), R
  // (replaying member), L (live member for the O2 arm). Assigned to the
  // scenario-scope bindings so the failure-evidence block can snapshot them.
  d = await createPage(relayUrl, 0);
  r = await createPage(relayUrl, 1);
  l = await createPage(relayUrl, 2);
  log('launch', 'three browsers up');

  // Shared by O5 and the O7-O10 guard: this helper lives above both
  // VDS_ONLY_O6 guards so every caller sees the same function.
  async function waitAttachmentPair(a, b, marker) {
    await Promise.all([a, b].map((page) => waitNumber(page, '#fileChannelStatus', 4, `${marker}: four ready lanes`)));
    await send(a, `${marker}-a`);
    await waitText(b, `${marker}-a`, 1, `${marker}: A chat reaches B`);
    await send(b, `${marker}-b`);
    await waitText(a, `${marker}-b`, 1, `${marker}: B chat reaches A`);
  }

  const onlyO16 = !!process.env.VDS_ONLY_O16;
  if (!onlyO16 && !process.env.VDS_ONLY_O6) {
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
      const st = { reqs: [], released: false, pulls: [], pullReleased: false, out: [], in: [], offers: [], liveCh: null, liveMeta: null, histBatch: null, histMeta: null, domAtHistMeta: null };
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
                if (m && m.type === 'chat-sync-offer') st.offers.push({ rid: m.rid, count: m.count, ch: this });
                if (m && m.type === 'file-meta' && m.chat === true && m.name === fname && m.size === fsize) {
                  if (m.hist === true) {
                    if (!st.histMeta) {
                      st.histMeta = { seq: m.seq, aid: m.aid, outAt: st.out.length };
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
                    st.liveCh = this; // D's ctrl channel, proven by its live meta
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
    // The single held request may belong to whichever peer's ctrl opened
    // first. Do not release it until BOTH online peers have retained the
    // live record; otherwise the request can arrive at a donor that still
    // has no record and answers count:0. D's own card and L's received card
    // are the observable retention points; the request-time cursor stays
    // empty either way.
    const donorReady = await until(async () => {
      const [dCard, lCard] = await Promise.all([
        cardState(d.page, name),
        cardState(l.page, name),
      ]);
      return dCard && lCard && /Done|\u5b8c\u6210/.test(dCard.status)
        && /Done|\u5b8c\u6210/.test(lCard.status) && lCard.dlVisible
        ? { dCard, lCard } : null;
    }, 'O11 both peers retained the live record before request release', 60000);
    log('O11-retained', `donor cards: ${JSON.stringify(donorReady)}`);
    // Release R's ORIGINAL request frame(s), unchanged. One unique rid proves
    // it is still inside its first offer window (a retry would carry the
    // now-known aid and filter the replay out).
    const rel = await r.page.evaluate(() => {
      const st = window.__ordO11R;
      const rids = Array.from(new Set((st.reqs || []).map((h) => {
        try { return JSON.parse(h.data).rid; } catch (_) { return null; }
      }).filter(Boolean)));
      const reqToLiveCh = (st.reqs || []).some((h) => h.ch === st.liveCh);
      return { n: st.release(), rids, reqToLiveCh };
    });
    assert(rel.n > 0, 'O11 no held chat-sync-request to release');
    assert(rel.rids.length === 1, `O11 request hold outlived the first offer window (rids=${JSON.stringify(rel.rids)})`);
    log('O11-release', `released ${rel.n} request frame(s) after live meta seq ${live.seq}; requested peer=${rel.reqToLiveCh ? 'D(live sender)' : 'L'}`);
    const offer = await until(() => r.page.evaluate((rid) => {
      const o = (window.__ordO11R.offers || []).find((x) => x.rid === rid && x.count > 0);
      return o ? { rid: o.rid, count: o.count } : null;
    }, rel.rids[0]), 'O11 positive chat-sync-offer after request release', 20000);
    log('O11-offer', `donor offer ${JSON.stringify(offer)}`);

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
      const afterHist = st.out.slice(st.histMeta && st.histMeta.outAt || 0)
        .filter((m) => m.seq === histSeq);
      return {
        idxLive, idxHist, idxBatch,
        accepts: st.out.filter((m) => m.type === 'file-accept').map((m) => m.seq),
        rejects: st.out.filter((m) => m.type === 'file-reject').map((m) => m.seq),
        acks: st.out.filter((m) => m.type === 'file-done-ack').map((m) => m.seq),
        afterHist,
      };
    }, { liveSeq: live.seq, histSeq: hist.histMeta.seq });
    assert(wire.idxLive >= 0 && wire.idxHist > wire.idxLive,
      `O11 wire order live(${wire.idxLive}) -> hist(${wire.idxHist}) is not reversed`);
    assert(wire.idxBatch > wire.idxLive, `O11 history batch preceded the live meta (${wire.idxBatch} <= ${wire.idxLive})`);
    assert(wire.accepts.includes(live.seq), `O11 live seq ${live.seq} was not accepted (${JSON.stringify(wire.accepts)})`);
    assert(wire.rejects.includes(hist.histMeta.seq), `O11 duplicate hist seq ${hist.histMeta.seq} was not rejected (${JSON.stringify(wire.rejects)})`);
    assert(wire.afterHist.some((m) => m.type === 'file-reject'),
      `O11 duplicate hist seq ${hist.histMeta.seq} had no post-meta reject (${JSON.stringify(wire.afterHist)})`);
    assert(!wire.afterHist.some((m) => m.type === 'file-accept'),
      `O11 duplicate hist seq ${hist.histMeta.seq} was accepted after its meta (${JSON.stringify(wire.afterHist)})`);
    assert(!wire.afterHist.some((m) => m.type === 'file-done-ack'),
      `O11 duplicate hist seq ${hist.histMeta.seq} was acked after its meta (${JSON.stringify(wire.afterHist)})`);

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
  // R's live receive of D's attachment is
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
      // One request WINDOW only: group queued frames by rid. The app replaces
      // its sync round on every request, so only the NEWEST rid is current;
      // dispatch it once both its D-ctrl and L-ctrl frames are queued. Older
      // rids (rounds issued before both ctrls were open) are discarded
      // unforwarded, so the snapshot can never merge two offer windows.
      st.windowFor = () => {
        const byRid = new Map();
        for (const q of st.queued) {
          let rid = null;
          try { rid = JSON.parse(q.data).rid; } catch {}
          if (!rid) continue;
          if (!byRid.has(rid)) byRid.set(rid, { rid, d: [], l: [] });
          const g = byRid.get(rid);
          if (q.ch === st.dCh) g.d.push(q); else g.l.push(q);
        }
        const latest = Array.from(byRid.values()).pop();
        return latest && latest.d.length && latest.l.length ? latest : null;
      };
      st.discardOtherWindows = (rid) => {
        const kept = st.queued.filter((q) => { try { return JSON.parse(q.data).rid === rid; } catch { return false; } });
        const dropped = st.queued.length - kept.length;
        st.queued = kept;
        return dropped;
      };
      st.stripLiveAid = (m) => {
        const before = Array.isArray(m.knownAids) ? m.knownAids.slice() : [];
        if (st.liveMeta && st.liveMeta.aid) {
          const liveAid = String(st.liveMeta.aid).toLowerCase();
          m.knownAids = (Array.isArray(m.knownAids) ? m.knownAids : [])
            .filter((aid) => String(aid).toLowerCase() !== liveAid);
        }
        const after = Array.isArray(m.knownAids) ? m.knownAids.slice() : [];
        return { before, after };
      };
      st.dispatch = () => {
        if (st.dispatchStarted || !st.dCh) return 0;
        const g = st.windowFor();
        if (!g) return 0;
        st.dispatchStarted = true;
        st.dispRid = g.rid;
        st.discardOtherWindows(g.rid);
        const queued = st.queued.splice(0);
        st.dispKnownAids = null;
        for (const q of queued) {
          if (q.ch === st.dCh) st.heldD.push(q);
          else {
            try {
              const m = JSON.parse(q.data);
              st.dispKnownAids = st.stripLiveAid(m);
              origSend.call(q.ch, JSON.stringify(m));
              st.forwardedL++;
            } catch {}
          }
        }
        return queued.length;
      };
      st.releaseTail = () => {
        const t = st.tail;
        if (!t.held || !t.heldEv || t.released) return { ok: false };
        t.released = true;
        t.releasedAt = performance.now();
        try { t.heldOrig.call(t.heldDc, t.heldEv); } catch {}
        t.delivered.push(t.heldIdx);
        return { ok: true, idx: t.heldIdx, seq: t.seq, releasedAt: t.releasedAt };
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
              else if (m.rid !== st.dispRid) return undefined; // stale later round: never forwarded
              else if (this === st.dCh) st.heldD.push({ ch: this, data });
              else {
                st.dispKnownAids = st.stripLiveAid(m);
                origSend.call(this, JSON.stringify(m));
                st.forwardedL++;
              }
              return undefined;
            }
            if (m && m.type === 'chat-sync-pull' && this !== st.dCh) {
              // The pull must carry the same corrected cursor as the L-bound
              // request: rid/known/wantAids stay untouched.
              st.pullKnownAids = st.stripLiveAid(m);
              return origSend.call(this, JSON.stringify(m));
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
                      st.histMeta = { seq: m.seq, aid: m.aid, at: performance.now() };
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
                    st.liveMeta = { seq: m.seq, total: m.totalChunks, aid: m.aid, at: performance.now() };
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
    await l.page.evaluate(({ roomTok }) => {
      if (!location.hash.includes(roomTok) || window.__ordO12L) return;
      const st = window.__ordO12L = { requests: [], offers: [], restore: null };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'chat-sync-offer') {
              st.offers.push({ rid: m.rid, count: m.count, ch: this, appCalled: true, at: performance.now() });
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (desc && desc.set) {
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          configurable: true, enumerable: desc.enumerable,
          get() { return desc.get.call(this); },
          set(fn) {
            if (typeof fn !== 'function') { desc.set.call(this, fn); return; }
            const ch = this;
            if (ch.label !== 'ctrl') { desc.set.call(ch, fn); return; }
            desc.set.call(ch, function (ev) {
              try {
                if (typeof ev.data === 'string') {
                  const m = JSON.parse(ev.data);
                  if (m && m.type === 'chat-sync-request') {
                    st.requests.push({
                      rid: m.rid, ch, at: performance.now(),
                      known: Array.isArray(m.known) ? m.known.length : null,
                      knownAids: Array.isArray(m.knownAids) ? m.knownAids.slice() : [],
                      wantAids: Array.isArray(m.wantAids) ? m.wantAids.slice() : [],
                    });
                  }
                }
              } catch {}
              return fn.call(ch, ev);
            });
          },
        });
      }
      st.restore = () => {
        try { RTCDataChannel.prototype.send = origSend; } catch {}
        try { if (desc) Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
      };
    }, { roomTok: room });
    const lHook = await l.page.evaluate(() => !!(window.__ordO12L && window.__ordO12L.restore));
    assert(lHook, 'O12 L ctrl observer missing');
    await enter(r.page, url('file', room), `R12-${TOK}`);
    await waitNumber(r.page, '#peerCountLabel', 2, 'O12 requester sees both members');
    await waitNumber(r.page, '#fileChannelStatus', 8, 'O12 requester has eight lanes');

    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    // L persists the same D attachment before it can donor the replay. This
    // barrier runs OVERLAPPED with the live transmission (started here, only
    // awaited after the partial state) so it cannot eat into the receiver's
    // 30s receive-inactivity budget before the history request is dispatched.
    const lPersist = (async () => {
      const cardL = l.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      await cardL.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
      const gotL = await downloadAndHash(l.page, cardL, name);
      assert(gotL.length === size && sha256(gotL) === hash, 'O12 live member did not persist the same attachment');
    })();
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
    await lPersist; // overlapped above; normally already settled
    // Bounded wait for ONE complete request window: the same rid queued on
    // both D's identified ctrl and L's ctrl. Bounded well below the live
    // receive inactivity bound; never merges or spans windows.
    const dReq = await until(() => r.page.evaluate(() => {
      const st = window.__ordO12R;
      if (!st || !st.dCh) return null;
      const g = st.windowFor();
      return g ? { rid: g.rid, d: g.d.length, l: g.l.length, queued: st.queued.length } : null;
    }), 'O12 one request window with D and L frames', 8000);
    // Selective dispatch of exactly that window: D's request stays held, L's
    // goes out verbatim; other-rid frames are discarded, not forwarded.
    const disp = await r.page.evaluate(() => {
      const st = window.__ordO12R;
      const rid = (st.windowFor() || {}).rid;
      const n = st.dispatch();
      return { n, rids: rid ? [rid] : [], heldD: st.heldD.length, forwardedL: st.forwardedL, dChIdentified: !!st.dCh, lKnownAids: st.dispKnownAids };
    });
    assert(disp.dChIdentified && disp.heldD > 0 && disp.forwardedL > 0,
      `O12 selective dispatch failed: ${JSON.stringify(disp)}`);
    assert(disp.rids.length === 1, `O12 request hold outlived the first offer window (rids=${JSON.stringify(disp.rids)})`);
    log('O12-dispatch', `held request(s) to D=${disp.heldD}, forwarded to L=${disp.forwardedL}, rid=${disp.rids[0]} (queued before dispatch: ${JSON.stringify(dReq)}; L knownAids ${JSON.stringify(disp.lKnownAids)})`);
    // L answers with retained history; the pick yields L as sole donor.
    const pullAudit = await until(() => r.page.evaluate(() => (window.__ordO12R && window.__ordO12R.pullKnownAids) || null),
      'O12 L-bound pull cursor audited', 10000);
    log('O12-pull-audit', `L pull knownAids ${JSON.stringify(pullAudit)}`);
    try {
      await until(() => r.page.evaluate(() => {
        const o = window.__ordO12R && window.__ordO12R.offer;
        return o && Number(o.count) > 0 ? o : null;
      }), 'O12 donor L offered retained history', 60000);
    } catch (e) {
      const [rDiag, lDiag] = await Promise.all([
        r.page.evaluate(() => {
          const s = window.__ordO12R;
          return {
            dispatchedRid: s && s.dispRid || null,
            queued: s && s.queued.length,
            requestsOut: s ? s.out.filter((x) => x && x.type === 'chat-sync-request') : [],
            observedOffer: s && s.offer ? s.offer : null,
          };
        }),
        l.page.evaluate(() => {
          const s = window.__ordO12L;
          const strip = (x) => { const { ch, ...rest } = x; return rest; };
          return s ? {
            requests: s.requests.map(strip),
            offers: s.offers.map((o) => ({ ...strip(o), sameChannelAsRequest: s.requests.some((r) => r.ch === o.ch) })),
          } : null;
        }),
      ]);
      throw new Error(`${e && e.message || e} O12-diag ${JSON.stringify({ rid: disp.rids[0], r: rDiag, l: lDiag })}`);
    }
    // Real hist same-aid meta while the live bytes are still incomplete.
    const hist = await until(() => r.page.evaluate(() => {
      const s = window.__ordO12R;
      return s && s.histMeta ? { liveMeta: s.liveMeta, histMeta: s.histMeta, histBatch: s.histBatch, dom: s.domAtHistMeta } : null;
    }), 'O12 same-aid history batch + hist:true meta before live completion', 60000);
    assert(hist.histBatch && hist.histMeta.aid === live.aid && hist.histBatch.aid === live.aid,
      `O12 history aid mismatch (${JSON.stringify({ live, batch: hist.histBatch, meta: hist.histMeta })})`);
    assert(hist.dom && hist.dom.cards === 1,
      `O12 at hist-meta time saw ${hist.dom && hist.dom.cards} cards for the name, want exactly 1 (no duplicate)`);
    assert(!/Done/i.test(hist.dom.status) && !hist.dom.status.includes('\u5b8c\u6210') && !hist.dom.dlVisible,
      `O12 live card was already Done/downloadable at hist-meta time: ${JSON.stringify(hist.dom)}`);
    log('O12-phaseB', `hist seq ${hist.histMeta.seq} same aid while live incomplete: ${JSON.stringify(hist.dom)}`);

    // Legal ordering, not history winning: the live receive is genuinely
    // partial and the same-aid history meta was observed above (one card,
    // one row, not Done at that instant). Release the held live tail and D's
    // held request NOW, well inside the app's 30s receive-inactivity bound,
    // and require the LIVE transfer to finish. No Failed/Done alternative is
    // accepted anywhere below.
    let tailRel = null, dRel = null;
    try {
      tailRel = await r.page.evaluate(() => window.__ordO12R.releaseTail());
      dRel = await r.page.evaluate(() => window.__ordO12R.releaseD());
    } finally {
      await r.page.evaluate(() => window.__ordO12R.restore()).catch(() => {});
      await l.page.evaluate(() => window.__ordO12L && window.__ordO12L.restore()).catch(() => {});
      log('O12-release', `tail=${JSON.stringify(tailRel)} released D request(s)=${dRel}`);
    }
    assert(tailRel && tailRel.ok && tailRel.seq === live.seq,
      `O12 held live tail was not released: ${JSON.stringify(tailRel)}`);
    assert(hist.liveMeta.at && hist.histMeta.at > hist.liveMeta.at,
      `O12 history meta did not arrive after the partial live meta: ${JSON.stringify({ live: hist.liveMeta, hist: hist.histMeta })}`);
    assert(hist.histMeta.at - hist.liveMeta.at < 30000,
      `O12 history meta arrived after the 30s receive bound: ${Math.round(hist.histMeta.at - hist.liveMeta.at)}ms`);
    assert(tailRel.releasedAt - hist.liveMeta.at < 30000,
      `O12 live tail release exceeded the 30s receive bound: ${Math.round(tailRel.releasedAt - hist.liveMeta.at)}ms`);
    log('O12-timing', `live->hist ${Math.round(hist.histMeta.at - hist.liveMeta.at)}ms; live->tail-release ${Math.round(tailRel.releasedAt - hist.liveMeta.at)}ms`);
    // All live chunks must have reached the receiver app handler exactly once.
    const liveDelivered = await r.page.evaluate(() => Array.from(new Set(window.__ordO12R.tail.delivered)).sort((a, b) => a - b));
    assert(liveDelivered.length === live.total,
      `O12 live receive incomplete after release: delivered ${JSON.stringify(liveDelivered)} of ${live.total}`);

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

  // ---------- O13: accept-stage abort, zero binary chunks ----------
  // Sender -> receiver file-meta, receiver's genuine file-accept is held at
  // the native ctrl send boundary. The sender's bounded accept wait expires
  // and its real failRecipient path sends file-abort before any binary; the
  // receiver must fail the pending card/row without a done-ack, and a late
  // accept must not resurrect it.
  {
    const room = `chatord-13-${TOK}`;
    const name = `ord13-${TOK}.bin`;
    const size = 96 * 1024 + 7;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 7 + 13) & 255;
    const cap = `ord13 ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.context.addInitScript(({ roomTok, fname }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO13) return;
      const st = window.__ordO13 = { held: [], released: false, seq: null, chunks: 0, aborts: [], doneAcks: 0, done: [] };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-accept' && !st.released) {
              st.held.push({ ch: this, data });
              return undefined;
            }
            if (m && m.type === 'file-done-ack') st.doneAcks++;
          }
        } catch {}
        return origSend.call(this, data);
      };
      st.release = () => {
        if (st.released) return 0;
        st.released = true;
        let n = 0;
        for (const h of st.held) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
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
                if (m && m.type === 'file-meta' && m.chat === true && m.name === fname) st.seq = m.seq;
                if (m && m.type === 'file-abort') st.aborts.push(m.seq);
                if (m && m.type === 'file-done') st.done.push(m.seq);
              } catch {}
              return fn.call(ch, ev);
            });
            return;
          }
          if (/^file-\d+$/.test(String(ch.label || ''))) {
            desc.set.call(ch, function (ev) {
              try {
                if (ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8) {
                  const dv = new DataView(ev.data);
                  if (st.seq !== null && dv.getUint32(0, true) === st.seq) st.chunks++;
                }
              } catch {}
              return fn.call(ch, ev);
            });
            return;
          }
          desc.set.call(ch, fn);
        },
      });
    }, { roomTok: room, fname: name });
    await enter(d.page, url('push', room), `D13-${TOK}`);
    await enter(r.page, url('file', room), `R13-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O13 sender sees receiver');
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O13 sender ready lanes');
    await waitNumber(r.page, '#peerCountLabel', 1, 'O13 receiver sees sender');
    await waitNumber(r.page, '#fileChannelStatus', 4, 'O13 receiver ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const held = await until(() => r.page.evaluate(() => {
      const s = window.__ordO13;
      return s && s.held.length ? { held: s.held.length, seq: s.seq } : null;
    }), 'O13 receiver held the genuine file-accept', 15000);
    const aborted = await until(() => r.page.evaluate(() => {
      const s = window.__ordO13;
      return s && s.aborts.length ? { held: s.held.length, aborts: s.aborts.slice(), chunks: s.chunks, doneAcks: s.doneAcks, done: s.done.slice() } : null;
    }), 'O13 sender abort at accept stage before any binary chunk', 20000);
    assert(aborted.chunks === 0, `O13 delivered ${aborted.chunks} binary chunk(s) before accept: ${JSON.stringify(aborted)}`);
    assert(aborted.doneAcks === 0, `O13 sent a done-ack for an aborted accept-stage transfer: ${JSON.stringify(aborted)}`);
    assert(aborted.aborts.length === 1, `O13 expected one abort, got ${JSON.stringify(aborted.aborts)}`);
    const preCard = await cardState(r.page, name);
    assert(preCard && !/Done/i.test(preCard.status) && !preCard.status.includes('完成') && !preCard.dlVisible,
      `O13 card faked completion after accept-stage abort: ${JSON.stringify(preCard)}`);
    const released = await r.page.evaluate(() => window.__ordO13.release());
    assert(released === held.held, `O13 released ${released} accept frame(s), held ${held.held}`);
    await sleep(1200);
    const after = await r.page.evaluate(() => {
      const s = window.__ordO13;
      return { chunks: s.chunks, doneAcks: s.doneAcks, aborts: s.aborts.slice(), done: s.done.slice() };
    });
    const afterCard = await cardState(r.page, name);
    assert(after.chunks === 0 && after.doneAcks === 0 && after.done.length === 0,
      `O13 late accept revived the aborted transfer: ${JSON.stringify(after)}`);
    assert(afterCard && !/Done/i.test(afterCard.status) && !afterCard.status.includes('完成') && !afterCard.dlVisible,
      `O13 late accept marked the aborted transfer Done: ${JSON.stringify(afterCard)}`);
    log('O13', `PASS accept-stage abort: ${held.held} held accept(s), ${aborted.aborts.length} abort, 0 chunks/acks, late accept inert`);
  }

  // ---------- O14: finalize -> abort -> done-ack ----------
  // Receiver finalizes all chunks and its genuine done-ack is held at its
  // native ctrl send boundary. The sender closes the used lane after its last
  // chunk, fails the recipient, and its genuine file-abort is held at the
  // sender ctrl boundary. Abort is delivered first, then the ack. Receiver
  // must stay Done with one ack/card/row; sender outcome is recorded, not
  // used to overwrite receiver terminal evidence.
  {
    const room = `chatord-14-${TOK}`;
    const name = `ord14-${TOK}.bin`;
    const size = 96 * 1024 + 9; // 2 chunks
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 29 + 17) & 255;
    const hash = sha256(fixture);
    const cap = `ord14 ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.context.addInitScript(({ roomTok, fname }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO14R) return;
      const st = window.__ordO14R = { ackFrames: [], ackReleased: false, aborts: [], done: [] };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-done-ack' && !st.ackReleased) {
              st.ackFrames.push({ ch: this, data });
              return undefined;
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      st.releaseAck = () => {
        if (st.ackReleased) return 0;
        st.ackReleased = true;
        let n = 0;
        for (const h of st.ackFrames) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (!desc || !desc.set) return;
      Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(fn) {
          if (typeof fn !== 'function') { desc.set.call(this, fn); return; }
          const ch = this;
          if (ch.label !== 'ctrl') { desc.set.call(ch, fn); return; }
          desc.set.call(ch, function (ev) {
            try {
              const m = JSON.parse(ev.data);
              if (m && m.type === 'file-abort') st.aborts.push(m.seq);
              if (m && m.type === 'file-done') st.done.push(m.seq);
            } catch {}
            return fn.call(ch, ev);
          });
        },
      });
    }, { roomTok: room, fname: name });
    await d.context.addInitScript(({ roomTok, fname }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO14D) return;
      const st = window.__ordO14D = { seq: null, total: null, sent: 0, closed: false, abortHeld: [], abortReleased: false, doneSent: 0 };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-meta' && m.chat === true && m.name === fname) { st.seq = m.seq; st.total = m.totalChunks; }
            if (m && m.type === 'file-abort' && st.seq !== null && m.seq === st.seq && !st.abortReleased) {
              st.abortHeld.push({ ch: this, data });
              return undefined;
            }
            if (m && m.type === 'file-done' && st.seq !== null && m.seq === st.seq) st.doneSent++;
          }
        } catch {}
        if (/^file-\d+$/.test(String(this.label || '')) && data instanceof ArrayBuffer && data.byteLength >= 8 && st.seq !== null) {
          const dv = new DataView(data);
          if (dv.getUint32(0, true) === st.seq) {
            const out = origSend.call(this, data);
            st.sent++;
            if (!st.closed && st.total !== null && st.sent >= st.total) {
              st.closed = true;
              try { this.close(); } catch {}
            }
            return out;
          }
        }
        return origSend.call(this, data);
      };
      st.releaseAbort = () => {
        if (st.abortReleased) return 0;
        st.abortReleased = true;
        let n = 0;
        for (const h of st.abortHeld) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
    }, { roomTok: room, fname: name });
    await enter(d.page, url('push', room), `D14-${TOK}`);
    await enter(r.page, url('file', room), `R14-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O14 sender sees receiver');
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O14 sender ready lanes');
    await waitNumber(r.page, '#peerCountLabel', 1, 'O14 receiver sees sender');
    await waitNumber(r.page, '#fileChannelStatus', 4, 'O14 receiver ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const receiverDone = await until(async () => {
      const s = await cardState(r.page, name);
      return s && /Done/i.test(s.status) && s.dlVisible ? s : null;
    }, 'O14 receiver finalized while its done-ack is held', 40000);
    const held = await until(() => d.page.evaluate(() => {
      const s = window.__ordO14D;
      return s && s.abortHeld.length ? { abortHeld: s.abortHeld.length, sent: s.sent, total: s.total, closed: s.closed, doneSent: s.doneSent } : null;
    }), 'O14 sender held its abort after finalize', 20000);
    assert(held.closed, 'O14 sender did not close a used lane after its last chunk');
    assert(held.abortHeld === 1, `O14 expected one held abort, got ${JSON.stringify(held)}`);
    const beforeAbort = await r.page.evaluate(() => ({ ackFrames: window.__ordO14R.ackFrames.length, aborts: window.__ordO14R.aborts.slice() }));
    assert(beforeAbort.ackFrames === 1, `O14 expected one held done-ack, got ${JSON.stringify(beforeAbort)}`);
    const abortRel = await d.page.evaluate(() => window.__ordO14D.releaseAbort());
    assert(abortRel === 1, `O14 abort release failed: ${abortRel}`);
    await until(() => r.page.evaluate(() => (window.__ordO14R.aborts.length ? window.__ordO14R.aborts.slice() : null)),
      'O14 late abort reached the receiver before done-ack', 10000);
    const ackRel = await r.page.evaluate(() => window.__ordO14R.releaseAck());
    assert(ackRel === 1, `O14 ack release failed: ${ackRel}`);
    await sleep(800);
    const finalCard = await cardState(r.page, name);
    assert(finalCard && /Done/i.test(finalCard.status) && finalCard.dlVisible,
      `O14 late abort undid receiver Done: ${JSON.stringify(finalCard)}`);
    const finalAck = await r.page.evaluate(() => ({ ackFrames: window.__ordO14R.ackFrames.length, aborts: window.__ordO14R.aborts.slice(), done: window.__ordO14R.done.slice() }));
    assert(finalAck.ackFrames === 1, `O14 duplicate done-ack: ${JSON.stringify(finalAck)}`);
    const rows = await r.page.evaluate((fname) => Array.from(document.querySelectorAll('#transferList .transfer-item'))
      .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname)).length, name);
    assert(rows === 1, `O14 receiver kept ${rows} rows, want 1`);
    const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
    assert(got.length === size && sha256(got) === hash, 'O14 bytes/hash mismatch after late abort');
    log('O14', `PASS finalize->abort->ack: ack held then released after abort; receiver Done, one ack/row, hash-equal; sender doneSent=${held.doneSent}`);
  }

  // ---------- O15: same-aid history complete BEFORE live meta ----------
  // R's genuine live file-meta from D is held at the native ctrl delivery
  // boundary. L (which retained the same D attachment) is the only donor
  // whose request is forwarded; history completes and its card downloads
  // hash-equal while the live meta has NOT been delivered. Only then is the
  // live meta released; the same-aid live transfer must be rejected/deduped,
  // leaving one stable card and no live receive row.
  {
    const room = `chatord-15-${TOK}`;
    const name = `ord15-${TOK}.bin`;
    const size = 96 * 1024 + 13;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 31 + 7) & 255;
    const hash = sha256(fixture);
    const cap = `ord15 ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await installHistoryLiveSeam(r.context, { roomTok: room, name, size, holdHistory: false });
    await enter(d.page, url('push', room), `D15-${TOK}`);
    await enter(l.page, url('view', room), `L15-${TOK}`);
    // Establish the donor link before R joins: the requester's live-meta
    // gate must never intercept D→L traffic relayed through R.
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O15 sender connected to donor');
    await enter(r.page, url('file', room), `R15-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 2, 'O15 sender sees two peers');
    await waitNumber(r.page, '#peerCountLabel', 2, 'O15 requester sees two peers');
    // Same readiness gate: with two peers the sender needs eight open lanes
    // before the fixture send will actually fan out to both.
    await waitNumber(d.page, '#fileChannelStatus', 8, 'O15 sender has eight ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const live = await until(() => r.page.evaluate(() => (window.__ordHL && window.__ordHL.liveMeta) || null),
      'O15 live meta held before history', 20000);
    const lDone = await until(async () => {
      const s = await cardState(l.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O15 third peer retained the same attachment', 40000);
    const disp = await until(() => r.page.evaluate(() => window.__ordHL.dispatch()),
      'O15 requester dispatched a fresh request to the third peer', 20000);
    assert(disp.hellos > 0, 'O15 did not release chat hellos');
    assert(disp.forwarded > 0, 'O15 no request forwarded to the third peer');
    log('O15-dispatch', `held live seq ${live.seq}; L retained ${JSON.stringify(lDone)}; ${JSON.stringify(disp)}`);
    try {
    const hist = await until(() => r.page.evaluate(() => {
      const s = window.__ordHL;
      return s && s.histMeta ? { histMeta: s.histMeta, histBatch: s.histBatch } : null;
    }), 'O15 same-aid history batch/meta', 60000);
    assert(hist.histBatch && hist.histBatch.aid === live.aid && hist.histMeta.aid === live.aid,
      `O15 history aid mismatch: ${JSON.stringify({ live, hist })}`);
    assert(hist.histMeta.fromD === false, `O15 history was not from the third peer: ${JSON.stringify(hist.histMeta)}`);
    assert(hist.histBatch.rid === disp.rid, `O15 history came from a later request: ${JSON.stringify({ disp, hist })}`);
    const histDone = await until(async () => {
      const s = await cardState(r.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O15 history completed before live meta release', 40000);
    const rel = await r.page.evaluate(() => window.__ordHL.releaseLive());
    assert(rel === 1, `O15 live meta release failed: ${rel}`);
    await sleep(900);
    const out = await r.page.evaluate(() => ({
      accepts: window.__ordHL.out.filter((m) => m.type === 'file-accept' && m.fromD).map((m) => m.seq),
      rejects: window.__ordHL.out.filter((m) => m.type === 'file-reject' && m.fromD).map((m) => m.seq),
      acks: window.__ordHL.out.filter((m) => m.type === 'file-done-ack' && m.fromD).map((m) => m.seq),
    }));
    assert(out.rejects.includes(live.seq), `O15 same-aid live was not rejected on D's channel: ${JSON.stringify(out)}`);
    assert(!out.accepts.includes(live.seq) && !out.acks.includes(live.seq),
      `O15 same-aid live was accepted/acked on D's channel: ${JSON.stringify(out)}`);
    const final = await r.page.evaluate((fname) => {
      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
        Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
      const btn = cards[0] && cards[0].querySelector('[data-chat-dl]');
      const status = cards[0] && cards[0].querySelector('[data-chat-file-status]');
      const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
        .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
      return {
        cards: cards.length, status: status ? status.textContent || '' : '', dlVisible: !!btn && !btn.classList.contains('hidden'),
        pendingRows: rows.filter((el) => !/Done|\u5b8c\u6210|Failed|\u4f20\u8f93\u5931\u8d25/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
      };
    }, name);
    assert(final.cards === 1, `O15 produced ${final.cards} cards, want 1`);
    assert(final.pendingRows === 0, `O15 left pending rows: ${JSON.stringify(final)}`);
    assert(/Done|\u5b8c\u6210/.test(final.status) && final.dlVisible, `O15 final card not Done/downloadable: ${JSON.stringify(final)}`);
    const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
    assert(got.length === size && sha256(got) === hash, 'O15 final bytes/hash mismatch');
    log('O15', `PASS history-complete-before-live: hist seq ${hist.histMeta.seq}, live seq ${live.seq} rejected; one card, no pending row, hash-equal`);
    } finally {
      await r.page.evaluate(() => {
        const s = window.__ordHL;
        if (s) { s.releaseD(); s.restore(); }
      }).catch(() => {});
    }
  }

  }
  if (onlyO16 || !process.env.VDS_ONLY_O6) {
  // ---------- O16: same-aid history IN-FLIGHT before live meta ----------
  // Same seam, but the history file-lane chunks are held at R's native file
  // boundary after the history meta so the history transfer is in flight.
  // The live meta is released while history is still incomplete; the live
  // transfer must be rejected/deduped, then the held history chunks are
  // delivered and the single card must settle with the original bytes.
  {
    const room = `chatord-16-${TOK}`;
    const name = `ord16-${TOK}.bin`;
    const size = 96 * 1024 + 19;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 37 + 11) & 255;
    const hash = sha256(fixture);
    const cap = `ord16 ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await installHistoryLiveSeam(r.context, { roomTok: room, name, size, holdHistory: true });
    await enter(d.page, url('push', room), `D16-${TOK}`);
    await enter(l.page, url('view', room), `L16-${TOK}`);
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O16 sender connected to donor');
    await enter(r.page, url('file', room), `R16-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 2, 'O16 sender sees two peers');
    await waitNumber(r.page, '#peerCountLabel', 2, 'O16 requester sees two peers');
    await waitNumber(d.page, '#fileChannelStatus', 8, 'O16 sender has eight ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const live = await until(() => r.page.evaluate(() => (window.__ordHL && window.__ordHL.liveMeta) || null),
      'O16 live meta held before history', 20000);
    const first = await until(async () => {
      const [lCard, dRow] = await Promise.all([cardState(l.page, name), txRow(d.page, name)]);
      return lCard && /Done|\u5b8c\u6210/.test(lCard.status) && lCard.dlVisible
        && dRow && /Failed|\u4f20\u8f93\u5931\u8d25/.test(dRow.speed) ? { lCard, dRow } : null;
    }, 'O16 third peer retained the attachment and the initial live send failed at the requester', 40000);
    const disp = await until(() => r.page.evaluate(() => window.__ordHL.dispatch()),
      'O16 requester dispatched a fresh request to the third peer', 20000);
    assert(disp.hellos > 0, 'O16 did not release chat hellos');
    assert(disp.forwarded > 0, 'O16 no request forwarded to the third peer');
    log('O16-dispatch', `held live seq ${live.seq}; live result ${JSON.stringify(first)}; ${JSON.stringify(disp)}`);
    try {
    const hist = await until(() => r.page.evaluate(() => {
      const s = window.__ordHL;
      return s && s.histMeta ? { histMeta: s.histMeta, histBatch: s.histBatch } : null;
    }), 'O16 same-aid history batch/meta', 60000);
    assert(hist.histBatch && hist.histBatch.aid === live.aid && hist.histMeta.aid === live.aid,
      `O16 history aid mismatch: ${JSON.stringify({ live, hist })}`);
    assert(hist.histMeta.fromD === false, `O16 history was not from the third peer: ${JSON.stringify(hist.histMeta)}`);
    assert(hist.histBatch.rid === disp.rid, `O16 history came from a later request: ${JSON.stringify({ disp, hist })}`);
    const inFlight = await until(() => r.page.evaluate(() => {
      const s = window.__ordHL;
      return s && s.histChunks.length > 0 && s.histChunks.length === s.histMeta.totalChunks
        ? s.histChunks.length : null;
    }), 'O16 history chunks held in flight', 30000);
    const out = await r.page.evaluate(() => {
      const s = window.__ordHL;
      const released = s.releaseLive();
      return {
        released,
        accepts: s.out.filter((m) => m.type === 'file-accept' && m.fromD).map((m) => m.seq),
        rejects: s.out.filter((m) => m.type === 'file-reject' && m.fromD).map((m) => m.seq),
      };
    });
    assert(out.released === 1, `O16 live meta release failed: ${out.released}`);
    assert(out.rejects.includes(live.seq), `O16 in-flight history did not reject same-aid live on D's channel: ${JSON.stringify(out)}`);
    assert(!out.accepts.includes(live.seq), `O16 accepted same-aid live on D's channel: ${JSON.stringify(out)}`);
    const relHist = await r.page.evaluate(() => window.__ordHL.releaseHist());
    assert(relHist === inFlight, `O16 released ${relHist} history chunks, held ${inFlight}`);
    const final = await until(async () => {
      const s = await r.page.evaluate((fname) => {
        const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
          Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
        const btn = cards[0] && cards[0].querySelector('[data-chat-dl]');
        const status = cards[0] && cards[0].querySelector('[data-chat-file-status]');
        const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
          .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
        return {
          cards: cards.length, status: status ? status.textContent || '' : '', dlVisible: !!btn && !btn.classList.contains('hidden'),
          pendingRows: rows.filter((el) => !/Done|\u5b8c\u6210|Failed|\u4f20\u8f93\u5931\u8d25/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
        };
      }, name);
      return s && s.cards === 1 && s.pendingRows === 0 && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O16 held history chunks settled one card', 40000);
    const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
    assert(got.length === size && sha256(got) === hash, 'O16 final bytes/hash mismatch');
    log('O16', `PASS history-in-flight-before-live: ${inFlight} held hist chunk(s), live seq ${live.seq} rejected; one card, no pending row, hash-equal`);
    } finally {
      await r.page.evaluate(() => {
        const s = window.__ordHL;
        if (s) { s.releaseD(); s.restore(); }
      }).catch(() => {});
    }
  }

  }
  if (!onlyO16) {
  if (!process.env.VDS_ONLY_O6) {
  // ---------- O17: current legacy/no-fa1 branch (not old-build interop) ----------
  // The real outbound file-pc-answer frame is rewritten to omit sup:'fa1' so
  // the sender takes its current no-accept/no-done-ack branch. The receiver's
  // done-ack is held (never delivered); legacy completion must still finish.
  // This validates the current fallback path only, not a real historical build.
  {
    const room = `chatord-17-${TOK}`;
    const name = `ord17-${TOK}.bin`;
    const size = 96 * 1024 + 23;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 41 + 19) & 255;
    const hash = sha256(fixture);
    const cap = `ord17 ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    const installNoFa1 = async (ctx) => ctx.addInitScript(({ roomTok }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordNoFa1) return;
      const st = window.__ordNoFa1 = { offers: 0, answers: 0, acks: 0 };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && (m.type === 'file-pc-offer' || m.type === 'file-pc-answer')) {
              delete m.sup;
              if (m.type === 'file-pc-offer') st.offers++;
              else st.answers++;
              return origSend.call(this, JSON.stringify(m));
            }
            if (m && m.type === 'file-done-ack') {
              st.acks++;
              return undefined; // never delivered: legacy sender must not wait
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
    }, { roomTok: room });
    await installNoFa1(d.context);
    await installNoFa1(r.context);
    await enter(d.page, url('push', room), `D17-${TOK}`);
    await enter(r.page, url('file', room), `R17-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O17 sender sees receiver');
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O17 sender ready lanes');
    await waitNumber(r.page, '#peerCountLabel', 1, 'O17 receiver sees sender');
    await waitNumber(r.page, '#fileChannelStatus', 4, 'O17 receiver ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    const card = await until(async () => {
      const s = await cardState(r.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O17 legacy sender completed without a delivered done-ack', 40000);
    const senderDone = await until(async () => {
      const s = await txRow(d.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.speed) ? s : null;
    }, 'O17 legacy sender completed without a delivered done-ack', 30000);
    const state = await r.page.evaluate(() => ({ offers: window.__ordNoFa1.offers, answers: window.__ordNoFa1.answers, acks: window.__ordNoFa1.acks }));
    assert(state.offers + state.answers > 0, `O17 no rewritten fa1 negotiation observed: ${JSON.stringify(state)}`);
    assert(state.acks === 0, `O17 receiver still emitted a done-ack under no-fa1: ${JSON.stringify(state)}`);
    const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
    assert(got.length === size && sha256(got) === hash, 'O17 bytes/hash mismatch');
    log('O17', `PASS current legacy/no-fa1 branch (sup removed from offer/answer; ${state.acks} acks): sender ${JSON.stringify(senderDone)}, one card/hash; not old-build interop`);
  }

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

    // O17 rewrites file-pc-offer/file-pc-answer sup frames on its D/R
    // contexts. O6 must not inherit that test-side capability rewrite, or
    // the selected donor can remain fileAckCapable=false and drop the replay
    // before any hist meta. Start O6 on genuinely fresh contexts; this is
    // isolation, not a changed schedule.
    for (const old of [d, l, r]) {
      try { if (old && old.context) await old.context.close(); } catch {}
    }
    d = await createPage(relayUrl, 0);
    l = await createPage(relayUrl, 2);
    r = await createPage(relayUrl, 1);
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
        allMetas: st.allMetas.slice(), ctrlSends: st.ctrlSends, wrapper: st.wrapper, installedAt: st.installedAt,
        capsOut: st.capsOut.slice(), capsIn: st.capsIn.slice(), pulls: st.pulls.slice(), metasIn: st.metasIn.slice(),
      };
    }).catch(() => null);
    let o6;
    try {
      o6 = await until(async () => {
        for (const [label, page] of seamPages) {
          const st = await readSeam(page);
          if (st && st.closedAt) return { label, page, ...st };
        }
        return null;
      }, 'O6 deterministic replay lane close observed on the actual donor', 60000);
    } catch (err) {
      const seams = {};
      for (const [label, page] of seamPages) seams[label] = await readSeam(page);
      log('O6-diag', JSON.stringify(seams));
      throw err;
    }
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

  if (!process.env.VDS_ONLY_O6) {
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
      await l.page.evaluate(armHistProbeBody, { room, name, size: 0 });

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
        const [dP, lP] = await Promise.all([
          histProbeState(d.page),
          histProbeState(l.page),
        ]);
        if (dP && dP.metaSeq !== null) return { ...dP, donor: 'D' };
        if (lP && lP.metaSeq !== null) return { ...lP, donor: 'L' };
        return null;
      }, 'O9 either retained donor sent the zero-byte replay meta', 20000);
      log('O9-donor', probe.donor);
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
      await restoreHistProbe(l.page);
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

  }

  if (!process.env.VDS_ONLY_O6) {
  // ---------- O19: capability-unknown at pull -> file-pc-answer -> replay ----------
  // L is the real filePc initiator (larger seeded peerId). Its inbound
  // file-pc-answer is held at the native ctrl onmessage boundary until R's
  // genuine chat-sync-pull arrives; 800ms later exactly that original event
  // is released. The replay file-meta must appear only after that, proving
  // the current bounded open-lane wait instead of the old silent drop.
  {
    const room = `chatord-19-${TOK}`;
    const name = `ord19-${TOK}.bin`;
    const size = 96 * 1024 + 31;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 43 + 23) & 255;
    const hash = sha256(fixture);
    const cap = `ord19 ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await enter(d.page, url('push', room), `D19-${TOK}`);
    await enter(l.page, url('view', room), `L19-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O19 live donor paired');
    // A bound session is not a sendable one: chat sends need open file lanes
    // (and chat capability), so wait for the real readiness gate the app uses
    // instead of racing it and silently dropping the send.
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O19 donor has four ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    await until(async () => {
      const s = await cardState(l.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O19 live member retained the attachment', 40000);
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    // L is already inside the room and is not navigating again: instrument
    // the LIVE document rather than relying on addInitScript (which would
    // only affect a future navigation).
    await l.page.evaluate(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO19) return;
      const st = window.__ordO19 = { held: null, pullSeen: 0, released: false, releaseAt: 0, meta: null, metaAt: 0 };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-meta' && m.hist === true && m.name === fname && m.size === fsize && !st.meta) {
              st.meta = { seq: m.seq, aid: m.aid };
              st.metaAt = performance.now();
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      st.releaseAnswer = () => {
        if (st.released || !st.held) return 0;
        st.released = true;
        st.releaseAt = performance.now();
        st.held.app.call(st.held.ch, st.held.ev);
        return 1;
      };
      st.restore = () => {
        try { RTCDataChannel.prototype.send = origSend; } catch {}
        try { if (desc) Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
      };
      if (!desc || !desc.set) return;
      Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(fn) {
          if (typeof fn !== 'function') { desc.set.call(this, fn); return; }
          const ch = this;
          if (ch.label !== 'ctrl') { desc.set.call(ch, fn); return; }
          desc.set.call(ch, function (ev) {
            try {
              const m = JSON.parse(ev.data);
              if (m && m.type === 'file-pc-answer' && !st.released && !st.held) {
                st.held = { ch, ev, app: fn };
                return; // held at native inbound boundary
              }
              if (m && m.type === 'chat-sync-pull') {
                st.pullSeen++;
                if (st.held && !st.released) setTimeout(() => { try { st.releaseAnswer(); } catch (_) {} }, 800);
              }
            } catch {}
            return fn.call(ch, ev);
          });
        },
      });
    }, { roomTok: room, fname: name, fsize: size });
    const hooked = await l.page.evaluate(() => !!(window.__ordO19
      && window.__ordO19.releaseAnswer && window.__ordO19.restore));
    assert(hooked, 'O19 live L wrapper was not installed before R entered');
    log('O19-hook', 'live L ctrl onmessage/send wrapper installed; answer hold armed');
    await enter(r.page, url('file', room), `R19-${TOK}`);
    try {
    await waitNumber(r.page, '#peerCountLabel', 1, 'O19 requester sees retained donor');
    const card = await until(async () => {
      const s = await cardState(r.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O19 replay completed after held answer release', 60000);
    const st = await l.page.evaluate(() => {
      const s = window.__ordO19;
      return s ? { held: !!s.held, pullSeen: s.pullSeen, released: s.released, releaseAt: s.releaseAt, meta: s.meta, metaAt: s.metaAt } : null;
    });
    assert(st && st.held, 'O19 no inbound file-pc-answer was held');
    assert(st.pullSeen > 0, 'O19 no genuine chat-sync-pull reached the donor while answer held');
    assert(st.released && st.releaseAt > 0, 'O19 held answer was not released after the pull');
    assert(st.meta && st.metaAt > st.releaseAt,
      `O19 replay file-meta did not follow the held-answer release: ${JSON.stringify(st)}`);
    const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
    assert(got.length === size && sha256(got) === hash, 'O19 replay bytes/hash mismatch');
    const cards = await r.page.locator('#chatList .chat-msg').filter({ hasText: name }).count();
    assert(cards === 1, `O19 requester kept ${cards} cards, want 1`);
    log('O19', `PASS capability-unknown-at-pull: held answer, ${st.pullSeen} pull(s), released +${Math.round(st.metaAt - st.releaseAt)}ms before hist meta; one card/hash`);
    } finally {
      await l.page.evaluate(() => {
        const s = window.__ordO19;
        if (s) { s.releaseAnswer(); s.restore(); }
      }).catch(() => {});
    }
  }
  }

  if (!process.env.VDS_ONLY_O6) {
  // ---------- O19b: late file-pc-answer AFTER the replay ended ----------
  // Negative arm of the capability boundary. The donor's inbound
  // file-pc-answer stays held across the pull (replay cannot carry bytes),
  // then the requester ENDS the replay with its own public clear control.
  // Releasing the genuine old answer afterwards must not emit a hist
  // file-meta for that replay, must not produce accept/done-ack on the
  // requester, and must not resurrect the cleared card/bytes. The clear is a
  // real, deterministic replay end; no artificial timers are shortened.
  {
    const room = `chatord-19b-${TOK}`;
    const name = `ord19b-${TOK}.bin`;
    const size = 96 * 1024 + 41;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 37 + 7) & 255;
    const hash = sha256(fixture);
    const cap = `ord19b ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await enter(d.page, url('push', room), `D19b-${TOK}`);
    await enter(l.page, url('view', room), `L19b-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O19b live donor paired');
    // Same readiness gate as O19/O18: chat attachment sends silently drop
    // until the peer's chat-hello landed and its file lanes are open, so
    // wait for all four ready lanes before sending the fixture.
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O19b donor has four ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    await until(async () => {
      const s = await cardState(l.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O19b donor retained the attachment', 40000);
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.evaluate(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok) || window.__ordO19b) return;
      const st = window.__ordO19b = {
        held: null, pulls: 0, requests: 0, metaSends: 0, released: false,
        cancels: [], acks: [], pullRid: null, pullCh: null,
      };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-meta' && m.hist === true && m.name === fname && m.size === fsize) st.metaSends++;
            if (m && m.type === 'chat-sync-cancel-ack') {
              st.acks.push({ rid: m.rid, sameChannel: this === st.pullCh, at: performance.now() });
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      st.releaseAnswer = () => {
        if (st.released || !st.held) return 0;
        st.released = true;
        st.held.app.call(st.held.ch, st.held.ev);
        return 1;
      };
      st.restore = () => {
        try { RTCDataChannel.prototype.send = origSend; } catch {}
        try { if (desc) Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (!desc || !desc.set) return;
      Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(fn) {
          if (typeof fn !== 'function') { desc.set.call(this, fn); return; }
          const ch = this;
          if (ch.label !== 'ctrl') { desc.set.call(ch, fn); return; }
          desc.set.call(ch, function (ev) {
            try {
              const m = JSON.parse(ev.data);
              if (m && m.type === 'file-pc-answer' && !st.released && !st.held) {
                st.held = { ch, ev, app: fn };
                return; // held at native inbound boundary, never auto-released
              }
              if (m && m.type === 'chat-sync-cancel') {
                const out = fn.call(ch, ev);
                st.cancels.push({ rid: m.rid, sameChannel: ch === st.pullCh, at: performance.now() });
                return out;
              }
              if (m && m.type === 'chat-sync-pull') {
                st.pulls++;
                st.pullRid = m.rid;
                st.pullCh = ch;
              }
              if (m && m.type === 'chat-sync-request') st.requests++;
            } catch {}
            return fn.call(ch, ev);
          });
        },
      });
    }, { roomTok: room, fname: name, fsize: size });
    const lHooked = await l.page.evaluate(() => !!(window.__ordO19b && window.__ordO19b.releaseAnswer && window.__ordO19b.restore));
    assert(lHooked, 'O19b live L wrapper was not installed before R entered');
    await r.context.addInitScript(({ roomTok }) => {
      if (!location.hash.includes(roomTok) || window.__ordO19bR) return;
      const st = window.__ordO19bR = { metas: [], sent: [], restore: null };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && ['file-accept', 'file-reject', 'file-done-ack'].includes(m.type)) st.sent.push({ type: m.type, seq: m.seq, at: performance.now() });
          }
        } catch {}
        return origSend.call(this, data);
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (desc && desc.set) {
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          configurable: true, enumerable: desc.enumerable,
          get() { return desc.get.call(this); },
          set(fn) {
            desc.set.call(this, function (ev) {
              try {
                if (this.label === 'ctrl' && typeof ev.data === 'string') {
                  const m = JSON.parse(ev.data);
                  if (m && m.type === 'file-meta' && m.hist === true) st.metas.push({ seq: m.seq, aid: m.aid, id: m.id, at: performance.now() });
                }
              } catch {}
              return fn.call(this, ev);
            });
          },
        });
      }
      st.restore = () => {
        try { RTCDataChannel.prototype.send = origSend; } catch {}
        try { Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
      };
    }, { roomTok: room });
    await enter(r.page, url('file', room), `R19b-${TOK}`);
    try {
    await waitNumber(r.page, '#peerCountLabel', 1, 'O19b requester sees retained donor');
    const rHookB = await r.page.evaluate(() => !!(window.__ordO19bR && window.__ordO19bR.restore));
    assert(rHookB, 'O19b requester observer missing after enter');
    const first = await until(() => l.page.evaluate(() => {
      const s = window.__ordO19b;
      return s && s.pulls >= 1 ? { pulls: s.pulls, requests: s.requests, metas: s.metaSends, held: !!s.held, pullRid: s.pullRid } : null;
    }), 'O19b first pull at capability-unknown donor', 60000);
    assert(first.metas === 0, `O19b replay emitted hist meta while capability unknown: ${JSON.stringify(first)}`);
    assert(first.held, 'O19b no inbound file-pc-answer was held');
    // The replay's card exists (batch meta) but no bytes can flow yet.
    const pendingCard = await until(async () => {
      const s = await cardState(r.page, name);
      return s && s.found ? s : null;
    }, 'O19b requester has the pending replayed card', 30000);
    log('O19b-pending', JSON.stringify({ first, card: pendingCard }));
    // Public end: clear this room's chat (deterministic replay end, no timer).
    r.page.once('dialog', (dlg) => dlg.accept());
    await openRoomDetails(r.page);
    await r.page.click('#chatClearBtn');
    const cleared = await until(() => r.page.evaluate((fname) => {
      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
        Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
      return cards.length === 0 ? true : null;
    }, name), 'O19b chat cleared (replay ended)', 20000);
    assert(cleared === true, 'O19b clear did not remove the pending card');
    const cancelAck = await until(() => l.page.evaluate(() => {
      const s = window.__ordO19b;
      if (!s || !s.pullRid) return null;
      const ack = s.acks.find((a) => a.rid === s.pullRid && a.sameChannel);
      const cancel = s.cancels.some((c) => c.rid === s.pullRid && c.sameChannel);
      return ack && cancel ? { rid: ack.rid, sameChannel: true } : null;
    }), 'O19b donor observed matching cancel and emitted same-channel ACK', 10000);
    log('O19b-cancel', JSON.stringify({ pullRid: first.pullRid, cancelAck }));
    assert(cancelAck.rid === first.pullRid, `O19b cancel ACK rid mismatch: ${JSON.stringify({ first, cancelAck })}`);
    // Only after the donor processed the exact-rid cancel and ACKed on the
    // same ctrl channel may the already-held genuine answer be released.
    const rel = await l.page.evaluate(() => window.__ordO19b.releaseAnswer());
    assert(rel === 1, `O19b held answer release failed: ${rel}`);
    await sleep(2500);
    const late = await r.page.evaluate((fname) => {
      const st = window.__ordO19bR;
      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
        Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
      return { metas: st.metas.length, sent: st.sent, cards: cards.length };
    }, name);
    const donorLate = await l.page.evaluate(() => {
      const s = window.__ordO19b;
      return { metas: s.metaSends };
    });
    assert(late.metas === 0, `O19b late answer emitted a stale hist meta: ${JSON.stringify(late)}`);
    assert(donorLate.metas === 0, `O19b donor emitted hist meta after replay ended: ${JSON.stringify(donorLate)}`);
    assert(late.sent.length === 0, `O19b late answer produced accept/done-ack: ${JSON.stringify(late.sent)}`);
    assert(late.cards === 0, `O19b cleared card resurrected after late answer: ${late.cards}`);
    log('O19b', 'PASS late answer after replay end: no stale hist meta/accept/done-ack, no card resurrection');
    } finally {
      await l.page.evaluate(() => { const s = window.__ordO19b; if (s) { s.releaseAnswer(); s.restore(); } }).catch(() => {});
      await r.page.evaluate(() => { const s = window.__ordO19bR; if (s) s.restore(); }).catch(() => {});
    }
  }
  }

  if (!process.env.VDS_ONLY_O6) {
  // ---------- O18: stale old-donor replay overlaps new-donor replay ----------
  // A (D) is selected first and its genuine hist:true file-meta is held at
  // its native ctrl send boundary; B (L) offers are held so A is the only
  // visible donor. The requester's real 60s silence expiry fails over to B.
  // B replays with its genuine file chunks held in flight; A's stale meta is
  // released mid-replay, then B's chunks. Final: one card, no pending row,
  // SHA-256-equal bytes, no stale mutation.
  {
    const room = `chatord-18-${TOK}`;
    const name = `ord18-${TOK}.bin`;
    const size = 96 * 1024 + 29;
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 47 + 29) & 255;
    const hash = sha256(fixture);
    const cap = `ord18 ${TOK}`;
    await d.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await l.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await r.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await enter(d.page, url('push', room), `D18-${TOK}`);
    await enter(l.page, url('view', room), `L18-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O18 old donor paired');
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O18 old donor has four ready lanes');
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    await until(async () => {
      const s = await cardState(l.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O18 second donor retained the live attachment', 40000);
    await d.page.evaluate(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO18A) return;
      const st = window.__ordO18A = { held: null, released: false, meta: null };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-meta' && m.hist === true && m.name === fname && m.size === fsize) {
              st.meta = { seq: m.seq, aid: m.aid };
              if (!st.held && !st.released) {
                st.held = { ch: this, data };
                return undefined; // hold the genuine stale old-donor meta
              }
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      st.releaseMeta = () => {
        if (st.released || !st.held) return 0;
        st.released = true;
        origSend.call(st.held.ch, st.held.data);
        return 1;
      };
      st.restore = () => { try { RTCDataChannel.prototype.send = origSend; } catch {} };
    }, { roomTok: room, fname: name, fsize: size });
    await l.page.evaluate(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok)) return;
      if (window.__ordO18B) return;
      const st = window.__ordO18B = { offers: [], offerReleased: false, meta: null, histSeq: null, chunks: [], chunksReleased: false };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'chat-sync-offer' && !st.offerReleased) {
              st.offers.push({ ch: this, data, rid: m.rid, count: m.count, at: performance.now() });
              return undefined;
            }
            if (m && m.type === 'file-meta' && m.hist === true && m.name === fname && m.size === fsize) {
              st.meta = { seq: m.seq, aid: m.aid };
              st.histSeq = m.seq;
            }
          }
        } catch {}
        if (/^file-\d+$/.test(String(this.label || '')) && data instanceof ArrayBuffer && data.byteLength >= 8 && st.histSeq !== null && !st.chunksReleased) {
          const dv = new DataView(data);
          if (dv.getUint32(0, true) === st.histSeq) {
            st.chunks.push({ ch: this, data });
            return undefined;
          }
        }
        return origSend.call(this, data);
      };
      st.releaseSome = (n) => {
        let k = Math.min(n | 0, st.chunks.length);
        let sent = 0;
        while (k-- > 0) {
          const h = st.chunks.shift();
          if (!h) break;
          try { origSend.call(h.ch, h.data); sent++; } catch {}
        }
        return sent;
      };
      st.dropOffers = () => {
        const n = st.offers.length;
        st.offers.length = 0;
        return n;
      };
      st.releaseOfferRid = (rid) => {
        let n = 0;
        st.offers = st.offers.filter((h) => {
          if (h.rid !== rid) return true;
          try { origSend.call(h.ch, h.data); n++; } catch {}
          return false;
        });
        return n;
      };
      st.releaseOffers = () => {
        if (st.offerReleased) return 0;
        st.offerReleased = true;
        let n = 0;
        for (const h of st.offers) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
      st.releaseChunks = () => {
        if (st.chunksReleased) return 0;
        st.chunksReleased = true;
        let n = 0;
        for (const h of st.chunks) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
      st.restore = () => { try { RTCDataChannel.prototype.send = origSend; } catch {} };
    }, { roomTok: room, fname: name, fsize: size });
    const hooks = await Promise.all([
      d.page.evaluate(() => !!(window.__ordO18A && window.__ordO18A.releaseMeta && window.__ordO18A.restore)),
      l.page.evaluate(() => !!(window.__ordO18B && window.__ordO18B.releaseOffers && window.__ordO18B.releaseChunks && window.__ordO18B.restore)),
    ]);
    assert(hooks[0] && hooks[1], `O18 live hooks not installed before R: ${JSON.stringify(hooks)}`);
    log('O18-hooks', 'live A/B native send wrappers installed before R');
    // Receiver-native observer: every inbound hist meta / binary chunk and
    // every outbound accept/ack on R is recorded from the RTC boundary only.
    await r.context.addInitScript(({ roomTok }) => {
      if (!location.hash.includes(roomTok) || window.__ordO18R) return;
      const st = window.__ordO18R = { metas: [], chunks: [], ctrlIn: [], sent: [], restore: null };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && ['file-accept', 'file-reject', 'file-done-ack'].includes(m.type)) {
              st.sent.push({ type: m.type, seq: m.seq, at: performance.now() });
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (desc && desc.set) {
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          configurable: true, enumerable: desc.enumerable,
          get() { return desc.get.call(this); },
          set(fn) {
            desc.set.call(this, function (ev) {
              try {
                if (this.label === 'ctrl' && typeof ev.data === 'string') {
                  const m = JSON.parse(ev.data);
                  if (m && ['file-meta', 'file-accept', 'file-reject', 'file-done', 'file-done-ack', 'file-abort'].includes(m.type)) {
                    st.ctrlIn.push({ type: m.type, seq: m.seq, aid: m.aid, id: m.id, hist: !!m.hist, at: performance.now() });
                  }
                  if (m && m.type === 'file-meta' && m.hist === true) {
                    st.metas.push({ seq: m.seq, aid: m.aid, id: m.id, name: m.name, size: m.size, total: m.totalChunks, at: performance.now() });
                  }
                } else if (/^file-\d+$/.test(String(this.label || '')) && ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8) {
                  const dv = new DataView(ev.data);
                  st.chunks.push({ seq: dv.getUint32(0, true), idx: dv.getUint32(4, true), bytes: ev.data.byteLength, lane: this.label, at: performance.now() });
                }
              } catch {}
              return fn.call(this, ev);
            });
          },
        });
      }
      st.restore = () => {
        try { RTCDataChannel.prototype.send = origSend; } catch {}
        try { Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
      };
    }, { roomTok: room });
    await enter(r.page, url('file', room), `R18-${TOK}`);
    const r18Hook = await r.page.evaluate(() => !!(window.__ordO18R && window.__ordO18R.restore));
    assert(r18Hook, 'O18 requester observer missing after enter');
    try {
    await waitNumber(r.page, '#peerCountLabel', 2, 'O18 requester sees both donors');
    const oldHeld = await until(() => d.page.evaluate(() => (window.__ordO18A && window.__ordO18A.held ? window.__ordO18A.meta : null)),
      'O18 old donor meta held for first pull', 90000);
    log('O18-old-held', JSON.stringify(oldHeld));
    const staleOffers = await l.page.evaluate(() => {
      const s = window.__ordO18B;
      return s.offers.map((h) => ({ rid: h.rid, count: h.count }));
    });
    const staleRids = Array.from(new Set(staleOffers.map((h) => h.rid)));
    log('O18-stale-offers', `count=${staleOffers.length} rids=${JSON.stringify(staleRids)}`);
    const dropped = await l.page.evaluate(() => window.__ordO18B.dropOffers());
    log('O18-drop-stale', `dropped=${dropped}`);
    const fresh = await until(() => l.page.evaluate(() => {
      const s = window.__ordO18B;
      return s && s.offers.length
        ? { rid: s.offers[0].rid, count: s.offers[0].count, held: s.offers.length }
        : null;
    }), 'O18 fresh second-donor offer after failover', 90000);
    log('O18-retry', `rid=${fresh.rid} count=${fresh.count} held=${fresh.held}`);
    assert(!staleRids.includes(fresh.rid), `O18 fresh offer rid ${fresh.rid} is stale`);
    assert(fresh.count > 0, `O18 fresh donor offer count=${fresh.count} (no retained history)`);
    const offs = await l.page.evaluate((rid) => window.__ordO18B.releaseOfferRid(rid), fresh.rid);
    assert(offs >= 1, `O18 released ${offs} offers for rid ${fresh.rid}`);
    const bMeta = await until(() => l.page.evaluate(() => (window.__ordO18B && window.__ordO18B.meta ? window.__ordO18B.meta : null)),
      'O18 second donor replay meta', 30000);
    const bChunks = await until(() => l.page.evaluate(() => {
      const s = window.__ordO18B;
      return s && s.chunks.length ? s.chunks.length : null;
    }), 'O18 second donor replay chunks held in flight', 30000);
    log('O18-new-inflight', `meta=${JSON.stringify(bMeta)} heldChunks=${bChunks}`);
    // Release ONE B chunk first: the stale A meta must be released only
    // after the requester natively holds B's meta and a real prefix.
    const someRel = await l.page.evaluate(() => window.__ordO18B.releaseSome(1));
    assert(someRel === 1, `O18 released ${someRel} B prefix chunks, want 1`);
    const rPrefix = await until(() => r.page.evaluate((seq) => {
      const st = window.__ordO18R;
      const meta = st.metas.find((m) => m.seq === seq);
      const got = st.chunks.filter((c) => c.seq === seq).length;
      return meta && got >= 1 ? { total: meta.total, got } : null;
    }, bMeta.seq), 'O18 requester holds B meta + prefix before stale A release', 30000);
    log('O18-b-prefix', JSON.stringify(rPrefix));
    const oldRel = await d.page.evaluate(() => window.__ordO18A.releaseMeta());
    assert(oldRel === 1, `O18 old meta release failed: ${oldRel}`);
    await sleep(500);
    const chunkRel = await l.page.evaluate(() => window.__ordO18B.releaseChunks());
    assert(chunkRel === bChunks - 1, `O18 released ${chunkRel} remaining chunks, held ${bChunks}`);
    const final = await until(async () => {
      const s = await r.page.evaluate((fname) => {
        const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
          Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
        const btn = cards[0] && cards[0].querySelector('[data-chat-dl]');
        const status = cards[0] && cards[0].querySelector('[data-chat-file-status]');
        const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
          .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
        return {
          cards: cards.length, rows: rows.length,
          doneRows: rows.filter((el) => /Done|\u5b8c\u6210/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
          status: status ? status.textContent || '' : '', dlVisible: !!btn && !btn.classList.contains('hidden'),
          pendingRows: rows.filter((el) => !/Done|\u5b8c\u6210|Failed|\u4f20\u8f93\u5931\u8d25/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
        };
      }, name);
      return s && s.cards === 1 && s.rows <= 1 && s.pendingRows === 0
        && (s.rows === 0 || s.doneRows === 1)
        && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O18 overlap settled one card/no pending row', 60000);
    const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
    assert(got.length === size && sha256(got) === hash, 'O18 overlap bytes/hash mismatch');
    // Sole-owner proof on the receiver: same aid on both metas, stale A's
    // seq never accepted/acked and never produced bytes, B owns every chunk.
    const obs = await r.page.evaluate(({ aSeq, bSeq }) => {
      const st = window.__ordO18R;
      const metaA = st.metas.find((m) => m.seq === aSeq);
      const metaB = st.metas.find((m) => m.seq === bSeq);
      const chunksA = st.chunks.filter((c) => c.seq === aSeq);
      const chunksB = st.chunks.filter((c) => c.seq === bSeq);
      const sentA = st.sent.filter((m) => m.seq === aSeq);
      const sentB = st.sent.filter((m) => m.seq === bSeq);
      return {
        metaA: metaA ? { seq: metaA.seq, aid: metaA.aid, id: metaA.id, total: metaA.total } : null,
        metaB: metaB ? { seq: metaB.seq, aid: metaB.aid, id: metaB.id, total: metaB.total } : null,
        chunksA: chunksA.length,
        idxB: Array.from(new Set(chunksB.map((c) => c.idx))).sort((x, y) => x - y),
        countB: chunksB.length,
        lastBAt: chunksB.reduce((mx, c) => Math.max(mx, c.at), 0),
        sentA, sentB,
        doneB: st.ctrlIn.filter((m) => m.type === 'file-done' && m.seq === bSeq).length,
      };
    }, { aSeq: oldHeld.seq, bSeq: bMeta.seq });
    assert(obs.metaA && obs.metaB, `O18 requester did not observe both hist metas: ${JSON.stringify(obs)}`);
    assert(obs.metaA.aid === obs.metaB.aid && obs.metaA.id !== obs.metaB.id && obs.metaA.seq !== obs.metaB.seq,
      `O18 replay identity wrong (aid/id/seq): ${JSON.stringify(obs)}`);
    assert(obs.chunksA === 0, `O18 stale A produced receiver bytes: ${JSON.stringify(obs)}`);
    const aAccepted = obs.sentA.filter((m) => m.type === 'file-accept' || m.type === 'file-done-ack');
    assert(aAccepted.length === 0,
      `O18 stale A was accepted/acked by receiver: ${JSON.stringify(aAccepted)}`);
    assert(obs.sentA.every((m) => m.type === 'file-reject'),
      `O18 stale A produced a non-reject response: ${JSON.stringify(obs.sentA)}`);
    assert(obs.countB === obs.metaB.total && obs.idxB.length === obs.metaB.total && obs.idxB.every((v, i) => v === i),
      `O18 B all-chunks incomplete: ${JSON.stringify(obs)}`);
    const accB = obs.sentB.filter((m) => m.type === 'file-accept').length;
    const ackB = obs.sentB.find((m) => m.type === 'file-done-ack');
    assert(accB === 1 && ackB, `O18 B accept/ack wrong: ${JSON.stringify(obs.sentB)}`);
    assert(ackB.at > obs.lastBAt, `O18 B ack before all chunks: ${JSON.stringify({ ackAt: ackB.at, lastBAt: obs.lastBAt })}`);
    assert(obs.doneB >= 1, `O18 B file-done missing: ${JSON.stringify(obs)}`);
    log('O18', `PASS old/new donor overlap: old meta released during ${bChunks}-chunk new replay; one card/no pending/hash`);
    } finally {
      await d.page.evaluate(() => { const s = window.__ordO18A; if (s) { s.releaseMeta(); s.restore(); } }).catch(() => {});
      await l.page.evaluate(() => { const s = window.__ordO18B; if (s) { s.releaseOffers(); s.releaseChunks(); s.restore(); } }).catch(() => {});
    }
  }

  if (!process.env.VDS_ONLY_O6) {
  // ---------- O20: in-flight old replay overlaps new donor replay ----------
  // A/D's genuine replay is already in flight: its hist meta and all but the
  // final binary chunk are delivered, and that final chunk is held at the
  // native file-lane send. With A's ctrl/session still alive, the requester's
  // real 60s silence expiry fails over to B/L. B replays with its genuine
  // file chunks held; A's stale final chunk is released while B is in flight,
  // then B's chunks. Final: exactly one card, zero pending rows, Done,
  // SHA-256 equal; stale A cannot corrupt or complete B.
  {
    const room = `chatord-20-${TOK}`;
    const name = `ord20-${TOK}.bin`;
    const size = 96 * 1024 + 29; // 2 chunks: hold the final one
    const fixture = Buffer.alloc(size);
    for (let i = 0; i < size; i++) fixture[i] = (i * 53 + 31) & 255;
    const hash = sha256(fixture);
    const cap = `ord20 ${TOK}`;
    for (const old of [d, l, r]) {
      try { if (old && old.context) await old.context.close(); } catch {}
    }
    d = await createPage(relayUrl, 0);
    l = await createPage(relayUrl, 2);
    r = await createPage(relayUrl, 1);
    await enter(d.page, url('push', room), `D20-${TOK}`);
    await enter(l.page, url('view', room), `L20-${TOK}`);
    await waitNumber(d.page, '#peerCountLabel', 1, 'O20 old donor paired');
    // Seed only once the donor is sendable: four open lanes and the peer's
    // chat-hello on the captured ctrl channel (peer count is just the bind).
    await waitNumber(d.page, '#fileChannelStatus', 4, 'O20 old donor has four ready lanes');
    await until(() => d.page.evaluate(() => {
      const st = window.__ordO20Cap;
      return st && st.hello && st.dc && st.dc.readyState === 'open' ? true : null;
    }), 'O20 old donor received chat capability', 30000);
    await d.page.fill('#chatInput', cap);
    await d.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: fixture });
    await until(async () => {
      const s = await cardState(l.page, name);
      return s && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O20 new donor retained the live attachment', 40000);
    await d.page.evaluate(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok) || window.__ordO20A) return;
      const st = window.__ordO20A = { meta: null, histSeq: null, total: null, held: null, doneHeld: null, released: false };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'file-meta' && m.hist === true && m.name === fname && m.size === fsize) {
              st.meta = { seq: m.seq, aid: m.aid };
              st.histSeq = m.seq;
              st.total = m.totalChunks;
            }
            if (m && m.type === 'file-done' && st.histSeq !== null && m.seq === st.histSeq && !st.released) {
              st.doneHeld = { ch: this, data };
              return undefined; // keep the old replay incomplete too
            }
          }
          if (/^file-\d+$/.test(String(this.label || '')) && data instanceof ArrayBuffer && data.byteLength >= 8
            && st.histSeq !== null && !st.held && !st.released) {
            const dv = new DataView(data);
            if (dv.getUint32(0, true) === st.histSeq && dv.getUint32(4, true) === st.total - 1) {
              st.held = { ch: this, data };
              return undefined; // hold only the final stale old chunk
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      st.releaseFinal = () => {
        if (st.released || !st.held) return 0;
        st.released = true;
        origSend.call(st.held.ch, st.held.data);
        if (st.doneHeld) { try { origSend.call(st.doneHeld.ch, st.doneHeld.data); } catch {} }
        return 1;
      };
      st.restore = () => { try { RTCDataChannel.prototype.send = origSend; } catch {} };
    }, { roomTok: room, fname: name, fsize: size });
    await l.page.evaluate(({ roomTok, fname, fsize }) => {
      if (!location.hash.includes(roomTok) || window.__ordO20B) return;
      const st = window.__ordO20B = { offers: [], offerReleased: false, meta: null, histSeq: null, chunks: [], chunksReleased: false };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && m.type === 'chat-sync-offer' && !st.offerReleased) {
              st.offers.push({ ch: this, data, rid: m.rid, count: m.count, at: performance.now() });
              return undefined;
            }
            if (m && m.type === 'file-meta' && m.hist === true && m.name === fname && m.size === fsize) {
              st.meta = { seq: m.seq, aid: m.aid, id: m.id, total: m.totalChunks };
              st.histSeq = m.seq;
            }
          }
        } catch {}
        if (/^file-\d+$/.test(String(this.label || '')) && data instanceof ArrayBuffer && data.byteLength >= 8
          && st.histSeq !== null && !st.chunksReleased) {
          const dv = new DataView(data);
          if (dv.getUint32(0, true) === st.histSeq) {
            st.chunks.push({ ch: this, data });
            return undefined;
          }
        }
        return origSend.call(this, data);
      };
      st.releaseOffers = () => {
        if (st.offerReleased) return 0;
        st.offerReleased = true;
        let n = 0;
        for (const h of st.offers) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
      st.releaseOfferRid = (rid) => {
        let n = 0;
        st.offers = st.offers.filter((h) => {
          if (h.rid !== rid) return true;
          try { origSend.call(h.ch, h.data); n++; } catch {}
          return false;
        });
        return n;
      };
      st.releaseChunks = () => {
        if (st.chunksReleased) return 0;
        st.chunksReleased = true;
        let n = 0;
        for (const h of st.chunks) { try { origSend.call(h.ch, h.data); n++; } catch {} }
        return n;
      };
      st.restore = () => { try { RTCDataChannel.prototype.send = origSend; } catch {} };
    }, { roomTok: room, fname: name, fsize: size });
    try {
    await r.context.addInitScript(({ roomTok }) => {
      if (!location.hash.includes(roomTok) || window.__ordO20R) return;
      const st = window.__ordO20R = { metas: [], chunks: [], ctrlIn: [], sent: [], restore: null };
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        try {
          if (this.label === 'ctrl' && typeof data === 'string') {
            const m = JSON.parse(data);
            if (m && ['file-accept', 'file-reject', 'file-done-ack', 'file-done', 'file-abort'].includes(m.type)) {
              st.sent.push({ type: m.type, seq: m.seq, aid: m.aid, id: m.id, at: performance.now() });
            }
          }
        } catch {}
        return origSend.call(this, data);
      };
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (desc && desc.set) {
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          configurable: true, enumerable: desc.enumerable,
          get() { return desc.get.call(this); },
          set(fn) {
            desc.set.call(this, function (ev) {
              try {
                if (this.label === 'ctrl' && typeof ev.data === 'string') {
                  const m = JSON.parse(ev.data);
                  if (m && ['file-meta', 'file-accept', 'file-reject', 'file-done', 'file-done-ack', 'file-abort'].includes(m.type)) {
                    st.ctrlIn.push({ type: m.type, seq: m.seq, aid: m.aid, id: m.id, name: m.name, size: m.size, totalChunks: m.totalChunks, hist: !!m.hist, at: performance.now() });
                  }
                  if (m && m.type === 'file-meta' && m.hist === true) {
                    st.metas.push({ seq: m.seq, aid: m.aid, id: m.id, name: m.name, size: m.size, total: m.totalChunks, at: performance.now() });
                  }
                } else if (/^file-\d+$/.test(String(this.label || '')) && ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8) {
                  const dv = new DataView(ev.data);
                  st.chunks.push({ seq: dv.getUint32(0, true), idx: dv.getUint32(4, true), bytes: ev.data.byteLength, lane: this.label, at: performance.now() });
                }
              } catch {}
              return fn.call(this, ev);
            });
          },
        });
      }
      st.restore = () => {
        try { RTCDataChannel.prototype.send = origSend; } catch {}
        try { Object.defineProperty(RTCDataChannel.prototype, 'onmessage', desc); } catch {}
      };
    }, { roomTok: room });
    const hooks = await Promise.all([
      d.page.evaluate(() => !!(window.__ordO20A && window.__ordO20A.releaseFinal && window.__ordO20A.restore)),
      l.page.evaluate(() => !!(window.__ordO20B && window.__ordO20B.releaseOffers && window.__ordO20B.releaseChunks && window.__ordO20B.restore)),
    ]);
    assert(hooks[0] && hooks[1], `O20 live hooks missing: ${JSON.stringify(hooks)}`);
    await enter(r.page, url('file', room), `R20-${TOK}`);
    const rHook = await r.page.evaluate(() => !!(window.__ordO20R && window.__ordO20R.restore));
    assert(rHook, 'O20 requester observer missing after enter');
    await waitNumber(r.page, '#peerCountLabel', 2, 'O20 requester sees both donors');
    const inFlight = await until(() => d.page.evaluate(() => {
      const s = window.__ordO20A;
      return s && s.meta && s.held ? { meta: s.meta, total: s.total } : null;
    }), 'O20 old donor replay in flight with final chunk held', 60000);
    log('O20-old-inflight', JSON.stringify(inFlight));
    const aSeq = inFlight.meta.seq;
    const aTotal = inFlight.total;
    const aPre = await until(async () => {
      const s = await r.page.evaluate(({ seq }) => {
        const st = window.__ordO20R;
        const meta = st.metas.find((m) => m.seq === seq);
        const pre = meta && st.chunks.find((c) => c.seq === seq && c.idx < meta.total);
        return meta && pre ? { seq, total: meta.total, firstIdx: pre.idx, chunks: st.chunks.filter((c) => c.seq === seq).length } : null;
      }, { seq: aSeq });
      return s;
    }, 'O20 requester received an actual old pre-final chunk', 30000);
    log('O20-old-pre', JSON.stringify(aPre));
    // Receiver-native proof BEFORE the fresh request is honoured: the old
    // replay delivered every pre-final chunk (the final one stays held), and
    // the meta identity is the old donor's.
    const aAll = await until(() => r.page.evaluate(({ seq, total }) => {
      const st = window.__ordO20R;
      const meta = st.metas.find((m) => m.seq === seq);
      if (!meta) return null;
      const idx = Array.from(new Set(st.chunks.filter((c) => c.seq === seq).map((c) => c.idx))).sort((x, y) => x - y);
      return idx.length === Math.max(0, total - 1)
        ? { seq, aid: meta.aid, id: meta.id, total: meta.total, idx }
        : null;
    }, { seq: aSeq, total: aTotal }), 'O20 requester received all pre-final old chunks', 30000);
    assert(aAll.idx.every((i) => i >= 0 && i < aTotal - 1) && !aAll.idx.includes(aTotal - 1),
      `O20 pre-final old chunk set wrong: ${JSON.stringify(aAll)}`);
    log('O20-old-all-prefinal', JSON.stringify(aAll));
    // Offer-rid gate: only a rid that did not exist before the failover may
    // be released. Stale rids stay held (and are released only at cleanup).
    const staleOffers = await l.page.evaluate(() => window.__ordO20B.offers.map((h) => h.rid));
    assert(staleOffers.length >= 1, `O20 expected stale offers before failover, got ${staleOffers.length}`);
    const fresh = await until(() => l.page.evaluate((stale) => {
      const s = window.__ordO20B;
      const h = s && s.offers.find((o) => !stale.includes(o.rid));
      return h ? { rid: h.rid, count: h.count } : null;
    }, staleOffers), 'O20 fresh second-donor offer rid after failover', 90000);
    log('O20-retry', `stale=${JSON.stringify(Array.from(new Set(staleOffers)))} fresh=${fresh.rid} count=${fresh.count}`);
    assert(!staleOffers.includes(fresh.rid), `O20 fresh offer rid ${fresh.rid} is stale`);
    assert(fresh.count > 0, `O20 fresh donor offer count=${fresh.count} (no retained history)`);
    const offs = await l.page.evaluate((rid) => window.__ordO20B.releaseOfferRid(rid), fresh.rid);
    assert(offs >= 1, `O20 released ${offs} offers for fresh rid ${fresh.rid}`);
    const bMeta = await until(() => l.page.evaluate(() => (window.__ordO20B && window.__ordO20B.meta ? window.__ordO20B.meta : null)),
      'O20 new donor replay meta', 30000);
    assert(bMeta.total === aTotal, `O20 donors disagree on chunk count: ${bMeta.total} vs ${aTotal}`);
    // The first intercepted send is not a snapshot of the whole replay:
    // another lane can enqueue while the stale donor's final chunk travels.
    const bChunks = await until(() => l.page.evaluate((total) => {
      const s = window.__ordO20B;
      return s.chunks.length === total ? total : null;
    }, bMeta.total), 'O20 all new donor chunks held in flight', 30000);
    log('O20-new-inflight', `meta=${JSON.stringify(bMeta)} chunks=${bChunks}`);
    const aActive = await r.page.evaluate((seq) => window.__ordO20R.sent.some(
      (m) => m.seq === seq && m.type === 'file-accept'), aSeq);
    assert(aActive, `O20 old A seq ${aSeq} was not legitimately accepted while active`);
    const staleBoundary = await r.page.evaluate(() => {
      const st = window.__ordO20R;
      st.staleBoundary = st.sent.length;
      return st.staleBoundary;
    });
    const oldRel = await d.page.evaluate(() => window.__ordO20A.releaseFinal());
    assert(oldRel === 1, `O20 stale final release failed: ${oldRel}`);
    const aStale = await until(async () => {
      const s = await r.page.evaluate(({ seq, total }) => {
        const st = window.__ordO20R;
        const finalChunk = st.chunks.find((c) => c.seq === seq && c.idx === total - 1);
        return finalChunk ? {
          finalChunk: true, seq,
          terminal: st.ctrlIn.filter((m) => m.seq === seq && ['file-done', 'file-reject', 'file-abort'].includes(m.type)),
          sent: st.sent.filter((m) => m.seq === seq && ['file-accept', 'file-reject', 'file-done-ack'].includes(m.type)),
          afterBoundary: st.sent.slice(st.staleBoundary || 0).filter((m) => m.seq === seq
            && ['file-accept', 'file-done-ack'].includes(m.type)),
        } : null;
      }, { seq: aSeq, total: aTotal });
      return s;
    }, 'O20 stale old final chunk reached the requester', 30000);
    log('O20-old-stale', JSON.stringify(aStale));
    assert(aStale.afterBoundary.length === 0,
      `O20 stale old seq ${aSeq} was accepted/acked after release: ${JSON.stringify(aStale.afterBoundary)}`);
    assert(!aStale.sent.some((m) => m.type === 'file-done-ack'),
      `O20 stale old seq ${aSeq} was done-acked at some point: ${JSON.stringify(aStale.sent)}`);
    const chunkRel = await l.page.evaluate(() => window.__ordO20B.releaseChunks());
    assert(chunkRel === bChunks, `O20 released ${chunkRel} new chunks, held ${bChunks}`);
    const final = await until(async () => {
      const s = await r.page.evaluate((fname) => {
        const cards = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((el) =>
          Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes(fname)));
        const btn = cards[0] && cards[0].querySelector('[data-chat-dl]');
        const status = cards[0] && cards[0].querySelector('[data-chat-file-status]');
        const rows = Array.from(document.querySelectorAll('#transferList .transfer-item'))
          .filter((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(fname));
        return {
          cards: cards.length, rows: rows.length,
          doneRows: rows.filter((el) => /Done|\u5b8c\u6210/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
          status: status ? status.textContent || '' : '', dlVisible: !!btn && !btn.classList.contains('hidden'),
          pendingRows: rows.filter((el) => !/Done|\u5b8c\u6210|Failed|\u4f20\u8f93\u5931\u8d25/.test(el.querySelector('[data-speed]')?.textContent || '')).length,
        };
      }, name);
      return s && s.cards === 1 && s.rows <= 1 && s.pendingRows === 0
        && (s.rows === 0 || s.doneRows === 1)
        && /Done|\u5b8c\u6210/.test(s.status) && s.dlVisible ? s : null;
    }, 'O20 in-flight overlap settled one card', 60000);
    const bSeq = bMeta.seq;
    const bId = bMeta.id;
    const bAck = await until(async () => {
      const s = await r.page.evaluate(({ seq, id }) => {
        const st = window.__ordO20R;
        const meta = st.metas.find((m) => m.seq === seq && (id === undefined || m.id === id));
        const accept = st.sent.find((m) => m.type === 'file-accept' && m.seq === seq);
        const doneAck = st.sent.find((m) => m.type === 'file-done-ack' && m.seq === seq);
        const doneIn = st.ctrlIn.find((m) => m.type === 'file-done' && m.seq === seq);
        return meta && accept && doneAck && doneIn ? {
          seq, id, accept: true, doneAck: true, doneIn: true,
          chunks: st.chunks.filter((c) => c.seq === seq).length,
        } : null;
      }, { seq: bSeq, id: bId });
      return s;
    }, 'O20 requester accepted, received done, and acked new donor B', 60000);
    log('O20-new-ack', JSON.stringify(bAck));
    const bOwn = await r.page.evaluate(({ aSeq, bSeq }) => {
      const st = window.__ordO20R;
      const metaA = st.metas.find((m) => m.seq === aSeq);
      const metaB = st.metas.find((m) => m.seq === bSeq);
      const chunksB = st.chunks.filter((c) => c.seq === bSeq);
      const idxB = Array.from(new Set(chunksB.map((c) => c.idx))).sort((x, y) => x - y);
      const sentB = st.sent.filter((m) => m.seq === bSeq);
      const ack = sentB.find((m) => m.type === 'file-done-ack');
      return {
        metaA: metaA ? { seq: metaA.seq, aid: metaA.aid, id: metaA.id } : null,
        metaB: metaB ? { seq: metaB.seq, aid: metaB.aid, id: metaB.id, total: metaB.total } : null,
        idxB, countB: chunksB.length,
        ackAt: ack ? ack.at : 0, lastBAt: chunksB.reduce((mx, c) => Math.max(mx, c.at), 0),
        accepts: sentB.filter((m) => m.type === 'file-accept').length,
        acks: sentB.filter((m) => m.type === 'file-done-ack').length,
      };
    }, { aSeq, bSeq });
    assert(bOwn.metaA && bOwn.metaB && bOwn.metaA.aid === bOwn.metaB.aid && bOwn.metaA.id !== bOwn.metaB.id,
      `O20 replay identity wrong: ${JSON.stringify(bOwn)}`);
    assert(bOwn.countB === bOwn.metaB.total && bOwn.idxB.length === bOwn.metaB.total && bOwn.idxB.every((v, i) => v === i),
      `O20 B all-chunks incomplete: ${JSON.stringify(bOwn)}`);
    assert(bOwn.accepts === 1 && bOwn.acks === 1 && bOwn.ackAt > bOwn.lastBAt,
      `O20 B accept/ack or ordering wrong: ${JSON.stringify(bOwn)}`);
    const got = await downloadAndHash(r.page, r.page.locator('#chatList .chat-msg').filter({ hasText: name }).first(), name);
    assert(got.length === size && sha256(got) === hash, 'O20 overlap bytes/hash mismatch');
    const aFinal = await r.page.evaluate(({ seq, total, boundary }) => {
      const st = window.__ordO20R;
      const sent = st.sent.filter((m) => m.seq === seq && ['file-accept', 'file-reject', 'file-done-ack'].includes(m.type));
      return {
        chunks: st.chunks.filter((c) => c.seq === seq).map((c) => c.idx),
        sent,
        initialAccept: sent.some((m) => m.type === 'file-accept'),
        doneAcks: sent.filter((m) => m.type === 'file-done-ack'),
        afterBoundary: st.sent.slice(boundary).filter((m) => m.seq === seq
          && ['file-accept', 'file-done-ack'].includes(m.type)),
      };
    }, { seq: aSeq, total: aTotal, boundary: staleBoundary });
    assert(aFinal.initialAccept,
      `O20 old A seq ${aSeq} had no legitimate active accept: ${JSON.stringify(aFinal.sent)}`);
    assert(aFinal.doneAcks.length === 0,
      `O20 stale old seq ${aSeq} was done-acked at some point: ${JSON.stringify(aFinal.doneAcks)}`);
    assert(aFinal.afterBoundary.length === 0,
      `O20 stale old seq ${aSeq} was accepted/acked after release: ${JSON.stringify(aFinal.afterBoundary)}`);
    assert(bAck.id === bMeta.id && bAck.seq === bSeq, `O20 final identity is not B: ${JSON.stringify({ bMeta, bAck })}`);
    log('O20', `PASS old seq ${aSeq} pre-final received, stale final not accepted; B seq ${bSeq} accepted+done-ack; one card/no pending/hash`);
    } finally {
      await d.page.evaluate(() => { const s = window.__ordO20A; if (s) { s.releaseFinal(); s.restore(); } }).catch(() => {});
      await l.page.evaluate(() => { const s = window.__ordO20B; if (s) { s.releaseOffers(); s.releaseChunks(); s.restore(); } }).catch(() => {});
      await r.page.evaluate(() => { const s = window.__ordO20R; if (s) s.restore(); }).catch(() => {});
    }
  }

  }
  }
  }
  ok = true;
  log('result', onlyO16 ? 'PASS O16-only in-flight history before live meta' : process.env.VDS_ONLY_O6
    ? 'PASS O6-only replay lane-close abort'
    : 'PASS ordering corner-case regressions (O1 card-before-bytes, O2 done-before-tail-chunk, O3 cross-room detach, O4 same-aid handoff, O5 early ACK + next attachment, O6 replay lane-close abort, O7 ack-before-done-dispatch, O8 late-abort-after-finalize, O9 zero-byte replay, O10 done-before-non-tail-chunk, O11 reverse live-before-history, O12 live-partial/history-before-live-tail, O13 accept-stage abort, O14 finalize-abort-ack, O15 history-complete-before-live, O16 history-in-flight-before-live, O17 current legacy/no-fa1 branch, O18 donor overlap failover, O19 capability-unknown replay wait, O19b late answer after replay end, O20 in-flight old replay overlap)');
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
            allMetas: window.__ordO6.allMetas, ctrlSends: window.__ordO6.ctrlSends,
            wrapper: window.__ordO6.wrapper, installedAt: window.__ordO6.installedAt,
            capsOut: window.__ordO6.capsOut, capsIn: window.__ordO6.capsIn,
            pulls: window.__ordO6.pulls, metasIn: window.__ordO6.metasIn,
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
          historyLive: window.__ordHL ? {
            hellosReleased: window.__ordHL.releasedHellos,
            forwardedL: window.__ordHL.forwardedL,
            firstLRid: window.__ordHL.firstLRid,
            liveMeta: window.__ordHL.liveMeta,
            histMeta: window.__ordHL.histMeta,
            heldChunks: window.__ordHL.histChunks.length,
            out: window.__ordHL.out.filter((m) => m.type?.startsWith('chat-sync-') || m.type?.startsWith('file-')),
            in: window.__ordHL.in.filter((m) => m.type === 'chat-hello' || m.type === 'chat-history'
              || m.type?.startsWith('chat-sync-') || m.type?.startsWith('file-')),
          } : null,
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
