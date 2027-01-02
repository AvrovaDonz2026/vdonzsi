// tests/peer-bridge.e2e.mjs — real WebRTC one-hop peer bridging regression.
// Local only: files served read-only from the repo, minimal local Nostr relay,
// host-only ICE. Fixed UUID identities make the initiator order deterministic.
// Direct A<->C RTCPeerConnection candidates are failed at the native RTC layer
// by the DTLS-SDP fingerprint of the other page (A-B, B-C and B/D middle relay
// PCs stay healthy). No app hooks, no closure state, no mocked success.
//
// Run all groups:   npm run test:bridge      (node peer-bridge.e2e.mjs)
// Focused example: node peer-bridge.e2e.mjs promotion
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createChatHarness, enter, send, sleep, waitText } from './chat-harness.mjs';
import { closeRoomDetails, getLang, labelFor, waitReceipt, assertExactReceipt, installWireTap, waitHeldAcks, releaseGate } from './receipt-harness.mjs';
import { PeerBridge } from '../peer-bridge.js';

const UUID = {
  A: '00000001-1111-4111-8111-111111111111',
  B: '00000002-2222-4222-8222-222222222222',
  C: '00000003-3333-4333-8333-333333333333',
  D: '00000004-4444-4444-8444-444444444444',
  UNKNOWN: '00000009-9999-4999-8999-999999999999',
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_CHUNK_SIZE = 64 * 1024;
const TOK = randomBytes(3).toString('hex');
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------------------
// Native RTC instrumentation (init script). Records real PCs/DataChannels,
// binary bytes, bridge-* JSON negotiation frames, and fails direct A<->C pairs
// by SDP fingerprint while leaving all other pairs and relay PCs untouched.
// ---------------------------------------------------------------------------
function bridgeInitScript(cfg) {
  const { selfUuid, blockUuids, knownUuids, traceRoutes } = cfg;
  try { localStorage.setItem('v_donz_si_identity_uuid_v1', selfUuid); } catch (_) {}
  const BT = window.__bridgeTest = {
    self: selfUuid,
    pcs: [],
    dcRecords: [],
    bridgeFrames: [],
    bridgeFrameCount: 0,
    fps: [],
    blockedDirectPcs: 0,
    blockDirect: blockUuids.length > 0,
    trace: traceRoutes ? { chat: [], fileCtrls: new Map() } : null,
  };
  const parseLimit = 400000;
  const bytesOf = (data) => {
    if (typeof data === 'string') return null;
    if (data instanceof ArrayBuffer) return data.byteLength;
    if (ArrayBuffer.isView(data)) return data.byteLength;
    if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
    return null;
  };
  const recordCtrlFrame = (dir, rec, data) => {
    if (typeof data !== 'string' || data.length > parseLimit) return;
    let msg;
    try { msg = JSON.parse(data); } catch (_) { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (BT.trace && rec.label === 'ctrl' && rec.pc) {
      if (['chat-message', 'chat-delivery-ack', 'chat-read-ack'].includes(msg.type)) {
        BT.trace.chat.push({ dir, type: msg.type, id: msg.id, pcId: rec.pc.__btId });
      } else if (dir === 'out' && typeof msg.sdp === 'string' &&
        (msg.type === 'file-pc-offer' || msg.type === 'file-pc-answer')) {
        const fp = fpFromSdp(msg.sdp);
        if (fp) BT.trace.fileCtrls.set(fp, rec.pc.__btId);
      }
    }
    if (!msg.type.startsWith('bridge-')) return;
    BT.bridgeFrameCount++;
    if (BT.bridgeFrames.length < 120) {
      BT.bridgeFrames.push({
        dir, type: msg.type, label: rec.label, pcId: rec.pc ? rec.pc.__btId : null,
        msg: JSON.parse(JSON.stringify(msg)), at: Date.now(),
      });
    }
  };
  const trackDc = (dc, pc, label) => {
    if (!dc) return null;
    if (dc.__btRecord) return dc.__btRecord;
    const rec = {
      dc,
      pc: pc || null,
      label: label || dc.label || '',
      binIn: 0, binOut: 0, binInMsgs: 0, binOutMsgs: 0, textIn: 0, textOut: 0,
      open: dc.readyState === 'open', closed: dc.readyState === 'closed', createdAt: Date.now(),
    };
    dc.__btRecord = rec;
    BT.dcRecords.push(rec);
    try {
      dc.addEventListener('open', () => { rec.open = true; });
      dc.addEventListener('close', () => { rec.open = false; rec.closed = true; });
      dc.addEventListener('error', () => {});
      dc.addEventListener('message', (ev) => {
        const b = bytesOf(ev.data);
        if (b === null) rec.textIn += typeof ev.data === 'string' ? ev.data.length : 0;
        else { rec.binIn += b; rec.binInMsgs++; }
        recordCtrlFrame('in', rec, ev.data);
      });
    } catch (_) {}
    return rec;
  };

  const OrigPC = window.RTCPeerConnection;
  if (!OrigPC) return;
  const proto = OrigPC.prototype;
  let pcSeq = 0;
  const fpFromSdp = (sdp) => {
    const m = /a=fingerprint:\s*([A-Za-z0-9-]+)\s+([0-9A-Fa-f:]+)/i.exec(String(sdp || ''));
    return m ? (m[1].toLowerCase() + ':' + m[2].toUpperCase()) : null;
  };
  const stripCandidates = (sdp) => {
    const lines = String(sdp || '').split(/\r?\n/).filter((line) => !/^a=candidate:/i.test(line));
    return lines.join('\r\n') + '\r\n';
  };
  const reportFp = async (pc) => {
    const sdp = pc.localDescription && pc.localDescription.sdp;
    const fp = fpFromSdp(sdp);
    if (!fp) return;
    pc.__btLocalFp = fp;
    if (BT.fps.length < 200) BT.fps.push({ fp, pcId: pc.__btId, at: Date.now() });
    if (typeof window.__btFpReport === 'function') {
      try { await window.__btFpReport(fp, selfUuid); } catch (_) {}
    }
  };
  const lookupPeer = async (fp) => {
    if (!fp || typeof window.__btFpLookup !== 'function') return null;
    for (let i = 0; i < 15; i++) {
      try {
        const peer = await window.__btFpLookup(fp);
        if (peer) return peer;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 20));
    }
    return null;
  };
  const registerPc = (pc) => {
    if (!pc) return;
    pc.__btId = ++pcSeq;
    pc.__btBlockDecision = null;
    BT.pcs.push(pc);
    try {
      pc.addEventListener('datachannel', (ev) => {
        if (ev && ev.channel) trackDc(ev.channel, pc, ev.channel.label);
      });
    } catch (_) {}
  };

  const createDc = proto.createDataChannel;
  proto.createDataChannel = function (label, options) {
    const dc = createDc.call(this, label, options);
    trackDc(dc, this, label || (dc && dc.label));
    return dc;
  };
  const dcProto = window.RTCDataChannel && window.RTCDataChannel.prototype;
  const origSend = dcProto && dcProto.send;
  if (origSend) {
    dcProto.send = function (data) {
      const rec = this.__btRecord || trackDc(this, null, this.label);
      const b = bytesOf(data);
      if (rec) {
        if (b === null) rec.textOut += typeof data === 'string' ? data.length : 0;
        else { rec.binOut += b; rec.binOutMsgs++; }
        recordCtrlFrame('out', rec, data);
      }
      return origSend.call(this, data);
    };
  }

  const origSLD = proto.setLocalDescription;
  proto.setLocalDescription = async function (...args) {
    const res = await origSLD.apply(this, args);
    try { await reportFp(this); } catch (_) {}
    return res;
  };

  const blockedPairReason = (pc) => {
    if (!pc._bridgeVia && blockUuids.includes(pc._remotePeerId)) return 'direct-peer-id';
    return blockUuids.includes(pc.__btRemotePage) ? 'sdp-fingerprint' : null;
  };
  const origSRD = proto.setRemoteDescription;
  proto.setRemoteDescription = function (desc) {
    const pc = this;
    if (!blockUuids.length && !traceRoutes) return origSRD.call(pc, desc);
    const decision = (async () => {
      const fp = typeof desc?.sdp === 'string' ? fpFromSdp(desc.sdp) : null;
      const remotePage = fp && await lookupPeer(fp);
      if (remotePage) pc.__btRemotePage = remotePage;
      return blockedPairReason(pc);
    })();
    pc.__btBlockDecision = decision;
    return decision.then((reason) => {
      if (BT.blockDirect && reason && typeof desc?.sdp === 'string') {
        if (!pc.__btBlocked) BT.blockedDirectPcs++;
        pc.__btBlocked = true;
        pc.__btBlockReason = reason;
        return origSRD.call(pc, { type: desc.type, sdp: stripCandidates(desc.sdp) });
      }
      return origSRD.call(pc, desc);
    });
  };

  const origAddIce = proto.addIceCandidate;
  proto.addIceCandidate = function (...args) {
    const pc = this;
    if (!BT.blockDirect) return origAddIce.apply(pc, args);
    const decide = pc.__btBlockDecision || Promise.resolve(null);
    return decide.catch(() => null).then((reason) => {
      if (BT.blockDirect && (reason || blockedPairReason(pc))) return undefined;
      return origAddIce.apply(pc, args);
    });
  };

  const WrappedPC = new Proxy(OrigPC, {
    construct(target, args) {
      const pc = Reflect.construct(target, args);
      registerPc(pc);
      return pc;
    },
  });
  window.RTCPeerConnection = WrappedPC;
  // remember known UUIDs for offline mutation helpers if needed by page eval
  BT.knownUuids = knownUuids.slice();
}

// ---------------------------------------------------------------------------
// Small helpers (DOM + native RTC observations only)
// ---------------------------------------------------------------------------
async function waitFor(fn, label, timeout = 20000, interval = 150) {
  const end = Date.now() + timeout;
  let lastErr = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    if (Date.now() >= end) {
      throw new Error(`timed out waiting for ${label}${lastErr ? ` (last: ${lastErr.message || lastErr})` : ''}`);
    }
    await sleep(interval);
  }
}

