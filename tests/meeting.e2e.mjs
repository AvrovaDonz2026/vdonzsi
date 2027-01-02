// tests/meeting.e2e.mjs — 4-participant WebRTC meeting gate (camera, native screen, concurrent files).
//
// Local (default): serves this workspace on 127.0.0.1, one minimal local Nostr relay,
//                  offsite network isolated by the harness (WebSocket/HTTP blocked,
//                  public STUN stripped in the harness PC wrapper). Real app crypto/
//                  signaling handling over a real local socket; no production source changes.
// Live:             VDS_BASE_URL=https://v.donz.si/ npm test
//                  Same scenarios against the deployed app: real auto signaling,
//                  unchanged ICE config / public nodes.
//
// Run from tests/:  npm test        (or: node meeting.e2e.mjs)
// Narrow local scenarios: node meeting.e2e.mjs --chat (3 participants, no capture targets),
//   node meeting.e2e.mjs --fanout (4 participants, no capture targets, helper joins a new Nostr room).
// Default local npm test also runs chat + fanout after the meeting/tracker stages (reused pages).
// Optional env:     VDS_BASE_URL, VDS_EVIDENCE_PATH, VDS_CHROME_PATH (dev convenience only).

import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { startStaticServer as startAppStaticServer } from './static-assets.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const ORIGIN_APP = process.env.VDS_BASE_URL || '';
const LIVE = !!ORIGIN_APP;
const ARGV = process.argv.slice(2);
const ONLY_CHAT = ARGV.includes('--chat');
const ONLY_FANOUT = ARGV.includes('--fanout');
const MEETING_ONLY = ARGV.includes('--meeting-only');
if (ONLY_CHAT && ONLY_FANOUT) { console.error('[args] --chat and --fanout are mutually exclusive'); process.exit(2); }
if (MEETING_ONLY && (ONLY_CHAT || ONLY_FANOUT)) { console.error('[args] --meeting-only cannot combine with --chat/--fanout'); process.exit(2); }
const TRACKER_ONLY = ARGV.includes('--tracker-only');
if (TRACKER_ONLY && (LIVE || ONLY_CHAT || ONLY_FANOUT || MEETING_ONLY)) { console.error('[args] --tracker-only is local-only and mutually exclusive with --chat/--fanout/--meeting-only'); process.exit(2); }
const EVIDENCE_PATH = process.env.VDS_EVIDENCE_PATH || null; // optional sanitized JSON destination (CI diagnostics upload)
const runEpoch = Date.now();
// Bounded phase budgets (ms). Local loopback is fast; live discovery gets more room.
const BUDGET = ORIGIN_APP
  ? { room: 40000, tiles: 35000, frames: 12000, markers: 20000, lanes: 40000, files: 60000 }
  : { room: 25000, tiles: 40000, frames: 20000, markers: 15000, lanes: 30000, files: 30000 }; // local frames 20s (low-resource 4-browser decode varies; per-direction need stays 8); tiles 40s: covers one built-in 15s ICE watchdog + 25s presence cadence before a fresh pair (recovery probe measured ~36s incl. frame check); happy path unaffected
const t0 = Date.now();
const elapsed = () => Date.now() - t0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => randomBytes(n).toString('hex');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function normalizeRoomTokenForTest(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}
const log = (stage, msg) => console.log(`[${stage} +${(elapsed() / 1000).toFixed(1)}s] ${msg}`);

function sanitize(s) {
  return String(s == null ? '' : s)
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/wss?:\/\/\S+/g, '[ws-url]')
    .replace(/#\S+/g, '#[redacted]')
    .replace(/[0-9a-f]{24,}/gi, '[token]')
    .replace(/\s+/g, ' ')
    .slice(0, 180);
}

const evidence = {
  mode: LIVE ? 'live' : 'local',
  generatedAt: new Date().toISOString(),
  browserVersion: null,
  participants: 4,
  signaling: LIVE ? 'production default auto (unmodified)' : 'local minimal Nostr relay via app signal=nostr knob + localStorage endpoints',
  ice: LIVE ? 'production default ICE (unmodified)' : 'host-only (public STUN stripped by harness wrapper; loopback)',
  inputs: {
    camera: 'Chrome fake camera/mic device (TEST INPUT)',
    screens: 'native getDisplayMedia tab capture, auto-select-by-title per separate Chrome process'
  },
  phases: {},
  verdict: 'INCOMPLETE'
};
async function writeEvidence() {
  if (!EVIDENCE_PATH) return;
  try {
    // A killed runner must leave the preceding complete checkpoint readable.
    const tmp = `${EVIDENCE_PATH}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(evidence, null, 2));
    await fs.rename(tmp, EVIDENCE_PATH);
  } catch (e) { console.log('[evidence] write failed: ' + sanitize(e.message)); }
}

async function startPhase(name) {
  evidence.phase = name;
  await writeEvidence();
}

// A renderer can stop answering evaluate() even while the Node runner is live.
// A late positive result must never turn a missed deadline into a pass.
async function beforeDeadline(promise, end, label) {
  let timer;
  const timeout = () => new Error(`${label} deadline exceeded`);
  try {
    const result = await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(timeout()), Math.max(0, end - Date.now())); }),
    ]);
    if (Date.now() > end) throw timeout();
    return result;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- local servers ----------------
const TOK = hex(3);
// Identity regression fixtures: distinct per-participant names/UAs/ICE addresses.
// Browsers hide candidate addresses in getStats (address === ''), so the harness
// instrumentation rewrites report addresses to these fixtures only after a real
// selected/succeeded candidate-pair exists; app parsing/rendering stay untouched.
const PARTICIPANT_NAMES = [1, 2, 3, 4].map((i) => `VdsName${i}-${TOK}`);
const PARTICIPANT_UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.127 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.61 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
];
const PARTICIPANT_IPS = ['10.20.30.41:40100', '10.20.30.42:40200', '10.20.30.43:40300', '10.20.30.44:40400'];
const IDENTITY_UUID_KEY = 'v_donz_si_identity_uuid_v1';
const IDENTITY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TRACKER_PEER_ID_RE = /^-VD0100-[A-HJ-NP-Za-km-z2-9]{12}$/;
// Mirrors app truncateText(ua, 40): 40 code points + ellipsis when longer.
const uaPrefix40 = (ua) => Array.from(ua).slice(0, 40).join('') + '…';
const TARGETS = {
  magenta: { title: `VDS_SCREEN_MAGENTA_${TOK}`, color: '#ff00ff' },
  yellow: { title: `VDS_SCREEN_YELLOW_${TOK}`, color: '#ffff00' }
};
function targetHtml(t) {
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + t.title + '</title>' +
    '<style>html,body{margin:0;height:100%;background:' + t.color + ';overflow:hidden}#box{position:absolute;width:140px;height:90px;background:#fff;left:0;top:38%}</style></head>' +
    '<body><div id="box"></div><script>const b=document.getElementById("box");function f(t){const w=Math.max(200,innerWidth-160);b.style.left=((t/9)%w)+"px";requestAnimationFrame(f);}requestAnimationFrame(f);</script></body></html>';
}
function startStaticServer() {
  return startAppStaticServer({
    routes: Object.fromEntries(Object.entries(TARGETS).map(([name, target]) => [
      '/__target/' + name,
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(targetHtml(target));
      },
    ])),
  });
}
function startRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const subs = new Set();
  const trackerPeers = new Map(); // info_hash -> Map(peer_id -> ws)
  // One-shot answer hold for tracker regressions: holds at most one genuine
  // answer, then disarms. release() must always run (finally) so the held
  // packet can never stall shutdown. Raw SDP is never stored or logged - only
  // ICE ufrags. Offers are tracked per offer_id in a SMALL bounded map (the
  // app keeps at most 2 pending offers) so the held answer can be tied to the
  // OFFER's ufrag even before the sender has any answer.
  const offerUfrags = new Map(); // offer_id -> offer ICE ufrag (bounded)
  const rememberOfferUfrag = (offerId, sdp) => {
    const m = String(sdp || '').match(/a=ice-ufrag:([^\r\n]+)/);
    if (!offerId || !m) return;
    offerUfrags.set(String(offerId), m[1].trim());
    while (offerUfrags.size > 4) offerUfrags.delete(offerUfrags.keys().next().value);
  };
  const answerHold = { armed: false, held: null };
  wss.__vdsHoldNextAnswer = () => { answerHold.armed = true; answerHold.held = null; };
  wss.__vdsHeldAnswer = () => answerHold.held;
  wss.__vdsTrackerRooms = trackerPeers;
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
              if (!offer || !offer.offer_id || !offer.offer) continue;
              rememberOfferUfrag(offer.offer_id, offer.offer.sdp);
              fwd(pid, { action: 'announce', info_hash: myHash, peer_id: myId, offer_id: offer.offer_id, offer: offer.offer });
            }
          }
        }
        if (msg.to_peer_id && msg.offer_id && msg.answer) {
          // One-shot hold: the held packet is released verbatim (never
          // modified or synthetic). Only its ICE ufrag is retained.
          if (answerHold.armed) {
            answerHold.armed = false;
            // Tie the held answer to its ORIGINATING OFFER (ufrag captured when
            // that offer was forwarded), not the answer's own ufrag.
            const offerUfrag = offerUfrags.get(String(msg.offer_id)) || '';
            answerHold.held = {
              offerId: String(msg.offer_id), from: myId, to: String(msg.to_peer_id), hash: myHash, offerUfrag, heldAt: Date.now(),
              release: () => fwd(String(msg.to_peer_id), { action: 'announce', info_hash: myHash, peer_id: myId, to_peer_id: String(msg.to_peer_id), offer_id: msg.offer_id, answer: msg.answer }),
            };
            return;
          }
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
function armAnswerGate(match) {
  if (!wssHandle || !wssHandle.__vdsRelayGate) throw new Error('armAnswerGate: local relay not started');
  const g = wssHandle.__vdsRelayGate;
  g.pending = true; g.held = null; g.released = false; g.match = match;
  return () => releaseAnswerGate(g);
}
function releaseAnswerGate(g = wssHandle?.__vdsRelayGate) {
  if (!g || g.released || !g.held) return;
  g.released = true; g.pending = null;
  try { g.held.release(); } catch {} // verbatim payload, original target
}

// ---------------- instrumentation (pass-through; local mode strips public STUN) ----------------
function vdsInstrument({ local, selfIp, ipByUfrag } = {}) {
  const V = { pcs: [], captures: [], fileSend: null, fileIceReceived: 0, recvCandAt: new Map(), emitCandTrace: new Map(), dataChannels: [], blobUrlsCreated: [], blobUrlsRevoked: [] };
  window.__vds = V;
  // Track app blob URLs so room-leave revocation can be asserted exactly.
  try {
    const origCreate = URL.createObjectURL.bind(URL);
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (obj) => { const u = origCreate(obj); try { V.blobUrlsCreated.push(u); } catch {} return u; };
    URL.revokeObjectURL = (u) => { try { V.blobUrlsRevoked.push(String(u)); } catch {} return origRevoke(u); };
  } catch {}
  try {
    const OrigPC = window.RTCPeerConnection;
    const ufragOf = (sdp) => {
      const m = String(sdp || '').match(/a=ice-ufrag:([^\r\n]+)/);
      return m ? m[1].trim() : null;
    };
    // Test-only stats rewrite: only on reports with a real selected/succeeded
    // pair; clone entries and substitute fixture addresses (local = selfIp,
    // remote = owner of this PC's remote ufrag). Real ICE/pair stays intact.
    const rewriteStats = (pc, report) => {
      try {
        const ipMap = window.__vdsIpByUfrag || ipByUfrag;
        if (!selfIp || !ipMap) return report;
        const rd = pc.remoteDescription;
        const ruf = rd && ufragOf(rd.sdp);
        const remoteIp = ruf ? ipMap[ruf] : null;
        const byId = new Map();
        report.forEach((r) => byId.set(r.id, r));
        let realPair = false;
        report.forEach((r) => {
          if (r.type !== 'candidate-pair') return;
          if (r.selected === true || r.nominated === true || r.state === 'succeeded') realPair = true;
        });
        if (!realPair) return report;
        const split = (fixture) => {
          const i = fixture.lastIndexOf(':');
          return i > 0 ? [fixture.slice(0, i), Number(fixture.slice(i + 1))] : [fixture, 0];
        };
        const rows = [];
        report.forEach((r) => {
          let row = r;
          if (r.type === 'local-candidate' || r.type === 'remote-candidate') {
            const fixture = r.type === 'local-candidate' ? selfIp : remoteIp;
            if (fixture) {
              const [addr, port] = split(fixture);
              row = { ...r, address: addr, port };
            }
          }
          rows.push(row);
        });
        // Preserve RTCStatsReport-like iteration (app uses forEach) + get().
        const out = [...rows];
        Object.defineProperty(out, 'get', { value: (id) => byId.get(id) });
        return out;
      } catch { return report; }
    };
    const hashOf = (s) => {
      const str = String(s || '');
      let x = 0x811c9dc5;
      for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 0x01000193); }
      return (x >>> 0).toString(16);
    };
    const candStrOf = (c) => {
      try {
        if (!c) return '';
        if (typeof c === 'string') return c;
        if (typeof c.candidate === 'string') return c.candidate;
      } catch {}
      return '';
    };
    const traceDc = (dc) => {
      try {
        if (!dc || dc.__vdsTraced) return;
        dc.__vdsTraced = true;
        try { V.dataChannels.push(dc); } catch {}
        if (dc.label === 'ctrl') {
          dc.__vdsHeartbeat = { pings: 0, pongs: 0, aborts: 0, closedAt: null };
          dc.addEventListener('close', () => { dc.__vdsHeartbeat.closedAt = Date.now(); });
        }
        dc.addEventListener('message', (ev) => {
          try {
            if (typeof ev.data !== 'string') return;
            if (dc.__vdsHeartbeat && ev.data.includes('dc-pong') && JSON.parse(ev.data).type === 'dc-pong') dc.__vdsHeartbeat.pongs++;
            if (!ev.data.includes('file-pc-ice')) return;
            const msg = JSON.parse(ev.data);
            if (!msg || msg.type !== 'file-pc-ice') return;
            V.fileIceReceived++;
            V.recvCandAt.set(candStrOf(msg.candidate), Date.now());
            if (V.recvCandAt.size > 64) V.recvCandAt.delete(V.recvCandAt.keys().next().value);
          } catch {}
        });
      } catch {}
    };
    function PCWrapper(cfg, ...rest) {
      let useCfg = cfg;
      if (local && cfg && typeof cfg === 'object') { useCfg = { ...cfg, iceServers: [] }; }
      const pc = new OrigPC(useCfg, ...rest);
      const trace = {
        idx: V.pcs.length, createdAt: Date.now(),
        emitted: 0, firstEmittedAt: null, lastEmittedAt: null, endOfCandidates: 0, emittedHashes: [],
        sent: 0, lastSentAt: null,
        gatheringAt: null, gatherCompleteAt: null, candErrorCount: 0, lastCandErrorCode: null,
        localDescAt: null, localDescType: null, localUfragHash: null,
        remoteDescAt: null, remoteDescType: null, remoteUfragHash: null,
        addIceApplied: 0, addIceRejected: 0, firstAppliedAt: null, addIceErrorNames: [], appliedHashes: [],
        closedAt: null, closeCount: 0, hasFileChannel: false
      };
      try { pc.__vdsTrace = trace; } catch {}
      try {
        const origGetStats = pc.getStats.bind(pc);
        pc.getStats = async (...a) => rewriteStats(pc, await origGetStats(...a));
      } catch {}
      try {
        pc.addEventListener('icecandidate', (ev) => {
          try {
            if (!ev.candidate) { trace.endOfCandidates++; return; }
            const cs = candStrOf(ev.candidate);
            trace.emitted++;
            const now = Date.now();
            if (!trace.firstEmittedAt) trace.firstEmittedAt = now;
            trace.lastEmittedAt = now;
            trace.emittedHashes.push(hashOf(cs));
            if (cs) V.emitCandTrace.set(cs, trace);
          } catch {}
        });
        pc.addEventListener('icecandidateerror', (ev) => {
          try {
            trace.candErrorCount++;
            trace.lastCandErrorCode = (ev && typeof ev.errorCode === 'number') ? ev.errorCode : null;
          } catch {}
        });
        pc.addEventListener('icegatheringstatechange', () => {
          try {
            const now = Date.now();
            if (pc.iceGatheringState === 'gathering' && !trace.gatheringAt) trace.gatheringAt = now;
            if (pc.iceGatheringState === 'complete' && !trace.gatherCompleteAt) trace.gatherCompleteAt = now;
          } catch {}
        });
        pc.addEventListener('datachannel', (ev) => {
          try {
            if (ev.channel && String(ev.channel.label || '').startsWith('file-')) trace.hasFileChannel = true;
            traceDc(ev.channel);
          } catch {}
        });
      } catch {}
      try {
        const origCreateDataChannel = pc.createDataChannel.bind(pc);
        pc.createDataChannel = (...a) => {
          const dc = origCreateDataChannel(...a);
          try {
            if (String(a[0] || '').startsWith('file-')) trace.hasFileChannel = true;
            traceDc(dc);
          } catch {}
          return dc;
        };
      } catch {}
      try {
        const origSetLocal = pc.setLocalDescription.bind(pc);
        pc.setLocalDescription = (...a) => {
          const p = origSetLocal(...a);
          try {
            p.then(() => {
              try {
                trace.localDescAt = Date.now();
                trace.localDescType = (a[0] && a[0].type) || (pc.localDescription && pc.localDescription.type) || null;
                const uf = ufragOf(pc.localDescription && pc.localDescription.sdp);
                if (uf) trace.localUfragHash = hashOf(uf);
              } catch {}
            }).catch(() => {});
          } catch {}
          return p;
        };
      } catch {}
      try {
        const origSetRemote = pc.setRemoteDescription.bind(pc);
        pc.setRemoteDescription = (...a) => {
          const p = origSetRemote(...a);
          try {
            p.then(() => {
              try {
                trace.remoteDescAt = Date.now();
                trace.remoteDescType = (a[0] && a[0].type) || (pc.remoteDescription && pc.remoteDescription.type) || null;
                const uf = ufragOf(pc.remoteDescription && pc.remoteDescription.sdp);
                if (uf) trace.remoteUfragHash = hashOf(uf);
              } catch {}
            }).catch(() => {});
          } catch {}
          return p;
        };
      } catch {}
      try {
        const origAddIce = pc.addIceCandidate.bind(pc);
        pc.addIceCandidate = (...a) => {
          const cs = candStrOf(a[0]);
          const p = origAddIce(...a);
          try {
            p.then(() => {
              try {
                trace.addIceApplied++;
                if (!trace.firstAppliedAt) trace.firstAppliedAt = Date.now();
                if (cs) trace.appliedHashes.push(hashOf(cs));
              } catch {}
            }).catch((err) => {
              try {
                trace.addIceRejected++;
                trace.addIceErrorNames.push(String((err && err.name) || 'Error'));
              } catch {}
            });
          } catch {}
          return p;
        };
      } catch {}
      try {
        const origClose = pc.close.bind(pc);
        pc.close = (...a) => {
          trace.closeCount++;
          if (!trace.closedAt) trace.closedAt = Date.now();
          return origClose(...a);
        };
      } catch {}
      try { V.pcs.push(pc); } catch {}
      return pc;
    }
    PCWrapper.prototype = OrigPC.prototype;
    window.RTCPeerConnection = PCWrapper;
  } catch {}
  try {
    const os = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      const result = os.call(this, data);
      try {
        if (this.__vdsHeartbeat && typeof data === 'string' && (data.includes('dc-ping') || data.includes('file-abort'))) {
          const { type } = JSON.parse(data);
          if (type === 'dc-ping') this.__vdsHeartbeat.pings++;
          if (type === 'file-abort') this.__vdsHeartbeat.aborts++;
        }
        if (typeof data === 'string' && data.includes('file-pc-ice')) {
          const msg = JSON.parse(data);
          if (msg && msg.type === 'file-pc-ice' && msg.candidate) {
            const t = V.emitCandTrace && V.emitCandTrace.get(msg.candidate.candidate || '');
            if (t) { t.sent++; t.lastSentAt = Date.now(); }
          }
        }
      } catch {}
      try {
        let n = 0;
        if (data instanceof ArrayBuffer) n = data.byteLength;
        else if (ArrayBuffer.isView(data)) n = data.byteLength;
        if (n > 1024 && String(this.label || '').startsWith('file-')) {
          const t = Date.now();
          if (!V.fileSend) V.fileSend = { first: t, last: t, packets: 0, bytes: 0 };
          V.fileSend.first = Math.min(V.fileSend.first, t);
          V.fileSend.last = Math.max(V.fileSend.last, t);
          V.fileSend.packets++; V.fileSend.bytes += n;
        }
      } catch {}
      return result;
    };
  } catch {}
  try {
    const md = navigator.mediaDevices;
    if (md && md.getDisplayMedia) {
      const og = md.getDisplayMedia.bind(md);
      md.getDisplayMedia = async (...a) => {
        try {
          const st = await og(...a);
          const tr = st.getVideoTracks()[0];
          const s = tr && tr.getSettings ? tr.getSettings() : {};
          V.captures.push({ api: 'native-getDisplayMedia', ok: true, w: s.width || 0, h: s.height || 0, displaySurface: s.displaySurface || '', t: Date.now() });
          return st;
        } catch (e) {
          V.captures.push({ api: 'native-getDisplayMedia', ok: false, error: String((e && e.name) || e), t: Date.now() });
          throw e;
        }
      };
    }
  } catch {}
}

// Consumer-side visibility: the video stage is what a real viewer samples,
// so put it in the viewport before sampling frames (details/media layouts can
// push it below the fold; offscreen decode still advances but markers and
// presentation are only meaningful for what is actually on screen).
async function revealStage(page) {
  await page.evaluate(() => {
    const stage = document.getElementById('videoStage');
    if (stage) stage.scrollIntoView({ block: 'center', inline: 'nearest' });
  }).catch(() => {});
}

// ---------------- participants ----------------
const parts = [];
let relayUrl = null;
let fixtureBase = null;

async function openRoomDetails({ page, label }) {
  const panel = page.locator('#roomDetailsPanel');
  let action = 'check visibility';
  try {
    if (await panel.isVisible()) return;
    action = 'click roomDetailsBtn';
    await page.click('#roomDetailsBtn');
    action = 'wait for roomDetailsPanel';
    await panel.waitFor({ state: 'visible', timeout: 20000 });
  } catch (error) {
    // Never export Playwright's raw call log: it can contain room URLs and DOM text.
    const reason = error.message.match(/intercepts pointer events|element is not (?:visible|stable|enabled)|outside of the viewport/gi)?.at(-1)
      ?? (error.name === 'TimeoutError' ? 'timeout' : 'operation failed');
    const snapshot = await beforeDeadline(page.evaluate(() => {
      const button = document.getElementById('roomDetailsBtn');
      const rect = button?.getBoundingClientRect();
      const hit = rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return {
        panelVisible: document.getElementById('roomDetailsPanel')?.checkVisibility() ?? false,
        button: rect?.toJSON() ?? null, centerHit: hit ? button.contains(hit) : null,
        scrollY, dialogOpen: !!document.querySelector('dialog[open]')
      };
    }), Date.now() + 2000, 'room details diagnostics').catch(() => null);
    evidence.phases.roomDetailsFailure = { participant: label, action, reason, snapshot };
    throw new Error(`${label} ${action}: ${reason}`, { cause: error });
  }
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
async function createParticipant(idx, targetKey) {
  const args = [
    '--no-sandbox', '--disable-dev-shm-usage',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--window-size=1280,900'
  ];
  if (!LIVE) {
    // Four browsers and twelve encoders each size their worker pools for
    // the whole runner. Bound both raster and encoder parallelism so UI
    // actions and media keep progressing. Live smoke keeps browser defaults.
    args.push('--allow-loopback-in-peer-connection', '--num-raster-threads=1',
      '--force-fieldtrials=WebRTC-VideoEncoderSettings/encoder_thread_limit:1/');
  }
  if (targetKey) {
    const title = TARGETS[targetKey].title;
    args.push('--auto-select-tab-capture-source-by-title=' + title);
    args.push('--auto-select-desktop-capture-source-by-title=' + title);
  }
  const launchOpts = { headless: !process.env.VDS_HEADED, args, ignoreDefaultArgs: ['--use-fake-ui-for-media-stream'] };
  if (process.env.VDS_CHROME_PATH) launchOpts.executablePath = process.env.VDS_CHROME_PATH;
  else launchOpts.channel = 'chromium';
  const browser = await chromium.launch(launchOpts);
  if (!evidence.browserVersion) { try { evidence.browserVersion = browser.version(); } catch {} }
  const context = await browser.newContext({
    permissions: ['camera', 'microphone'], acceptDownloads: true,
    viewport: { width: 1280, height: 900 },
    userAgent: PARTICIPANT_UAS[idx - 1]
  });
  await context.addInitScript(vdsInstrument, { local: !LIVE, selfIp: PARTICIPANT_IPS[idx - 1] });
  if (!LIVE) {
    // Isolate offsite HTTP(S); WebSocket signaling to offsite is not used in
    // local mode (app is steered to the local relay via signal=nostr + storage).
    await context.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith('http://127.0.0.1')) return route.continue();
      return route.abort();
    });
    await context.addInitScript((url) => {
      try { localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify([url])); } catch {}
      try { localStorage.setItem('v_donz_si_trackers_v2', JSON.stringify([url])); } catch {}
    }, relayUrl);
  }
  // Tracker and fanout replace browser instances, not their error history.
  const previous = parts[idx - 1];
  const p = { idx, label: 'P' + idx, browser, context, page: null,
    pageErrors: previous?.pageErrors ?? [], consoleErrors: previous?.consoleErrors ?? [] };
  if (targetKey) {
    const tp = await context.newPage();
    await tp.goto(`${fixtureBase}/__target/${targetKey}`, { waitUntil: 'load', timeout: 20000 });
    p.targetPage = tp;
  }
  p.page = await context.newPage();
  p.page.on('pageerror', (e) => p.pageErrors.push(sanitize(e && e.message)));
  p.page.on('console', (m) => { if (m.type() === 'error') p.consoleErrors.push(sanitize(m.text())); });
  parts[idx - 1] = p;
  return p;
}

async function snapshot(p, markers) {
  return await p.page.evaluate((want) => {
    const tiles = Array.from(document.querySelectorAll('#videoGrid .video-tile'));
    let ctx = null;
    if (want) { const c = document.createElement('canvas'); c.width = 160; c.height = 90; ctx = c.getContext('2d', { willReadFrequently: true }); }
    function fracs(v) {
      if (!ctx || !v || v.readyState < 2 || !v.videoWidth) return { magenta: 0, yellow: 0 };
      try {
        ctx.drawImage(v, 0, 0, 160, 90);
        const d = ctx.getImageData(0, 0, 160, 90).data;
        let m = 0, y = 0;
        for (let i = 0; i < d.length; i += 16) {
          const r = d[i], g = d[i + 1], b = d[i + 2];
          if (r > 180 && g < 120 && b > 180) m++;
          if (r > 180 && g > 180 && b < 120) y++;
        }
        const n = d.length / 16;
        return { magenta: m / n, yellow: y / n };
      } catch { return { magenta: 0, yellow: 0 }; }
    }
    const remote = []; let local = null;
    for (const tile of tiles) {
      const v = tile.querySelector('video');
      let q = null;
      try { q = v && v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null; } catch {}
      const f = fracs(v);
      const total = q ? (q.totalVideoFrames || 0) : 0;
      const dropped = q ? (q.droppedVideoFrames || 0) : 0;
      const presented = Math.max(0, total - dropped);
      const rec = {
        key: tile.id, // internal matching key only; never logged/written
        w: v ? v.videoWidth : 0, h: v ? v.videoHeight : 0,
        frames: presented, total, dropped, paused: v ? !!v.paused : true,
        ready: v ? v.readyState : 0,
        magenta: +f.magenta.toFixed(3), yellow: +f.yellow.toFixed(3)
      };
      if (tile.id === 'tile_local') local = rec; else remote.push(rec);
    }
    const capture = want && window.__vds?.captures?.findLast((c) => c.api === 'native-getDisplayMedia' && c.ok);
    return { remote, local, visibility: document.visibilityState, hasFocus: document.hasFocus(), capture };
  }, !!markers);
}
const snapSummary = (snaps) => snaps.map((s, i) => `P${i + 1}:remote=${s.remote.length} dims=${s.remote.map((r) => r.w + 'x' + r.h).join(',')} presented=[${s.remote.map((r) => r.frames).join(',')}]`).join(' | ');
// Exact gate: exactly 3 remote tiles per participant, each ready, unpaused,
// non-zero dims. Keyed by internal tile key; a missing/replaced key fails.
function exactActive(snaps) {
  if (!snaps || snaps.length !== 4) return false;
  return snaps.every((s) => Array.isArray(s.remote) && s.remote.length === 3 &&
    s.remote.every((r) => r.key && r.key !== 'tile_local' && r.ready >= 2 && !r.paused && r.w > 0 && r.h > 0));
}
function keyDeltas(base, cur, need) {
  for (let i = 0; i < 4; i++) {
    const bmap = new Map((base[i].remote || []).map((r) => [r.key, r]));
    if (bmap.size !== 3 || (cur[i].remote || []).length !== 3) return null;
    for (const r of cur[i].remote) {
      const b = bmap.get(r.key);
      if (!b) return null;
      if (!Number.isFinite(r.frames) || !Number.isFinite(b.frames) || r.frames < b.frames) return null;
      if (r.frames - b.frames < need) return null;
    }
  }
  return cur.map((s, i) => {
    const bmap = new Map(base[i].remote.map((r) => [r.key, r]));
    return s.remote.map((r) => r.frames - bmap.get(r.key).frames);
  });
}

// page.evaluate has no Playwright timeout. One stalled renderer must not
// hold all four observers past the phase deadline. Keep completed samples
// even if the later getStats diagnostics also stall; never export tile IDs.
async function sampleMediaUntil(end, markers, label) {
  const start = Date.now();
  const timings = parts.map(() => null);
  const samples = new Array(parts.length);
  const pending = parts.map(async (p, i) => {
    samples[i] = await snapshot(p, markers);
    timings[i] = Date.now() - start;
  });
  let timer;
  try {
    await Promise.race([
      Promise.all(pending),
      new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, end - start)); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (timings.includes(null) || Date.now() > end) {
    evidence.phases.mediaDeadline = {
      label, remainingMs: end - start, elapsedMs: Date.now() - start,
      observers: parts.map((p, i) => ({
        participant: p.label, responseMs: timings[i],
        remote: samples[i]?.remote.map(({ w, h, ready, paused, frames, dropped, magenta, yellow }) =>
          ({ w, h, ready, paused, frames, dropped, magenta, yellow })) ?? null,
      })),
    };
    log(label, `snapshot deadline exceeded; P1-P4 responseMs=${JSON.stringify(timings)} (null=pending)`);
    return null;
  }
  return samples;
}

async function waitTiles(timeoutMs) {
  const end = Date.now() + timeoutMs; let last = null;
  while (Date.now() < end) {
    const snaps = await sampleMediaUntil(end, false, 'stage1 tiles');
    if (!snaps) break;
    last = snaps;
    if (exactActive(last)) return last;
    await sleep(Math.min(600, Math.max(0, end - Date.now())));
  }
  throw new Error('remote tiles/dims timeout; last: ' + snapSummary(last || []));
}
// Cumulative per-tile advance (fake/native sources present at variable rates;
// a short-window simultaneous threshold is flaky). Requires every one of the
// 12 remote directions to gain >= need frames from its first observation.
async function waitFramesAdvance(timeoutMs, markers, label, need = 8) {
  const end = Date.now() + timeoutMs;
  let base = null; let cur = null; let best = null;
  while (Date.now() < end) {
    const snaps = await sampleMediaUntil(end, markers, label + ' frames');
    if (!snaps) break;
    cur = snaps;
    if (exactActive(cur)) {
      if (!base) base = cur;
      else {
        const sameKeys = cur.every((sn, i) => {
          const a = new Set(base[i].remote.map((r) => r.key));
          const bset = new Set(sn.remote.map((r) => r.key));
          return a.size === 3 && bset.size === 3 && [...a].every((k) => bset.has(k));
        });
        if (!sameKeys) {
          // Tile set replaced (screen switch) or a counter reset: re-anchor
          // on the newest complete snapshot, but retain the previous best
          // worst-direction evidence for the timeout report.
          base = cur;
        }
        else {
          const deltas = keyDeltas(base, cur, need);
          if (deltas) return { base, cur, deltas };
          let worst = Infinity;
          for (let i = 0; i < 4; i++) {
            const bm = new Map(base[i].remote.map((r) => [r.key, r]));
            for (const r of cur[i].remote) {
              const b = bm.get(r.key);
              worst = Math.min(worst, b ? r.frames - b.frames : -1);
            }
          }
          if (!best || worst > best.worst) best = { worst, base: base.map((sn) => sn.remote.map((r) => r.frames)), cur: cur.map((sn) => sn.remote.map((r) => r.frames)) };
        }
      }
    }
    await sleep(Math.min(1200, Math.max(0, end - Date.now())));
  }
  const details = (cur || []).map((sn, i) => `P${i + 1}[vis=${sn.visibility || '?'} focus=${!!sn.hasFocus} ready=[${(sn.remote || []).map((r) => r.ready).join(',')}] paused=[${(sn.remote || []).map((r) => r.paused ? 1 : 0).join(',')}] dims=${(sn.remote || []).map((r) => r.w + 'x' + r.h).join(',')} presented=[${(sn.remote || []).map((r) => r.frames).join(',')}]`).join(' ');
  throw new Error(label + ' frame-advance timeout worst=' + (best ? best.worst : 'NA') + ' bestBase=' + JSON.stringify(best ? best.base : null) + ' bestCur=' + JSON.stringify(best ? best.cur : null) + '; ' + details);
}

// Atomic badge read via DOM (already mounted; no locator implicit wait).
// Returns null on probe failure (missing element / evaluate error) so the
// caller never confuses a failed read with a genuine zero lane count.
async function badgeCount(p, end) {
  try {
    const t = await beforeDeadline(p.page.evaluate(() => {
      const el = document.querySelector('#fileChannelStatus');
      return el ? el.textContent : null;
    }), end, 'file channel badge');
    if (typeof t !== 'string') return null;
    const m = t.match(/\d+/);
    return m ? parseInt(m[0], 10) : 0;
  } catch { return null; }
}
async function waitForBadges(peers, expected) {
  const end = Date.now() + BUDGET.lanes;
  let counts;
  do {
    counts = await Promise.all(peers.map((p) => badgeCount(p, end)));
    if (counts.every((n) => n === expected)) break;
    const left = end - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(1000, left));
  } while (Date.now() < end);
  return counts;
}

function downloadButton(page, name) {
  const file = page.locator('.transfer-name', { hasText: name });
  return page.locator('.transfer-item', { has: file }).locator('[data-dl]').first();
}
function waitForDownloadRow(p, name) {
  return downloadButton(p.page, name).waitFor({ state: 'attached', timeout: BUDGET.files });
}
// Open the panel before arming the listener. Observe both promises immediately
// so a stalled click cannot leave a rejected download wait unhandled.
async function clickDownload(page, name, timeout = 15000) {
  const button = downloadButton(page, name);
  const [download] = await Promise.all([
    page.waitForEvent('download', { predicate: (dl) => dl.suggestedFilename() === name, timeout }),
    button.click()
  ]);
  return download;
}
// Plain traffic probe from the final stats pass: every participant must
// show data-channel activity on file-* lanes (sent as sender, received as
// peer). Asserts traffic only; does not prove ICE ordering. Six SHA-verified
// downloads remain the independent delivery proof.
async function fileFlow(p) {
  try {
    return await p.page.evaluate(async () => {
      let sent = 0, received = 0;
      const list = (window.__vds && window.__vds.pcs) || [];
      for (const pc of list) {
        try {
          const rep = await pc.getStats();
          rep.forEach((r) => {
            if (r.type === 'data-channel' && String(r.label || '').startsWith('file-')) {
              sent += r.messagesSent || 0;
              received += r.messagesReceived || 0;
            }
          });
        } catch {}
      }
      return { sent, received };
    });
  } catch { return { sent: 0, received: 0 }; }
}
// Per-PC transport security probe. All data channels on one PC share its
// single RTCSctpTransport, so the public API pc.sctp.transport.state is the
// channel->transport mapping (Chromium getStats data-channel entries carry
// no transportId). For every live PC with data-channel stats we require:
// an SCTP transport exists, its state is 'connected', the getStats transport
// reports dtlsState 'connected' with a negotiated cipher, and every counted
// channel is open. A missing/non-connected SCTP or DTLS transport on a PC
// with data channels, a missing cipher, or a non-open channel fails.
// Pre-negotiation PCs (connectionState 'new' with no remoteDescription yet:
// the tracker offer pool keeps up to 2, the envelope engine up to one per
// undiscovered remote, plus a manual invite) are counted separately as
// pendingNew and excluded from the active counters: they carry no bytes,
// so there is nothing to secure yet. No bound is asserted on pendingNew;
// its count is evidence only.
// Counts only -- no SDP, fingerprints, certs, or peer IDs.
async function dtlsProbe(p) {
  try {
    return await p.page.evaluate(async () => {
      const list = (window.__vds && window.__vds.pcs) || [];
      let pcs = 0, dtlsConnected = 0, dtlsOther = 0, channels = 0, channelsConnected = 0, channelsNotOpen = 0, insecurePcs = 0, pendingNew = 0;
      for (const pc of list) {
        if (!pc || pc.connectionState === 'closed') continue;
        // Pending pre-negotiation PCs have created their ctrl channel but
        // have no remoteDescription and carry no bytes (connectionState
        // stays 'new' until ICE starts). Count separately, exclude fully.
        if (pc.connectionState === 'new' && !pc.remoteDescription) { pendingNew++; continue; }
        let rep;
        try { rep = await pc.getStats(); } catch { continue; }
        let pcChannels = 0;
        rep.forEach((r) => { if (r.type === 'data-channel') pcChannels++; });
        if (!pcChannels) continue; // media-only PC: no SCTP surface to secure
        pcs++;
        let dtlsOk = false;
        rep.forEach((r) => {
          if (r.type === 'transport' && r.dtlsState === 'connected' && r.dtlsCipher) dtlsOk = true;
        });
        let sctpOk = false;
        try { sctpOk = !!pc.sctp && !!pc.sctp.transport && pc.sctp.transport.state === 'connected'; } catch (_) {}
        if (dtlsOk) dtlsConnected++; else dtlsOther++;
        if (!dtlsOk || !sctpOk) insecurePcs++; // missing/non-connected SCTP or DTLS on an active data PC
        rep.forEach((r) => {
          if (r.type === 'data-channel') {
            channels++;
            if (String(r.state || '') === 'open') channelsConnected++; else channelsNotOpen++;
          }
        });
      }
      return { pcs, dtlsConnected, dtlsOther, channels, channelsConnected, channelsNotOpen, insecurePcs, pendingNew };
    });
  } catch { return { pcs: 0, dtlsConnected: 0, dtlsOther: 0, channels: 0, channelsConnected: 0, channelsNotOpen: 0, insecurePcs: 0, pendingNew: 0 }; }
}
// Pace only the fixture File's reads: gate slice(start>0) reads until both
// senders' first packets are accepted natively. Real setInputFiles + real
// sockets; send semantics (bufferedAmount etc.) untouched.
async function armFileReader(p) {
  await p.page.evaluate(() => {
    const input = document.querySelector('#fileInput');
    if (!input || window.__vdsFileArmed) return;
    window.__vdsFileArmed = true;
    const gate = Promise.withResolvers();
    window.__vdsReleaseFileReader = () => gate.resolve();
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      if (!file) return;
      const origSlice = file.slice.bind(file);
      file.slice = (start, end, type) => {
        const blob = origSlice(start, end, type);
        if (!(start > 0)) return blob;
        const origRead = blob.arrayBuffer.bind(blob);
        blob.arrayBuffer = async () => { await gate.promise; return origRead(); };
        return blob;
      };
    }, { capture: true, once: true });
  });
}
async function releaseFileReader(p) {
  await p.page.evaluate(() => { if (window.__vdsReleaseFileReader) window.__vdsReleaseFileReader(); });
}
async function sendWindow(p, end = Date.now() + BUDGET.files) {
  try {
    return await beforeDeadline(p.page.evaluate(() => {
      const w = window.__vds ? window.__vds.fileSend : null;
      if (!w) return null;
      return { count: w.packets, first: w.first, last: w.last, bytes: w.bytes };
    }), end, 'file send window');
  } catch { return null; }
}
async function iceCounts(p) {
  try {
    return await p.page.evaluate(async () => {
      const counts = {}; let pcs = 0;
      const list = (window.__vds && window.__vds.pcs) || [];
      for (const pc of list) {
        try {
          const rep = await pc.getStats(); pcs++;
          const cand = new Map(); let sel = null;
          rep.forEach((r) => {
            if (r.type === 'local-candidate' || r.type === 'remote-candidate') cand.set(r.id, r.candidateType);
            if (r.type === 'candidate-pair' && (r.selected || r.nominated)) sel = r;
          });
          if (sel) {
            const k = (cand.get(sel.localCandidateId) || '?') + '<->' + (cand.get(sel.remoteCandidateId) || '?');
            counts[k] = (counts[k] || 0) + 1;
          }
        } catch {}
      }
      return { pcs, counts };
    });
  } catch { return { pcs: 0, counts: {} }; }
}
// Bounded, sanitized per-participant snapshot for stage1 failures: local
// track state, remote tiles (no tile keys), per-PC kind/states/candidates.
// Types and states only — never SDP, addresses, or peer IDs. Never throws.
async function stage1Snapshot(p) {
  try {
    return await beforeDeadline(p.page.evaluate(async () => {
      const localTile = document.querySelector('#tile_local video');
      let local = { present: !!localTile, tracks: [] };
      try {
        const stream = localTile && localTile.srcObject;
        local.tracks = stream ? stream.getTracks().map((t) => ({
          kind: t.kind, ready: t.readyState, enabled: !!t.enabled, muted: !!t.muted
        })) : [];
      } catch {}
      const remote = Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) video')).map((v) => {
        let q = null;
        try { q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null; } catch {}
        const total = q ? (q.totalVideoFrames || 0) : 0;
        const dropped = q ? (q.droppedVideoFrames || 0) : 0;
        return { w: v.videoWidth, h: v.videoHeight, ready: v.readyState, paused: !!v.paused, presented: Math.max(0, total - dropped) };
      });
      const pcs = [];
      for (const pc of ((window.__vds && window.__vds.pcs) || [])) {
        const entry = { sig: pc.signalingState, ice: pc.iceConnectionState, conn: pc.connectionState, gather: pc.iceGatheringState, kind: 'media', trx: [], localCands: {}, remoteCands: {}, pair: null };
        try {
          const trx = pc.getTransceivers();
          const hasMedia = trx.some((t) => t.sender.track || t.receiver.track);
          entry.kind = trx.length === 0 ? 'file' : (hasMedia ? 'media' : 'file');
          entry.trx = trx.map((t) => ({
            dir: t.direction,
            s: t.sender.track ? { kind: t.sender.track.kind, ready: t.sender.track.readyState, muted: !!t.sender.track.muted } : null,
            r: t.receiver.track ? { kind: t.receiver.track.kind, ready: t.receiver.track.readyState, muted: !!t.receiver.track.muted } : null
          }));
        } catch {}
        try {
          const rep = await pc.getStats();
          const cand = new Map(); let sel = null;
          rep.forEach((r) => {
            if (r.type === 'local-candidate') { cand.set(r.id, r.candidateType + ':' + (r.protocol || '')); entry.localCands[r.candidateType || '?'] = (entry.localCands[r.candidateType || '?'] || 0) + 1; }
            if (r.type === 'remote-candidate') { cand.set(r.id, r.candidateType + ':' + (r.protocol || '')); entry.remoteCands[r.candidateType || '?'] = (entry.remoteCands[r.candidateType || '?'] || 0) + 1; }
            if (r.type === 'candidate-pair' && (r.selected || r.nominated)) sel = r;
          });
          if (sel) entry.pair = (cand.get(sel.localCandidateId) || '?') + '<->' + (cand.get(sel.remoteCandidateId) || '?');
        } catch {}
        pcs.push(entry);
      }
      return { local, remote, pcs, visibility: document.visibilityState };
    }), Date.now() + 5000, 'peer snapshot');
  } catch { return null; }
}
// Bounded, sanitized snapshot for stage3 lane and delivery failures:
// ctrl heartbeat counters, file-PC states/descriptions/candidates and file-* channel
// stats. Types/states/counts only — never SDP, addresses, or peer IDs. Never throws.
async function stage3Snapshot(p) {
  try {
    const snap = await beforeDeadline(p.page.evaluate(async () => {
      const badgeEl = document.querySelector('#fileChannelStatus');
      const badgeText = badgeEl ? String(badgeEl.textContent || '').slice(0, 80) : null;
      const pcs = [];
      for (const pc of ((window.__vds && window.__vds.pcs) || [])) {
        if (pcs.length >= 8) break;
        const entry = { sig: pc.signalingState, ice: pc.iceConnectionState, conn: pc.connectionState, gather: pc.iceGatheringState, kind: 'media', hasRemoteDesc: !!pc.remoteDescription, hasLocalDesc: !!pc.localDescription, localCands: {}, remoteCands: {}, selectedPair: null, fileChannels: 0, fileOpen: 0, dataChannels: [] };
        try {
          const trx = pc.getTransceivers();
          const hasMedia = trx.some((t) => t.sender.track || t.receiver.track);
          entry.kind = trx.length === 0 ? 'file' : (hasMedia ? 'media' : 'file');
        } catch {}
        let trace = null;
        try { trace = pc.__vdsTrace || null; } catch {}
        if (entry.kind !== 'file' && !(trace && trace.hasFileChannel)) continue;
        if (trace) {
          const rel = (t) => (t == null ? null : t - trace.createdAt);
          entry.trace = {
            pcIndex: trace.idx,
            ageMs: Date.now() - trace.createdAt,
            emitted: trace.emitted,
            firstEmittedDelayMs: rel(trace.firstEmittedAt),
            lastEmittedDelayMs: rel(trace.lastEmittedAt),
            endOfCandidates: trace.endOfCandidates,
            sent: trace.sent,
            lastSentDelayMs: rel(trace.lastSentAt),
            gatheringDelayMs: rel(trace.gatheringAt),
            gatherCompleteDelayMs: rel(trace.gatherCompleteAt),
            candErrorCount: trace.candErrorCount,
            lastCandErrorCode: trace.lastCandErrorCode,
            localDescDelayMs: rel(trace.localDescAt),
            localDescType: trace.localDescType,
            remoteDescDelayMs: rel(trace.remoteDescAt),
            remoteDescType: trace.remoteDescType,
            localUfragHash: trace.localUfragHash,
            remoteUfragHash: trace.remoteUfragHash,
            addIceApplied: trace.addIceApplied,
            addIceRejected: trace.addIceRejected,
            firstAppliedDelayMs: rel(trace.firstAppliedAt),
            addIceErrorNames: trace.addIceErrorNames.slice(0, 4),
            appliedHashes: trace.appliedHashes.slice(0, 8),
            emittedHashes: trace.emittedHashes.slice(0, 8),
            closed: trace.closeCount > 0,
            closedDelayMs: rel(trace.closedAt),
            closeCount: trace.closeCount
          };
        }
        try {
          const rep = await pc.getStats();
          const cand = new Map(); let sel = null;
          rep.forEach((r) => {
            if (r.type === 'local-candidate') { cand.set(r.id, r.candidateType + ':' + (r.protocol || '')); entry.localCands[r.candidateType || '?'] = (entry.localCands[r.candidateType || '?'] || 0) + 1; }
            if (r.type === 'remote-candidate') { cand.set(r.id, r.candidateType + ':' + (r.protocol || '')); entry.remoteCands[r.candidateType || '?'] = (entry.remoteCands[r.candidateType || '?'] || 0) + 1; }
            if (r.type === 'candidate-pair' && (r.selected || r.nominated)) sel = r;
            if (r.type === 'data-channel' && String(r.label || '').startsWith('file-')) {
              entry.dataChannels.push({
                label: String(r.label || '').slice(0, 32), state: r.state || '?',
                messagesSent: r.messagesSent || 0, messagesReceived: r.messagesReceived || 0
              });
            }
          });
          if (sel) entry.selectedPair = (cand.get(sel.localCandidateId) || '?') + '<->' + (cand.get(sel.remoteCandidateId) || '?');
        } catch {}
        entry.fileChannels = entry.dataChannels.length;
        entry.fileOpen = entry.dataChannels.filter((d) => d.state === 'open').length;
        entry.dataChannels = entry.dataChannels.slice(0, 16);
        pcs.push(entry);
      }
      const recvCandHashes = [];
      try {
        const m = window.__vds && window.__vds.recvCandAt;
        if (m) for (const cs of m.keys()) {
          let x = 0x811c9dc5;
          const str = String(cs || '');
          for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 0x01000193); }
          recvCandHashes.push((x >>> 0).toString(16));
        }
      } catch {}
      const ctrl = window.__vds.dataChannels.filter((dc) => dc.__vdsHeartbeat).slice(-8).map((dc) => {
        const { pings, pongs, aborts, closedAt } = dc.__vdsHeartbeat;
        return { state: dc.readyState, pings, pongs, aborts, closedAgoMs: closedAt && Date.now() - closedAt };
      });
      return { badgeText, pcs, ctrl, fileIceReceived: (window.__vds && window.__vds.fileIceReceived) || 0, recvCandHashes: recvCandHashes.slice(0, 32) };
    }), Date.now() + 5000, 'peer snapshot');
    if (!snap) return null;
    return {
      badgeText: snap.badgeText == null ? null : sanitize(snap.badgeText),
      ctrl: snap.ctrl,
      fileIceReceived: typeof snap.fileIceReceived === 'number' ? snap.fileIceReceived : 0,
      recvCandHashes: (snap.recvCandHashes || []).slice(0, 32).map((h) => sanitize(String(h))),
      pcs: (snap.pcs || []).map((pc) => ({
        ...pc,
        trace: pc.trace ? {
          ...pc.trace,
          localDescType: pc.trace.localDescType ? sanitize(String(pc.trace.localDescType)) : null,
          remoteDescType: pc.trace.remoteDescType ? sanitize(String(pc.trace.remoteDescType)) : null,
          localUfragHash: pc.trace.localUfragHash ? sanitize(String(pc.trace.localUfragHash)) : null,
          remoteUfragHash: pc.trace.remoteUfragHash ? sanitize(String(pc.trace.remoteUfragHash)) : null,
          addIceErrorNames: (pc.trace.addIceErrorNames || []).map((n) => sanitize(String(n))),
          appliedHashes: (pc.trace.appliedHashes || []).map((h) => sanitize(String(h))),
          emittedHashes: (pc.trace.emittedHashes || []).map((h) => sanitize(String(h)))
        } : null,
        dataChannels: (pc.dataChannels || []).map((d) => ({ ...d, label: sanitize(d.label) }))
      }))
    };
  } catch { return null; }
}

// Companion proof for tracker switching: the single stable media PC's video
// sender must carry the SAME track object as the local preview <video>.
// Publishes only {sameSource, videoSenders} — never track/peer IDs.
async function mediaSenderSource(p) {
  try {
    return await p.page.evaluate(() => {
      const tile = document.querySelector('#tile_local video');
      const localTracks = tile && tile.srcObject ? tile.srcObject.getVideoTracks() : [];
      const localId = localTracks.length ? localTracks[0].id : null;
      let videoSenders = 0, sameSource = false;
      for (const pc of ((window.__vds && window.__vds.pcs) || [])) {
        if (pc.connectionState !== 'connected' || pc.signalingState !== 'stable') continue;
        const vids = pc.getSenders().filter((sn) => sn.track && sn.track.kind === 'video');
        if (!vids.length) continue;
        const trx = pc.getTransceivers().filter((t) => t.sender.track && t.sender.track.kind === 'video');
        if (trx.length && trx[0].direction === 'stopped') continue;
        videoSenders++;
        if (localId && vids.some((sn) => sn.track.id === localId)) sameSource = true;
      }
      return { sameSource, videoSenders, localLive: !!(localTracks.length && localTracks[0].readyState === 'live') };
    });
  } catch { return { sameSource: false, videoSenders: 0, localLive: false }; }
}
  const summarizeCap = (arr) => {
    const oks = (arr || []).filter((c) => c.api === 'native-getDisplayMedia' && c.ok && c.displaySurface === 'browser');
    if (!oks.length) return { api: 'native-getDisplayMedia', ok: false, browserSurfaceTracks: 0, attempts: (arr || []).filter((c) => c.api === 'native-getDisplayMedia').map((c) => sanitize(c.error || c.displaySurface || 'no-browser-surface')) };
    const c = oks[oks.length - 1];
    return { api: 'native tab getDisplayMedia (auto-select-by-title)', ok: true, browserSurfaceTracks: oks.length, w: c.w, h: c.h, displaySurface: c.displaySurface };
  };
async function capturesOf(p) {
  try { return await p.page.evaluate(() => (window.__vds ? window.__vds.captures : [])); }
  catch { return []; }
}
// Identity regression: read user-visible labels/monitor/self-line per observer.
// Raw names/IPs/UAs stay in-process (asserted in Node); evidence gets counts only.
async function readIdentity(p) {
  try {
    return await p.page.evaluate((uuidKey) => {
      const localTile = document.querySelector('#tile_local .tile-label');
      const remoteTiles = Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local)'));
      const card = document.querySelector('#receiverMonitorCard');
      const selfEl = document.querySelector('#selfInfoLine');
      const rows = Array.from(document.querySelectorAll('#receiverList .rcv-item')).map((el) => ({
        name: (el.querySelector('.tracker-url') || {}).textContent || '',
        badge: (el.querySelector('.badge') || {}).textContent || '',
        title: el.title || ''
      }));
      let uuid = '';
      try { uuid = localStorage.getItem(uuidKey) || ''; } catch (_) {}
      return {
        ua: navigator.userAgent || '',
        uuid,
        localLabel: localTile ? localTile.textContent : null,
        remoteLabels: remoteTiles.map((t) => (t.querySelector('.tile-label') || {}).textContent || ''),
        remoteTitles: remoteTiles.map((t) => t.title || ''),
        selfLine: selfEl ? selfEl.textContent : '',
        selfTitle: selfEl ? (selfEl.title || '') : '',
        receiverVisible: !!card && !card.classList.contains('hidden'),
        rows
      };
    }, IDENTITY_UUID_KEY);
  } catch { return null; }
}
// Map each participant's local ICE usernameFragment (from its own PCs' local
// descriptions) to its fixture address, then publish the shared map so every
// page's stats rewrite can attribute remote candidates to the right peer.
async function collectAndPropagateUfragMap() {
  const map = {};
  for (let i = 0; i < 4; i++) {
    const ufrags = await parts[i].page.evaluate(() => {
      const out = new Set();
      for (const pc of ((window.__vds && window.__vds.pcs) || [])) {
        try {
          const sd = pc.localDescription && pc.localDescription.sdp;
          const m = String(sd || '').match(/a=ice-ufrag:([^\r\n]+)/);
          if (m) out.add(m[1].trim());
        } catch {}
      }
      return [...out];
    }).catch(() => []);
    for (const u of ufrags) map[u] = PARTICIPANT_IPS[i];
  }
  for (const p of parts) {
    await p.page.evaluate((m) => { window.__vdsIpByUfrag = m; }, map).catch(() => {});
  }
  return Object.keys(map).length;
}
function identitySnapshotOk(reads) {
  if (!Array.isArray(reads) || reads.length !== 4 || reads.some((r) => !r)) return false;
  // Per-browser UUID identity assertions run locally (production smoke can
  // hit a deployed revision that predates the persisted UUID key).
  const uuids = reads.map((r) => String(r.uuid || ''));
  if (!LIVE) {
    if (uuids.some((u) => !IDENTITY_UUID_RE.test(u))) return false;
    if (new Set(uuids).size !== 4) return false;
  }
  for (let i = 0; i < 4; i++) {
    const r = reads[i];
    if (r.ua !== PARTICIPANT_UAS[i]) return false;
    if (r.localLabel !== PARTICIPANT_NAMES[i]) return false;
    const expectRemote = PARTICIPANT_NAMES.filter((_, j) => j !== i).slice().sort();
    if (JSON.stringify(r.remoteLabels.slice().sort()) !== JSON.stringify(expectRemote)) return false;
    if (!r.receiverVisible || r.rows.length !== 3) return false;
    if (!String(r.selfLine).includes(PARTICIPANT_NAMES[i])) return false;
    if (!String(r.selfLine).includes('IP: ' + PARTICIPANT_IPS[i])) return false;
    if (!String(r.selfLine).includes(uaPrefix40(PARTICIPANT_UAS[i]))) return false;
    if (!String(r.selfTitle).includes(PARTICIPANT_UAS[i])) return false;
    if (!LIVE) {
      const ownShort = uuids[i].slice(0, 8);
      if (!String(r.selfLine).includes('UUID: ' + ownShort)) return false;
      if (!String(r.selfTitle).includes('UUID: ' + ownShort)) return false;
    }
    for (let j = 0; j < 4; j++) {
      if (j === i) continue;
      const row = r.rows.find((x) => x.name === PARTICIPANT_NAMES[j]);
      if (!row) return false;
      if (!String(row.badge).includes('IP: ' + PARTICIPANT_IPS[j])) return false;
      if (!String(row.badge).includes(uaPrefix40(PARTICIPANT_UAS[j]))) return false;
      if (!String(row.title).includes(PARTICIPANT_UAS[j])) return false;
      if (!LIVE) {
        const otherShort = uuids[j].slice(0, 8);
        if (!String(row.title).includes('UUID: ' + otherShort)) return false;
        if (!r.remoteTitles.some((t) => String(t).includes('UUID: ' + otherShort))) return false;
        // Name-to-UUID mapping stays bound on the same remote tile title.
        if (r.remoteTitles.some((t) => String(t).includes(PARTICIPANT_NAMES[j]) && !String(t).includes('UUID: ' + otherShort))) return false;
      }
    }
  }
  return true;
}

  // Shared Tracker stage: camera->screen->camera switching, closed-lane failure,
  // recovery and zero-byte file, plus the held-answer same-PC regression.
  async function runTrackerStage({ parts, bufA, baseUrl, relayUrl, dlDir, createParticipant, trackerOnly }) {
    await startPhase('tracker-switch');
    // Abrupt-departure leg above closed P3's original page+browser (its
    // assertion already passed/stored evidence; stats above tolerated the
    // closed page). Tracker-switch reuses parts[2] as sender, so replace it
    // with a fresh magenta-capture participant before any page use.
    const sender = trackerOnly ? parts[1] : await createParticipant(3, 'magenta'), receiver = parts[0];
    const switchEvidence = { steps: {} };
    evidence.phases.trackerSwitch = switchEvidence;
    const waitUntil = async (fn, label, timeout = 20000, interval = 250) => {
      const end = Date.now() + timeout; let last;
      while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(interval); }
      throw new Error('trackerStage timeout: ' + label + ' last=' + JSON.stringify(last));
    };
    // Fresh navigations into a new tracker room (persistent contexts/pages).
    // Multi-room shell: drive the embedded engine route directly (?embed=1,
    // top-level = plain fully-visible engine page) so #enterRoomBtn and the
    // in-room controls stay on ONE document; the shell parent would host the
    // room in an iframe this page-level test cannot drive.
    await receiver.page.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await receiver.page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
    try { await receiver.page.evaluate((url) => { try { localStorage.setItem('v_donz_si_trackers_v2', JSON.stringify([url])); } catch {} }, relayUrl); } catch {}
    await receiver.page.selectOption('#signalSelect', 'tracker');
    await receiver.page.click('#enterRoomBtn');
    await receiver.page.waitForFunction(() => {
      const el = document.querySelector('#meetingUrlInput');
      return el && el.value && el.value.length > 10;
    }, null, { timeout: 20000 });
    const switchUrl = (await receiver.page.inputValue('#meetingUrlInput')).replace(/([^?#]+)#/, '$1?embed=1#');
    // Receiver controls first; wait for its FIRST real Tracker announce and
    // hold the next genuine answer BEFORE the sender joins trackless.
    await showRoomMedia(receiver.page);
    await receiver.page.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
    await receiver.page.selectOption('#selResolution', '1280x720');
    await receiver.page.selectOption('#selFps', '30');
    await waitUntil(() => Promise.resolve(Array.from(wssHandle.__vdsTrackerRooms.values()).some((m) => m.size >= 1)), 'receiver first Tracker announce', 20000);
    {
      // Tracker wire compatibility: announce peer_id stays the legacy 20-char
      // format while the app UUID remains the authoritative 36-char identity.
      const receiverUuid = await receiver.page.evaluate((key) => {
        try { return localStorage.getItem(key) || ''; } catch (_) { return ''; }
      }, IDENTITY_UUID_KEY);
      const trackerAliases = Array.from(wssHandle.__vdsTrackerRooms.values())
        .flatMap((room) => Array.from(room.keys()).map(String));
      if (!IDENTITY_UUID_RE.test(receiverUuid)) {
        throw new Error('trackerWire: app UUID is not canonical 36-char: ' + JSON.stringify(receiverUuid));
      }
      if (!trackerAliases.length || trackerAliases.some((pid) => !TRACKER_PEER_ID_RE.test(pid))) {
        throw new Error('trackerWire: tracker announce peer_id not legacy 20-char: ' + JSON.stringify(trackerAliases));
      }
      if (trackerAliases.includes(receiverUuid)) {
        throw new Error('trackerWire: tracker peer_id used the 36-char app UUID');
      }
      switchEvidence.trackerWire = { trackerPeerIds: trackerAliases.length, legacy20: true, appUuid36: true };
      log('trackerWire', 'PASS tracker announce peer_id matches legacy 20-char regex while app UUID stays 36-char');
    }
    wssHandle.__vdsHoldNextAnswer();
    await sender.page.goto(switchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await showRoomMedia(sender.page);
    await sender.page.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
    await sender.page.selectOption('#selResolution', '1280x720');
    await sender.page.selectOption('#selFps', '30');
    let heldAnswer = null;
    try {
      heldAnswer = await waitUntil(() => Promise.resolve(wssHandle.__vdsHeldAnswer()), 'held Tracker answer', 30000);
      // The relay captured the ORIGINATING OFFER's ICE ufrag when it forwarded
      // that offer. The sender's PC must be exactly one PC whose OWN local
      // description is an OFFER with that ufrag (have-local-offer).
      const offerUfrag = heldAnswer.offerUfrag;
      if (!offerUfrag) throw new Error('trackerHold: relay never saw the offer ufrag for the held answer');
      // __vds.pcs holds NATIVE RTCPeerConnections (vdsInstrument).
      const hits = await sender.page.evaluate((ufrag) => {
        const list = window.__vds?.pcs || [];
        return list.map((pc, i) => ({ i, pc })).filter(({ pc }) => {
          if (!pc || pc.connectionState === 'closed') return false;
          const ld = pc.localDescription;
          if (!ld || ld.type !== 'offer' || pc.signalingState !== 'have-local-offer') return false;
          return String(ld.sdp).includes('a=ice-ufrag:' + ufrag);
        }).map(({ i }) => i);
      }, offerUfrag);
      if (hits.length !== 1) throw new Error('trackerHold: offer ufrag matched ' + hits.length + ' sender offer PCs, want exactly 1');
      heldAnswer.pcIndex = hits[0];
      const marked = await sender.page.evaluate((idx) => {
        const pc = (window.__vds?.pcs || [])[idx];
        if (pc) { pc.__vdsHeldTarget = true; return true; }
        return false;
      }, heldAnswer.pcIndex);
      if (!marked) throw new Error('trackerHold: sender PC disappeared before camera start');
      await sender.page.click('#btnStartCam', { timeout: 20000 });
      await waitUntil(() => sender.page.locator('#tile_local video').evaluate((v) => v.readyState >= 2 && v.videoWidth > 0), 'sender camera preview before answer release', 20000);
    } finally {
      if (heldAnswer && heldAnswer.release) { heldAnswer.release(); heldAnswer.released = true; }
    }
    const snapRemote = async (pp, markers) => (await snapshot(pp, markers)).remote[0] || null;
    const waitAdvancing = async (pp, markers, label, fromFrames) => {
      const endW = Date.now() + 25000; let last = null;
      while (Date.now() < endW) {
        last = await snapRemote(pp, markers);
        if (last && last.w > 0 && last.frames >= (fromFrames || 0) + 8) return last;
        await sleep(700);
      }
      throw new Error('trackerSwitch ' + label + ' advancing timeout; last=' + JSON.stringify(last));
    };
    const waitMarker = async (pp, key, label) => {
      const endW = Date.now() + 25000; let last = null;
      while (Date.now() < endW) {
        last = await snapRemote(pp, true);
        if (last && last[key] > 0.35) return last;
        await sleep(700);
      }
      throw new Error('trackerSwitch ' + label + ' marker timeout; last=' + JSON.stringify(last));
    };
    const srcCheck = async (label) => {
      const src = await mediaSenderSource(sender);
      switchEvidence.steps[label] = src;
      if (!src.sameSource || !src.localLive) throw new Error('trackerSwitch ' + label + ' sender track does not match local preview: ' + JSON.stringify(src));
      return src;
    };

    // The sender camera was already started before the answer release. The
    // held PC's own evidence is OUTBOUND (the sender ENCODES video); the
    // receiver's DECODE evidence is the separate waitAdvancing below.
    const heldFrames = await waitUntil(async () => {
      const res = await sender.page.evaluate(async (idx) => {
        const pc = (window.__vds?.pcs || [])[idx];
        if (!pc || pc.connectionState === 'closed' || !pc.__vdsHeldTarget) return { same: false };
        let frames = 0;
        try { const rep = await pc.getStats(); rep.forEach((st) => { if (st.type === 'outbound-rtp' && (st.kind === 'video' || st.mediaType === 'video')) frames += (st.framesEncoded || 0); }); } catch {}
        return { same: true, frames, state: pc.connectionState, signalingState: pc.signalingState };
      }, heldAnswer.pcIndex);
      return res && res.same && res.frames >= 8 && (res.state === 'connected' || res.state === 'completed') ? res : null;
    }, 'sender encoding frames on the held Tracker PC', 25000, 500);
    switchEvidence.steps.trackerHold = { pcIndex: heldAnswer.pcIndex, frames: heldFrames.frames, state: heldFrames.state, signalingState: heldFrames.signalingState };
    log('trackerHold PASS', JSON.stringify(switchEvidence.steps.trackerHold));
    // Receiver camera now (after the same-PC proof): the old bidirectional
    // camera check still runs, and its decode evidence is independent.
    await receiver.page.click('#btnStartCam', { timeout: 20000 });
    const camRecv = await waitAdvancing(receiver, false, 'camera', 0);
    switchEvidence.steps.camera = { dims: camRecv.w + 'x' + camRecv.h, presented: camRecv.frames };
    switchEvidence.steps.cameraSource = await srcCheck('cameraSource');

    await sender.page.click('#btnStartScreen', { timeout: 20000 });
    let localMagenta = 0;
    {
      const endW = Date.now() + 20000;
      while (Date.now() < endW) {
        const lm = await snapshot(sender, true);
        localMagenta = lm.local ? lm.local.magenta : 0;
        if (localMagenta > 0.35) break;
        await sleep(500);
      }
    }
    const screen = switchEvidence.steps.screen = { capture: summarizeCap(await capturesOf(sender)), localMagenta };
    if (!screen.capture.ok) throw new Error('trackerSwitch screen capture not native browser-surface: ' + JSON.stringify(screen.capture));
    if (!(localMagenta > 0.35)) throw new Error('trackerSwitch local preview is not magenta before judging receiver (frac=' + localMagenta + ')');
    await sender.page.bringToFront();
    const screenRecv = await waitMarker(receiver, 'magenta', 'screen');
    const screenAdv = await waitAdvancing(receiver, true, 'screen', screenRecv.frames);
    Object.assign(screen, { receiverMagenta: screenAdv.magenta, dims: screenAdv.w + 'x' + screenAdv.h, frameDelta: screenAdv.frames - screenRecv.frames, source: await srcCheck('screenSource') });

    await sender.page.click('#btnStartCam', { timeout: 20000 });
    const camBack = await waitAdvancing(receiver, true, 'camera-return', screenAdv.frames);
    if (!(camBack.magenta <= 0.35)) throw new Error('trackerSwitch camera return still shows stale magenta (frac=' + camBack.magenta + ')');
    switchEvidence.steps.cameraBack = { dims: camBack.w + 'x' + camBack.h, magenta: camBack.magenta, frameDelta: camBack.frames - screenAdv.frames, source: await srcCheck('cameraBackSource') };
    log('trackerSwitch PASS', JSON.stringify(switchEvidence.steps));
    // Appended regression (local only): closing the first real file lane
    // mid-transfer must fail terminally on both ends, not fake success.
    await startPhase('tracker-closed-lane');
    {
      const closedEvidence = { badgesBefore: null, laneRetained: false, laneWasOpen: false, laneClosed: false, nativePacketsBeforeClose: 0, senderSpeed: '', receiverSpeed: '', senderFailed: false, receiverFailed: false, senderSuccessClaimed: false, receiverSuccessClaimed: false, receiverHasDownload: false, recovery: null };
      evidence.phases.trackerClosedLane = closedEvidence;
      const isFailedText = (s) => /Failed|传输失败/.test(s || '');
      const isDoneText = (s) => /完成|Done/.test(s || '');
      const transferState = async (pp, fname) => {
        try {
          return await pp.page.evaluate((n) => {
            const items = Array.from(document.querySelectorAll('.transfer-item'));
            const el = items.find((x) => { const t = x.querySelector('.transfer-name'); return t && t.textContent.includes(n); });
            if (!el) return { found: false, bytes: 0, speedText: '', hasDl: false };
            const bt = (el.querySelector('[data-bytes]') || {}).textContent || '';
            const m = bt.match(/^\s*([\d.]+)\s*(B|KB|MB|GB)/);
            const mult = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824 };
            return { found: true, bytes: m ? Math.round(parseFloat(m[1]) * (mult[m[2]] || 1)) : 0, speedText: (el.querySelector('[data-speed]') || {}).textContent || '', hasDl: !!el.querySelector('[data-dl]') };
          }, fname);
        } catch { return { found: false, bytes: 0, speedText: '', hasDl: false }; }
      };
      const clearClosedHook = async () => {
        try {
          await sender.page.evaluate(() => { const rec = window.__vdsClosedLane; if (rec && rec.orig) { try { RTCDataChannel.prototype.send = rec.orig; } catch {} } window.__vdsClosedLane = null; });
        } catch {}
      };
      const badgePair = await waitForBadges([receiver, sender], 4);
      closedEvidence.badgesBefore = badgePair;
      if (!badgePair.every((n) => n === 4)) throw new Error('trackerClosedLane precondition badges not exact 4 both: ' + JSON.stringify(badgePair));
      const sizeC = 1024 * 1024 + 40123;
      const bufC = bufA.subarray(4096, 4096 + sizeC);
      const nameC = `vdsClosed-${TOK}.bin`;
      await armFileReader(sender);
      await sender.page.evaluate(() => {
        if (window.__vdsClosedLane) return;
        const orig = RTCDataChannel.prototype.send;
        const rec = { dc: null, orig };
        window.__vdsClosedLane = rec;
        RTCDataChannel.prototype.send = function (data) {
          const r = orig.call(this, data);
          try {
            let n = 0;
            if (data instanceof ArrayBuffer) n = data.byteLength;
            else if (ArrayBuffer.isView(data)) n = data.byteLength;
            if (!rec.dc && n > 1024 && String(this.label || '').startsWith('file-')) rec.dc = this;
          } catch {}
          return r;
        };
      });
      await sender.page.setInputFiles('#fileInput', { name: nameC, mimeType: 'application/octet-stream', buffer: bufC });
      let recvState = { found: false, bytes: 0, speedText: '', hasDl: false };
      {
        const endW = Date.now() + BUDGET.files;
        while (Date.now() < endW) {
          recvState = await transferState(receiver, nameC);
          if (recvState.found && recvState.bytes > 0) break;
          await sleep(500);
        }
      }
      if (!(recvState.found && recvState.bytes > 0)) {
        await clearClosedHook();
        await releaseFileReader(sender);
        throw new Error('trackerClosedLane receiver never showed nonzero bytes for interrupted file; last=' + JSON.stringify(recvState));
      }
      const winC = await sendWindow(sender);
      closedEvidence.nativePacketsBeforeClose = winC ? winC.count : 0;
      const closeRes = await sender.page.evaluate(async () => {
        const rec2 = window.__vdsClosedLane;
        if (!rec2 || !rec2.dc) return { retained: false, wasOpen: false, isFile: false, stateAfter: '' };
        const dc = rec2.dc;
        const out = { retained: true, wasOpen: dc.readyState === 'open', isFile: String(dc.label || '').startsWith('file-'), stateAfter: 'open' };
        try { dc.close(); } catch {}
        out.stateAfter = dc.readyState;
        if (out.stateAfter === 'open') {
          try { await Promise.race([new Promise((res) => dc.addEventListener('close', res, { once: true })), new Promise((res) => setTimeout(res, 2000))]); } catch {}
          out.stateAfter = dc.readyState;
        }
        return out;
      });
      closedEvidence.laneRetained = !!closeRes.retained;
      closedEvidence.laneWasOpen = !!closeRes.wasOpen;
      closedEvidence.laneClosed = !!(closeRes.retained && closeRes.isFile && (closeRes.stateAfter === 'closed' || closeRes.stateAfter === 'closing'));
      closedEvidence.laneStateAfter = closeRes.stateAfter || '';
      await clearClosedHook();
      await releaseFileReader(sender);
      if (!closedEvidence.laneClosed || !closedEvidence.laneWasOpen || !(closedEvidence.nativePacketsBeforeClose >= 1)) throw new Error('trackerClosedLane first native file lane not retained/open before close: ' + JSON.stringify(closeRes));
      let sState = { found: false, bytes: 0, speedText: '', hasDl: false };
      let rState = { found: false, bytes: 0, speedText: '', hasDl: false };
      {
        const endT = Date.now() + BUDGET.files;
        while (Date.now() < endT) {
          const pair = await Promise.all([transferState(sender, nameC), transferState(receiver, nameC)]);
          sState = pair[0]; rState = pair[1];
          if (isDoneText(sState.speedText) || (isFailedText(sState.speedText) && isFailedText(rState.speedText))) break;
          await sleep(700);
        }
      }
      closedEvidence.senderSpeed = sState.speedText;
      closedEvidence.receiverSpeed = rState.speedText;
      closedEvidence.senderFailed = isFailedText(sState.speedText);
      closedEvidence.receiverFailed = isFailedText(rState.speedText);
      closedEvidence.senderSuccessClaimed = isDoneText(sState.speedText);
      closedEvidence.receiverSuccessClaimed = isDoneText(rState.speedText);
      closedEvidence.receiverHasDownload = !!rState.hasDl;
      if (!closedEvidence.senderFailed || !closedEvidence.receiverFailed || closedEvidence.senderSuccessClaimed || closedEvidence.receiverSuccessClaimed || closedEvidence.receiverHasDownload) {
        throw new Error('trackerClosedLane interrupted transfer not terminally Failed on both ends; senderSpeed=' + JSON.stringify(sState.speedText) + ' receiverSpeed=' + JSON.stringify(rState.speedText) + ' receiverHasDownload=' + closedEvidence.receiverHasDownload);
      }
      const sizeD = 200 * 1024 + 777;
      const bufD = makeBuf(sizeD, 123);
      const nameD = `vdsAgain-${TOK}.bin`;
      await sender.page.setInputFiles('#fileInput', { name: nameD, mimeType: 'application/octet-stream', buffer: bufD });
      await waitForDownloadRow(receiver, nameD);
      await openRoomDetails(receiver);
      const dl = await clickDownload(receiver.page, nameD);
      const savePath = path.join(dlDir, 'P1-' + nameD);
      await dl.saveAs(savePath);
      const got = await fs.readFile(savePath);
      closedEvidence.recovery = { size: sizeD, actualSize: got.length, match: got.length === sizeD && sha256(got) === sha256(bufD) };
      if (!closedEvidence.recovery.match) throw new Error('trackerClosedLane recovery file hash/size mismatch');
      const nameZ = `vdsZero-${TOK}.bin`;
      await sender.page.setInputFiles('#fileInput', { name: nameZ, mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) });
      await waitForDownloadRow(receiver, nameZ);
      await openRoomDetails(receiver);
      const dlZ = await clickDownload(receiver.page, nameZ);
      const saveZPath = path.join(dlDir, 'P1-' + nameZ);
      await dlZ.saveAs(saveZPath);
      const gotZ = await fs.readFile(saveZPath);
      closedEvidence.zeroByte = { size: 0, actualSize: gotZ.length, match: gotZ.length === 0 };
      if (!closedEvidence.zeroByte.match) throw new Error('trackerClosedLane zero-byte download size mismatch');
      log('trackerClosedLane PASS', JSON.stringify(closedEvidence));
    }
  }

const makeBuf = (size, seed) => { const b = Buffer.alloc(size); for (let i = 0; i < size; i++) b[i] = (i * 31 + seed + ((i >> 12) & 31)) & 255; return b; };
// ---------------- main ----------------
let doneLabel = 'PASS 4-way mixed media + concurrent files';
let success = false;
let staticServer = null, wssHandle = null, scratchDir = null;

try {
  scratchDir = await fs.mkdtemp('/tmp/vds-e2e-');
  const dlDir = path.join(scratchDir, 'dl');
  await fs.mkdir(dlDir, { recursive: true });

  const stat = await startStaticServer();
  staticServer = stat.server;
  fixtureBase = `http://127.0.0.1:${stat.port}`;
  if (!LIVE) {
    const relay = await startRelay();
    wssHandle = relay.wss;
    relayUrl = `ws://127.0.0.1:${relay.port}`;
  }
  const baseUrl = LIVE ? ORIGIN_APP : `${fixtureBase}/`;

  await startPhase('launch');
  if (ONLY_FANOUT && LIVE) throw new Error('--fanout is local-only; unset VDS_BASE_URL');
  if (ONLY_CHAT) {
    log('launch', 'starting 3 separate Chrome processes (chat only; no capture targets)');
    await createParticipant(1, null);
    await createParticipant(2, null);
    await createParticipant(3, null);
  } else if (ONLY_FANOUT) {
    log('launch', 'starting 4 separate Chrome processes (fanout only; no capture targets, no camera/screen stages)');
    await createParticipant(1, null);
    await createParticipant(2, null);
    await createParticipant(3, null);
    await createParticipant(4, null);
  } else if (TRACKER_ONLY) {
    log('launch', 'starting 2 separate Chrome processes (tracker-only: P1 receiver, P2 sender with magenta capture target)');
    await createParticipant(1, null);
    await createParticipant(2, 'magenta');
  } else {
    log('launch', `starting 4 separate Chrome processes (${LIVE ? 'live app' : 'local workspace'}; fake camera TEST INPUT; native tab capture for screens)`);
    await createParticipant(1, null);
    await createParticipant(2, null);
    await createParticipant(3, 'magenta');
    await createParticipant(4, 'yellow');
  }
  log('launch', 'browserVersion=' + (evidence.browserVersion || '?'));

  if (ONLY_CHAT || ONLY_FANOUT) {
    evidence.participants = parts.length;
    if (ONLY_CHAT) {
      await startPhase('chat');
      doneLabel = 'PASS chat scenario';
      const { runChatScenario } = await import('./chat.e2e.mjs');
      evidence.phases.chat = (await runChatScenario({ parts, baseUrl })) || { ok: true };
      log('chat', 'PASS chat scenario');
    } else {
      await startPhase('file-fanout');
      doneLabel = 'PASS file fanout scenario';
      const { runFileFanout } = await import('./file-fanout.e2e.mjs');
      evidence.phases.fileFanout = (await runFileFanout({ parts, baseUrl, relayUrl, scratchDir })) || { ok: true };
      log('file-fanout', 'PASS file fanout scenario');
    }
  } else if (TRACKER_ONLY) {
    await startPhase('tracker-only');
    doneLabel = 'PASS tracker-only two-peer gate';
    // Same buffer builder as the full flow; long enough for the closed-lane slice.
    const bufA = makeBuf(4096 + 1024 * 1024 + 40123 + 1024, 17);
    await runTrackerStage({ parts: parts.slice(0, 2), bufA, baseUrl, relayUrl, dlDir, createParticipant, trackerOnly: true });
  } else {
  await startPhase('entry');
  const p1 = parts[0];
  // Multi-room shell: the creator drives the embedded engine route directly
  // (?embed=1, top-level = plain fully-visible engine page) so #enterRoomBtn
  // and every in-room control stay on ONE document; the shell parent would
  // host this room in an iframe that page-level helpers cannot reach.
  await p1.page.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
  // Identity regression: the persisted per-browser UUID is generated once
  // and reused across reloads (local only; live smoke may target an older
  // deployed revision).
  if (!LIVE) {
    const readUuid = () => p1.page.evaluate((key) => {
      try { return localStorage.getItem(key) || ''; } catch (_) { return ''; }
    }, IDENTITY_UUID_KEY);
    const firstUuid = await readUuid();
    if (!IDENTITY_UUID_RE.test(firstUuid)) throw new Error('entry: identity UUID not persisted/valid on first load: ' + JSON.stringify(firstUuid));
    await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await p1.page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
    const reloadUuid = await readUuid();
    if (reloadUuid !== firstUuid) throw new Error('entry: identity UUID changed across reload: ' + JSON.stringify({ firstUuid, reloadUuid }));
    log('entry', 'identity UUID persisted and stable across reload');
  }
  // Home-mode signal-link regression: while still on the landing page,
  // setting a fixed room token and changing the method must refresh ALL
  // three share-link inputs each time (stale-method suffix was the bug).
  {
    const fixedToken = 'vds-link-test-' + TOK;
    await p1.page.fill('#roomInput', fixedToken);
    const expectLinks = async (method) => {
      await p1.page.selectOption('#signalSelect', method);
      const links = await p1.page.evaluate(() => ({
        obs: document.querySelector('#obsUrlInput')?.value || '',
        view: document.querySelector('#viewUrlInput')?.value || '',
        meeting: document.querySelector('#meetingUrlInput')?.value || '',
      }));
      const parse = (u) => { try { return new URLSearchParams(new URL(u).hash.replace(/^#/, '')); } catch { return null; } };
      const po = parse(links.obs), pv = parse(links.view), pm = parse(links.meeting);
      const expectedSignal = method === 'tracker' ? null : method;
      const ok = !!(po && pv && pm &&
        po.get('view') === fixedToken && po.get('clean') === '1' && po.get('signal') === expectedSignal &&
        pv.get('view') === fixedToken && pv.get('signal') === expectedSignal &&
        pm.get('push') === fixedToken && pm.get('signal') === expectedSignal);
      return { ok, obsSignal: po?.get('signal'), viewSignal: pv?.get('signal'), meetingSignal: pm?.get('signal') };
    };
    const first = LIVE ? 'tracker' : 'mqtt';
    const second = LIVE ? 'auto' : 'nostr';
    const r1 = await expectLinks(first);
    const r2 = await expectLinks(second);
    evidence.phases.signalLinks = { ok: r1.ok && r2.ok, first, second };
    if (!r1.ok || !r2.ok) {
      throw new Error('signal-links: method change did not refresh obs/view/meeting inputs: ' + JSON.stringify({ r1, r2 }));
    }
    log('entry', 'PASS home signal selection refreshed all three links on each method change');
  }
  await p1.page.click('#enterRoomBtn');
  await p1.page.waitForFunction(() => {
    const el = document.querySelector('#meetingUrlInput');
    return el && el.value && el.value.length > 10;
  }, null, { timeout: 20000 });
  const meetingUrl = (await p1.page.inputValue('#meetingUrlInput')).replace(/([^?#]+)#/, '$1?embed=1#');
  if (!meetingUrl) throw new Error('entry: meetingUrlInput empty after #enterRoomBtn');
  log('entry', 'creator entered via #enterRoomBtn; meeting link obtained (not logged)');
  // Regression: the user-editable custom ID (persisted display identity,
  // labeled 自定义 ID（显示名称）/ Custom ID (display name); the generated
  // peerId stays the private routing key) saved BEFORE peers join must
  // still propagate to later joiners via ctrl-open/ICE-connected resend
  // with the latest state.
  const p1IdLabel = await p1.page.evaluate(() => {
    const lab = document.querySelector('label[for="displayNameInput"]');
    return lab ? (lab.textContent || '') : '';
  });
  if (!p1IdLabel.includes('ID')) throw new Error('entry: editable identity field is not labeled as a custom ID: ' + JSON.stringify(p1IdLabel));
  await openRoomDetails(p1);
  await p1.page.fill('#displayNameInput', PARTICIPANT_NAMES[0]);
  await p1.page.click('#displayNameSaveBtn');
  for (let i = 1; i < 4; i++) {
    const p = parts[i];
    // P4's first goto has flaked transiently; retry the SAME page in place
    // up to 3 total attempts. P2/P3 keep the single-attempt path.
    const attempts = i === 3 ? 3 : 1;
    let lastErr = null;
    for (let a = 1; a <= attempts; a++) {
      try { await p.page.goto(meetingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); lastErr = null; break; }
      catch (e) { lastErr = e; log('entry-retry', p.label + ' goto attempt ' + a + ' failed: ' + sanitize((e && e.message) || e)); }
    }
    if (lastErr) throw lastErr;
    log('entry', p.label + ' opened meeting link');
    // This fixture checks the remote endpoint's own ICE address. If an
    // earlier pair is still discovering each other when a third peer joins,
    // a bridge can legitimately expose the relay's address instead. Finish
    // each local mesh expansion before admitting the next participant or
    // renegotiating all cameras. Keep production smoke on its natural path.
    if (!LIVE) {
      await Promise.all(parts.slice(0, i + 1).map(({ page }) => page.waitForFunction((expected) => {
        const { dataChannels, pcs } = window.__vds;
        return dataChannels.filter((dc) => dc.label === 'ctrl' && dc.readyState === 'open').length === expected
          && !pcs.some((pc) => pc._bridgeVia && pc.connectionState === 'connected');
      }, i, { timeout: 30000 })));
      log('entry', `direct control mesh ready for ${i + 1} participants`);
    }
  }
  for (const p of parts) {
    await showRoomMedia(p.page);
    await p.page.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
    await p.page.selectOption('#selResolution', '1280x720');
    await p.page.selectOption('#selFps', '30');
    const chosen = await p.page.evaluate(() => ({
      res: document.querySelector('#selResolution')?.value,
      fps: document.querySelector('#selFps')?.value
    }));
    if (chosen.res !== '1280x720' || chosen.fps !== '30') throw new Error(`entry: ${p.label} 720p/30 selection not applied (${JSON.stringify(chosen)})`);
  }
  log('entry', 'all 4 in room UI, 720p30 selected');

  // Stage 1: all four cameras in parallel.
  await startPhase('stage1-cameras');
  const clicks = await Promise.allSettled(parts.map((p) => p.page.click('#btnStartCam', { timeout: 20000 })));
  const bad = clicks.map((r, i) => (r.status === 'rejected' ? parts[i].label : null)).filter(Boolean);
  if (bad.length) throw new Error('stage1 camera click failed: ' + bad.join(','));
  log('stage1', 'all 4 #btnStartCam clicks issued in parallel');
  await waitTiles(BUDGET.tiles);
  await Promise.all(parts.map((p) => revealStage(p.page)));
  const frames1 = await waitFramesAdvance(BUDGET.frames, false, 'stage1');
  evidence.phases.stage1 = {
    remoteTilesPerParticipant: frames1.cur.map((s) => s.remote.length),
    dims: frames1.cur.map((s) => s.remote.map((r) => r.w + 'x' + r.h)),
    frameDeltas: frames1.deltas,
    directionsVerified: 12,
    capture: 'fake camera/mic device (TEST INPUT)'
  };
  log('stage1', 'PASS 12 directions with dims + advancing frames: ' + snapSummary(frames1.cur));
  {
    const initialMirrorState = await Promise.all(parts.map((p) => p.page.evaluate(() => {
      const button = document.querySelector('#btnMirrorCam');
      const video = document.querySelector('#tile_local video');
      return {
        disabled: button ? button.disabled : null,
        pressed: button ? button.getAttribute('aria-pressed') : null,
        transform: video ? getComputedStyle(video).transform : null
      };
    })));
    if (initialMirrorState.some((s) => s.disabled !== false || s.pressed !== 'false' || s.transform !== 'none')) {
      throw new Error('camera-mirror: expected an available, off-by-default local preview toggle: ' + JSON.stringify(initialMirrorState));
    }
    await p1.page.click('#btnMirrorCam');
    const mirrored = await p1.page.evaluate(() => ({
      pressed: document.querySelector('#btnMirrorCam')?.getAttribute('aria-pressed'),
      localTransform: getComputedStyle(document.querySelector('#tile_local video')).transform,
      remoteTransforms: Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) video'))
        .map((video) => getComputedStyle(video).transform)
    }));
    if (mirrored.pressed !== 'true' || mirrored.localTransform !== 'matrix(-1, 0, 0, 1, 0, 0)' ||
      mirrored.remoteTransforms.some((transform) => transform !== 'none')) {
      throw new Error('camera-mirror: toggle did not mirror only the local preview: ' + JSON.stringify(mirrored));
    }
    await p1.page.click('#btnMirrorCam');
    await parts[2].page.click('#btnMirrorCam');
    const restored = await p1.page.evaluate(() => ({
      pressed: document.querySelector('#btnMirrorCam')?.getAttribute('aria-pressed'),
      transform: getComputedStyle(document.querySelector('#tile_local video')).transform
    }));
    const retained = await parts[2].page.evaluate(() => document.querySelector('#btnMirrorCam')?.getAttribute('aria-pressed'));
    if (restored.pressed !== 'false' || restored.transform !== 'none' || retained !== 'true') {
      throw new Error('camera-mirror: toggle did not restore / retain selected state: ' + JSON.stringify({ restored, retained }));
    }
    evidence.phases.cameraMirror = { defaultOff: true, localPreviewMirrored: true, remoteTilesUnmirrored: true, toggleReversible: true };
    log('camera-mirror', 'PASS local preview mirrored while remote tile transforms stay unchanged');
  }
  // Pre-join name regression: P1 saved its name before P2-P4 navigated;
  // poll each later joiner until P1's remote tile label carries it.
  {
    const end = Date.now() + 30000;
    let ok = false; let lastLabels = null;
    while (Date.now() < end && !ok) {
      const reads = await Promise.all(parts.slice(1).map((p) => readIdentity(p)));
      lastLabels = reads.map((r) => (r ? r.remoteLabels.slice().sort() : null));
      ok = reads.every((r) => r && r.remoteLabels.includes(PARTICIPANT_NAMES[0]));
      if (!ok) await sleep(800);
    }
    evidence.phases.prejoinName = { p1NameSeenByP2P3P4: ok };
    if (!ok) throw new Error('stage1-identity prejoin: P1 saved-before-join name not seen by P2-P4 labels=' + JSON.stringify(lastLabels));
    log('stage1-identity', 'PASS pre-join saved name propagated to P2-P4');
  }
  // Identity regression (local+live): names via real UI after ctrl channels are
  // open; per-peer IP via fixture stats rewrite; UA via per-context userAgent.
  // Runs before the screen switch clears sender monitor rows. Values only —
  // evidence records counts/booleans, never raw names/IPs/UAs/ufrags.
  await startPhase('stage1-identity');
  for (let i = 0; i < 4; i++) {
    await openRoomDetails(parts[i]);
    await parts[i].page.fill('#displayNameInput', PARTICIPANT_NAMES[i]);
    await parts[i].page.click('#displayNameSaveBtn');
  }
  log('stage1-identity', 'display names entered via #displayNameInput + #displayNameSaveBtn on all 4');
  {
    const end = Date.now() + 30000;
    let reads = null;
    let mapCount = 0;
    while (Date.now() < end) {
      mapCount = await collectAndPropagateUfragMap().catch(() => 0);
      reads = await Promise.all(parts.map((p) => readIdentity(p)));
      if (identitySnapshotOk(reads)) break;
      reads = null;
      await sleep(1200);
    }
    if (!reads) {
      const last = await Promise.all(parts.map((p) => readIdentity(p))).catch(() => parts.map(() => null));
      const diag = last.map((r, i) => ({
        observer: 'P' + (i + 1),
        uaMatchesContext: r ? r.ua === PARTICIPANT_UAS[i] : null,
        localLabelIsOwnName: r ? r.localLabel === PARTICIPANT_NAMES[i] : null,
        remoteLabelCount: r ? r.remoteLabels.length : null,
        remoteLabelsAreOtherNames: r ? [0, 1, 2, 3].filter((j) => j !== i).every((j) => r.remoteLabels.includes(PARTICIPANT_NAMES[j])) : null,
        receiverVisible: r ? r.receiverVisible : null,
        rowCount: r ? r.rows.length : null,
        rowsHaveAllPeerIps: r ? [0, 1, 2, 3].filter((j) => j !== i).every((j) => r.rows.some((x) => x.name === PARTICIPANT_NAMES[j] && String(x.badge).includes('IP: ' + PARTICIPANT_IPS[j]))) : null,
        rowsHaveAllPeerUaPrefixes: r ? [0, 1, 2, 3].filter((j) => j !== i).every((j) => r.rows.some((x) => x.name === PARTICIPANT_NAMES[j] && String(x.badge).includes(uaPrefix40(PARTICIPANT_UAS[j])))) : null,
        selfHasOwnIp: r ? String(r.selfLine).includes('IP: ' + PARTICIPANT_IPS[i]) : null,
        selfHasOwnUaPrefix: r ? String(r.selfLine).includes(uaPrefix40(PARTICIPANT_UAS[i])) : null
      }));
      evidence.phases.stage1Identity = { ufragMapEntries: mapCount, ok: false, diag };
      throw new Error('stage1-identity timeout (ufragEntries=' + mapCount + '); diag=' + JSON.stringify(diag));
    }
    evidence.phases.stage1Identity = {
      ufragMapEntries: mapCount,
      namesVerified: 4,
      localTilesVerified: 4,
      remoteLabelsVerified: 12,
      receiverRowsVerified: 12,
      selfLinesVerified: 4,
      uasDistinct: new Set(PARTICIPANT_UAS).size === 4,
      ipsDistinct: new Set(PARTICIPANT_IPS).size === 4
    };
    log('stage1-identity', 'PASS names/IPs/UAs verified on local+remote tiles, receiver rows, self lines (ufragEntries=' + mapCount + ')');
  }

  // Stage 2: P3/P4 switch to native tab screens; P1/P2 keep cameras.
  await startPhase('stage2-screens');
  const scr = await Promise.allSettled([
    parts[2].page.click('#btnStartScreen', { timeout: 20000 }),
    parts[3].page.click('#btnStartScreen', { timeout: 20000 })
  ]);
  if (scr.some((r) => r.status === 'rejected')) throw new Error('stage2 screen click failed');
  log('stage2', 'P3/P4 #btnStartScreen clicks issued (native tab capture by title)');
  // Native capture can activate the captured tab, hiding the sender app
  // page so its remote video elements stop presenting frames. Once each
  // real getDisplayMedia has resolved and the local preview is installed,
  // restore the sender app pages BEFORE first marker sampling.
  await Promise.all(parts.slice(2).map((pp) => pp.page.waitForFunction(() => {
    const caps = (window.__vds && window.__vds.captures) || [];
    const capOk = caps.some((c) => c.api === 'native-getDisplayMedia' && c.ok);
    const tile = document.querySelector('#tile_local video');
    const live = !!(tile && tile.srcObject && tile.srcObject.getVideoTracks().some((t) => t.readyState === 'live'));
    return capOk && live;
  }, null, { polling: 250, timeout: BUDGET.markers })));
  const screenMirrorState = await parts[2].page.evaluate(() => {
    const button = document.querySelector('#btnMirrorCam');
    const video = document.querySelector('#tile_local video');
    return {
      disabled: button ? button.disabled : null,
      pressed: button ? button.getAttribute('aria-pressed') : null,
      transform: video ? getComputedStyle(video).transform : null
    };
  });
  if (screenMirrorState.disabled !== true || screenMirrorState.pressed !== 'true' || screenMirrorState.transform !== 'none') {
    throw new Error('camera-mirror screen-share: camera mirror must not affect a screen source: ' + JSON.stringify(screenMirrorState));
  }
  evidence.phases.cameraMirror.screenShare = { controlDisabled: true, screenUnmirrored: true };
  log('camera-mirror', 'PASS screen sharing stays unmirrored and disables the camera toggle');
  await Promise.all(parts.slice(2).map((pp) => pp.page.bringToFront()));
  log('stage2', 'P3/P4 sender app pages foregrounded after native capture + local preview');
  const has = (s, k) => s.remote.some((r) => r[k] > 0.35);
  const markersOk = (snaps) => has(snaps[0], 'magenta') && has(snaps[0], 'yellow') &&
    has(snaps[1], 'magenta') && has(snaps[1], 'yellow') && has(snaps[3], 'magenta') && has(snaps[2], 'yellow');
  let markerSnaps = null, last = null;
  {
    const end = Date.now() + BUDGET.markers;
    while (Date.now() < end) {
      const snaps = await sampleMediaUntil(end, true, 'stage2 markers');
      if (!snaps) break;
      if (markersOk(snaps)) { markerSnaps = snaps; break; }
      last = snaps;
      await sleep(Math.min(900, Math.max(0, end - Date.now())));
    }
  }
  if (!markerSnaps) {
    const capSummary = [2, 3].map((i) => {
      const cap = last?.[i].capture;
      return cap ? { ok: true, w: cap.w, h: cap.h, displaySurface: cap.displaySurface || '' } : { ok: false };
    });
    const err = new Error('stage2 screen markers timeout; last per observer: ' +
      (last ? last.map((s, i) => 'P' + (i + 1) + '[vis=' + (s.visibility || '?') + ' focus=' + !!s.hasFocus + '] M[' + s.remote.map((r) => r.magenta).join(',') + '] Y[' + s.remote.map((r) => r.yellow).join(',') + '] pres=[' + s.remote.map((r) => r.frames).join(',') + '] dims=' + s.remote.map((r) => r.w + 'x' + r.h).join(',')).join(' | ') : 'unavailable') +
      '; capture P3=' + JSON.stringify(capSummary[0]) + ' P4=' + JSON.stringify(capSummary[1]));
    err.stage2Timeout = {
      observers: last ? last.map((sn, i) => ({
        observer: 'P' + (i + 1), visibility: sn.visibility || '?', focused: !!sn.hasFocus,
        magenta: sn.remote.map((r) => r.magenta), yellow: sn.remote.map((r) => r.yellow),
        presented: sn.remote.map((r) => r.frames), dims: sn.remote.map((r) => r.w + 'x' + r.h)
      })) : [],
      capture: { P3: capSummary[0], P4: capSummary[1] }
    };
    throw err;
  }
  // Sample the stage as a real consumer would see it after the screen switch.
  await Promise.all(parts.map((p) => revealStage(p.page)));
  const frames2 = await waitFramesAdvance(BUDGET.frames * 2, true, 'stage2');
  if (!markersOk(frames2.cur)) throw new Error('stage2 screen markers lost during continued mixed playback');
  const cap3 = summarizeCap(await capturesOf(parts[2]));
  const cap4 = summarizeCap(await capturesOf(parts[3]));
  evidence.phases.stage2 = {
    screenSenders: ['P3', 'P4'], cameraKeepers: ['P1', 'P2'],
    captureApi: { P3: cap3, P4: cap4 },
    markersDecodedByBothCameraObservers: true,
    markerFractions: markerSnaps.map((s, i) => ({ observer: 'P' + (i + 1), magenta: s.remote.map((r) => r.magenta), yellow: s.remote.map((r) => r.yellow) })),
    frameDeltasAfterSwitch: frames2.deltas,
    stillAdvancingAllFour: true,
    markersRetainedThroughAdvance: true,
    visibilityAfterSwitch: frames2.cur.map((sn) => ({ state: sn.visibility || '?', focused: !!sn.hasFocus }))
  };
  if (!cap3.ok || !cap4.ok) throw new Error('stage2 native browser-surface tab capture missing on a screen sender (no canvas fallback in CI gate)');
  log('stage2', 'PASS distinct magenta/yellow screens decoded by P1+P2; capture=' + JSON.stringify(evidence.phases.stage2.captureApi));

  // Stage 3: two concurrent multi-chunk files from different participants, mixed media still playing.
  await startPhase('stage3-files');
  const sizeA = 2 * 1024 * 1024 + 512 * 1024 + 12345;
  const sizeB = 3 * 1024 * 1024 + 54321;
  const nameA = `vdsA-${TOK}.bin`;
  const nameB = `vdsB-${TOK}.bin`;
  const bufA = makeBuf(sizeA, 17); const bufB = makeBuf(sizeB, 91);
  const pathA = path.join(scratchDir, nameA); const pathB = path.join(scratchDir, nameB);
  await fs.writeFile(pathA, bufA); await fs.writeFile(pathB, bufB);
  const expected = {
    A: { name: nameA, size: sizeA, sha256: sha256(bufA), sender: 'P1' },
    B: { name: nameB, size: sizeB, sha256: sha256(bufB), sender: 'P2' }
  };

  const badgeCounts = await waitForBadges(parts, 12);
  {
    const exact12 = badgeCounts.every((n) => n === 12);
    const all12At = exact12 ? Date.now() : null;
    log('stage3', 'file lane badge counts=' + JSON.stringify(badgeCounts) + ' exact12=' + exact12 + ' firstAll12AtMs=' + (all12At ? all12At - runEpoch : 'never'));
    evidence.phases.stage3Lanes = { observedCounts: badgeCounts, exact12, firstAll12AtMs: all12At ? all12At - runEpoch : null, budgetMs: BUDGET.lanes };
    if (!exact12) {
      await writeEvidence();
      let stage3Snapshots = null;
      try {
        const snaps = await Promise.all(parts.map((pp) => (pp ? stage3Snapshot(pp) : Promise.resolve(null))));
        stage3Snapshots = parts.map((pp, i) => ({ participant: 'P' + (i + 1), ...(snaps[i] || { error: 'snapshot-unavailable' }) }));
      } catch { stage3Snapshots = parts.map((pp, i) => ({ participant: 'P' + (i + 1), error: 'snapshot-unavailable' })); }
      const consoleSamples = parts.map((pp, i) => ({ participant: 'P' + (i + 1), samples: pp ? pp.consoleErrors.slice(0, 3) : [] }));
      evidence.phases.stage3Lanes.stage3Snapshot = stage3Snapshots;
      evidence.phases.stage3Lanes.consoleSamples = consoleSamples;
      const err = new Error(`stage3 precondition: expected exactly 12 file lanes (3 peers x 4) on every participant; observed ${JSON.stringify(badgeCounts)}`);
      err.stage3Snapshot = stage3Snapshots;
      err.consoleSamples = consoleSamples;
      throw err;
    }
  }

  const preFrames = await sampleMediaUntil(Date.now() + BUDGET.frames, false, 'stage3 pre-transfer');
  if (!preFrames || !exactActive(preFrames)) throw new Error('stage3 precondition: mixed media not exactly 3 active remote tiles on every participant');
  await beforeDeadline(Promise.all([armFileReader(parts[0]), armFileReader(parts[1])]),
    Date.now() + BUDGET.files, 'stage3 arm readers');
  const dispatchDeadline = Date.now() + BUDGET.files;
  // No forced automatic save for ordinary files: count Playwright download
  // events BEFORE the sender submits and require zero until each recipient's
  // completed row button is clicked below.
  const observed = parts.map(() => 0);
  const clicked = parts.map(() => 0);
  const counters = parts.map((p, i) => {
    const count = () => { observed[i]++; };
    p.page.on('download', count);
    return count;
  });
  function checkDownloads(i) {
    if (observed[i] !== clicked[i]) throw new Error(`stage3 ${parts[i].label} observed ${observed[i]} downloads for ${clicked[i]} explicit clicks`);
  }
  const enq = await beforeDeadline(Promise.allSettled([
    parts[0].page.setInputFiles('#fileInput', pathA),
    parts[1].page.setInputFiles('#fileInput', pathB)
  ]), dispatchDeadline, 'stage3 file selection');
  if (enq.some((r) => r.status === 'rejected')) throw new Error('stage3 setInputFiles rejected');
  const sendEpochApprox = Date.now();
  log('stage3', 'P1+P2 enqueued files via #fileInput; readers gated until both first packets land');
  const remainingMs = () => Math.max(1, dispatchDeadline - Date.now());
  await Promise.all(parts.slice(0, 2).map((pp) => pp.page.waitForFunction(
    () => !!(window.__vds && window.__vds.fileSend && window.__vds.fileSend.first),
    null, { polling: 250, timeout: remainingMs() }
  )));
  const [firstA, firstB] = await Promise.all(parts.slice(0, 2).map((p) => sendWindow(p, dispatchDeadline)));
  if (!firstA || !firstB) throw new Error('stage3 dispatch: first send window unavailable');
  const releaseAt = Date.now();
  await beforeDeadline(Promise.all([releaseFileReader(parts[0]), releaseFileReader(parts[1])]),
    dispatchDeadline, 'stage3 release readers');
  evidence.phases.stage3Dispatch = {
    firstSendMs: { A: firstA.first - runEpoch, B: firstB.first - runEpoch },
    releaseMs: releaseAt - runEpoch
  };
  log('stage3', `both first packets accepted (A@${firstA.first - runEpoch}ms B@${firstB.first - runEpoch}ms); readers released @${releaseAt - runEpoch}ms`);

  const deliveries = [];
  for (const key of ['A', 'B']) {
    const senderIdx = key === 'A' ? 0 : 1;
    for (let r = 0; r < 4; r++) if (r !== senderIdx) deliveries.push({ key, recipientIdx: r, name: expected[key].name, readyAt: null });
  }
  {
    const deliveryCapMs = 60000;
    const deliveryStart = Date.now();
    const watchers = deliveries.map(async (d) => {
      const loc = parts[d.recipientIdx].page.locator('.transfer-item', { hasText: d.name }).locator('[data-dl]').first();
      try {
        await loc.waitFor({ state: 'attached', timeout: Math.max(1, deliveryCapMs - (Date.now() - deliveryStart)) });
        d.readyAt = Date.now();
      } catch {}
    });
    const progress = (async () => {
      let announced = '';
      while (Date.now() - deliveryStart < deliveryCapMs) {
        const readyCount = deliveries.filter((d) => d.readyAt).length;
        const sig = readyCount + '/' + deliveries.length;
        if (sig !== announced) { log('stage3', 'download rows ready ' + sig); announced = sig; }
        if (readyCount >= deliveries.length) break;
        await sleep(1000);
      }
    })();
    await Promise.all([Promise.all(watchers), progress]);
    const missingDeliveries = deliveries.filter((d) => !d.readyAt);
    const missing = missingDeliveries.map((d) => d.key + '->P' + (d.recipientIdx + 1));
    if (missing.length) {
      const diag = { atMs: elapsed(), missing };
      evidence.phases.stage3Missing = diag;
      await writeEvidence();
      // All post-failure probes share one five-second snapshot window.
      const end = Date.now() + 5000;
      const badges = Promise.all(parts.map((p) => badgeCount(p, end)));
      const snapshots = Promise.all(parts.map(stage3Snapshot));
      const windows = new Map();
      diag.deliveries = await Promise.all(missingDeliveries.map(async (d) => {
        const senderIdx = d.key === 'A' ? 0 : 1;
        let row = null; let rowError = null;
        try {
          if (!windows.has(senderIdx)) windows.set(senderIdx, sendWindow(parts[senderIdx], end));
          row = await beforeDeadline(parts[d.recipientIdx].page.evaluate((fname) => {
            const items = Array.from(document.querySelectorAll('.transfer-item'));
            const el = items.find((x) => { const t = x.querySelector('.transfer-name'); return t && t.textContent.includes(fname); });
            if (!el) return null;
            return { speedText: (el.querySelector('[data-speed]') || {}).textContent || '', bytesText: (el.querySelector('[data-bytes]') || {}).textContent || '', hasDownload: !!el.querySelector('[data-dl]') };
          }, d.name), end, 'recipient row');
        } catch (e) { rowError = sanitize(e && e.message); }
        if (row) { row.speedText = sanitize(row.speedText); row.bytesText = sanitize(row.bytesText); }
        const win = await windows.get(senderIdx);
        return {
          key: d.key, recipient: 'P' + (d.recipientIdx + 1), sender: 'P' + (senderIdx + 1),
          rowPresent: row ? true : (rowError ? null : false),
          rowError,
          rowSpeed: row ? row.speedText : null,
          rowBytes: row ? row.bytesText : null,
          rowHasDownload: row ? row.hasDownload : null,
          senderWindow: win ? { packets: win.count, durationMs: win.last - win.first, binaryBytes: win.bytes } : null
        };
      }));
      diag.badges = await badges;
      diag.stage3Snapshot = await snapshots;
      const err = new Error('stage3 deliveries timeout missing: ' + missing.join(','));
      err.stage3Missing = diag;
      throw err;
    }
  }
  const postFrames = await sampleMediaUntil(Date.now() + BUDGET.frames, true, 'stage3 post-transfer');
  if (!postFrames || !exactActive(postFrames)) throw new Error('stage3 post-transfer: not exactly 3 active remote tiles on every participant');
  if (!markersOk(postFrames)) throw new Error('stage3 post-transfer: screen markers lost during file transfer');
  const framesAcross = keyDeltas(preFrames, postFrames, 1);
  if (!framesAcross) throw new Error('stage3 frame matching failed (missing/replaced tile key or non-advancing presented frames)');

  const [winA, winB] = await Promise.all(parts.slice(0, 2).map((p) => sendWindow(p)));
  const rel = (w) => w ? { packets: w.count, firstMs: w.first - runEpoch, lastMs: w.last - runEpoch, durationMs: w.last - w.first, binaryBytes: w.bytes } : null;
  const overlapMs = (winA && winB) ? Math.max(0, Math.min(winA.last, winB.last) - Math.max(winA.first, winB.first)) : 0;

  const results = [];
  for (const d of deliveries) {
    const rec = parts[d.recipientIdx];
    const exp = expected[d.key];
    await openRoomDetails(rec);
    checkDownloads(d.recipientIdx);
    const dl = await clickDownload(rec.page, exp.name);
    clicked[d.recipientIdx]++;
    const savePath = path.join(dlDir, 'P' + (d.recipientIdx + 1) + '-' + exp.name);
    await dl.saveAs(savePath);
    const got = await fs.readFile(savePath);
    const gotSha = sha256(got);
    results.push({
      file: d.key, sender: exp.sender, recipient: 'P' + (d.recipientIdx + 1),
      expectedSize: exp.size, actualSize: got.length,
      expectedSha256: exp.sha256, actualSha256: gotSha,
      match: got.length === exp.size && gotSha === exp.sha256,
      readyAfterSendMs: d.readyAt - sendEpochApprox
    });
  }
  evidence.phases.stage3 = {
    badgeLaneCounts: badgeCounts,
    files: Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, { sender: v.sender, size: v.size, sha256: v.sha256 }])),
    sendWindows: { A_from_P1: rel(winA), B_from_P2: rel(winB) },
    overlapMs,
    downloads: results,
    downloadsMatched: results.filter((r) => r.match).length + '/6',
    frameDeltasAcrossTransfer: framesAcross
  };
  log('stage3', 'downloads matched ' + evidence.phases.stage3.downloadsMatched + ' overlapMs=' + overlapMs);
  if (!results.every((r) => r.match)) throw new Error('stage3 hash/size mismatch on at least one download');
  if (!(overlapMs > 0)) throw new Error('stage3 sender windows did not overlap (overlapMs=' + overlapMs + ')');
  if (!(framesAcross.length === 4 && framesAcross.every((ds) => ds.length === 3 && ds.every((d) => d > 0)))) throw new Error('stage3 a remote frame count did not advance across transfers');
  const flow = await Promise.all(parts.map((p) => fileFlow(p)));
  evidence.phases.stage3.fileFlowThisRun = flow;
  if (!flow.every((f) => f.sent + f.received > 0)) throw new Error('stage3 a participant saw no file-lane traffic this run');
  // Include unexpected downloads after a recipient's last explicit click.
  parts.forEach((p, i) => {
    p.page.off('download', counters[i]);
    checkDownloads(i);
  });
  // Ordinary (non-chat) oversize precheck (#9): a File above the receive cap
  // is rejected up front with the consumer-visible toast and no transfer row,
  // while a small file from the same batch still transfers normally. The
  // oversize twin is a tiny Blob with a shadowed `size` (no big allocation).
  {
    const sender = parts[0];
    const receiver = parts[1];
    // Paired harmless isolation marks (FSI PDI) around a Hebrew label: the
    // receiver must display/download the same name with ONLY those marks
    // stripped; every other Unicode char stays.
    const rawSmallName = `vdsSmall-\u2068\u05E9\u05DC\u05D5\u05DD-${TOK}.bin`;
    const smallName = `vdsSmall-\u05E9\u05DC\u05D5\u05DD-${TOK}.bin`;
    const smallBuf = Buffer.alloc(5 * 1024 + 17, 9);
    const rowsBefore = await receiver.page.locator('#transferList .transfer-item').count();
    await sender.page.evaluate(({ rawSmallName }) => {
      const small = new File([new Uint8Array(5 * 1024 + 17).fill(9)], rawSmallName, { type: 'application/octet-stream' });
      const fake = new File([new Uint8Array(64)], 'vdsOversize.bin', { type: 'application/octet-stream' });
      Object.defineProperty(fake, 'size', { value: 512 * 1024 * 1024 + 1 });
      const dt = new DataTransfer();
      dt.items.add(fake);
      dt.items.add(small);
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, { rawSmallName });
    await sender.page.locator('.toast').filter({ hasText: /File too large|文件过大/ })
      .waitFor({ state: 'visible', timeout: 10000 });
    const smallRow = receiver.page.locator('.transfer-item', { hasText: smallName }).first();
    await smallRow.locator('[data-dl]').waitFor({ state: 'attached', timeout: 30000 });
    const rowNames = await receiver.page.evaluate(() => Array.from(document.querySelectorAll('#transferList .transfer-name')).map((el) => el.textContent || ''));
    // The row text is "↓ Recv · <name>": assert the exact normalized suffix.
    const bidiRow = rowNames.find((n) => n.endsWith(smallName));
    if (!bidiRow) throw new Error('ordinary bidi name: expected stripped display name missing; rows=' + JSON.stringify(rowNames));
    if (rowNames.some((n) => n.includes('\u2068') || n.includes('\u2069'))) throw new Error('ordinary bidi name: isolation marks were not stripped');
    const oversizeRows = await receiver.page.locator('#transferList .transfer-item', { hasText: 'vdsOversize.bin' }).count();
    if (oversizeRows !== 0) throw new Error(`ordinary oversize precheck leaked ${oversizeRows} transfer row(s)`);
    await openRoomDetails(receiver);
    const dlSmall = await clickDownload(receiver.page, smallName, 20000);
    const savedSmall = path.join(dlDir, 'P2-' + smallName);
    await dlSmall.saveAs(savedSmall);
    const gotSmall = await fs.readFile(savedSmall);
    if (gotSmall.length !== smallBuf.length || sha256(gotSmall) !== sha256(smallBuf)) throw new Error('ordinary oversize precheck: small file bytes/hash mismatch');
    evidence.phases.ordinaryOversize = { rowsBefore, oversizeRows, smallOk: true };
    log('file-oversize', 'PASS ordinary oversize rejected up front; small file still transferred');
  }

  // Transport-security gate: with 4 participants each page holds 3 media
  // PCs (ctrl + A/V) + 3 file PCs (4 lanes each) = 6 PCs / 15 data-channels.
  // Every one must report DTLS 'connected' before its bytes are trusted;
  // a single non-connected transport fails the run.
  const dtls = await Promise.all(parts.map((p) => dtlsProbe(p)));
  evidence.phases.stage3.dtls = dtls;
  const dtlsOk = dtls.every((d) => d.pcs >= 6 && d.dtlsOther === 0 && d.dtlsConnected >= d.pcs && d.insecurePcs === 0
    && d.channels >= 15 && d.channelsConnected === d.channels && d.channelsNotOpen === 0);
  log('stage3-dtls', 'per-participant DTLS: ' + JSON.stringify(dtls) + ' ok=' + dtlsOk);
  if (!dtlsOk) throw new Error('stage3-dtls: a live PC lacks a connected ciphered DTLS transport or a data-channel is not open over it: ' + JSON.stringify(dtls));


  // Malformed file-meta/chunk regression (receiver-side hardening): synthetic
  // MessageEvents on the instrumented open ctrl channel must be rejected
  // before allocation/slicing; valid metadata uses receiver-local IDs.
  await startPhase('file-hardening');
  {
    const recv = parts[1];
    const res = await recv.page.evaluate(async () => {
      const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
      const allChans = (window.__vds && window.__vds.dataChannels) || [];
      const ctrlChans = allChans.filter((dc) => dc.label === 'ctrl' && dc.readyState === 'open');
      const fileChans = allChans.filter((dc) => /^file-\d+$/.test(String(dc.label || '')) && dc.readyState === 'open');
      if (!ctrlChans.length) return { ok: false, why: 'no-open-ctrl' };
      if (!fileChans.length) return { ok: false, why: 'no-open-file-lane' };
      const dc = ctrlChans[0];
      // Metadata travels on ctrl (JSON); binary chunks ONLY on file-N lanes
      // (setupFileLane). Dispatching chunks on ctrl would be vacuous.
      const sendMeta = (m) => dc.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(m) }));
      const sendChunk = (seq, idx, payloadBytes) => {
        const buf = new ArrayBuffer(8 + payloadBytes.length);
        const dv = new DataView(buf);
        dv.setUint32(0, seq, true); dv.setUint32(4, idx, true);
        new Uint8Array(buf, 8).set(payloadBytes);
        // Broadcast to ALL open file lanes: labels cannot correlate a file-N
        // channel to its ctrl session (separate PCs, several peers). Only the
        // session whose incomingFiles holds this seq processes it; others
        // miss the lookup and ignore the frame.
        for (const lane of fileChans) lane.dispatchEvent(new MessageEvent('message', { data: buf }));
      };
      const rows = () => Array.from(document.querySelectorAll('#transferList .transfer-item'));
      const rowFor = (name) => rows().find((el) => (el.querySelector('.transfer-name')?.textContent || '').includes(name));
      const before = rows().length;
      const forgedId = 'x"><img data-pwned="1" src=x><span data-from-id="';
      // oversized: size above 512MiB aggregate/per-file expectation (use >512MiB with consistent chunks so only size cap rejects)
      const bigSize = 512 * 1024 * 1024 + 1;
      sendMeta({ type: 'file-meta', id: forgedId, seq: 910001, name: 'evil-big.bin', size: bigSize, mime: 'application/octet-stream', totalChunks: Math.ceil(bigSize / 65536) });
      await sleepMs(60);
      const bigRejected = !rowFor('evil-big.bin') && rows().length === before && !document.querySelector('#transferList [data-pwned]');
      // valid metadata: receiver-local row id, remote id ignored
      sendMeta({ type: 'file-meta', id: forgedId, seq: 910002, name: 'ok.bin', size: 5, mime: 'text/plain', totalChunks: 1 });
      await sleepMs(60);
      const okRow = rowFor('ok.bin');
      const okRowId = okRow ? okRow.id : '';
      const payloadInjected = !!document.querySelector('#transferList [data-pwned]') || !!document.querySelector('#transferList [data-from-id]');
      const localIdOk = !!okRow && okRowId.startsWith('tx_r_') && !payloadInjected;
      const pctOf = (el) => (el?.querySelector('[data-pct]')?.textContent || '').trim();
      const pct0 = pctOf(okRow);
      // out-of-range index, wrong exact length, oversized payload: no progress
      sendChunk(910002, 7, new Uint8Array([1, 2, 3, 4, 5]));
      sendChunk(910002, 0, new Uint8Array([1, 2, 3]));
      sendChunk(910002, 0, new Uint8Array(70000));
      await sleepMs(60);
      const stillZero = pctOf(rowFor('ok.bin')) === pct0 && pct0 === '0%';
      const noDownloadYet = !rowFor('ok.bin')?.querySelector('[data-dl]');
      // exact chunk accepted and finalizes (download button appears)
      sendChunk(910002, 0, new Uint8Array([104, 101, 108, 108, 111]));
      await sleepMs(120);
      const finalRow = rowFor('ok.bin');
      const finalized = !!finalRow?.querySelector('[data-dl]');
      // aggregate cap for real: ok.bin (5B) is retained, so a second file of
      // exactly 512MiB passes the per-file cap but must exceed the 512MiB
      // aggregate ceiling and be rejected without adding a row.
      const rowsBeforeAgg = rows().length;
      const aggSize = 512 * 1024 * 1024;
      sendMeta({ type: 'file-meta', seq: 910003, name: 'agg.bin', size: aggSize, mime: 'application/octet-stream', totalChunks: Math.ceil(aggSize / 65536) });
      await sleepMs(80);
      const aggRejected = !rowFor('agg.bin') && rows().length === rowsBeforeAgg;
      return { ok: true, before, bigRejected, localIdOk, okRowIdOk: okRowId.startsWith('tx_r_'), stillZero, noDownloadYet, finalized, aggRejected, rowsBeforeAgg, after: rows().length };
    });
    evidence.phases.fileHardening = res;
    if (!res.ok || !res.bigRejected || !res.localIdOk || !res.stillZero || !res.noDownloadYet || !res.finalized || !res.aggRejected) {
      throw new Error('file-hardening: malformed rejection/local-id/chunk validation failed: ' + JSON.stringify(res));
    }
    log('file-hardening', 'PASS oversized+forged meta rejected, local id used, bad chunks ignored, exact chunk finalized, aggregate cap rejected');
  }

  // Departure regression, two legs:
  //  (a) deliberate leave: P4 clicks Leave Room, which sends peer-leave on
  //      open ctrl channels before teardown; survivors must drop P4's tile
  //      within 8s of the click — strictly inside the 12s ICE grace — so
  //      this leg can only pass via the peer-leave message, never via grace
  //      expiry. Elapsed ms from click to shrink is recorded in evidence.
  //  (b) abrupt transport death: P3's browser is killed with no leave
  //      message; survivors must still drop P3's tile via the sustained-
  //      disconnect grace / connectionstate backstop (25s budget).
  // exactActive is fixed-4 by design and must NOT be called after departure.
  await startPhase('departure');
  {
    const gone = parts[3];
    const leaveClickAt = Date.now();
    await gone.page.click('#leaveRoomBtn');
    await gone.page.waitForFunction(() => {
      const home = document.querySelector('#landingView');
      return home && !home.classList.contains('hidden');
    }, null, { timeout: 20000 });
    const survivors = parts.slice(0, 3);
    const endA = leaveClickAt + 8000;
    let okA = false; let lastCounts = null; let shrunkAtMs = null;
    while (Date.now() < endA && !okA) {
      const snaps = await Promise.all(survivors.map((p) => snapshot(p, false)));
      lastCounts = snaps.map((s) => (s && Array.isArray(s.remote) ? s.remote.length : null));
      okA = lastCounts.every((n) => n === 2);
      if (okA) shrunkAtMs = Date.now() - leaveClickAt;
      if (!okA) await sleep(1000);
    }
    evidence.phases.departure = { closedParticipant: 'P4', survivorRemoteTileCounts: lastCounts, shrunkTo2WithinGrace: okA, deliberateLeave: true, shrunkWithinMs: shrunkAtMs, budgetMs: 8000 };
    if (!okA) throw new Error('departure(deliberate peer-leave): survivors did not shrink to 2 remote tiles within 8s of P4 leave click (inside the 12s ICE grace); counts=' + JSON.stringify(lastCounts));
    log('departure', 'PASS P1-P3 shrank to 2 remote tiles ' + shrunkAtMs + 'ms after P4 deliberate leave click (peer-leave, inside 12s grace)');
    // Abrupt-death leg: kill P3's browser with no graceful leave.
    const killed = parts[2];
    try { await killed.page.close(); } catch {}
    try { await killed.browser.close(); } catch {}
    const survivorsB = parts.slice(0, 2);
    const endB = Date.now() + 25000;
    let okB = false; let lastCountsB = null;
    while (Date.now() < endB && !okB) {
      const snaps = await Promise.all(survivorsB.map((p) => snapshot(p, false)));
      lastCountsB = snaps.map((s) => (s && Array.isArray(s.remote) ? s.remote.length : null));
      okB = lastCountsB.every((n) => n === 1);
      if (!okB) await sleep(1000);
    }
    evidence.phases.departure.abrupt = { killedParticipant: 'P3', survivorRemoteTileCounts: lastCountsB, shrunkTo1WithinGrace: okB };
    if (!okB) throw new Error('departure(abrupt kill): survivors did not shrink to 1 remote tile within 25s after P3 kill; counts=' + JSON.stringify(lastCountsB));
    log('departure', 'PASS P1-P2 shrank to 1 remote tile after P3 abrupt kill (grace/connectionstate backstop)');
  }

  // NOTE: stats/tracker stages below still iterate parts[3] (P4) in places;
  // they tolerate a closed page via catch/null paths — departure already ran.


  // Room-leave lifecycle: P2 leaves; its received blob URLs must be revoked,
  // transfer rows cleared (added via file-hardening ok.bin on P2). P2 is not
  // used by trackerSwitch later; downstream stats tolerate closed pages.
  await startPhase('leave-cleanup');
  {
    const leaver = parts[1];
    const before = await leaver.page.evaluate(() => {
      const V = window.__vds || {};
      return {
        created: (V.blobUrlsCreated || []).slice(),
        revokedBefore: (V.blobUrlsRevoked || []).slice(),
        rows: document.querySelectorAll('#transferList .transfer-item').length,
      };
    });
    if (!before.created.length) throw new Error('leave-cleanup: no app blob URL recorded before leave (file-hardening ok.bin expected)');
    await leaver.page.click('#leaveRoomBtn');
    await leaver.page.waitForFunction(() => {
      const home = document.querySelector('#landingView');
      return home && !home.classList.contains('hidden');
    }, null, { timeout: 20000 });
    const after = await leaver.page.evaluate(() => {
      const V = window.__vds || {};
      return {
        created: (V.blobUrlsCreated || []).slice(),
        revoked: (V.blobUrlsRevoked || []).slice(),
        rows: document.querySelectorAll('#transferList .transfer-item').length,
      };
    });
    const revokedSet = new Set(after.revoked);
    const allRevoked = before.created.every((u) => revokedSet.has(u));
    evidence.phases.leaveCleanup = { blobUrlsCreated: before.created.length, rowsBefore: before.rows, rowsAfter: after.rows, allRevoked };
    if (after.rows !== 0 || !allRevoked) {
      throw new Error('leave-cleanup: rows not cleared or blob URLs not all revoked: ' + JSON.stringify({ rowsAfter: after.rows, created: before.created.length, revoked: after.revoked.length, allRevoked }));
    }
    log('leave-cleanup', 'PASS leave revoked all blob URLs and cleared transfer rows');
  }

  // CSP regression: no third-party font requests; scripts are same-origin
  // external files only (no inline executable), and the policy keeps the
  // effective controls. `frame-ancestors` is ignored in a meta policy and
  // must not be advertised there.
  {
    const csp = await parts[0].page.evaluate(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      const content = meta ? meta.getAttribute('content') || '' : '';
      const scripts = Array.from(document.querySelectorAll('script'));
      const appScript = scripts.find((s) => s.src && new URL(s.src, location.href).pathname.endsWith('/app.js'));
      const cssLink = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .find((l) => new URL(l.href, location.href).pathname.endsWith('/styles.css'));
      const cssHref = cssLink ? new URL(cssLink.href, location.href) : null;
      return {
        hasMeta: !!meta,
        content,
        fontLinks: document.querySelectorAll('link[href*="fonts.googleapis"], link[href*="fonts.gstatic"]').length,
        inlineScripts: scripts.filter((s) => !s.src).length,
        scriptSrcs: scripts.filter((s) => s.src).map((s) => new URL(s.src, location.href).href),
        externalApp: !!appScript && new URL(appScript.src, location.href).origin === location.origin,
        externalCss: !!cssHref && cssHref.origin === location.origin,
        // CSS really applied: the stylesheet is loaded and its rules readable.
        cssApplied: !!cssHref && Array.from(document.styleSheets).some((sheet) => {
          if (sheet.href !== cssHref.href) return false;
          try { return sheet.cssRules.length > 0; } catch { return false; }
        }),
      };
    });
    const hashLeft = /sha256-/.test(csp.content);
    const frameAncestors = /frame-ancestors/.test(csp.content);
    const sameOriginScript = /(?:^|;\s*)script-src 'self'(?:;|$)/.test(csp.content);
    const keepsControls = ["default-src 'none'", "style-src 'self' 'unsafe-inline'", "font-src 'self'", "base-uri 'self'", "form-action 'self'"]
      .every((part) => csp.content.includes(part));
    // Production smoke (LIVE) runs against the DEPLOYED revision, which may
    // predate the external JS/CSS split (inline script + meta frame-ancestors):
    // it asserts only what was already true there - a CSP meta is present and
    // no third-party font links - and records the new shape as evidence.
    // Push/PR (local build) keep the strict assertion.
    const strictOk = csp.hasMeta && csp.fontLinks === 0 && csp.inlineScripts === 0 && csp.externalApp && csp.externalCss
      && csp.cssApplied && !hashLeft && !frameAncestors && sameOriginScript && keepsControls;
    const smokeOk = csp.hasMeta && csp.fontLinks === 0;
    const ok = LIVE ? smokeOk : strictOk;
    evidence.phases.csp = {
      hasMeta: csp.hasMeta, fontLinks: csp.fontLinks, inlineScripts: csp.inlineScripts,
      scriptSrcs: csp.scriptSrcs, externalApp: csp.externalApp, externalCss: csp.externalCss,
      cssApplied: csp.cssApplied,
      hashLeft, frameAncestors, sameOriginScript, keepsControls,
    };
    if (!ok) throw new Error('csp: ' + JSON.stringify(evidence.phases.csp));
    log('csp', 'PASS CSP meta present, zero font links, same-origin external JS/CSS, no inline script/hash, no meta frame-ancestors');
  }
  await startPhase('stats');
  const iceAll = await beforeDeadline(Promise.all(parts.map(iceCounts)), Date.now() + 5000, 'ICE stats');
  const iceTotals = {};
  for (const x of iceAll) for (const [k, v] of Object.entries(x.counts || {})) iceTotals[k] = (iceTotals[k] || 0) + v;
  evidence.icePairTypeCounts = iceTotals;
  evidence.pcCountsObserved = iceAll.map((x) => x.pcs);

  if (!LIVE) {
    await runTrackerStage({ parts, bufA, baseUrl, relayUrl, dlDir, createParticipant, trackerOnly: false });
  }
  if (!LIVE && !MEETING_ONLY) {
    await startPhase('chat');
    const { runChatScenario } = await import('./chat.e2e.mjs');
    evidence.phases.chat = (await runChatScenario({ parts: parts.slice(0, 3), baseUrl })) || { ok: true };
    log('chat', 'PASS chat scenario (default local, reused pages)');
    // The chat failover arm closed P1's context mid-transfer (silent donor
    // kill, chat.e2e.mjs). runFileFanout needs four live { page, context }
    // slots with harness instrumentation, so rebuild the P1 participant
    // (createParticipant rewrites parts[0] with a fresh browser/context/
    // instrumented page, plus the local relay seeds) and dispose of the
    // orphaned browser from the closed context. ONLY_CHAT keeps the kill
    // unrepaired — nothing runs after it in that mode.
    const staleP1 = parts[0];
    await createParticipant(1, null);
    try { await staleP1.browser.close(); } catch {}
    await startPhase('file-fanout');
    const { runFileFanout } = await import('./file-fanout.e2e.mjs');
    evidence.phases.fileFanout = (await runFileFanout({ parts, baseUrl, relayUrl, scratchDir })) || { ok: true };
    doneLabel = 'PASS 4-way mixed media + concurrent files + chat + file fanout';
    log('file-fanout', 'PASS file fanout scenario (default local, reused pages)');
  }
  } // end full meeting flow (else branch)

  const errored = parts.filter((p) => p.pageErrors.length).map((p) => p.label);
  if (errored.length) throw new Error(`Uncaught browser errors on ${errored.join(', ')}; see pageErrors`);
  success = true;
  evidence.verdict = 'PASS';
  log('done', doneLabel + ' (' + evidence.mode + ')');
} catch (e) {
  const phase = evidence.phase || 'init';
  evidence.verdict = 'FAIL';
  const sideByPhase = {
    'stage1-cameras': 'cameras/signaling-or-track',
    'stage2-screens': 'screen-capture-or-track',
    'stage3-files': 'file-transfer',
    entry: 'entry/signaling',
    launch: 'launch'
  };
  evidence.failure = { phase, side: sideByPhase[phase] || phase, message: sanitize(e.message || String(e)) };
  if (e && e.stage2Timeout) evidence.failure.stage2Timeout = e.stage2Timeout;
  if (e && e.stage3Missing) evidence.failure.stage3Missing = e.stage3Missing;
  if (e && e.stage3Snapshot) evidence.failure.stage3Snapshot = e.stage3Snapshot;
  if (e && e.consoleSamples) evidence.failure.consoleSamples = e.consoleSamples;
  console.log('[FAIL phase=' + phase + '] ' + sanitize(e.message || String(e)));
  if (phase === 'stage1-cameras') {
    await writeEvidence();
    try {
      const snaps = await Promise.race([
        Promise.all(parts.map((pp) => (pp ? stage1Snapshot(pp) : Promise.resolve(null)))),
        new Promise((res) => setTimeout(() => res(parts.map(() => null)), 8000))
      ]);
      evidence.failure.stage1Snapshot = parts.map((pp, i) => ({ participant: 'P' + (i + 1), ...(snaps[i] || { error: 'snapshot-unavailable' }) }));
    } catch { evidence.failure.stage1Snapshot = parts.map((pp, i) => ({ participant: 'P' + (i + 1), error: 'snapshot-unavailable' })); }
  }
} finally {
  evidence.pageErrors = {
    participants: parts.map((p, i) => ({
      participant: 'P' + (i + 1),
      pageErrorCount: p ? p.pageErrors.length : 0,
      consoleErrorCount: p ? p.consoleErrors.length : 0,
      samples: p ? p.pageErrors.slice(0, 3) : [],
      consoleSamples: p ? p.consoleErrors.slice(0, 3) : []
    }))
  };
  await writeEvidence();
  for (const p of parts) { try { if (p && p.browser) await p.browser.close(); } catch {} }
  try { if (wssHandle) await new Promise((r) => wssHandle.close(() => r())); } catch {}
  try { if (staticServer) await new Promise((r) => staticServer.close(() => r())); } catch {}
  try { if (scratchDir) await fs.rm(scratchDir, { recursive: true, force: true }); } catch {}
}
process.exit(success ? 0 : 1);