const peerNum = (page) => page.evaluate(() => {
  const m = (document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
});
const numberIn = (page, selector) => page.evaluate((s) => {
  const m = (document.querySelector(s)?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
}, selector);
const waitPeers = (page, n, label, timeout = 25000) =>
  waitFor(async () => (await peerNum(page)) === n, label, timeout);
const countText = (page, text) => page.evaluate((t) => Array.from(
  document.querySelectorAll('#chatList .chat-msg .chat-text')
).filter((el) => (el.textContent || '') === t).length, text);
const memberRows = (page) => page.evaluate(() => Array.from(
  document.querySelectorAll('#roomMemberList .room-member')
).map((el) => ({
  id: el.dataset.peerId || '',
  connection: el.dataset.connection || '',
  bridgeVia: el.dataset.bridgeVia || '',
  text: String(el.textContent || '').trim(),
})));
const audioCount = (page) => page.locator('#voiceAudioWrap audio').count();

async function bridgeState(page) {
  return page.evaluate(() => {
    const bt = window.__bridgeTest;
    if (!bt) return null;
    const recs = bt.dcRecords;
    const totals = { binIn: 0, binOut: 0, binInMsgs: 0, binOutMsgs: 0, textIn: 0, textOut: 0 };
    for (const r of recs) {
      totals.binIn += r.binIn; totals.binOut += r.binOut;
      totals.binInMsgs += r.binInMsgs; totals.binOutMsgs += r.binOutMsgs;
      totals.textIn += r.textIn; totals.textOut += r.textOut;
    }
    return {
      self: bt.self,
      pcsCreated: bt.pcs.length,
      pcs: bt.pcs.map((pc) => ({
        id: pc.__btId,
        remotePeerId: pc._remotePeerId || null,
        bridgeVia: pc._bridgeVia || null,
        remotePage: pc.__btRemotePage || null,
        blocked: !!pc.__btBlocked,
        blockReason: pc.__btBlockReason || null,
        connection: pc.connectionState,
        ice: pc.iceConnectionState,
        signaling: pc.signalingState,
      })),
      dcsCreated: recs.length,
      openDcs: recs.filter((r) => r.dc.readyState === 'open').length,
      openCtrlDcs: recs.filter((r) => r.label === 'ctrl' && r.dc.readyState === 'open').length,
      dcTotals: totals,
      dcRecords: recs.map((r) => ({
        label: r.label,
        pcId: r.pc ? r.pc.__btId : null,
        remotePeerId: r.pc ? (r.pc._remotePeerId || null) : null,
        bridgeVia: r.pc ? (r.pc._bridgeVia || null) : null,
        fileCtrlPcId: bt.trace?.fileCtrls.get(r.pc?.__btLocalFp) ?? null,
        state: r.dc.readyState,
        binIn: r.binIn, binOut: r.binOut, binInMsgs: r.binInMsgs, binOutMsgs: r.binOutMsgs,
      })),
      bridgeFrameCount: bt.bridgeFrameCount,
      bridgeFrameTypes: Array.from(new Set(bt.bridgeFrames.map((f) => f.type))),
      bridgeFrames: bt.bridgeFrames.map((f) => ({ dir: f.dir, type: f.type, label: f.label, pcId: f.pcId, msg: f.msg })),
      blockedDirectPcs: bt.blockedDirectPcs,
      chatFrames: bt.trace?.chat ?? [],
      domCount: document.getElementsByTagName('*').length,
    };
  });
}

async function rtpSnapshot(page) {
  return page.evaluate(async () => {
    const bt = window.__bridgeTest;
    const out = [];
    for (const pc of (bt ? bt.pcs : [])) {
      if (!pc || pc.connectionState === 'closed') continue;
      const inbound = { audioBytes: 0, audioPackets: 0, videoBytes: 0, videoPackets: 0, videoFrames: 0 };
      const outbound = { audioBytes: 0, audioPackets: 0, videoBytes: 0, videoPackets: 0, videoFrames: 0 };
      let dtlsState = '', dtlsCipher = '';
      try {
        const rep = await pc.getStats();
        rep.forEach((r) => {
          const kind = r.kind || r.mediaType;
          if (r.type === 'inbound-rtp') {
            if (kind === 'audio') { inbound.audioBytes += r.bytesReceived || 0; inbound.audioPackets += r.packetsReceived || 0; }
            else if (kind === 'video') {
              inbound.videoBytes += r.bytesReceived || 0;
              inbound.videoPackets += r.packetsReceived || 0;
              inbound.videoFrames += r.framesDecoded || 0;
            }
          } else if (r.type === 'outbound-rtp') {
            if (kind === 'audio') { outbound.audioBytes += r.bytesSent || 0; outbound.audioPackets += r.packetsSent || 0; }
            else if (kind === 'video') {
              outbound.videoBytes += r.bytesSent || 0;
              outbound.videoPackets += r.packetsSent || 0;
              outbound.videoFrames += r.framesEncoded || 0;
            }
          } else if (r.type === 'transport') {
            if (r.dtlsState) dtlsState = r.dtlsState;
            if (r.dtlsCipher) dtlsCipher = r.dtlsCipher;
          }
        });
      } catch (_) { continue; }
      const dcs = bt.dcRecords.filter((r) => r.pc === pc).map((r) => r.label);
      out.push({
        id: pc.__btId,
        remotePeerId: pc._remotePeerId || null,
        bridgeVia: pc._bridgeVia || null,
        remotePage: pc.__btRemotePage || null,
        blocked: !!pc.__btBlocked,
        connection: pc.connectionState,
        ice: pc.iceConnectionState,
        labels: dcs,
        inbound, outbound, dtlsState, dtlsCipher,
        transceivers: pc.getTransceivers().map((tr) => ({
          mid: tr.mid, direction: tr.direction, currentDirection: tr.currentDirection,
          sender: tr.sender.track && { kind: tr.sender.track.kind, id: tr.sender.track.id, muted: tr.sender.track.muted, state: tr.sender.track.readyState },
          receiver: tr.receiver.track && { kind: tr.receiver.track.kind, id: tr.receiver.track.id, muted: tr.receiver.track.muted, state: tr.receiver.track.readyState },
        })),
        localMedia: pc.localDescription?.sdp.split(/\r?\n/).filter((line) => /^a=(send|recv|ssrc|msid)/.test(line)),
      });
    }
    return out;
  });
}

const sumRtp = (stats, dir, kind, field) =>
  stats.reduce((sum, p) => sum + (p[dir]?.[field] || 0), 0);
const routeMatches = (p, viaUuid) => p.bridgeVia === viaUuid || p.remotePage === viaUuid;

async function waitBridgeRoute(peer, remoteUuid, viaUuid, label, { minFrames = 0, timeout = 25000 } = {}) {
  return waitFor(async () => {
    const [rows, bt] = await Promise.all([memberRows(peer.page), bridgeState(peer.page)]);
    const row = rows.find((r) => r.id === remoteUuid);
    if (!row || row.connection !== 'bridge' || row.bridgeVia !== viaUuid) return null;
    const connectedVia = bt.pcs.filter((p) => p.connection === 'connected' && p.bridgeVia === viaUuid);
    if (!connectedVia.length || bt.bridgeFrameCount <= minFrames) return null;
    return { row, connectedVia, bridgeFrames: bt.bridgeFrameCount, types: bt.bridgeFrameTypes };
  }, label, timeout);
}
async function assertNoDirectConnected(peer, remoteUuid, label) {
  const bt = await bridgeState(peer.page);
  const bad = bt.pcs.filter((p) =>
    p.connection === 'connected' && !p.bridgeVia &&
    (p.remotePeerId === remoteUuid || p.remotePage === remoteUuid));
  assert(!bad.length, `${label}: connected direct (non-bridge) PC to ${remoteUuid}: ${JSON.stringify(bad)}`);
}
async function waitDirectCtrl(peer, remoteUuid, label, timeout = 20000) {
  return waitFor(async () => {
    const bt = await bridgeState(peer.page);
    const found = bt.dcRecords.find((r) => r.label === 'ctrl' && r.state === 'open' &&
      r.remotePeerId === remoteUuid && !r.bridgeVia);
    return found || null;
  }, label, timeout);
}
async function assertAllPageErrors(peers, label) {
  for (const p of Object.values(peers)) {
    assert(!p.pageErrors.length, `${label}: ${p.role} pageerror: ${p.pageErrors.join('\n')}`);
  }
}

async function expectMessage({ from, text, allPages, readers, label, holdAt }) {
  await send(from.page, text);
  for (const p of allPages) {
    await waitFor(async () => (await countText(p.page, text)) === 1, `${p.role} receives ${text} exactly once`, 25000);
  }
  const lang = await getLang(from.page);
  if (holdAt) {
    // The other reader's ACK must traverse the bridge while its own is held.
    const partial = labelFor(lang, 'read', readers - 1, readers);
    const { id } = await waitReceipt(from.page, text, 'read', partial, `${label}: forwarded ACK`);
    const held = await waitHeldAcks(holdAt.page, id, `${label}: bridge's own ACKs`);
    assert(held.delivery.length === 1 && held.read.length === 1, `${label}: forwarded ACKs held at bridge`);
    await releaseGate(holdAt.page, id, ['chat-delivery-ack', 'chat-read-ack'], label);
  }
  const expected = labelFor(lang, 'read', readers, readers);
  const bubble = await waitReceipt(from.page, text, 'read', expected, `${label}: receipt ${expected}`, 25000);
  assertExactReceipt(bubble, 'read', expected, true, label);
  await sleep(650);
  for (const p of allPages) {
    const n = await countText(p.page, text);
    assert(n === 1, `${label}: ${p.role} has ${n} copies of ${text} after settle`);
  }
  return bubble;
}

// ---------------------------------------------------------------------------
// Voice / camera / file helpers
// ---------------------------------------------------------------------------
async function ensureVoiceActionsOpen(page) {
  const details = page.locator('#chatActionsDetails');
  const isOpen = await details.evaluate((el) => el.open).catch(() => false);
  if (!isOpen) await details.locator('summary').click();
  await page.locator('#chatActionsDetails #btnVoiceJoin:visible, #chatActionsDetails #btnVoiceMute:visible, #chatActionsDetails #btnVoiceLeave:visible')
    .first().waitFor({ state: 'visible', timeout: 15000 });
}
async function joinVoice(page) {
  await ensureVoiceActionsOpen(page);
  await page.locator('#btnVoiceJoin').click();
  await page.locator('#btnVoiceLeave').waitFor({ state: 'visible', timeout: 20000 });
}
async function leaveVoice(page) {
  await ensureVoiceActionsOpen(page);
  await page.locator('#btnVoiceLeave').click();
  await page.locator('#btnVoiceJoin').waitFor({ state: 'visible', timeout: 15000 });
}
async function showRoomMedia(page) {
  await page.waitForSelector('#roomMediaBtn', { state: 'visible', timeout: 20000 });
  const panel = page.locator('#roomMediaPanel');
  if (!(await panel.isVisible().catch(() => false))) {
    await page.click('#roomMediaBtn');
    await panel.waitFor({ state: 'visible', timeout: 15000 });
  }
  await page.waitForSelector('#btnStartCam', { state: 'visible', timeout: 15000 });
}
async function videoInfo(page, selector) {
  return page.evaluate((sel) => {
    const v = document.querySelector(sel);
    if (!v) return null;
    const stream = v.srcObject;
    const tr = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
    return {
      ready: v.readyState, w: v.videoWidth || 0, h: v.videoHeight || 0,
      paused: !!v.paused, ct: v.currentTime || 0,
      track: tr ? tr.readyState : 'none',
      audioTracks: stream && stream.getAudioTracks ? stream.getAudioTracks().length : 0,
    };
  }, selector);
}
async function videoCanvas(page, selector) {
  return page.evaluate((sel) => {
    const v = document.querySelector(sel);
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
    const c = document.createElement('canvas');
    c.width = 64; c.height = 36;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, 0, 0, 64, 36);
    const d = ctx.getImageData(0, 0, 64, 36).data;
    let hash = 2166136261 >>> 0, sum = 0, min = 255, max = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const l = (r + g + b) / 3;
      sum += l; if (l < min) min = l; if (l > max) max = l;
      for (let k = 0; k < 3; k++) { hash ^= d[i + k]; hash = Math.imul(hash, 16777619) >>> 0; }
    }
    const count = d.length / 4;
    return { hash, avg: sum / count, min, max, spread: max - min };
  }, selector);
}

async function runVoiceThroughBridge(a, b, c, viaUuid, log) {
  assert((await audioCount(b.page)) === 0, 'B must not have voice audio before opting in');
  const baseA = await rtpSnapshot(a.page);
  const baseC = await rtpSnapshot(c.page);
  await joinVoice(a.page);
  await joinVoice(c.page);
  await waitFor(async () => (await audioCount(a.page)) === 1 && (await audioCount(c.page)) === 1,
    'A and C remote voice audio elements', 20000);
  await waitFor(async () => {
    const [sa, sc] = await Promise.all([rtpSnapshot(a.page), rtpSnapshot(c.page)]);
    const aIn = sumRtp(sa, 'inbound', 'audio', 'audioBytes');
    const aOut = sumRtp(sa, 'outbound', 'audio', 'audioBytes');
    const cIn = sumRtp(sc, 'inbound', 'audio', 'audioBytes');
    const cOut = sumRtp(sc, 'outbound', 'audio', 'audioBytes');
    const baseAIn = sumRtp(baseA, 'inbound', 'audio', 'audioBytes');
    const baseAOut = sumRtp(baseA, 'outbound', 'audio', 'audioBytes');
    const baseCIn = sumRtp(baseC, 'inbound', 'audio', 'audioBytes');
    const baseCOut = sumRtp(baseC, 'outbound', 'audio', 'audioBytes');
    if (aIn - baseAIn < 350 || cIn - baseCIn < 350) return null;
    if (aOut - baseAOut < 350 || cOut - baseCOut < 350) return null;
    const aInboundPcs = sa.filter((p) => p.connection === 'connected' && p.inbound.audioPackets > 0 &&
      p.dtlsState === 'connected' && p.dtlsCipher && routeMatches(p, viaUuid));
    const cInboundPcs = sc.filter((p) => p.connection === 'connected' && p.inbound.audioPackets > 0 &&
      p.dtlsState === 'connected' && p.dtlsCipher && routeMatches(p, viaUuid));
    if (!aInboundPcs.length || !cInboundPcs.length) return null;
    return {
      aIn: aIn - baseAIn, aOut: aOut - baseAOut, cIn: cIn - baseCIn, cOut: cOut - baseCOut,
      aRoute: aInboundPcs.map((p) => ({ remotePeerId: p.remotePeerId, bridgeVia: p.bridgeVia, remotePage: p.remotePage, labels: p.labels })),
      cRoute: cInboundPcs.map((p) => ({ remotePeerId: p.remotePeerId, bridgeVia: p.bridgeVia, remotePage: p.remotePage, labels: p.labels })),
      bAudioEls: await audioCount(b.page),
    };
  }, 'voice inbound/outbound RTP bytes through bridge', 25000);
  const infoA = await rtpSnapshot(a.page), infoC = await rtpSnapshot(c.page);
  const aIn = sumRtp(infoA, 'inbound', 'audio', 'audioBytes') - sumRtp(baseA, 'inbound', 'audio', 'audioBytes');
  const cIn = sumRtp(infoC, 'inbound', 'audio', 'audioBytes') - sumRtp(baseC, 'inbound', 'audio', 'audioBytes');
  const aOut = sumRtp(infoA, 'outbound', 'audio', 'audioBytes') - sumRtp(baseA, 'outbound', 'audio', 'audioBytes');
  const cOut = sumRtp(infoC, 'outbound', 'audio', 'audioBytes') - sumRtp(baseC, 'outbound', 'audio', 'audioBytes');
  const aPcs = infoA.filter((p) => p.connection === 'connected' && routeMatches(p, viaUuid) && p.inbound.audioPackets > 0);
  const cPcs = infoC.filter((p) => p.connection === 'connected' && routeMatches(p, viaUuid) && p.inbound.audioPackets > 0);
  log('voice', `A inbound=${aIn}B outbound=${aOut}B; C inbound=${cIn}B outbound=${cOut}B; A route=${JSON.stringify(aPcs.map((p) => ({ id: p.id, via: p.bridgeVia, page: p.remotePage, dtls: p.dtlsState })))} C route=${JSON.stringify(cPcs.map((p) => ({ id: p.id, via: p.bridgeVia, page: p.remotePage, dtls: p.dtlsState })))}`);
  assert(aIn >= 350 && cIn >= 350 && aOut >= 350 && cOut >= 350, 'voice RTP bytes did not grow both ways');
  assert(aPcs.length > 0 && cPcs.length > 0, 'voice RTP not observed on bridge relay route');
  assert((await audioCount(b.page)) === 0, 'B unexpectedly rendered voice audio element');
  await leaveVoice(a.page);
  await leaveVoice(c.page);
  await waitFor(async () => (await audioCount(a.page)) === 0 && (await audioCount(c.page)) === 0,
    'voice audio elements removed after leave', 15000);
}

async function runCameraThroughBridge(a, b, c, viaUuid, log) {
  await showRoomMedia(a.page);
  await a.page.locator('#btnStartCam').click();
  await waitFor(() => a.page.evaluate(() => {
    const v = document.querySelector('#tile_local video');
    const stream = v && v.srcObject;
    const tr = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
    return !!(tr && tr.readyState === 'live' && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0);
  }), 'A local fake camera preview live', 20000);

  const remoteSel = `#tile_peer_${UUID.A} video`;
  await waitFor(async () => {
    const info = await videoInfo(c.page, remoteSel);
    return info && info.ready >= 2 && info.w > 0 && info.h > 0 && !info.paused && info.track === 'live' ? info : null;
  }, 'C remote tile for A camera live through bridge', 25000);

  const baseView = await videoInfo(c.page, remoteSel);
  const baseCanvas = await videoCanvas(c.page, remoteSel);
  assert(baseCanvas && baseCanvas.avg > 5 && baseCanvas.spread > 15,
    `C remote camera frame looks blank: ${JSON.stringify(baseCanvas)}`);
  const baseC = await rtpSnapshot(c.page);
  const baseA = await rtpSnapshot(a.page);

  const result = await waitFor(async () => {
    const view = await videoInfo(c.page, remoteSel);
    if (!view || view.ct - baseView.ct <= 0.05) return null;
    const sc = await rtpSnapshot(c.page);
    const sa = await rtpSnapshot(a.page);
    const cFrames = sumRtp(sc, 'inbound', 'video', 'videoFrames') - sumRtp(baseC, 'inbound', 'video', 'videoFrames');
    const cBytes = sumRtp(sc, 'inbound', 'video', 'videoBytes') - sumRtp(baseC, 'inbound', 'video', 'videoBytes');
    const aOutFrames = sumRtp(sa, 'outbound', 'video', 'videoFrames') - sumRtp(baseA, 'outbound', 'video', 'videoFrames');
    const aOutBytes = sumRtp(sa, 'outbound', 'video', 'videoBytes') - sumRtp(baseA, 'outbound', 'video', 'videoBytes');
    if (cFrames < 4 || cBytes < 2000 || aOutFrames < 4 || aOutBytes < 2000) return null;
    const cRoute = sc.filter((p) => p.connection === 'connected' && p.inbound.videoFrames > 0 &&
      p.dtlsState === 'connected' && routeMatches(p, viaUuid));
    if (!cRoute.length) return null;
    return {
      view, cFrames, cBytes, aOutFrames, aOutBytes,
      cRoute: cRoute.map((p) => ({ id: p.id, via: p.bridgeVia, page: p.remotePage, dtls: p.dtlsState })),
    };
  }, 'camera video frames decoded through bridge', 30000);

  const laterCanvas = await videoCanvas(c.page, remoteSel);
  assert(laterCanvas && laterCanvas.avg > 5 && laterCanvas.spread > 15,
    `C camera frame went blank: ${JSON.stringify(laterCanvas)}`);
  log('camera', `C decoded=${result.cFrames} frames/${result.cBytes}B; A encoded=${result.aOutFrames} frames/${result.aOutBytes}B; C route=${JSON.stringify(result.cRoute)} view=${result.view.w}x${result.view.h} canvas(avg=${laterCanvas.avg.toFixed(1)}, hashChanged=${laterCanvas.hash !== baseCanvas.hash})`);
  await assertNoDirectConnected(c, UUID.A, 'camera');
}

async function localVideoTrackInfo(page) {
  return page.evaluate(() => {
    const v = document.querySelector('#tile_local video');
    const stream = v && v.srcObject;
    const tracks = stream && stream.getVideoTracks ? stream.getVideoTracks() : [];
    const tr = tracks[0] || null;
    const s = tr && tr.getSettings ? tr.getSettings() : {};
    return {
      hasStream: !!stream,
      videoTracks: tracks.length,
      audioTracks: stream && stream.getAudioTracks ? stream.getAudioTracks().length : 0,
      trackId: tr ? tr.id : '',
      label: tr ? String(tr.label || '') : '',
      ready: tr ? tr.readyState : '',
      displaySurface: s.displaySurface || '',
      width: s.width || 0,
      height: s.height || 0,
      frameRate: s.frameRate || 0,
    };
  });
}

async function runScreenShareThroughBridge(a, b, c, viaUuid, log) {
  const target = await a.context.newPage();
  const targetUrl = new URL('/__bridge_capture', a.page.url()).href;
  await target.route(targetUrl, (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><title>VDS_BRIDGE_${TOK}</title><body><canvas id="c" width="640" height="360"></canvas><script>const c=document.querySelector('canvas'),x=c.getContext('2d');let n=0;function draw(){x.fillStyle='rgb('+((n++*7)%255)+',100,180)';x.fillRect(0,0,640,360);requestAnimationFrame(draw)}draw()</script>`,
  }));
  await target.goto(targetUrl);
  await a.page.bringToFront();
  const remoteSel = `#tile_peer_${UUID.A} video`;
  const camBefore = await localVideoTrackInfo(a.page);
  assert(camBefore.ready === 'live' && camBefore.trackId && camBefore.width > 0 && camBefore.height > 0,
    `A camera track not live before screen share: ${JSON.stringify(camBefore)}`);
  await showRoomMedia(a.page);
  await a.page.locator('#btnStartScreen').click();

  const screenInfo = await waitFor(async () => {
    const info = await localVideoTrackInfo(a.page);
    if (!info.trackId || info.trackId === camBefore.trackId || info.ready !== 'live' || !info.width || !info.height) return null;
    const screenLike = info.displaySurface === 'monitor' || info.displaySurface === 'window' || info.displaySurface === 'browser' ||
      /entire screen|screen|desktop|display|屏幕|桌面/i.test(info.label);
    return screenLike ? info : null;
  }, 'A native getDisplayMedia screen track active', 25000);
  assert(screenInfo.trackId !== camBefore.trackId, 'screen track id did not change from camera track');
  assert(['monitor', 'window', 'browser'].includes(screenInfo.displaySurface),
    `screen track lacks native display capture settings/label: ${JSON.stringify(screenInfo)}`);

  const baseScreenRtp = await rtpSnapshot(c.page);
  const baseScreenView = await videoInfo(c.page, remoteSel);
  const screenFrames = await waitFor(async () => {
    const view = await videoInfo(c.page, remoteSel);
    if (!view || view.ready < 2 || !view.w || !view.h || view.paused) return null;
    if (baseScreenView && view.ct - baseScreenView.ct <= 0.03) return null;
    const sc = await rtpSnapshot(c.page);
    const frames = sumRtp(sc, 'inbound', 'video', 'videoFrames') - sumRtp(baseScreenRtp, 'inbound', 'video', 'videoFrames');
    const bytes = sumRtp(sc, 'inbound', 'video', 'videoBytes') - sumRtp(baseScreenRtp, 'inbound', 'video', 'videoBytes');
    if (frames < 2 || bytes < 1000) return null;
    const route = sc.filter((p) => p.connection === 'connected' && p.inbound.videoFrames > 0 &&
      p.dtlsState === 'connected' && routeMatches(p, viaUuid));
    if (!route.length) return null;
    return { frames, bytes, view, route: route.map((p) => ({ id: p.id, via: p.bridgeVia, page: p.remotePage, dtls: p.dtlsState })) };
  }, 'C receives new screen-share video frames through bridge', 30000);

  await showRoomMedia(a.page);
  await a.page.locator('#btnStartCam').click();
  const camBack = await waitFor(async () => {
    const info = await localVideoTrackInfo(a.page);
    if (!info.trackId || info.trackId === screenInfo.trackId || info.ready !== 'live' || !info.width || !info.height) return null;
    const stillScreen = ['monitor', 'window', 'browser'].includes(info.displaySurface);
    return stillScreen ? null : info;
  }, 'A camera track restored after screen share', 25000);
  assert(camBack.trackId !== screenInfo.trackId, 'camera return did not replace screen track id');
  assert(!camBack.displaySurface, `camera return still reports display capture: ${JSON.stringify(camBack)}`);

  const baseBackRtp = await rtpSnapshot(c.page);
  const baseBackView = await videoInfo(c.page, remoteSel);
  const backFrames = await waitFor(async () => {
    const view = await videoInfo(c.page, remoteSel);
    if (!view || view.ready < 2 || !view.w || !view.h || view.paused) return null;
    if (baseBackView && view.ct - baseBackView.ct <= 0.05) return null;
    const sc = await rtpSnapshot(c.page);
    const frames = sumRtp(sc, 'inbound', 'video', 'videoFrames') - sumRtp(baseBackRtp, 'inbound', 'video', 'videoFrames');
    const bytes = sumRtp(sc, 'inbound', 'video', 'videoBytes') - sumRtp(baseBackRtp, 'inbound', 'video', 'videoBytes');
    if (frames < 4 || bytes < 2000) return null;
    const route = sc.filter((p) => p.connection === 'connected' && p.inbound.videoFrames > 0 &&
      p.dtlsState === 'connected' && routeMatches(p, viaUuid));
    if (!route.length) return null;
    return { frames, bytes, view };
  }, 'C camera frames resume after screen share', 30000);

  const screenCanvas = await videoCanvas(c.page, remoteSel);
  assert(screenCanvas, 'C remote video canvas unreadable after screen/camera switch');
  log('screen', `A camera id=${camBefore.trackId.slice(0, 8)} label=${JSON.stringify(camBefore.label)} -> screen id=${screenInfo.trackId.slice(0, 8)} label=${JSON.stringify(screenInfo.label)} displaySurface=${JSON.stringify(screenInfo.displaySurface)} ${screenInfo.width}x${screenInfo.height}; C screen frames=${screenFrames.frames}/${screenFrames.bytes}B route=${JSON.stringify(screenFrames.route)} -> camera id=${camBack.trackId.slice(0, 8)} label=${JSON.stringify(camBack.label)} displaySurface=${JSON.stringify(camBack.displaySurface)}; C camera frames=${backFrames.frames}/${backFrames.bytes}B`);
  await assertNoDirectConnected(c, UUID.A, 'screen-share');
  await target.close();
}

async function sendAndDownloadFile(from, to, fileName, size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 41 + 23 + ((i >> 10) & 127)) & 255;
  const hash = sha256(buf);
  let downloads = 0;
  const onDl = () => { downloads++; };
  to.page.on('download', onDl);
  try {
    await from.page.setInputFiles('#chatFileInput', { name: fileName, mimeType: 'application/octet-stream', buffer: buf });
    const card = to.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).last();
    await card.waitFor({ state: 'visible', timeout: 30000 });
    const dlBtn = card.locator('[data-chat-dl]');
    await dlBtn.waitFor({ state: 'visible', timeout: 35000 });
    assert(downloads === 0, `${to.role} auto-downloaded before explicit click`);
    const [download] = await Promise.all([
      to.page.waitForEvent('download', { timeout: 25000, predicate: (d) => d.suggestedFilename() === fileName }),
      dlBtn.click(),
    ]);
    const actual = createHash('sha256');
    let received = 0;
    for await (const chunk of await download.createReadStream()) {
      received += chunk.length;
      actual.update(chunk);
    }
    const digest = actual.digest('hex');
    assert(received === size && digest === hash,
      `${to.role} ${fileName} mismatch: got ${received}B/${digest}, want ${size}B/${hash}`);
    return hash;
  } finally {
    to.page.off('download', onDl);
  }
}

async function runFileThroughBridge(a, b, c, size, log) {
  const fileName = `bridge-multi-${TOK}.bin`;
  const chunks = Math.ceil(size / FILE_CHUNK_SIZE);
  assert(chunks >= 4, `fixture must be multi-chunk, got ${chunks} chunks for ${size}B`);

  const baseB = await bridgeState(b.page);
  const baseC = await bridgeState(c.page);
  const hash = await sendAndDownloadFile(a, c, fileName, size);
  const afterB = await waitFor(async () => {
    const bt = await bridgeState(b.page);
    const outDelta = (bt.dcTotals.binOut + bt.dcTotals.textOut) - (baseB.dcTotals.binOut + baseB.dcTotals.textOut);
    const inDelta = (bt.dcTotals.binIn + bt.dcTotals.textIn) - (baseB.dcTotals.binIn + baseB.dcTotals.textIn);
    const binOutDelta = bt.dcTotals.binOut - baseB.dcTotals.binOut;
    return outDelta >= size && inDelta >= size ? { bt, outDelta, inDelta, binOutDelta } : null;
  }, 'B relayed multi-chunk file bytes both directions', 15000);
  const afterC = await bridgeState(c.page);
  const cBitsIn = (afterC.dcTotals.binIn + afterC.dcTotals.textIn) - (baseC.dcTotals.binIn + baseC.dcTotals.textIn);
  assert(cBitsIn >= size, `C inbound relayed bytes ${cBitsIn} < file size ${size}`);
  log('file', `${fileName} size=${size}B chunks=${chunks} sha256=${hash.slice(0, 16)}… B relay in=${afterB.inDelta}B out=${afterB.outDelta}B (binaryOut=${afterB.binOutDelta}B) C relayIn=${cBitsIn}B`);
}

// ---------------------------------------------------------------------------
// Invalid bridge frame mutations
// ---------------------------------------------------------------------------
function collectUuidLeafPaths(obj, knownSet, path = [], out = []) {
  if (typeof obj === 'string') {
    if (knownSet.has(obj.toLowerCase()) || UUID_RE.test(obj)) out.push({ path, value: obj });
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => collectUuidLeafPaths(v, knownSet, path.concat(i), out));
  } else if (obj && typeof obj === 'object') {
    for (const k of Object.keys(obj)) collectUuidLeafPaths(obj[k], knownSet, path.concat(k), out);
  }
  return out;
}
function cloneSetPath(obj, path, value) {
  if (!path.length) return value;
  const [head, ...rest] = path;
  if (Array.isArray(obj)) {
    const copy = obj.slice();
    copy[head] = cloneSetPath(obj[head], rest, value);
    return copy;
  }
  const copy = { ...obj };
  copy[head] = cloneSetPath(obj[head], rest, value);
  return copy;
}
function replacementFor(original, replacementUuid) {
  const full = original.length === 36 || UUID_RE.test(original);
  return full ? replacementUuid : replacementUuid.slice(0, 8);
}
function pathKey(path) { return path.join('.'); }

async function sendRawCtrl(a, remoteUuid, payload) {
  return a.page.evaluate(({ remoteId, text }) => {
    const bt = window.__bridgeTest;
    if (!bt) return { sent: false, reason: 'missing instrumentation' };
    const rec = bt.dcRecords.find((r) => r.label === 'ctrl' && r.dc.readyState === 'open' &&
      r.pc && r.pc._remotePeerId === remoteId && !r.pc._bridgeVia);
    if (!rec) return { sent: false, reason: 'no open direct ctrl', open: bt.dcRecords.filter((r) => r.label === 'ctrl' && r.dc.readyState === 'open').map((r) => ({ remote: r.pc && r.pc._remotePeerId, via: r.pc && r.pc._bridgeVia })) };
    try {
      rec.dc.send(text);
      return { sent: true, length: text.length, maxMessageSize: rec.dc.maxMessageSize };
    } catch (e) {
      return { sent: false, error: String(e && e.message || e), length: text.length, maxMessageSize: rec.dc.maxMessageSize };
    }
  }, { remoteId: remoteUuid, text: payload });
}
async function sendOversizeBridgeFrame(a, remoteUuid, baseFrame, padSize) {
  return a.page.evaluate(({ remoteId, frame, size }) => {
    const bt = window.__bridgeTest;
    if (!bt) return { sent: false, reason: 'missing instrumentation' };
    const rec = bt.dcRecords.find((r) => r.label === 'ctrl' && r.dc.readyState === 'open' &&
      r.pc && r.pc._remotePeerId === remoteId && !r.pc._bridgeVia);
    if (!rec) return { sent: false, reason: 'no open direct ctrl' };
    const payload = JSON.stringify({ ...frame, __test_pad: 'x'.repeat(size) });
    try {
      rec.dc.send(payload);
      return { sent: true, length: payload.length, maxMessageSize: rec.dc.maxMessageSize };
    } catch (e) {
      return { sent: false, error: String(e && e.message || e), length: payload.length, maxMessageSize: rec.dc.maxMessageSize };
    }
  }, { remoteId: remoteUuid, frame: baseFrame, size: padSize });
}

async function runInvalidBridgeFrames(a, b, c, log) {
  const peers = [a, b, c];
  await sleep(500); // let the active bridge settle before the mutation snapshot
  const before = {};
  for (const p of peers) before[p.role] = await bridgeState(p.page);
  const beforePeers = {};
  const beforeRows = {};
  for (const p of peers) {
    beforePeers[p.role] = await peerNum(p.page);
    beforeRows[p.role] = (await memberRows(p.page)).map((r) => r.id).sort();
  }

  // Mutate a real route request so target validation is exercised directly.
  let baseFrame = null, frameSource = null;
  const allCandidates = [];
  for (const p of [a, b, c]) {
    for (const f of before[p.role].bridgeFrames) {
      if (f.type !== 'bridge-route-request') continue;
      const knownSet = new Set([UUID.A, UUID.B, UUID.C, UUID.D, UUID.UNKNOWN].map((s) => s.toLowerCase()));
      const paths = collectUuidLeafPaths(f.msg, knownSet);
      if (paths.length) allCandidates.push({ p, f, paths, len: JSON.stringify(f.msg).length });
    }
  }
  const rank = (c) => c.p.role === 'A' ? (c.f.dir === 'out' ? 0 : 1) : 2;
  allCandidates.sort((x, y) => rank(x) - rank(y) || x.len - y.len);
  if (allCandidates.length) {
    const picked = allCandidates[0];
    baseFrame = picked.f.msg;
    frameSource = { role: picked.p.role, dir: picked.f.dir, type: picked.f.type, paths: picked.paths };
  }
  assert(baseFrame, `no bridge-* JSON frame with peer UUID fields observed; types=${JSON.stringify(peers.map((p) => before[p.role].bridgeFrameTypes))}`);

  const knownSet = new Set([UUID.A, UUID.B, UUID.C, UUID.D, UUID.UNKNOWN].map((s) => s.toLowerCase()));
  const paths = collectUuidLeafPaths(baseFrame, knownSet);
  const seenPath = new Set();
  const variants = [];
  for (const leaf of paths) {
    const key = pathKey(leaf.path);
    if (seenPath.has(key) || variants.length >= 14) continue;
    seenPath.add(key);
    const unknownMsg = cloneSetPath(baseFrame, leaf.path, replacementFor(leaf.value, UUID.UNKNOWN));
    variants.push({ kind: 'invalid-target', path: key, msg: unknownMsg });
    if (leaf.value.toLowerCase() !== UUID.A.toLowerCase()) {
      const selfMsg = cloneSetPath(baseFrame, leaf.path, replacementFor(leaf.value, UUID.A));
      variants.push({ kind: 'self-target', path: key, msg: selfMsg });
    }
  }
  assert(variants.length >= 1, `bridge frame exposed too few mutable UUID fields: ${JSON.stringify(frameSource)}`);

  const sendResults = [];
  for (const variant of variants) {
    const res = await sendRawCtrl(a, UUID.B, JSON.stringify(variant.msg));
    sendResults.push({ kind: variant.kind, path: variant.path, sent: res.sent, error: res.error || null });
    await sleep(60);
  }
  // Oversized bridge frame (> MAX_SIGNAL_FRAME_CHARS=256KiB): 1MiB padding.
  const overResult = await sendOversizeBridgeFrame(a, UUID.B, baseFrame, 1024 * 1024);
  log('invalid', `captured ${frameSource.role}.${frameSource.dir} ${frameSource.type} fields=${frameSource.paths.map((x) => pathKey(x.path)).join(',')} variants=${variants.length} sent=${sendResults.filter((r) => r.sent).length} oversize=${JSON.stringify(overResult)}`);

  await sleep(1300);
  for (const p of peers) {
    const after = await bridgeState(p.page);
    const rows = await memberRows(p.page);
    const ids = rows.map((r) => r.id).sort();
    assert((await peerNum(p.page)) === beforePeers[p.role],
      `${p.role}: peerCount changed after invalid bridge frames (${beforePeers[p.role]} -> ${await peerNum(p.page)})`);
    assert(ids.join(',') === beforeRows[p.role].join(','),
      `${p.role}: member rows changed after invalid bridge frames: ${JSON.stringify(beforeRows[p.role])} -> ${JSON.stringify(ids)}`);
    assert(!rows.some((r) => r.id === UUID.UNKNOWN || (r.bridgeVia && r.bridgeVia === UUID.UNKNOWN)),
      `${p.role}: invalid frame created an unknown member/route: ${JSON.stringify(rows)}`);
    // Native A/C direct retries may allocate independently of bridge control.
    // Still reject new relay PCs, unclassified endpoint PCs and all other peers.
    const retriedPeer = p.role === 'A' ? UUID.C : p.role === 'C' ? UUID.A : null;
    const unexpectedPcs = after.pcs.slice(before[p.role].pcsCreated).filter((pc) =>
      !retriedPeer || pc.remotePeerId !== retriedPeer || pc.bridgeVia ||
      (pc.remotePage && pc.remotePage !== retriedPeer));
    assert(!unexpectedPcs.length, `${p.role}: invalid frames created unexpected PCs: ${JSON.stringify(unexpectedPcs)}`);
    assert(after.domCount <= before[p.role].domCount + 25,
      `${p.role}: DOM grew unexpectedly after invalid frames (${before[p.role].domCount} -> ${after.domCount})`);
    assert(after.openCtrlDcs >= 1, `${p.role}: direct ctrl no longer open after invalid frames`);
  }
  // Ctrl heartbeat/chat must remain live after the hostile frames.
  const afterText = `after-invalid-${TOK}`;
  await expectMessage({ from: a, text: afterText, allPages: [a, b, c], readers: 2, holdAt: b, label: 'post-invalid A->C' });
  log('invalid', `PASS hostile bridge frames ignored: variants=${JSON.stringify(sendResults.reduce((o, r) => { o[`${r.kind}:${r.sent ? 'sent' : 'err'}`] = (o[`${r.kind}:${r.sent ? 'sent' : 'err'}`] || 0) + 1; return o; }, {}))} oversize=${overResult.sent ? 'sent' : 'native-reject'} pcsCreated=${JSON.stringify(Object.fromEntries(peers.map((p) => [p.role, before[p.role].pcsCreated])))}`);
}

// ---------------------------------------------------------------------------
// Screenshots for visual acceptance (real UI, details panel + bridge rows)
// ---------------------------------------------------------------------------
async function openRoomDetails(page) {
  const panel = page.locator('#roomDetailsPanel');
  if (await panel.isVisible().catch(() => false)) return;
  await page.click('#roomDetailsBtn');
  await panel.waitFor({ state: 'visible', timeout: 15000 });
}
async function takeBridgeScreenshots(a, log) {
  await openRoomDetails(a.page);
  await a.page.waitForSelector('#roomMemberList .room-member[data-connection="bridge"]', { timeout: 15000 }).catch(() => {});
  await sleep(200);
  await a.page.screenshot({ path: '/tmp/peer-bridge-desktop.png', fullPage: true });
  log('screenshot', 'saved /tmp/peer-bridge-desktop.png (room details open, bridge member rows)');

  const themeBtn = a.page.locator('#themeToggleBtn');
  if (await themeBtn.count()) {
    await themeBtn.click();
    await a.page.waitForFunction(() => document.documentElement.getAttribute('data-mode') === 'night', null, { timeout: 5000 }).catch(() => {});
    await a.page.screenshot({ path: '/tmp/peer-bridge-dark.png', fullPage: true });
    log('screenshot', 'saved /tmp/peer-bridge-dark.png');
    await themeBtn.click();
    await a.page.waitForFunction(() => document.documentElement.getAttribute('data-mode') === 'day', null, { timeout: 5000 }).catch(() => {});
  }

  await a.page.setViewportSize({ width: 375, height: 812 });
  await sleep(350);
  await openRoomDetails(a.page);
  await a.page.screenshot({ path: '/tmp/peer-bridge-mobile.png', fullPage: true });
  log('screenshot', 'saved /tmp/peer-bridge-mobile.png (375x812, details open)');
  await a.page.setViewportSize({ width: 1280, height: 900 });
  await sleep(300);
  await closeRoomDetails(a.page);
}

// ---------------------------------------------------------------------------
// Group setup
// ---------------------------------------------------------------------------
async function setupGroup(name, roles, { traceRoutes = false } = {}) {
  const t0 = Date.now();
  const log = (stage, msg) => console.log(`[${name} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${stage}: ${msg}`);
  const harness = createChatHarness(log);
  const { relayUrl, baseUrl } = await harness.setup();
  const fpOwners = new Map();
  const peers = {};
  for (const role of roles) {
    const pageObj = await harness.createPage(relayUrl, {
      chromiumArgs: [
        `--auto-select-tab-capture-source-by-title=VDS_BRIDGE_${TOK}`,
        `--auto-select-desktop-capture-source-by-title=VDS_BRIDGE_${TOK}`,
      ],
    });
    const selfUuid = UUID[role];
    const blockUuids = role === 'A' ? [UUID.C] : role === 'C' ? [UUID.A] : [];
    await pageObj.context.exposeBinding('__btFpReport', async (_source, fp, who) => {
      if (fp) fpOwners.set(String(fp).toUpperCase(), selfUuid);
      return true;
    });
    await pageObj.context.exposeBinding('__btFpLookup', async (_source, fp) =>
      fpOwners.get(String(fp).toUpperCase()) || null);
    await pageObj.context.addInitScript(bridgeInitScript, {
      selfUuid, blockUuids, traceRoutes,
      knownUuids: [UUID.A, UUID.B, UUID.C, UUID.D, UUID.UNKNOWN],
    });
    peers[role] = { ...pageObj, role, uuid: selfUuid };
  }
  const urlFor = (mode, room) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;
  return { harness, relayUrl, baseUrl, urlFor, peers, log, t0 };
}
async function joinPeer(peer, url, name) {
  await enter(peer.page, url, name);
  await closeRoomDetails(peer.page);
}
async function waitFileLanes(page, n, label, timeout = 25000) {
  return waitFor(async () => (await numberIn(page, '#fileChannelStatus')) === n, label, timeout);
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------
async function groupCore() {
  const room = `bridge-core-${TOK}`;
  const g = await setupGroup('core', ['A', 'B', 'C']);
  const { harness, peers, urlFor, log } = g;
  const [a, b, c] = ['A', 'B', 'C'].map((r) => peers[r]);
  try {
    await installWireTap(b.context, { hold: true, roomToken: room });
    await joinPeer(a, urlFor('push', room), `A-core-${TOK}`);
    await joinPeer(b, urlFor('view', room), `B-core-${TOK}`);
    await waitPeers(a.page, 1, 'A sees direct B'); await waitPeers(b.page, 1, 'B sees direct A');
    await joinPeer(c, urlFor('push', room), `C-core-${TOK}`);

    await waitPeers(a.page, 2, 'A logical peerCount 2');
    await waitPeers(b.page, 2, 'B logical peerCount 2');
    await waitPeers(c.page, 2, 'C logical peerCount 2');
    await waitFor(async () => {
      const rows = await memberRows(a.page);
      const rowB = rows.find((r) => r.id === UUID.B);
      return rowB && rowB.connection !== 'bridge' ? rowB : null;
    }, 'A->B direct member row', 20000);
    await waitDirectCtrl(b, UUID.A, 'B direct ctrl to A');
    await waitDirectCtrl(b, UUID.C, 'B direct ctrl to C');
    const routeAC = await waitBridgeRoute(a, UUID.C, UUID.B, 'A->C bridge via B member row + PC');
    const routeCA = await waitBridgeRoute(c, UUID.A, UUID.B, 'C->A bridge via B member row + PC');
    await assertNoDirectConnected(a, UUID.C, 'A->C initial');
    await assertNoDirectConnected(c, UUID.A, 'C->A initial');
    await waitFileLanes(a.page, 8, 'A bridged file lanes x2');
    await waitFileLanes(b.page, 8, 'B direct file lanes x2');
    await waitFileLanes(c.page, 8, 'C bridged file lanes x2');
    log('route', `peerCount A/B/C=2; A->C bridgeVia=${routeAC.row.bridgeVia} frames=${JSON.stringify(routeAC.types)}; C->A bridgeVia=${routeCA.row.bridgeVia} frames=${JSON.stringify(routeCA.types)}`);

    await takeBridgeScreenshots(a, log);

    const a2c = `A2C-${TOK}`;
    await expectMessage({ from: a, text: a2c, allPages: [a, b, c], readers: 2, holdAt: b, label: 'bridged A->C chat' });
    const c2a = `C2A-${TOK}`;
    await expectMessage({ from: c, text: c2a, allPages: [a, b, c], readers: 2, holdAt: b, label: 'bridged C->A chat' });
    log('chat', `A->C and C->A exact-once with Read 2/2; bridge negotiation frames A=${routeAC.bridgeFrames} C=${routeCA.bridgeFrames}`);

    const fileSize = 4 * FILE_CHUNK_SIZE + 123;
    await runFileThroughBridge(a, b, c, fileSize, log);
    await assertNoDirectConnected(a, UUID.C, 'post-file');
    await assertNoDirectConnected(c, UUID.A, 'post-file');

    await runVoiceThroughBridge(a, b, c, UUID.B, log);
    await assertNoDirectConnected(a, UUID.C, 'post-voice');
    await assertNoDirectConnected(c, UUID.A, 'post-voice');

    await runCameraThroughBridge(a, b, c, UUID.B, log);
    await showRoomMedia(c.page);
    await c.page.locator('#btnStartCam').click();
    await a.page.bringToFront();
    const backVideo = `#tile_peer_${UUID.C} video`;
    await waitFor(async () => {
      const view = await videoInfo(a.page, backVideo);
      return view?.ready >= 2 && view.w > 0 && view.ct > 0;
    }, 'A receives answerer C camera through bridge');
    const backStart = await videoInfo(a.page, backVideo);
    await waitFor(async () => (await videoInfo(a.page, backVideo))?.ct > backStart.ct + 0.1,
      'answerer camera frames advance');
    await runScreenShareThroughBridge(a, b, c, UUID.B, log);

    const remoteTile = c.page.locator(`#tile_peer_${UUID.A}`);
    await c.page.bringToFront();
    await remoteTile.locator('[data-mute]').click();
    await remoteTile.locator('[data-pin]').click();
    await a.page.click('#btnStopMedia');
    await remoteTile.waitFor({ state: 'detached', timeout: 10000 });
    await c.page.locator('#tile_local video').waitFor({ state: 'visible', timeout: 10000 });
    await a.page.click('#btnStartCam');
    await waitFor(async () => remoteTile.locator('video').evaluateAll((videos) =>
      videos.length === 1 && videos[0].readyState >= 2 && videos[0].currentTime > 0 && videos[0].muted),
    'remote camera resumes once with the viewer mute preserved');
    log('capture', 'stop removes pinned remote; restart restores live video and viewer mute');

    await runInvalidBridgeFrames(a, b, c, log);
    await assertNoDirectConnected(a, UUID.C, 'post-invalid');
    await assertNoDirectConnected(c, UUID.A, 'post-invalid');

    await assertAllPageErrors(peers, 'core');
    log('PASS', `A-B-C bridged: peerCount 2 all; A<->C chat/file(${fileSize}B)/voice/camera+screen-share via bridge; hostile frames ignored`);
  } catch (error) {
    for (const p of Object.values(peers)) {
      console.error('BRIDGE_FAILURE', p.role, JSON.stringify({
        rows: await memberRows(p.page),
        state: await bridgeState(p.page),
        rtp: await rtpSnapshot(p.page),
        errors: p.pageErrors,
        videos: await p.page.locator('video').evaluateAll((videos) => videos.map((v) => ({
          tile: v.parentElement.id, time: v.currentTime, paused: v.paused, ready: v.readyState,
          tracks: v.srcObject?.getTracks().map((tr) => ({ kind: tr.kind, muted: tr.muted, state: tr.readyState })),
        }))),
      }));
    }
    throw error;
  } finally {
    await harness.teardown();
  }
}

async function groupRecovery() {
  const room = `bridge-recovery-${TOK}`;
  const g = await setupGroup('recovery', ['A', 'B', 'C', 'D']);
  const { harness, peers, urlFor, log } = g;
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((r) => peers[r]);
  try {
    await joinPeer(a, urlFor('push', room), `A-rec-${TOK}`);
    await joinPeer(b, urlFor('view', room), `B-rec-${TOK}`);
    await joinPeer(c, urlFor('view', room), `C-rec-${TOK}`);
    await waitPeers(a.page, 2, 'A bridged initial peerCount 2');
    await waitPeers(b.page, 2, 'B direct initial peerCount 2');
    await waitPeers(c.page, 2, 'C bridged initial peerCount 2');
    await waitBridgeRoute(a, UUID.C, UUID.B, 'A->C initial via B');
    await waitBridgeRoute(c, UUID.A, UUID.B, 'C->A initial via B');
    await assertNoDirectConnected(a, UUID.C, 'recovery initial');
    await assertNoDirectConnected(c, UUID.A, 'recovery initial');
    const seedText = `seed-${TOK}`;
    await expectMessage({ from: a, text: seedText, allPages: [a, b, c], readers: 2, label: 'pre-leave bridged seed' });

    // B gracefully leaves the room; A<->C bridge must die with its relay.
    const bLeaveT0 = Date.now();
    await b.page.locator('#leaveRoomBtn').click();
    await waitPeers(a.page, 0, 'A alone after bridge B leaves', 20000);
    await waitPeers(c.page, 0, 'C alone after bridge B leaves', 20000);
    for (const [who, p] of [['A', a], ['C', c]]) {
      await waitFor(async () => {
        const rows = await memberRows(p.page);
        const bt = await bridgeState(p.page);
        return rows.length === 1 && rows[0].id === p.uuid &&
          bt.openCtrlDcs === 0 && bt.pcs.every((pc) => pc.connection !== 'connected');
      }, `${who} no ghost sessions after bridge B leaves`, 15000);
    }
    const leaveMs = Date.now() - bLeaveT0;
    await sleep(700);
    await waitPeers(a.page, 0, 'A stays alone (no false C online)');
    await waitPeers(c.page, 0, 'C stays alone (no false A online)');

    // Sending with no reachable peer: local bubble exists, no delivery receipt.
    const aloneText = `alone-${TOK}`;
    await send(a.page, aloneText);
    await waitFor(async () => (await countText(a.page, aloneText)) === 1, 'A local bubble while alone', 10000);
    const statusOk = await waitFor(() => a.page.evaluate(() => {
      const shown = (document.querySelector('#chatStatus')?.textContent || '');
      const expected = window.VDonzI18n.t('chat.no.peers');
      return shown === expected ? shown : null;
    }), 'chat.no.peers status while alone', 5000);
    const aloneReceipt = await a.page.evaluate((t) => {
      const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg')).filter((m) => m.querySelector('.chat-text')?.textContent === t);
      return msgs.map((m) => ({ self: m.classList.contains('chat-self'), receipts: m.querySelectorAll('.chat-receipt').length }));
    }, aloneText);
    assert(aloneReceipt.length === 1 && aloneReceipt[0].self && aloneReceipt[0].receipts === 0,
      `alone bubble gained a delivery receipt: ${JSON.stringify(aloneReceipt)}`);
    assert((await countText(c.page, aloneText)) === 0, 'C received text while disconnected');
    await sleep(700);
    assert((await countText(c.page, aloneText)) === 0, 'C received text after settle while disconnected');
    await waitPeers(a.page, 0, 'A remains unreachable after send');
    log('leave', `B exited; A/C peerCount=0 in ${leaveMs}ms; alone send status="${statusOk}", no receipt, C count=0`);

    // D joins as new common online relay; bridge must recover via D.
    const framesBeforeD = {
      A: await a.page.evaluate(() => window.__bridgeTest.bridgeFrameCount),
      C: await c.page.evaluate(() => window.__bridgeTest.bridgeFrameCount),
    };
    const dJoinT0 = Date.now();
    await joinPeer(d, urlFor('view', room), `D-rec-${TOK}`);
    await waitPeers(d.page, 2, 'D sees direct A and C');
    await waitFor(async () => {
      const rows = await memberRows(d.page);
      return rows.some((r) => r.id === UUID.A && r.connection !== 'bridge') &&
        rows.some((r) => r.id === UUID.C && r.connection !== 'bridge');
    }, 'D direct member rows A/C', 20000);
    await waitPeers(a.page, 2, 'A peerCount 2 with D bridge');
    await waitPeers(c.page, 2, 'C peerCount 2 with D bridge');
    const routeAD = await waitBridgeRoute(a, UUID.C, UUID.D, 'A->C recovered bridge via D', { minFrames: framesBeforeD.A });
    const routeCD = await waitBridgeRoute(c, UUID.A, UUID.D, 'C->A recovered bridge via D', { minFrames: framesBeforeD.C });
    await assertNoDirectConnected(a, UUID.C, 'recovered via D');
    await assertNoDirectConnected(c, UUID.A, 'recovered via D');
    const dJoinMs = Date.now() - dJoinT0;
    const recoveredText = `recovered-A2C-${TOK}`;
    await expectMessage({ from: a, text: recoveredText, allPages: [a, c, d], readers: 2, label: 'recovered A->C via D' });
    const recoveredBack = `recovered-C2A-${TOK}`;
    await expectMessage({ from: c, text: recoveredBack, allPages: [a, c, d], readers: 2, label: 'recovered C->A via D' });
    log('route', `D joined; A->C via=${routeAD.row.bridgeVia} C->A via=${routeCD.row.bridgeVia}; recovered in ${dJoinMs}ms; messages exact-once Read 2/2`);

    await assertAllPageErrors(peers, 'recovery');
    log('PASS', 'broker exit removed fake online state; D relay restored A<->C messages exactly once');
  } catch (error) {
    for (const p of Object.values(peers)) {
      console.error('BRIDGE_FAILURE', p.role, JSON.stringify({
        rows: await memberRows(p.page),
        state: await bridgeState(p.page),
        rtp: await rtpSnapshot(p.page),
        errors: p.pageErrors,
        videos: await p.page.locator('video').evaluateAll((videos) => videos.map((v) => ({
          tile: v.parentElement.id, time: v.currentTime, paused: v.paused, ready: v.readyState,
          tracks: v.srcObject?.getTracks().map((tr) => ({ kind: tr.kind, muted: tr.muted, state: tr.readyState })),
        }))),
      }));
    }
    throw error;
  } finally {
    await harness.teardown();
  }
}

async function groupIsolation() {
  const room = `bridge-isolation-${TOK}`;
  const g = await setupGroup('isolation', ['A', 'B', 'C']);
  const { harness, peers, urlFor, log } = g;
  const [a, b, c] = ['A', 'B', 'C'].map((r) => peers[r]);
  try {
    await joinPeer(a, urlFor('push', room), `A-iso-${TOK}`);
    await joinPeer(b, urlFor('view', room), `B-iso-${TOK}`);
    await joinPeer(c, urlFor('view', room), `C-iso-${TOK}`);
    await waitPeers(a.page, 2, 'A initial bridge peerCount 2');
    await waitPeers(b.page, 2, 'B direct peerCount 2');
    await waitPeers(c.page, 2, 'C initial bridge peerCount 2');
    await waitBridgeRoute(a, UUID.C, UUID.B, 'A->C initial via B');
    await waitBridgeRoute(c, UUID.A, UUID.B, 'C->A initial via B');
    const seedText = `iso-seed-${TOK}`;
    await expectMessage({ from: a, text: seedText, allPages: [a, b, c], readers: 2, label: 'isolation seed' });

    // A leaves the room; A<->C bridge and A's own PC/session state must clear.
    await a.page.locator('#leaveRoomBtn').click();
    await waitFor(async () => {
      const bt = await bridgeState(a.page);
      return bt.openDcs === 0 && bt.pcs.every((pc) => pc.connection !== 'connected');
    }, 'A room leave closes all PCs/DataChannels', 15000);
    await waitPeers(b.page, 1, 'B keeps only C after A leaves');
    await waitPeers(c.page, 1, 'C keeps only B after A leaves');
    for (const [who, p, keep] of [['B', b, UUID.C], ['C', c, UUID.B]]) {
      await waitFor(async () => {
        const rows = await memberRows(p.page);
        const bt = await bridgeState(p.page);
        if (rows.length !== 2 || !rows.some((r) => r.id === keep) || !rows.some((r) => r.id === p.uuid)) return null;
        const ghostPc = bt.pcs.some((pc) => pc.connection === 'connected' &&
          (pc.remotePeerId === UUID.A || pc.remotePage === UUID.A));
        return !ghostPc ? true : null;
      }, `${who} no A ghost PC/session after A leaves`, 15000);
    }
    await sleep(650);
    await waitPeers(b.page, 1, 'B keeps C only (stable)');
    await waitPeers(c.page, 1, 'C keeps B only (stable)');
    assert((await countText(b.page, seedText)) === 1 && (await countText(c.page, seedText)) === 1,
      'seed message duplicated/removed on B/C during A leave');

    // A re-enters the SAME room in the SAME document (epoch re-entry, no reload).
    const framesBeforeReentry = {
      A: await a.page.evaluate(() => window.__bridgeTest.bridgeFrameCount),
      B: await b.page.evaluate(() => window.__bridgeTest.bridgeFrameCount),
      C: await c.page.evaluate(() => window.__bridgeTest.bridgeFrameCount),
    };
    await a.page.evaluate((hash) => { window.location.hash = hash; },
      `push=${encodeURIComponent(room)}&signal=nostr`);
    await a.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 20000 });
    await waitPeers(a.page, 2, 'A reentered peerCount 2');
    await waitPeers(b.page, 2, 'B sees A and C after reentry');
    await waitPeers(c.page, 2, 'C sees A and B after reentry');
    await waitBridgeRoute(a, UUID.C, UUID.B, 'A->C re-bridged via B', { minFrames: framesBeforeReentry.A });
    await waitBridgeRoute(c, UUID.A, UUID.B, 'C->A re-bridged via B', { minFrames: framesBeforeReentry.C });
    await assertNoDirectConnected(a, UUID.C, 'post-reentry A->C');
    await assertNoDirectConnected(c, UUID.A, 'post-reentry C->A');
    for (const p of [a, b, c]) {
      const rows = await memberRows(p.page);
      const ids = rows.map((r) => r.id).sort();
      assert(ids.length === 3 && new Set(ids).size === 3 && ids.join(',') === [UUID.A, UUID.B, UUID.C].sort().join(','),
        `${p.role}: reentry ghost/duplicate member rows: ${JSON.stringify(rows)}`);
    }
    await waitFor(async () => (await countText(b.page, seedText)) === 1 && (await countText(c.page, seedText)) === 1,
      'old seed still exactly once on B/C after reentry', 15000);
    const freshText = `iso-after-${TOK}`;
    await expectMessage({ from: a, text: freshText, allPages: [a, b, c], readers: 2, label: 'post-reentry A->C' });
    await assertAllPageErrors(peers, 'isolation');
    log('PASS', 'room leave/reenter epoch isolation: old bridge session/PCs cleared, no ghost rows, re-bridged messages exact-once');
  } catch (error) {
    for (const p of Object.values(peers)) {
      console.error('BRIDGE_FAILURE', p.role, JSON.stringify({
        rows: await memberRows(p.page),
        state: await bridgeState(p.page),
        rtp: await rtpSnapshot(p.page),
        errors: p.pageErrors,
        videos: await p.page.locator('video').evaluateAll((videos) => videos.map((v) => ({
          tile: v.parentElement.id, time: v.currentTime, paused: v.paused, ready: v.readyState,
          tracks: v.srcObject?.getTracks().map((tr) => ({ kind: tr.kind, muted: tr.muted, state: tr.readyState })),
        }))),
      }));
    }
    throw error;
  } finally {
    await harness.teardown();
  }
}

async function groupDirect() {
  const room = `bridge-direct-${TOK}`;
  const g = await setupGroup('direct', ['A', 'B']);
  const { harness, peers, urlFor, log } = g;
  const [a, b] = ['A', 'B'].map((r) => peers[r]);
  try {
    await joinPeer(a, urlFor('push', room), `A-dir-${TOK}`);
    await joinPeer(b, urlFor('view', room), `B-dir-${TOK}`);
    await waitPeers(a.page, 1, 'A direct peerCount 1');
    await waitPeers(b.page, 1, 'B direct peerCount 1');
    await waitDirectCtrl(a, UUID.B, 'A direct ctrl to B');
    await waitDirectCtrl(b, UUID.A, 'B direct ctrl to A');
    for (const p of [a, b]) {
      const rows = await memberRows(p.page);
      const other = p.role === 'A' ? UUID.B : UUID.A;
      const row = rows.find((r) => r.id === other);
      assert(row && row.connection !== 'bridge' && !row.bridgeVia, `${p.role}: direct member row marked bridged: ${JSON.stringify(row)}`);
      const bt = await bridgeState(p.page);
      assert(!bt.pcs.some((pc) => pc.bridgeVia), `${p.role}: unexpected bridge PC on direct pair`);
    }
    await waitFileLanes(a.page, 4, 'A direct file lanes');
    await waitFileLanes(b.page, 4, 'B direct file lanes');
    const before = { A: await bridgeState(a.page), B: await bridgeState(b.page) };
    await sleep(5200); // past the 4s bridge-fallback window
    for (const p of [a, b]) {
      const after = await bridgeState(p.page);
      const rows = await memberRows(p.page);
      assert(after.pcsCreated === before[p.role].pcsCreated, `${p.role}: extra PCs allocated on healthy direct pair (${before[p.role].pcsCreated} -> ${after.pcsCreated})`);
      assert(!after.pcs.some((pc) => pc.bridgeVia), `${p.role}: bridge PC appeared after fallback window`);
      assert(rows.every((r) => r.connection !== 'bridge' && !r.bridgeVia), `${p.role}: member row bridged on direct pair: ${JSON.stringify(rows)}`);
      await waitPeers(p.page, 1, `${p.role} peers stable`);
      const direct = after.dcRecords.some((r) => r.label === 'ctrl' && r.state === 'open' && !r.bridgeVia &&
        r.remotePeerId === (p.role === 'A' ? UUID.B : UUID.A));
      assert(direct, `${p.role}: direct ctrl not open after fallback window`);
    }
    const text = `direct-${TOK}`;
    await expectMessage({ from: a, text, allPages: [a, b], readers: 1, label: 'direct two-peer chat' });
    await assertAllPageErrors(peers, 'direct');
    log('PASS', 'healthy two peers: no bridge route/PC/member bridge label or extra PCs after >4s; direct chat Read 1/1');
  } catch (error) {
    for (const p of Object.values(peers)) {
      console.error('BRIDGE_FAILURE', p.role, JSON.stringify({
        rows: await memberRows(p.page),
        state: await bridgeState(p.page),
        rtp: await rtpSnapshot(p.page),
        errors: p.pageErrors,
        videos: await p.page.locator('video').evaluateAll((videos) => videos.map((v) => ({
          tile: v.parentElement.id, time: v.currentTime, paused: v.paused, ready: v.readyState,
          tracks: v.srcObject?.getTracks().map((tr) => ({ kind: tr.kind, muted: tr.muted, state: tr.readyState })),
        }))),
      }));
    }
    throw error;
  } finally {
    await harness.teardown();
  }
}

// A logical endpoint ID alone could still describe a bridge. Require the
// native connection and the page that owns the remote DTLS SDP fingerprint.
function openRouteCtrl(state, remoteId, physicalId = remoteId, via = null) {
  return state.dcRecords.find((dc) => dc.label === 'ctrl' && dc.state === 'open' &&
    dc.remotePeerId === remoteId && dc.bridgeVia === via && state.pcs.some((pc) =>
      pc.id === dc.pcId && pc.connection === 'connected' && pc.remotePage === physicalId));
}

const isFileLane = (dc) => /^file-\d+$/.test(dc.label);
const signaledFileLanes = (state, ctrl) => state.dcRecords.filter((dc) =>
  isFileLane(dc) && dc.fileCtrlPcId === ctrl.pcId);
const nativeFileLanes = (state, physicalId) => state.dcRecords.filter((dc) =>
  isFileLane(dc) && state.pcs.some((pc) => pc.id === dc.pcId && pc.remotePage === physicalId));
const fileBytes = (lanes, field) => lanes.reduce((sum, dc) => sum + dc[field], 0);
const hasFourOpenLanes = (lanes) => lanes.filter((dc) => dc.state === 'open')
  .map((dc) => dc.label).sort().join(',') === 'file-0,file-1,file-2,file-3';

function assertChatPath(state, ctrl, id, sending, label) {
  for (const [type, dir] of [
    ['chat-message', sending ? 'out' : 'in'],
    ['chat-delivery-ack', sending ? 'in' : 'out'],
    ['chat-read-ack', sending ? 'in' : 'out'],
  ]) {
    assert(state.chatFrames.some((f) => f.pcId === ctrl.pcId && f.id === id && f.type === type && f.dir === dir),
      `${label}: missing ${dir} ${type} on ctrl PC ${ctrl.pcId}`);
  }
}

async function groupPromotion() {
  const room = `bridge-promotion-${TOK}`;
  const { harness, peers, urlFor, log } = await setupGroup('promotion', ['A', 'B', 'C'], { traceRoutes: true });
  const { A: a, B: b, C: c } = peers;
  const members = [a, b, c];
  const memberIds = members.map((p) => p.uuid).sort().join(',');
  async function directMesh() {
    const snapshots = await Promise.all(members.map(async (p) => {
      const [state, rows, count] = await Promise.all([bridgeState(p.page), memberRows(p.page), peerNum(p.page)]);
      return { p, state, rows, count, routes: {} };
    }));
    for (const { p, state, rows, count, routes } of snapshots) {
      if (count !== 2 || rows.map((row) => row.id).sort().join(',') !== memberIds ||
        rows.some((row) => row.bridgeVia || row.connection !== (row.id === p.uuid ? 'self' : 'direct')) ||
        state.openCtrlDcs !== 2 || state.dcRecords.filter((dc) => isFileLane(dc) && dc.state === 'open').length !== 8) return null;
      for (const other of members) {
        if (other === p) continue;
        const ctrl = openRouteCtrl(state, other.uuid);
        if (!ctrl || !hasFourOpenLanes(nativeFileLanes(state, other.uuid))) return null;
        // B previously had *two* file connections to each remote page. Its
        // remaining lanes must belong to the direct ctrl, not a relay leg.
        if (p === b && !hasFourOpenLanes(signaledFileLanes(state, ctrl))) return null;
        routes[other.role] = ctrl;
      }
    }
    return Object.fromEntries(snapshots.map(({ p, state, routes }) => [p.role, { state, routes }]));
  }

  try {
    await joinPeer(a, urlFor('push', room), `A-promote-${TOK}`);
    await joinPeer(b, urlFor('view', room), `B-promote-${TOK}`);
    await waitPeers(b.page, 1, 'B initially connected to A');
    await joinPeer(c, urlFor('view', room), `C-promote-${TOK}`);
    await Promise.all([
      waitBridgeRoute(a, c.uuid, b.uuid, 'A uses B to reach C'),
      waitBridgeRoute(c, a.uuid, b.uuid, 'C uses B to reach A'),
      ...members.map((p) => waitFileLanes(p.page, 8, `${p.role} file lanes before unblock`)),
    ]);
    const middle = await waitFor(async () => {
      const state = await bridgeState(b.page);
      const ingress = openRouteCtrl(state, null, a.uuid);
      const egress = openRouteCtrl(state, null, c.uuid);
      return ingress && egress && hasFourOpenLanes(signaledFileLanes(state, ingress)) &&
        hasFourOpenLanes(signaledFileLanes(state, egress)) ? { ingress, egress } : null;
    }, 'B has two native middle ctrl legs and their file lanes');
    const blockedChat = await expectMessage({ from: a, text: `promotion-bridged-${TOK}`, allPages: members, readers: 2, label: 'blocked A->C' });
    const beforeFile = await bridgeState(b.page);
    assertChatPath(beforeFile, middle.ingress, blockedChat.id, false, 'A-facing relay leg');
    assertChatPath(beforeFile, middle.egress, blockedChat.id, true, 'C-facing relay leg');
    const size = 4 * FILE_CHUNK_SIZE + 123;
    await sendAndDownloadFile(a, c, `promotion-bridged-${TOK}.bin`, size);
    const afterFile = await bridgeState(b.page);
    assert(fileBytes(signaledFileLanes(afterFile, middle.ingress), 'binIn') - fileBytes(signaledFileLanes(beforeFile, middle.ingress), 'binIn') >= size &&
      fileBytes(signaledFileLanes(afterFile, middle.egress), 'binOut') - fileBytes(signaledFileLanes(beforeFile, middle.egress), 'binOut') >= size,
    'blocked A->C download did not traverse both relay file legs');
    await Promise.all([assertNoDirectConnected(a, c.uuid, 'still blocked'), assertNoDirectConnected(c, a.uuid, 'still blocked')]);
    log('bridge', 'native B relay carried the chat, both receipts, and verified file bytes');

    // No reload, rejoin, or application signal: only allow real native ICE.
    const started = Date.now();
    const deadline = started + 70000;
    await Promise.all([a, c].map((p) => p.page.evaluate(() => { window.__bridgeTest.blockDirect = false; })));
    const promoted = await waitFor(directMesh, 'direct native mesh and relay teardown within 70s', deadline - Date.now());
    const elapsed = Date.now() - started;
    assert(elapsed <= 70000, `direct promotion took ${elapsed}ms`);
    log('direct', `promoted and closed middle ctrl/file lanes in ${elapsed}ms`);

    for (const [from, to] of [[a, c], [c, a]]) {
      const label = `direct ${from.role}->${to.role}`;
      const bubble = await expectMessage({ from, allPages: members, readers: 2, label, text: `promotion-${from.role}-${to.role}-${TOK}` });
      const [tx, rx] = await Promise.all([bridgeState(from.page), bridgeState(to.page)]);
      assertChatPath(tx, promoted[from.role].routes[to.role], bubble.id, true, label);
      assertChatPath(rx, promoted[to.role].routes[from.role], bubble.id, false, label);
    }
    const beforeDirect = await bridgeState(a.page);
    const name = `promotion-direct-${TOK}.bin`;
    const hash = await sendAndDownloadFile(c, a, name, size);
    const mesh = await directMesh();
    assert(mesh, 'mesh lost direct connectivity or regained relay/duplicate state after traffic');
    assert(fileBytes(nativeFileLanes(mesh.A.state, c.uuid), 'binIn') - fileBytes(nativeFileLanes(beforeDirect, c.uuid), 'binIn') >= size,
      'recovered C->A file bytes did not arrive on the direct file PC');
    await assertAllPageErrors(peers, 'promotion');
    log('PASS', `bidirectional direct chat and receipts; ${name} downloaded with SHA-256 ${hash}`);
  } catch (error) {
    for (const p of members) {
      const [rows, state] = await Promise.all([memberRows(p.page), bridgeState(p.page)]);
      console.error('PROMOTION_FAILURE', p.role, JSON.stringify({
        rows, pcs: state?.pcs, openChannels: state?.dcRecords.filter((dc) => dc.state === 'open'), errors: p.pageErrors,
      }));
    }
    throw error;
  } finally {
    await harness.teardown();
  }
}

// A real bridge handshake can race direct DTLS becoming connected before SCTP
// exposes ctrl. Exercise both endpoints' arbitration with the app's callbacks.
async function groupDirectRace() {
  const source = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  const lifecycle = ['directPeerOpen', 'syncPeerBridge', 'isPeerSessionEstablished'].map((name) => {
    const fn = source.match(new RegExp(`^      function ${name}\\(.*?^      }`, 'ms'));
    assert(fn, `missing peer lifecycle function ${name}`);
    return fn[0];
  }).join('\n');

  for (const initiator of [true, false]) {
    const [self, remote] = initiator ? [UUID.A, UUID.C] : [UUID.C, UUID.A];
    const via = UUID.B;
    const routeId = 'br_direct_race';
    const frames = [];
    const direct = {
      pc: { connectionState: 'connecting', close() { this.connectionState = 'closed'; } },
      dcCtrl: { readyState: 'connecting' },
    };
    const neighbor = { dcCtrl: { readyState: 'open', send: (raw) => frames.push(JSON.parse(raw)) } };
    const state = { peerId: self, mode: 'view', roomEpoch: 1, peers: new Map([[via, neighbor]]) };
    runInNewContext(`${lifecycle}\nsyncPeerBridge(true);`, {
      state, PeerBridge, PC_SECURITY_OPTIONS: {}, ICE_SERVERS: [], encodeCtrlFrame: JSON.stringify,
      RTCPeerConnection: class extends EventTarget {
        addTransceiver() {}
        createDataChannel() { return new EventTarget(); }
        close() {}
      },
      bindPeerSession(peerId, pc, dcCtrl, _direction, _negotiated, bridge) {
        state.peers.get(peerId)?.pc.close();
        state.peers.set(peerId, { pc, dcCtrl, bridge });
      },
    });
    const bridge = state.peerBridge;
    try {
      bridge.handle(via, { type: 'bridge-cap', from: via, neighbors: [remote], reply: 1 });
      if (initiator) bridge._createEndpointOfferRoute(remote, via, routeId);
      state.peers.set(remote, direct);
      direct.pc.connectionState = 'connected';
      bridge.handle(via, initiator
        ? { type: 'bridge-route-ready', from: via, routeId, target: remote }
        : { type: 'bridge-route-invite', from: remote, routeId, via });
      assert(state.peers.get(remote) === direct && direct.pc.connectionState === 'connected',
        `${initiator ? 'ready' : 'invite'} replaced the connected direct PC before ctrl opened`);
      const type = initiator ? 'bridge-route-terminate' : 'bridge-route-reject';
      const reason = initiator ? 'direct-up' : 'direct';
      assert(frames.some((msg) => msg.type === type && msg.routeId === routeId && msg.reason === reason),
        `${type} did not tell the relay to retire the competing route`);
    } finally { bridge.close(); }
  }
  console.log('PASS bridge negotiation cannot displace an established direct PC awaiting ctrl open');
}

// R13: stable routes restore the per-candidate consecutive-failure budget, but
// totalAttempts remains bounded. This exercises the real PeerBridge scheduler
// with one fixed candidate and deterministic endpoint activity.
async function groupRetry() {
  const bridge = new PeerBridge({ localId: UUID.A, send: () => true });
  bridge.updatePeers([UUID.B]);
  bridge.support.add(UUID.B);
  bridge.caps.set(UUID.B, { neighbors: new Set([UUID.C]) });
  bridge.discovery.set(UUID.C, {
    firstAt: Date.now(), candidates: [UUID.B], signature: UUID.B,
    attempts: new Map(), totalAttempts: 0, dormant: false,
    nextAt: Date.now(), timer: null, lastBridge: null,
  });

  const completeStableRoute = async (label) => {
    bridge._attemptBridge(UUID.C);
    const route = bridge._routeForRemote(UUID.C);
    assert(route, `${label}: route was not created`);
    route.state = 'active';
    route.pc = { connectionState: 'connected', close() {} };
    route.dc = { readyState: 'open' };
    bridge._armEndpointStabilityTimer(route);
    await sleep(4100);
    const obs = bridge.discovery.get(UUID.C);
    assert(obs && !obs.attempts.has(UUID.B), `${label}: stable route did not restore candidate budget`);
    bridge._failEndpointRoute(route, 'ctrl-closed', { notifyVia: false, rediscover: true });
    await sleep(600);
  };

  await completeStableRoute('first stable route');
  await completeStableRoute('second stable route');
  const obs = bridge.discovery.get(UUID.C);
  const third = bridge._routeForRemote(UUID.C);
  assert(third && !obs.dormant, 'third route did not rebuild after two stable disconnects');
  assert(obs.totalAttempts === 3, `stable retries exceeded bounded total budget: ${obs.totalAttempts}`);
  assert(obs.attempts.get(UUID.B) === 1, 'third route did not consume one fresh candidate attempt');
  bridge.close();
  console.log('PASS R13 stable route retry budget');
}

// R14: deterministic RTC queue pressure, using the real relay negotiation,
// ctrl serialization, lane handlers and teardown (no browser/network timing).
async function groupFileIsolation() {
  class Channel {
    constructor(label) {
      this.label = label;
      this.readyState = 'open';
      this.bufferedAmount = 0;
      this.sent = [];
    }
    send(data) {
      assert(this.readyState === 'open', 'send on a closed file lane');
      this.sent.push(data);
    }
    close() { this.readyState = 'closed'; this.onclose?.(); }
  }
  class Connection {
    constructor() {
      this.connectionState = 'connected';
      this.signalingState = 'stable';
      this.listeners = new Map();
      this.channels = [];
    }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    createDataChannel(label) {
      const dc = new Channel(label);
      this.channels.push(dc);
      return dc;
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\n' }; }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    }
    close() {
      this.connectionState = this.signalingState = 'closed';
      for (const dc of this.channels) dc.close();
      this.listeners.get('connectionstatechange')?.();
    }
  }
  const frames = (dc) => dc.sent.filter((raw) => typeof raw === 'string').map((raw) => JSON.parse(raw));
  const deliver = async (bridge, route, side, msg) => {
    route[side].dc.onmessage({ data: JSON.stringify(msg) });
    await route.ctrlChain;
  };
  const openFile = async (bridge, route) => {
    await bridge._handleFileOffer(route, 'high', { type: 'file-pc-offer', sdp: 'v=0\r\n', sup: 'fa1' });
    const file = route.file;
    await bridge._handleFileAnswer(route, 'low', { type: 'file-pc-answer', sdp: 'v=0\r\n' });
    for (let lane = 0; lane < 4; lane++) {
      const dc = new Channel('file-' + lane);
      file.pcOffer.channels.push(dc);
      file.pcOffer.listeners.get('datachannel')({ channel: dc });
      dc.onopen();
    }
    assert(file.ready, 'file negotiation did not open all four lanes on both legs');
    return file;
  };
  const chat = { type: 'chat-message', v: 1, id: 'r14-chat', from: UUID.A, ts: 1, kind: 'text', name: 'A', text: 'still connected' };
  const cases = [
    ...['low', 'high'].flatMap((side) => [63, 64, 65].map((n) => ({ name: `${side}-${n}-frames`, side, n, overflow: n === 65 }))),
    ...[-9, 0, 9].map((extra) => ({ name: `8MiB${extra >= 0 ? '+' : ''}${extra}`, extra, overflow: extra > 0 })),
  ];
  for (const test of cases) {
    const outer = [];
    const bridge = new PeerBridge({ localId: UUID.B, createPeerConnection: () => new Connection(), send: (id, msg) => { outer.push(msg); return true; } });
    bridge.directOpen = new Set([UUID.A, UUID.C, UUID.D]);
    const route = bridge._createBridgeRoute(UUID.A, UUID.C, 'r14-route');
    const other = bridge._createBridgeRoute(UUID.A, UUID.D, 'r14-other');
    for (const r of [route, other]) {
      for (const side of ['low', 'high']) {
        r[side].pc = new Connection();
        bridge._attachBridgeCtrl(r, side, new Channel('ctrl'));
      }
      r.voice = { closed: false, timers: new Set(), low: { pc: new Connection() }, high: { pc: new Connection() } };
    }
    try {
      const file = await openFile(bridge, route);
      const oldPcs = [file.pcOffer, file.pcAnswer];
      await deliver(bridge, route, 'high', { type: 'file-meta', seq: 11 });
      await deliver(bridge, route, 'low', { type: 'file-accept', seq: 11 });
      await deliver(bridge, route, 'low', { type: 'file-meta', seq: 22 });
      await deliver(bridge, route, 'high', { type: 'file-accept', seq: 22 });
      for (const map of [file.lanesOffer, file.lanesAnswer]) {
        for (const dc of map.values()) dc.bufferedAmount = 2 * 1024 * 1024;
      }
      const oldLane = file.lanesOffer.get(0);
      const lateMessage = oldLane.onmessage;
      const expected = new Map();
      const enqueue = (side, lane, size) => {
        const map = side === file.offerSide ? file.lanesOffer : file.lanesAnswer;
        const target = side === file.offerSide ? file.lanesAnswer : file.lanesOffer;
        const buf = new ArrayBuffer(size);
        new DataView(buf).setUint32(0, side === 'high' ? 11 : 22, true);
        const dc = target.get(lane);
        if (!expected.has(dc)) expected.set(dc, []);
        expected.get(dc).push(buf);
        map.get(lane).onmessage({ data: buf });
      };
      if (test.n) {
        for (let i = 0; i < test.n; i++) enqueue(test.side, 0, 9);
      } else {
        // Both directions and all lanes share the 8MiB bound, not a lane-local cap.
        for (let i = 0; i < 128; i++) {
          enqueue(i % 2 ? 'high' : 'low', Math.floor(i / 2) % 4,
            i === 127 && test.extra < 0 ? 65536 + test.extra : 65536);
        }
        if (test.extra > 0) enqueue('high', 0, test.extra);
      }
      if (!test.overflow) {
        assert(!file.failed && !route.closed, `${test.name}: legal queue was terminated`);
        for (const dc of [...file.lanesOffer.values(), ...file.lanesAnswer.values()]) {
          dc.bufferedAmount = 0;
          dc.onbufferedamountlow();
        }
        assert(file.qBytes === 0, `${test.name}: legal queue did not drain`);
        for (const [dc, packets] of expected) {
          assert(dc.sent.length === packets.length && dc.sent.every((buf, i) => buf === packets[i]), `${test.name}: drain lost/reordered/copied packets`);
        }
        await deliver(bridge, route, 'low', { type: 'file-done-ack', seq: 11 });
        assert(frames(route.high.dc).some((msg) => msg.type === 'file-done-ack' && msg.seq === 11), `${test.name}: valid completion receipt was lost`);
      } else {
        assert(file.failed && route.file === null && oldPcs.every((pc) => pc.connectionState === 'closed'), `${test.name}: file transport did not fail`);
        assert(file.qBytes === 0 && [...expected.keys()].every((dc) => dc.sent.length === 0), `${test.name}: failed chunks escaped`);
        for (const [sender, seq] of [['high', 11], ['low', 22]]) {
          const receiver = sender === 'high' ? 'low' : 'high';
          assert(frames(route[sender].dc).some((msg) => msg.type === 'file-reject' && msg.seq === seq), `${test.name}: sender was not notified`);
          assert(frames(route[receiver].dc).some((msg) => msg.type === 'file-abort' && msg.seq === seq), `${test.name}: receiver was not notified`);
        }
        const next = await openFile(bridge, route);
        await deliver(bridge, route, 'high', { type: 'file-meta', seq: 12 });
        await deliver(bridge, route, 'low', { type: 'file-accept', seq: 12 });
        const before = route.high.dc.sent.length;
        await deliver(bridge, route, 'low', { type: 'file-done-ack', seq: 11 });
        assert(route.high.dc.sent.length === before, `${test.name}: stale receipt escaped into replacement`);
        const oldPacket = new ArrayBuffer(9);
        new DataView(oldPacket).setUint32(0, 11, true);
        lateMessage({ data: oldPacket });
        assert(next.qBytes === 0 && next.lanesAnswer.get(0).sent.length === 0, `${test.name}: old binary contaminated replacement`);
        const packet = new ArrayBuffer(9);
        new DataView(packet).setUint32(0, 12, true);
        next.lanesOffer.get(0).onmessage({ data: packet });
        assert(next.lanesAnswer.get(0).sent.at(-1) === packet, `${test.name}: replacement file could not forward bytes`);
        await deliver(bridge, route, 'low', { type: 'file-done-ack', seq: 12 });
        assert(frames(route.high.dc).at(-1).type === 'file-done-ack', `${test.name}: replacement file could not complete`);
      }
      await deliver(bridge, route, 'low', chat);
      await deliver(bridge, route, 'high', { type: 'voice-state', state: 'live' });
      await deliver(bridge, other, 'low', chat);
      for (const r of [route, other]) {
        assert(!r.closed && frames(r.high.dc).some((msg) => msg.type === 'chat-message'), `${test.name}: chat route interrupted`);
        assert(!r.voice.closed && ['low', 'high'].every((side) => r[side].dc.readyState === 'open' && r[side].pc.connectionState === 'connected' && r.voice[side].pc.connectionState === 'connected'), `${test.name}: ctrl/main media/voice interrupted`);
      }
      assert(frames(route.low.dc).at(-1).type === 'voice-state' && outer.length === 0, `${test.name}: unrelated route management/voice changed`);
    } finally { bridge.close(); }
  }

  // An old done/ack already queued behind ctrl backpressure cannot escape on
  // drain; ctrl work serialized before the failure must not create new files.
  const outer = [];
  const bridge = new PeerBridge({ localId: UUID.B, createPeerConnection: () => new Connection(), send: (id, msg) => { outer.push(msg); return true; } });
  bridge.directOpen = new Set([UUID.A, UUID.C]);
  const route = bridge._createBridgeRoute(UUID.A, UUID.C, 'r14-fence');
  for (const side of ['low', 'high']) bridge._attachBridgeCtrl(route, side, new Channel('ctrl'));
  try {
    const file = await openFile(bridge, route);
    await deliver(bridge, route, 'high', { type: 'file-meta', seq: 31 });
    route.high.dc.bufferedAmount = 1024 * 1024;
    await deliver(bridge, route, 'low', { type: 'file-done-ack', seq: 31 });
    await deliver(bridge, route, 'low', chat);
    route.high.dc.onmessage({ data: JSON.stringify({ type: 'file-meta', seq: 32 }) });
    bridge._failFileGeneration(route, file, 'file-backpressure');
    await route.ctrlChain;
    route.high.dc.bufferedAmount = 0;
    route.high.dc.onbufferedamountlow();
    assert(!frames(route.high.dc).some((msg) => msg.type === 'file-done-ack'), 'buffered old receipt survived failure');
    assert(frames(route.high.dc).some((msg) => msg.type === 'chat-message'), 'buffered chat was dropped with old file ctrl');
    assert(!frames(route.low.dc).some((msg) => msg.type === 'file-meta' && msg.seq === 32), 'serialized old metadata survived failure');
    assert(frames(route.high.dc).some((msg) => msg.type === 'file-reject' && msg.seq === 32), 'serialized old metadata did not fail explicitly');
    const next = await openFile(bridge, route);
    await deliver(bridge, route, 'high', { type: 'file-meta', seq: 31 });
    assert(frames(route.high.dc).at(-1).type === 'file-reject', 'old seq was adopted by replacement');
    // If either file PC cannot be closed, integrity takes priority over isolation.
    next.pcOffer.close = () => { throw new Error('injected close failure'); };
    bridge._failFileGeneration(route, next, 'file-backpressure');
    assert(route.closed && outer.filter((msg) => msg.type === 'bridge-route-terminate').length === 2, 'unsafe isolation did not terminate both endpoints');
  } finally { bridge.close(); }
  console.log('PASS R14 file-only queue isolation: frame/byte boundaries, drain, explicit failure, rebuild, stale work and whole-route fallback');
}

const GROUPS = { core: groupCore, recovery: groupRecovery, isolation: groupIsolation, direct: groupDirect, promotion: groupPromotion, 'direct-race': groupDirectRace, retry: groupRetry, 'file-isolation': groupFileIsolation };
const argv = process.argv.slice(2).map((x) => x.replace(/^--group=/, '')).filter((x) => x !== '--all');
const selected = argv.length ? argv : Object.keys(GROUPS);
for (const name of selected) {
  if (!GROUPS[name]) { console.error(`unknown group: ${name} (choose ${Object.keys(GROUPS).join(', ')})`); process.exit(2); }
}
let failed = 0;
const tAll = Date.now();
for (const name of selected) {
  try {
    await GROUPS[name]();
  } catch (e) {
    failed++;
    console.error(`FAIL [${name}]`, e && (e.stack || e.message || e));
  }
}
console.log(`[all ${((Date.now() - tAll) / 1000).toFixed(1)}s] ${failed ? `${failed} group(s) failed` : `PASS ${selected.join(', ')}`}`);
process.exit(failed ? 1 : 0);
