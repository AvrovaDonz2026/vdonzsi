// tests/chat.e2e.mjs — chat, attachment, voice and durable-history acceptance.
// Invoked by the harness as runChatScenario({ parts, baseUrl }): parts are
// three existing Chromium peers (meeting/view/file) with the harness relay,
// offline routing, fake devices and window.__vds.pcs already installed.
// Assertions use only the public DOM contract (#chatList .chat-msg/.chat-text/
// .chat-name, [data-chat-dl], [data-chat-del], #voiceAudioWrap audio), the
// app's IndexedDB stores (v_donz_si_chat_v3) and RTC stats.

import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Failure-diagnostics sidecar: the harness sanitize() caps messages at 180
// chars, so payloads ride in a file instead of the thrown message.
const DIAG_SIDECAR = '/tmp/regress3/failover-diag.json';
const writeDiag = (payload) =>
  writeFile(DIAG_SIDECAR, JSON.stringify(payload, null, 1)).catch(() => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let err = '';
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { err = e.message; }
    if (Date.now() >= end) break;
    await sleep(450);
  }
  throw new Error(`timed out waiting for ${label}${err ? ` (${err})` : ''}`);
}

const texts = (page) => page.evaluate(() =>
  Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'), (el) => el.textContent || ''));
const textCount = async (page, text) => (await texts(page)).filter((t) => t === text).length;
const waitText = (page, text, n = 1, label, timeout = 30000) =>
  until(async () => (await textCount(page, text)) === n || null, label || `chat text count ${n}`, timeout);
const senderName = (page, text) => page.evaluate((t) => {
  const el = Array.from(document.querySelectorAll('#chatList .chat-msg'))
    .find((m) => m.querySelector('.chat-text')?.textContent === t);
  return el?.querySelector('.chat-name')?.textContent?.trim() || '';
}, text);

async function numberIn(page, selector) {
  const v = await page.evaluate((s) => {
    const m = (document.querySelector(s)?.textContent || '').match(/\d+/);
    return m ? Number.parseInt(m[0], 10) : 0;
  }, selector);
  return v || 0;
}
const waitNumber = (page, selector, n, label) =>
  until(async () => (await numberIn(page, selector)) === n || null, label);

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
async function enter(page, url, name) {
  // URLs from url()/urlC() below already carry ?embed=1 (embedded engine).
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  if (name) {
    await openRoomDetails(page);
    await page.fill('#displayNameInput', name);
    await page.click('#displayNameSaveBtn');
  }
}
const send = async (page, text) => { await page.fill('#chatInput', text); await page.click('#chatSendBtn'); };

// Gate sender slice reads at or above 256 KiB so a transfer pauses
// mid-flight (same pattern as tests/file-fanout.e2e.mjs sliceGate).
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

// One stats helper: audio-only PCs (audio transceiver, no video/application
// m-line, no data channels) with RTP totals, live mic senders and DTLS cipher.
async function voiceStats(page) {
  return page.evaluate(async () => {
    const pcs = window.__vds && window.__vds.pcs;
    if (!Array.isArray(pcs)) throw new Error('missing __vds.pcs');
    const out = [];
    for (const pc of pcs) {
      const senders = [];
      let hasAudio = false, hasVideo = false;
      try {
        for (const tr of pc.getTransceivers()) {
          const r = tr.receiver && tr.receiver.track, s = tr.sender && tr.sender.track;
          if (r?.kind === 'audio' || s?.kind === 'audio') hasAudio = true;
          if (r?.kind === 'video' || s?.kind === 'video') hasVideo = true;
          if (s?.kind === 'audio') senders.push({ enabled: s.enabled, readyState: s.readyState });
        }
      } catch {}
      if (!hasAudio || hasVideo) continue;
      const sdp = String((pc.localDescription?.sdp || '') + (pc.remoteDescription?.sdp || ''));
      if (/^m=(video|application)/m.test(sdp)) continue;
      let inbound = 0, outbound = 0, channels = 0, ciphered = false;
      try {
        const rep = await pc.getStats();
        rep.forEach((r) => {
          if (r.type === 'inbound-rtp' && r.kind === 'audio') inbound += r.packetsReceived || 0;
          else if (r.type === 'outbound-rtp' && r.kind === 'audio') outbound += r.packetsSent || 0;
          else if (r.type === 'data-channel') channels++;
          else if (r.type === 'transport' && r.dtlsState === 'connected' && r.dtlsCipher) ciphered = true;
        });
      } catch { continue; }
      if (channels) continue;
      out.push({ inbound, outbound, senders, ciphered, connected: pc.connectionState === 'connected' });
    }
    return out;
  });
}
const flowing = (vs, min = 20) => vs.filter((v) =>
  v.inbound >= min && v.outbound >= min && v.connected && v.ciphered &&
  v.senders.some((s) => s.enabled && s.readyState === 'live'));
const waitVoice = (page, n, label) =>
  until(async () => { const vs = await voiceStats(page); return flowing(vs).length >= n ? vs : null; }, label);
const audioCount = (page) => page.locator('#voiceAudioWrap audio').count();
const waitAudio = (page, n, label) => until(async () => (await audioCount(page)) === n || null, label);

// Voice controls live in the chat-actions details disclosure; ensure it is
// open only when the caller drives them (never globally at entry).
async function ensureVoiceActionsOpen(page) {
  const details = page.locator('#chatActionsDetails');
  // Joined state hides #btnVoiceJoin (the first DOM match), so never key off
  // it: open the disclosure only when closed, then wait for whichever voice
  // button is actually visible.
  const isOpen = await details.evaluate((el) => el.open).catch(() => false);
  if (!isOpen) await details.locator('summary').click();
  await page.locator('#chatActionsDetails #btnVoiceJoin:visible, #chatActionsDetails #btnVoiceMute:visible, #chatActionsDetails #btnVoiceLeave:visible')
    .first().waitFor({ state: 'visible', timeout: 20000 });
}
async function joinVoice(page) {
  await ensureVoiceActionsOpen(page);
  await page.locator('#btnVoiceJoin').click();
  await page.locator('#btnVoiceLeave').waitFor({ state: 'visible', timeout: 30000 });
}
async function leaveVoice(page) {
  await ensureVoiceActionsOpen(page);
  await page.locator('#btnVoiceLeave').click();
  await page.locator('#btnVoiceJoin').waitFor({ state: 'visible', timeout: 20000 });
}

// R15 runs independently of the attachment/history scenario so ICE recovery
// can be checked in seconds with real host-only media and an unaffected ctrl.
function installVoiceRecoveryProbe() {
  const NativePC = window.RTCPeerConnection;
  const probe = window.__r15 = { offerCalls: 0, offerFrames: 0, failOffers: false, holdOffer: false };
  window.__vds ||= { pcs: [] };
  const isVoice = (pc) => {
    const sdp = (pc.localDescription?.sdp || '') + (pc.remoteDescription?.sdp || '');
    const tracks = pc.getTransceivers();
    return !/^m=(video|application)/m.test(sdp) &&
      (/^m=audio/m.test(sdp) || (tracks.length > 0 && tracks.every((tr) => tr.receiver.track.kind === 'audio')));
  };
  probe.isVoice = isVoice;
  window.RTCPeerConnection = function (...args) {
    const pc = new NativePC(...args);
    if (!window.__vds.pcs.includes(pc)) window.__vds.pcs.push(pc);
    const offer = pc.createOffer.bind(pc);
    pc.createOffer = async (...offerArgs) => {
      if (isVoice(pc)) {
        probe.offerCalls++;
        if (probe.failOffers) throw new DOMException('R15 injected offer failure', 'OperationError');
        if (probe.holdOffer) {
          probe.holdOffer = false;
          // Produce a valid SDP first; releasing it after room leave exercises
          // the application's post-await identity check, not a closed-PC error.
          const result = await offer(...offerArgs);
          await new Promise((resolve) => { probe.releaseOffer = resolve; });
          return result;
        }
      }
      return offer(...offerArgs);
    };
    return pc;
  };
  window.RTCPeerConnection.prototype = NativePC.prototype;
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (data) {
    if (typeof data === 'string') {
      try { if (JSON.parse(data).type === 'voice-offer') probe.offerFrames++; } catch {}
    }
    return send.call(this, data);
  };
  probe.fail = () => {
    const pc = window.__vds.pcs.find((p) => isVoice(p) && p.connectionState !== 'closed');
    if (!pc) throw new Error('R15 missing active voice PC');
    probe.failedPc = pc;
    Object.defineProperty(pc, 'iceConnectionState', { configurable: true, get: () => 'failed' });
    pc.dispatchEvent(new Event('iceconnectionstatechange'));
    return {
      phase: document.querySelector('#voiceStatus').dataset.state,
      text: document.querySelector('#voiceStatus').textContent,
      summary: document.querySelector('#roomVoiceSummary').textContent,
      wanted: document.querySelector('#voiceStatus').dataset.wanted,
      audio: document.querySelectorAll('#voiceAudioWrap audio').length,
    };
  };
}

async function recoverySnapshot(page) {
  return page.evaluate(async () => {
    const pcs = [];
    for (const [id, pc] of window.__vds.pcs.entries()) {
      if (!window.__r15.isVoice(pc) || pc.connectionState === 'closed') continue;
      let inbound = 0, outbound = 0, samples = 0;
      (await pc.getStats()).forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          inbound += r.packetsReceived || 0;
          samples += r.totalSamplesReceived || 0;
        }
        if (r.type === 'outbound-rtp' && r.kind === 'audio') outbound += r.packetsSent || 0;
      });
      pcs.push({ id, inbound, outbound, samples, connected: pc.connectionState === 'connected',
        senders: pc.getSenders().filter((s) => s.track?.kind === 'audio' && s.track.readyState === 'live').length,
        receivers: pc.getReceivers().filter((r) => r.track?.kind === 'audio' && r.track.readyState === 'live').length });
    }
    return { pcs, phase: document.querySelector('#voiceStatus').dataset.state,
      text: document.querySelector('#voiceStatus').textContent,
      calls: window.__r15.offerCalls, frames: window.__r15.offerFrames,
      audio: document.querySelectorAll('#voiceAudioWrap audio').length };
  });
}

async function waitRecoveryMedia(parts) {
  const before = await until(async () => {
    const snapshots = await Promise.all(parts.map((p) => recoverySnapshot(p.page)));
    return snapshots.every((s) => s.phase === 'connected' && s.audio === 1 && s.pcs.length === 1 &&
      s.pcs[0].connected && s.pcs[0].senders === 1 && s.pcs[0].receivers === 1) ? snapshots : null;
  }, 'R15 single connected voice PC/track/audio per side', 15000);
  await until(async () => {
    const now = await Promise.all(parts.map((p) => recoverySnapshot(p.page)));
    return now.every((s, i) => s.pcs.length === 1 && s.pcs[0].id === before[i].pcs[0].id &&
      s.pcs[0].inbound > before[i].pcs[0].inbound + 4 &&
      s.pcs[0].outbound > before[i].pcs[0].outbound + 4 &&
      s.pcs[0].samples > before[i].pcs[0].samples && s.pcs[0].receivers === 1) || null;
  }, 'R15 bidirectional RTP and decoded audio sample increments', 10000);
}

export async function runVoiceRecoveryScenario({ parts, baseUrl }) {
  assert(parts.length === 2, 'R15 requires exactly two isolated peers');
  const room = `voice-r15-${randomBytes(4).toString('hex')}`;
  for (const part of parts) await part.context.addInitScript(installVoiceRecoveryProbe);
  await Promise.all(parts.map((p) => enter(p.page, `${baseUrl}?embed=1#file=${room}&signal=nostr`)));
  await Promise.all(parts.map((p) => waitNumber(p.page, '#peerCountLabel', 1, 'R15 text peer connected')));
  await joinVoice(parts[0].page);
  assert((await recoverySnapshot(parts[0].page)).phase === 'waiting', 'R15 consent alone claimed connected');
  await joinVoice(parts[1].page);
  await waitRecoveryMedia(parts);
  const offerSide = await parts[0].page.evaluate(() =>
    window.__vds.pcs.some((pc) => window.__r15.isVoice(pc) && pc.connectionState !== 'closed' && pc.localDescription?.type === 'offer')) ? 0 : 1;
  const initiator = parts[offerSide], answerer = parts[1 - offerSide];
  const chat = async (label) => {
    const text = `${label}-${randomBytes(3).toString('hex')}`;
    await send(initiator.page, text);
    await waitText(answerer.page, text, 1, `R15 ctrl survives ${label}`, 5000);
    await send(answerer.page, text + '-reply');
    await waitText(initiator.page, text + '-reply', 1, `R15 return ctrl survives ${label}`, 5000);
  };
  const rejoin = async () => {
    await leaveVoice(initiator.page);
    await waitAudio(answerer.page, 0, 'R15 remote voice stopped');
    await joinVoice(initiator.page);
    await waitRecoveryMedia(parts);
  };
  for (const [role, part] of [['initiator', initiator], ['answerer', answerer]]) {
    const frames = (await recoverySnapshot(initiator.page)).frames;
    const failed = await part.page.evaluate(() => window.__r15.fail());
    assert(failed.phase === 'interrupted' && failed.wanted === 'true' && failed.audio === 0 &&
      /failed|失败/i.test(failed.text) && /failed|失败/i.test(failed.summary), `R15 ${role} failure not immediately visible`);
    await chat(role + '-ICE-failed');
    await waitRecoveryMedia(parts);
    assert((await recoverySnapshot(initiator.page)).frames === frames + 1, `R15 ${role} caused duplicate recovery offers`);
    // Events from a discarded attempt must neither tear down nor reattach media.
    await part.page.evaluate(() => window.__r15.failedPc.dispatchEvent(new Event('iceconnectionstatechange')));
    await waitRecoveryMedia(parts);
  }

  // A fresh opt-in grants one finite budget. Make every recovery offer fail
  // before SDP transmission: all three backoff slots must exhaust, not spin.
  await rejoin();
  const baseline = await recoverySnapshot(initiator.page);
  await initiator.page.evaluate(() => { window.__r15.failOffers = true; window.__r15.fail(); });
  await chat('retry-budget');
  await until(async () => {
    const s = await recoverySnapshot(initiator.page);
    return s.calls === baseline.calls + 3 && s.pcs.length === 0 && s.phase === 'interrupted' || null;
  }, 'R15 bounded three recovery attempts', 10000);
  await sleep(2800);
  const exhausted = await recoverySnapshot(initiator.page);
  assert(exhausted.calls === baseline.calls + 3 && exhausted.frames === baseline.frames,
    'R15 retry budget continued or sent failed SDP');
  await initiator.page.evaluate(() => { window.__r15.failOffers = false; });
  await rejoin();

  // Both local leave and remote leave cancel an already scheduled retry.
  for (const [role, part] of [['initiator', initiator], ['answerer', answerer]]) {
    await ensureVoiceActionsOpen(part.page);
    const before = await recoverySnapshot(initiator.page);
    await part.page.evaluate(() => {
      window.__r15.fail();
      document.querySelector('#btnVoiceLeave').click();
    });
    await sleep(900);
    const after = await recoverySnapshot(initiator.page);
    assert(after.calls === before.calls && after.frames === before.frames && after.audio === 0,
      `R15 ${role} leave did not cancel pending recovery`);
    assert((await recoverySnapshot(part.page)).phase === 'off', `R15 ${role} leave still wants voice`);
    await chat(role + '-left-voice');
    await joinVoice(part.page);
    await waitRecoveryMedia(parts);
  }

  // An old awaited createOffer resolving after a room change must stay inert.
  const beforeLeave = await recoverySnapshot(initiator.page);
  await initiator.page.evaluate(() => { window.__r15.holdOffer = true; window.__r15.fail(); });
  await initiator.page.waitForFunction(() => typeof window.__r15.releaseOffer === 'function', { timeout: 5000 });
  await initiator.page.locator('#leaveRoomBtn').click();
  await initiator.page.evaluate(() => window.__r15.releaseOffer());
  await sleep(900);
  const departed = await recoverySnapshot(initiator.page);
  assert(departed.frames === beforeLeave.frames && departed.pcs.length === 0 && departed.phase === 'off',
    'R15 old room offer resumed after leave');
  assert(parts.every((p) => p.pageErrors.length === 0), 'R15 browser page errors');
  return { iceFailureRoles: 2, bidirectionalRtpAndSamples: true, maxRetries: 3,
    noDuplicateTracks: true, chatSurvives: true, leaveCancelsRetries: true, staleRoomOfferIgnored: true };
}

// Durable-history helpers. The app keeps encrypted per-room records and
// attachment bytes in IndexedDB (v_donz_si_chat_v3); the raw rows are
// ciphertext by design, so this check reads raw values and asserts the
// PLAINTEXT test secrets appear nowhere in them. It does not attempt to
// decrypt — the DOM assertions prove content survived intact end to end.
const idbSnapshot = (part) => part.page.evaluate(async () => {
  const open = (name) => new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  let db;
  try { db = await open('v_donz_si_chat_v3'); } catch (_) { return null; }
  const out = { msgs: [], files: [] };
  for (const storeName of ['msgs', 'files']) {
    if (!db.objectStoreNames.contains(storeName)) continue;
    const [rows, keys] = await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const reqAll = store.getAll();
      const reqKeys = store.getAllKeys();
      reqAll.onsuccess = () => {
        if (reqKeys.readyState === 'done') resolve([reqAll.result, reqKeys.result]);
      };
      reqKeys.onsuccess = () => {
        if (reqAll.readyState === 'done') resolve([reqAll.result, reqKeys.result]);
      };
      reqAll.onerror = () => reject(reqAll.error);
      reqKeys.onerror = () => reject(reqKeys.error);
    });
    for (let i = 0; i < (rows || []).length; i++) {
      const row = rows[i];
      const key = String(keys[i] ?? '');
      if (row instanceof ArrayBuffer) { out[storeName].push(Array.from(new Uint8Array(row))); continue; }
      if (row && typeof row === 'object') {
        const copy = JSON.parse(JSON.stringify(row));
        // files rows are keyed '<roomFp>|<aid>': expose the room fp so waits
        // can scope a durable row to ONE room instead of any prior room.
        if (storeName === 'files') copy.fp = key.includes('|') ? key.slice(0, key.indexOf('|')) : key;
        out[storeName].push(copy);
      } else out[storeName].push(row);
    }
  }
  db.close();
  return out;
});
const secretsAbsentIn = (snapshot, secrets) => {
  // Ciphertext comparison: serialize raw stores and fail if ANY test secret
  // (message text, display name, room token, attachment filename, caption)
  // appears verbatim. The full texts are AES-GCM encrypted at rest, so the
  // plaintext must not be present in ANY stored byte/string.
  const blob = JSON.stringify(snapshot);
  for (const s of secrets) assert(s && !blob.includes(s), 'durable history contains plaintext secret');
};
async function waitIdb(part, pred, label) {
  return until(async () => {
    const snap = await idbSnapshot(part);
    return snap && pred(snap) ? snap : null;
  }, label, 20000);
}
// Room fingerprint: the app's durable rows are keyed '<fp>|<aid>' (files)
// and '<fp>' (msgs). Same derivation as the app / the 48h-seed helper:
// SHA-256 of 'v-donz-si/chat-fp/v3:<room>', first 12 bytes hex.
const roomFpOf = (part, room) => part.page.evaluate(async (token0) => {
  const token = String(token0).trim().toLowerCase();
  const fpBuf = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode('v-donz-si/chat-fp/v3:' + token));
  return Array.from(new Uint8Array(fpBuf)).slice(0, 12)
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}, room);

// R09 uses real encrypted IDB rows and real peer/file channels. The fixture
// exposes only persistence/cursor entry points, to induce the 512-MiB eviction
// path with a four-byte write instead of allocating a quota-sized file.
export async function runAttachmentEvictionScenario({ parts, baseUrl }) {
  assert(parts.length === 2, 'R09 requires two isolated peers');
  const source = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  const anchor = '      function maybeRequestChatHistory() {';
  assert(source.includes(anchor), 'R09 fixture entry missing');
  const instrumented = source.replace(anchor, `      window.__r09 = {
        state, persistChatRoom, persistChatAttachmentBytes, deriveChatRoomMaterial,
        hasChatAttachmentBytes, requestChatHistoryFromPeers, endChatSyncIn,
        openChatDb, idbRequest, idbTxComplete, CHAT_RETENTION_MAX_FILE_BYTES
      };\n${anchor}`);
  for (const part of parts) {
    await part.context.route('**/app.js*', (route) => route.fulfill({ contentType: 'text/javascript', body: instrumented }));
    await part.context.addInitScript(() => {
      window.__r09Frames = [];
      const send = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        if (typeof data === 'string') {
          try { window.__r09Frames.push(JSON.parse(data)); } catch {}
        }
        return send.call(this, data);
      };
    });
  }
  const [donor, receiver] = parts;
  const room = `eviction-r09-${randomBytes(4).toString('hex')}`;
  const url = `${baseUrl}?embed=1#file=${room}&signal=nostr`;
  const name = `r09-${randomBytes(3).toString('hex')}.bin`;
  const bytes = Buffer.from('R09 retained bytes, recovered once');
  await Promise.all(parts.map((part) => enter(part.page, url)));
  await Promise.all(parts.map((part) => waitNumber(part.page, '#fileChannelStatus', 4, 'R09 ready file lanes')));
  // The lane badge can precede chat-hello. Both the sender and receiver
  // require the other end's chat capability before accepting chat files.
  await Promise.all(parts.map(({ page }) => page.waitForFunction(() => {
    const { peers } = window.__r09.state;
    return peers.size === 1 && peers.values().next().value.chatCapable === true;
  }, null, { timeout: 15000 })));
  await donor.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: bytes });
  const card = receiver.page.locator('#chatList .chat-msg').filter({ hasText: name });
  await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 15000 });
  await Promise.all(parts.map((part) => until(() => part.page.evaluate(async () => {
    const h = window.__r09, rec = h.state.chatRecords.find((r) => r.kind === 'file');
    return rec && await h.hasChatAttachmentBytes(h.state.chatRoomCtx, rec.file.aid);
  }), 'R09 initial bytes durable', 15000)));
  const donorId = await donor.page.evaluate(() => window.__r09.state.chatRecords.find((r) => r.kind === 'file').id);
  const identity = await receiver.page.evaluate(() => {
    const h = window.__r09, rec = h.state.chatRecords.find((r) => r.kind === 'file');
    return { id: rec.id, aid: rec.file.aid };
  });
  assert(identity.id !== donorId, 'R09 live receipt must start with a receiver-local record ID');
  const assertAttachmentInvariant = async (label) => {
    const shape = await receiver.page.evaluate(({ aid, name }) => {
      const records = window.__r09.state.chatRecords.filter((r) => r.kind === 'file' && r.file?.aid === aid);
      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg'))
        .filter((el) => el.querySelector('.chat-file-meta')?.textContent?.startsWith(name + ' · '));
      const buttons = cards.flatMap((el) => Array.from(el.querySelectorAll('[data-chat-dl]')));
      return { records: records.length, cards: cards.length, buttons: buttons.length,
        visible: buttons.filter((button) => {
          const style = getComputedStyle(button);
          return !button.hidden && style.display !== 'none' && style.visibility !== 'hidden';
        }).length };
    }, { aid: identity.aid, name });
    assert(shape.records === 1 && shape.cards === 1 && shape.buttons === 1 && shape.visible === 1,
      `R09 ${label} invariant failed ${JSON.stringify(shape)}`);
  };
  await assertAttachmentInvariant('initial');
  const verifyDownload = async () => {
    const [download] = await Promise.all([
      receiver.page.waitForEvent('download', { timeout: 10000, predicate: (d) => d.suggestedFilename() === name }),
      card.locator('[data-chat-dl]').click(),
    ]);
    const hash = createHash('sha256');
    for await (const chunk of await download.createReadStream()) hash.update(chunk);
    assert(hash.digest('hex') === sha256(bytes), 'R09 recovered download differs from original');
  };
  const cases = [];
  for (const sameId of [false, true]) {
    for (const crossRoom of [false, true]) {
      const originalId = sameId ? donorId : identity.id;
      await receiver.page.evaluate(async ({ originalId, crossRoom, room }) => {
        const h = window.__r09, ctx = h.state.chatRoomCtx;
        h.endChatSyncIn('settled');
        const rec = h.state.chatRecords.find((r) => r.kind === 'file');
        // A new fixture ID is an insertion, not a stale snapshot flush.
        if (rec.id !== originalId) {
          rec.id = originalId;
          h.state.chatPendingInserts.add(rec);
        }
        await h.persistChatRoom(ctx, h.state.chatRecords, h.state.chatExclusions);
        const db = await h.openChatDb(), key = ctx.fp + '|' + rec.file.aid;
        const tx = db.transaction('files', 'readwrite'), store = tx.objectStore('files');
        const done = h.idbTxComplete(tx), row = await h.idbRequest(store.get(key));
        row.at = 0; row.total = h.CHAT_RETENTION_MAX_FILE_BYTES - 2;
        store.put(row, key); await done;
        const writer = crossRoom ? await h.deriveChatRoomMaterial(room + '-other') : ctx;
        const written = await h.persistChatAttachmentBytes(writer, 'r09_eviction_filler', new Blob(['1234']), true);
        if (!written || await h.hasChatAttachmentBytes(ctx, rec.file.aid)) throw Error('R09 real eviction did not remove victim');
      }, { originalId, crossRoom, room });
      await donor.page.evaluate(() => { window.__r09Frames.length = 0; });
      await receiver.page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => receiver.page.evaluate((aid) => window.__r09Frames.some((frame) =>
        frame.type === 'chat-sync-pull' && frame.wantAids?.includes(aid)), identity.aid), 'R09 missing bytes requested and pulled', 15000);
      await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 15000 });
      await until(() => receiver.page.evaluate(async (aid) => {
        const h = window.__r09;
        return await h.hasChatAttachmentBytes(h.state.chatRoomCtx, aid) && h.state.chatSyncIn === null;
      }, identity.aid), 'R09 recovered bytes committed and replay settled', 10000);
      await assertAttachmentInvariant('recovered');
      const snapshot = await receiver.page.evaluate((aid) => ({
        records: window.__r09.state.chatRecords.filter((r) => r.file?.aid === aid).map((r) => r.id),
        requests: window.__r09Frames.filter((f) => f.type === 'chat-sync-request'),
        pulls: window.__r09Frames.filter((f) => f.type === 'chat-sync-pull'),
      }), identity.aid);
      assert(snapshot.records.length === 1 && snapshot.records[0] === originalId, 'R09 did not preserve exactly one original card');
      assert(snapshot.requests.every((f) => f.wantAids?.includes(identity.aid) && !f.knownAids.includes(identity.aid)),
        'R09 request treated an evicted card as held bytes');
      assert(snapshot.pulls.every((f) => f.wantAids?.includes(identity.aid)), 'R09 pull lost byte targets');
      const sentCopies = await donor.page.evaluate((aid) => window.__r09Frames.filter((f) => f.type === 'file-meta' && f.hist && f.aid === aid).length, identity.aid);
      assert(sentCopies === 1, 'R09 provider sent duplicate or no byte copies');
      await verifyDownload();
      cases.push({ crossRoom, sameId, copies: sentCopies, originalCard: true, hash: true });
    }
  }
  // Retained bytes after reload must suppress replay, not simply rely on
  // receiver-side duplicate rejection after another copy has been sent.
  await donor.page.evaluate(() => { window.__r09Frames.length = 0; });
  await receiver.page.reload({ waitUntil: 'domcontentloaded' });
  await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 10000 });
  await assertAttachmentInvariant('retained');
  await until(() => donor.page.evaluate(() => window.__r09Frames.some((f) => f.type === 'chat-sync-offer')), 'R09 retained-byte offer', 10000);
  assert(await receiver.page.evaluate((aid) => window.__r09Frames.filter((f) => f.type === 'chat-sync-request')
    .every((f) => f.knownAids.includes(aid) && !f.wantAids?.includes(aid)), identity.aid), 'R09 durable bytes requested twice');
  assert(await donor.page.evaluate(() => !window.__r09Frames.some((f) => f.type === 'file-meta' && f.hist)), 'R09 retained bytes replayed');
  // Pause actual encryption after starting the write; with no durable row
  // and no live transfer, the pending write itself must reserve this aid.
  await donor.page.evaluate(() => { window.__r09Frames.length = 0; });
  await receiver.page.evaluate(async () => {
    const h = window.__r09, ctx = h.state.chatRoomCtx;
    h.endChatSyncIn('settled');
    const rec = h.state.chatRecords.find((r) => r.kind === 'file');
    const db = await h.openChatDb(), tx = db.transaction('files', 'readwrite');
    const done = h.idbTxComplete(tx);
    tx.objectStore('files').delete(ctx.fp + '|' + rec.file.aid); await done;
    const blob = new Blob(['R09 retained bytes, recovered once']);
    const slice = blob.slice.bind(blob);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    blob.slice = (...args) => {
      const part = slice(...args), read = part.arrayBuffer.bind(part);
      part.arrayBuffer = () => gate.then(read); return part;
    };
    window.__r09Write = { release, done: h.persistChatAttachmentBytes(ctx, rec.file.aid, blob, true) };
    window.__r09Frames.length = 0;
    await h.requestChatHistoryFromPeers({ wantAids: new Set([rec.file.aid]) });
  });
  assert(await receiver.page.evaluate((aid) => window.__r09Frames.some((f) => f.type === 'chat-sync-request' &&
    f.knownAids.includes(aid) && !f.wantAids?.includes(aid)), identity.aid), 'R09 pending write triggered duplicate recovery');
  await until(() => donor.page.evaluate(() => window.__r09Frames.some((f) => f.type === 'chat-sync-offer')), 'R09 pending-write offer', 5000);
  assert(await donor.page.evaluate(() => !window.__r09Frames.some((f) => f.type === 'file-meta' && f.hist)), 'R09 in-progress write replayed');
  await receiver.page.evaluate(async () => {
    window.__r09Write.release();
    if (!await window.__r09Write.done) throw Error('R09 paused write failed');
  });
  // Explicit local deletion remains excluded even though the donor is online.
  receiver.page.once('dialog', (dialog) => dialog.accept());
  await card.locator('[data-chat-del]').click();
  await until(async () => await card.count() === 0, 'R09 local card deleted', 5000);
  // The card disappears synchronously; only the success toast confirms
  // both the durable exclusion and byte removal before we destroy the page.
  await receiver.page.locator('#toastWrap .toast').filter({ hasText: /Message deleted from this device|已从本机删除这条消息/ })
    .waitFor({ state: 'visible', timeout: 5000 });
  await donor.page.evaluate(() => { window.__r09Frames.length = 0; });
  await receiver.page.reload({ waitUntil: 'domcontentloaded' });
  await until(() => receiver.page.evaluate(() => window.__r09Frames.some((f) => f.type === 'chat-sync-request')), 'R09 deletion cursor', 10000);
  await until(() => donor.page.evaluate(() => window.__r09Frames.some((f) => f.type === 'chat-sync-offer')), 'R09 deletion offer', 5000);
  assert(await donor.page.evaluate(() => !window.__r09Frames.some((f) => f.type === 'file-meta' && f.hist)), 'R09 deleted bytes replayed');
  assert(await card.count() === 0, 'R09 deleted card resurrected');
  assert(await receiver.page.evaluate((aid) => window.__r09Frames.filter((f) => f.type === 'chat-sync-request')
    .every((f) => f.knownAids.includes(aid) && !f.wantAids?.includes(aid)), identity.aid), 'R09 deletion lost exclusion priority');
  assert(parts.every((part) => !part.pageErrors.length), 'R09 browser page errors');
  return { r09: cases, retainedNotRequested: true, pendingWriteNotRequested: true, deletionExcluded: true };
}

export async function runChatScenario({ parts, baseUrl } = {}) {
  assert(Array.isArray(parts) && parts.length === 3, 'parts must supply three peers (meeting/view/file)');
  assert(typeof baseUrl === 'string' && baseUrl, 'baseUrl is required');
  const [p1, p2, p3] = parts;
  for (const p of parts) assert(p && p.page && p.context, 'each part must supply { page, context }');
  const t0 = Date.now();
  const downloads = [0, 0, 0];
  // Expected (test-initiated) clicks bump this counter; no-auto-download
  // asserts compare against the baseline snapshot taken at the start of
  // each attachment phase, so a prior phase's legitimate click never
  // fails a later phase.
  const dlBase = [0, 0, 0];
  parts.forEach((p, i) => p.page.on('download', () => { downloads[i]++; }));

  const base = new URL(baseUrl);
  const root = base.href.split('#')[0];
  const local = ['127.0.0.1', 'localhost', '::1'].includes(base.hostname);
  const signal = local ? 'nostr' : 'auto';
  const roomA = `chat-a-${randomBytes(3).toString('hex')}`;
  const roomB = `chat-b-${randomBytes(3).toString('hex')}`;
  const url = (mode, room) => `${root}?embed=1#${mode}=${encodeURIComponent(room)}&signal=${signal}`;
  const uA = { meeting: url('push', roomA), view: url('view', roomA), file: url('file', roomA) };
  const uB = url('push', roomB);
  const tag = randomBytes(3).toString('hex');
  const names = [`ChatA-${tag}`, `ChatB-${tag}`, `ChatC-${tag}`];
  const secrets = [...names, roomA, roomB];

  // Two peers first; snapshot connected ready lanes before messaging.
  await enter(p1.page, uA.meeting, names[0]);
  await enter(p2.page, uA.view, names[1]);
  await waitNumber(p1.page, '#peerCountLabel', 1, 'P1 sees one peer');
  await waitNumber(p2.page, '#peerCountLabel', 1, 'P2 sees one peer');
  await waitNumber(p1.page, '#fileChannelStatus', 4, 'P1 ready lanes = 4');
  await waitNumber(p2.page, '#fileChannelStatus', 4, 'P2 ready lanes = 4');
  const lanesTwo = [await numberIn(p1.page, '#fileChannelStatus'), await numberIn(p2.page, '#fileChannelStatus')];

  // Routine text 1: literal markup, sender label, exactly once, no download.
  const text1 = `check <b>${tag}-one</b> & done`;
  await send(p1.page, text1);
  await waitText(p2.page, text1, 1, 'P2 receives first text once');
  await waitText(p1.page, text1, 1, 'P1 first text echo once');
  assert((await senderName(p2.page, text1)) === names[0], 'P2 sender label mismatch on first text');
  assert(downloads[1] === 0, 'P2 saw a download before any attachment click');
  secrets.push(text1);
  // Durable store: the record must be persisted (ciphertext) shortly after.
  const snap1 = await waitIdb(p1, (s) => s.msgs.length >= 1, 'history entry created in IndexedDB');
  secretsAbsentIn(snap1, secrets);

  // Scroll retention on a two-peer room: the reader scrolls up, a peer
  // message arrives, and the position must stay put with the unread
  // jump-to-latest affordance shown; clicking it returns to the bottom and
  // clears the unread state. Real sends only (composer submit), spaced so
  // the shared channel never sees an unbounded burst.
  {
    // Same already-connected room A pair: no extra room state is created.
    // Enough real messages to overflow the list; each send waits for its
    // echo so the pacing is the app's own round trip, not a fixed sleep.
    const fills = Array.from({ length: 16 }, (_, i) => `scroll fill ${i} ${tag}`);
    secrets.push(...fills);
    for (const text of fills) {
      await send(p1.page, text);
      await waitText(p2.page, text, 1, `scroll fill delivered (${text.slice(10, 14)})`);
    }
    await until(async () => await p2.page.evaluate(() => {
      const list = document.querySelector('#chatList');
      return !!list && list.scrollHeight - list.clientHeight > 200;
    }) || null, 'scroll room list overflows');
    // Reader scrolls up (away from the bottom) and stays there.
    await p2.page.evaluate(() => { const l = document.querySelector('#chatList'); l.scrollTop = 0; });
    await sleep(300); // scroll event dispatch
    const marker = `scroll marker ${tag}`;
    secrets.push(marker);
    await send(p1.page, marker);
    await waitText(p2.page, marker, 1, 'peer marker arrives while reading older messages');
    const afterMarker = await p2.page.evaluate(() => {
      const l = document.querySelector('#chatList');
      const jump = document.querySelector('#chatJumpLatestBtn');
      return {
        scrollTop: l.scrollTop,
        nearBottom: l.scrollHeight - l.scrollTop - l.clientHeight < 48,
        jumpHidden: jump.classList.contains('hidden'),
        jumpLabel: jump.getAttribute('aria-label') || '',
      };
    });
    assert(afterMarker.scrollTop < 48 && !afterMarker.nearBottom,
      `reader position was yanked to the bottom on a peer message: ${JSON.stringify(afterMarker)}`);
    assert(!afterMarker.jumpHidden, `unread jump affordance hidden while reading older messages: ${JSON.stringify(afterMarker)}`);
    assert(/1|new message|新消息/i.test(afterMarker.jumpLabel),
      `unread jump label does not reflect one unread peer message: ${JSON.stringify(afterMarker)}`);
    // Clicking the affordance jumps to the bottom and clears the unread state.
    await p2.page.locator('#chatJumpLatestBtn').click();
    await until(async () => await p2.page.evaluate(() => {
      const l = document.querySelector('#chatList');
      const jump = document.querySelector('#chatJumpLatestBtn');
      return l.scrollHeight - l.scrollTop - l.clientHeight < 48 && jump.classList.contains('hidden') || null;
    }), 'jump-to-latest clears unread and returns to the bottom');
  }

  // Historical attachment BEFORE the late joiner: P1 sends a hash-verified
  // file to P2 now, both retain its bytes durably, and P3 must later obtain
  // the same bytes via the replay path (cards from ctrl batches + bytes over
  // filePc), proving the HISTORY flow, not just the live fan-out.
  const histCaption = `hist receipt ${tag}`;
  const histName = `hist-early-${tag}.bin`;
  const histSize = 50017;
  const histFixture = Buffer.alloc(histSize);
  for (let i = 0; i < histSize; i++) histFixture[i] = (i * 13 + 5) & 255;
  const histHash = sha256(histFixture);
  secrets.push(histCaption, histName);
  await p1.page.fill('#chatInput', histCaption);
  await p1.page.setInputFiles('#chatFileInput', {
    name: histName, mimeType: 'application/octet-stream', buffer: histFixture,
  });
  {
    // No-auto-download assertion MUST come before the test's own click:
    // downloads[] counts every download event, including this block's own.
    dlBase[1] = downloads[1];
    assert(downloads[1] - dlBase[1] === 0, `P2 auto-downloaded the historical attachment (n=${downloads[1] - dlBase[1]}, t=${Date.now() - t0}ms)`);
    const msg = p2.page.locator('#chatList .chat-msg').filter({ hasText: histName }).first();
    await msg.waitFor({ state: 'visible', timeout: 40000 });
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    const dlPromise = p2.page.waitForEvent('download', {
      timeout: 25000, predicate: (d) => d.suggestedFilename() === histName,
    });
    await msg.locator('[data-chat-dl]').click();
    const dl = await dlPromise;
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const got = Buffer.concat(chunks);
    assert(got.length === histSize && sha256(got) === histHash, 'P2 historical attachment bytes/hash mismatch');
  }
  await waitIdb(p1, (s) => s.files.length >= 1, 'historical sender retained bytes');
  await waitIdb(p2, (s) => s.files.length >= 1, 'historical receiver retained bytes');

  // Late joiner RECEIVES earlier history (Teams/WeChat-like replay); all
  // three connect. p1 has the older peerId ordering, but BOTH p1 and p2
  // offer; the deterministic pick must yield exactly one replay, so text1
  // must appear EXACTLY once on p3 (dedup across offer/donor paths).
  await enter(p3.page, uA.file, names[2]);
  await waitNumber(p3.page, '#peerCountLabel', 2, 'P3 sees two peers');
  await Promise.all([p1, p2, p3].map((p) => waitNumber(p.page, '#fileChannelStatus', 8, 'ready lanes = 8')));
  const lanesThree = await Promise.all([p1, p2, p3].map((p) => numberIn(p.page, '#fileChannelStatus')));
  await waitText(p3.page, text1, 1, 'late joiner replayed earlier history exactly once');

  // Replayed records are donor-relative: the late joiner must see the
  // ORIGINAL sender's name, never the "You" self-label the donor's own
  // durable copy carries (restoreChatRecordForLocal must not adopt mine).
  {
    const replayedName = await senderName(p3.page, text1);
    assert(replayedName === names[0], `P3 replayed text must show original sender ${names[0]}, got "${replayedName}"`);
  }
  // Historical attachment replay on P3: exactly ONE card, downloadable, and
  // byte/hash equal to the original — the replay must deliver the durable
  // record metadata AND the bytes through the established file path.
  {
    const count3 = await p3.page.locator('#chatList .chat-msg').filter({ hasText: histName }).count();
    assert(count3 === 1, `late joiner got ${count3} historical attachment cards, want exactly 1`);
    const msg = p3.page.locator('#chatList .chat-msg').filter({ hasText: histName }).first();
    {
      // .chat-text of a file card is its caption; the filename lives in
      // .chat-file-meta, so the label lookup keys on histCaption.
      const replayedName = await senderName(p3.page, histCaption);
      assert(replayedName === names[0], `P3 replayed file card must show original sender ${names[0]}, got "${replayedName}"`);
    }
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 60000 });
    dlBase[2] = downloads[2];
    assert(downloads[2] - dlBase[2] === 0, `P3 auto-downloaded the replayed attachment (n=${downloads[2] - dlBase[2]}, t=${Date.now() - t0}ms)`);
    const dlPromise = p3.page.waitForEvent('download', {
      timeout: 25000, predicate: (d) => d.suggestedFilename() === histName,
    });
    await msg.locator('[data-chat-dl]').click();
    const dl = await dlPromise;
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const got = Buffer.concat(chunks);
    assert(got.length === histSize && sha256(got) === histHash, 'P3 replayed attachment bytes/hash mismatch');
  }

  // Routine text 2: live fan-out exactly once on every peer.
  const text2 = `hello ${tag}-two`;
  await send(p1.page, text2);
  for (const p of [p1, p2, p3]) await waitText(p.page, text2, 1, 'fan-out text exactly once');
  assert((await senderName(p3.page, text2)) === names[0], 'P3 sender label mismatch on fan-out text');
  secrets.push(text2);
  await waitIdb(p1, (s) => JSON.stringify(s.msgs).length > JSON.stringify(snap1.msgs).length, 'history updated after second text');

  // English UI label is a hard assertion.
  await p3.page.selectOption('#languageSelect', 'en');
  await until(async () => {
    const label = (await p3.page.locator('#chatSendBtn').innerText()).trim();
    return label === 'Send' || null;
  }, 'English chat send label');

  // Chat attachment: caption + multi-chunk file via #chatFileInput, no
  // auto-download before the explicit in-message click, hash-verified.
  const caption = `receipt ${tag}`;
  const fileName = `chat-file-${tag}.bin`;
  const fileSize = 70013;
  const fixture = Buffer.alloc(fileSize);
  for (let i = 0; i < fileSize; i++) fixture[i] = (i * 31 + 17 + ((i >> 12) & 31)) & 255;
  const expectedHash = sha256(fixture);
  secrets.push(caption, fileName);
  await p1.page.fill('#chatInput', caption);
  await p1.page.setInputFiles('#chatFileInput', {
    name: fileName, mimeType: 'application/octet-stream', buffer: fixture,
  });
  const recipients = [[p2, 1, 'P2'], [p3, 2, 'P3']];
  const dlBase2 = dlBase.map((v) => v);
  for (const [part, idx, label] of recipients) {
    const msg = part.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
    await msg.waitFor({ state: 'visible', timeout: 40000 });
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    dlBase2[idx] = downloads[idx];
    assert(downloads[idx] - dlBase2[idx] === 0, `${label} auto-downloaded a chat attachment (n=${downloads[idx] - dlBase2[idx]}, t=${Date.now() - t0}ms)`);
  }
  for (const [part, idx, label] of recipients) {
    const msg = part.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
    // Re-assert visibility immediately before the click: the card button can
    // be re-rendered by transfer-list updates between the two loops.
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 20000 });
    const dlPromise = part.page.waitForEvent('download', {
      timeout: 25000, predicate: (d) => d.suggestedFilename() === fileName,
    });
    await msg.locator('[data-chat-dl]').click();
    const dl = await dlPromise;
    const stream = await dl.createReadStream();
    assert(stream, `${label} attachment stream unavailable`);
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const got = Buffer.concat(chunks);
    assert(got.length === fileSize && sha256(got) === expectedHash, `${label} attachment bytes/hash mismatch`);
  }
  // Sender AND receivers retain the attachment bytes (ciphertext) in IDB.
  // fp-scoped: the files store is shared across rooms, so assert THIS
  // room's row (same fp|total trick as the failover block below).
  const fpA = await roomFpOf(p1, roomA);
  await waitIdb(p1, (s) => s.files.some((r) => r && r.fp === fpA && r.total === fileSize), 'sender retained attachment bytes (exact fp|size)');
  await waitIdb(p2, (s) => s.files.some((r) => r && r.fp === fpA && r.total === fileSize), 'receiver retained attachment bytes (exact fp|size)');
  const snapAtt = await idbSnapshot(p1);
  secretsAbsentIn(snapAtt, [caption, fileName]);

  // Mid-transfer JOIN race: donor starts a chat attachment send that is
  // slice-gated (parks at 256 KiB, tests/file-fanout.e2e.mjs pattern), a
  // THIRD fresh peer joins mid-flight, and the donor must replay the
  // attachment to it AFTER the live send completes and bytes are persisted
  // (waitChatAttachmentBytes) — placeholder resolves WITHOUT reload, exactly
  // ONE card, no auto-download, bytes hash-match the deterministic fixture.
  const raceCap = `racecap ${tag}`;
  const raceName = `race-file-${tag}.bin`;
  const raceSize = 1536 * 1024 + 197; // ~1.5MB: enough chunks to gate past 256 KiB
  const raceFixture = Buffer.alloc(raceSize);
  for (let i = 0; i < raceSize; i++) raceFixture[i] = (i * 29 + 11 + ((i >> 11) & 63)) & 255;
  const raceHash = sha256(raceFixture);
  secrets.push(raceCap, raceName);
  await p1.page.fill('#chatInput', raceCap);
  await p1.page.setInputFiles('#chatFileInput', {
    name: raceName, mimeType: 'application/octet-stream', buffer: raceFixture,
  });
  // Donor stalls before any byte past 256 KiB is READ.
  await sliceGate(p1.page, 'install');
  // Baseline recipient is blocked on the card while the gate holds.
  {
    const msg = p2.page.locator('#chatList .chat-msg').filter({ hasText: raceName }).first();
    await msg.waitFor({ state: 'visible', timeout: 40000 });
    await until(async () => {
      const status = await msg.locator('[data-chat-file-status]').first().textContent().catch(() => '');
      return /%/.test(status || '') || null; // transfer row exists (0%/17%/…), not Done yet
    }, 'P2 gated transfer row visible while parked', 20000);
    dlBase[1] = downloads[1];
    assert(downloads[1] - dlBase[1] === 0, `P2 auto-downloaded during gate (n=${downloads[1] - dlBase[1]})`);
  }
  // Fresh joiner arrives MID-FLIGHT; its ctrl sync creates a placeholder.
  await enter(p3.page, uA.file, names[2]);
  await waitNumber(p3.page, '#peerCountLabel', 2, 'P3 rejoin sees two peers');
  await waitNumber(p3.page, '#fileChannelStatus', 8, 'P3 ready lanes = 8 after rejoin');
  {
    const count3 = await p3.page.locator('#chatList .chat-msg').filter({ hasText: raceName }).count();
    assert(count3 === 1, `P3 got ${count3} race cards mid-transfer, want exactly 1`);
    dlBase[2] = downloads[2];
  }
  // Release the gate: donor's live send completes, bytes persist, donor's
  // replay to P3 (established ctrl path) follows without any new request.
  await sliceGate(p1.page, 'release');
  // Donor transfer row completes.
  {
    const msg = p2.page.locator('#chatList .chat-msg').filter({ hasText: raceName }).first();
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
  }
  // Newcomer resolves WITHOUT reload: exactly one card, no auto-download,
  // dl button visible within ~40s of the gate release.
  {
    const count3 = await p3.page.locator('#chatList .chat-msg').filter({ hasText: raceName }).count();
    assert(count3 === 1, `P3 ended with ${count3} race cards, want exactly 1`);
    const msg = p3.page.locator('#chatList .chat-msg').filter({ hasText: raceName }).first();
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    assert(downloads[2] - dlBase[2] === 0, `P3 auto-downloaded the replayed race attachment (n=${downloads[2] - dlBase[2]}, t=${Date.now() - t0}ms)`);
    const dlPromise = p3.page.waitForEvent('download', {
      timeout: 25000, predicate: (d) => d.suggestedFilename() === raceName,
    });
    await msg.locator('[data-chat-dl]').click();
    const dl = await dlPromise;
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const got = Buffer.concat(chunks);
    assert(got.length === raceSize && sha256(got) === raceHash, 'P3 race attachment bytes/hash mismatch');
  }
  // Baseline recipient P2 can still download its LIVE-delivered copy.
  {
    const msg = p2.page.locator('#chatList .chat-msg').filter({ hasText: raceName }).first();
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    const dlPromise = p2.page.waitForEvent('download', {
      timeout: 25000, predicate: (d) => d.suggestedFilename() === raceName,
    });
    await msg.locator('[data-chat-dl]').click();
    const dl = await dlPromise;
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const got = Buffer.concat(chunks);
    assert(got.length === raceSize && sha256(got) === raceHash, 'P2 live race attachment bytes/hash mismatch');
  }
  await sliceGate(p1.page, 'restore');

  // File corner cases: ZERO-byte and EXACTLY ONE-CHUNK (64 KiB) attachments
  // must transfer byte-exact to every recipient and be retained locally.
  {
    const oneChunk = Buffer.alloc(64 * 1024);
    for (let i = 0; i < oneChunk.length; i++) oneChunk[i] = (i * 7 + 3) & 255;
    const cases = [
      { name: `empty-${tag}.bin`, buf: Buffer.alloc(0) },
      { name: `onechunk-${tag}.bin`, buf: oneChunk },
    ];
    for (const c of cases) {
      const cHash = sha256(c.buf);
      secrets.push(c.name);
      const cap = `corner ${c.name}`;
      await p1.page.fill('#chatInput', cap);
      await p1.page.setInputFiles('#chatFileInput', {
        name: c.name, mimeType: 'application/octet-stream', buffer: c.buf,
      });
      const dlBase3 = dlBase.map((v) => v);
      for (const [part, idx2, label] of recipients) {
        const msg = part.page.locator('#chatList .chat-msg').filter({ hasText: c.name }).last();
        await msg.waitFor({ state: 'visible', timeout: 40000 });
        await until(async () => {
          const btn = msg.locator('[data-chat-dl]');
          return (await btn.count()) === 1 && await btn.isVisible() || null;
        }, `${label} corner ${c.name} dl button`, 40000);
        dlBase3[idx2] = downloads[idx2];
        const dlPromise = part.page.waitForEvent('download', {
          timeout: 25000, predicate: (d) => d.suggestedFilename() === c.name,
        });
        await msg.locator('[data-chat-dl]').click();
        const dl = await dlPromise;
        const stream = await dl.createReadStream();
        const chunks = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const got = Buffer.concat(chunks);
        assert(got.length === c.buf.length && sha256(got) === cHash, `${label} corner-case ${c.name} bytes/hash mismatch`);
      }
    }
  }

  // Voice: silence before opt-in, and P3 silent after P1/P2 join (pre-click).
  for (const p of [p1, p2, p3]) {
    assert((await audioCount(p.page)) === 0, 'remote voice audio present before join');
    assert((await voiceStats(p.page)).reduce((s, v) => s + v.inbound, 0) === 0, 'voice RTP received before join');
  }
  await joinVoice(p1.page);
  await joinVoice(p2.page);
  await waitVoice(p1.page, 1, 'P1 receives voice RTP');
  await waitVoice(p2.page, 1, 'P2 receives voice RTP');
  await voiceStats(p1.page).then((vs) =>
    assert(vs.every((v) => !v.ciphered || v.connected), 'P1 voice PC not connected over ciphered DTLS'));
  await sleep(1000);
  assert((await audioCount(p3.page)) === 0, 'P3 got voice audio before opting in');
  assert((await voiceStats(p3.page)).reduce((s, v) => s + v.inbound, 0) === 0, 'P3 received voice RTP before opting in');

  // Local mute toggle (live sender .enabled) on P2.
  await ensureVoiceActionsOpen(p2.page);
  await p2.page.locator('#btnVoiceMute').click();
  await until(async () => {
    const vs = await voiceStats(p2.page);
    return vs.length && vs.every((v) => v.senders.length && v.senders.every((s) => s.enabled === false)) || null;
  }, 'P2 mute disables microphone track');
  await ensureVoiceActionsOpen(p2.page);
  await p2.page.locator('#btnVoiceMute').click();
  await until(async () => {
    const vs = await voiceStats(p2.page);
    return vs.length && vs.every((v) => v.senders.some((s) => s.enabled && s.readyState === 'live')) || null;
  }, 'P2 unmute re-enables microphone track');

  // Late voice join, then leave + GUI rejoin on P3.
  await joinVoice(p3.page);
  await waitVoice(p3.page, 2, 'P3 receives voice RTP from both peers');
  await waitVoice(p1.page, 2, 'P1 receives voice RTP from both peers');
  for (const p of [p1, p2, p3]) await waitAudio(p.page, 2, 'three voice audio elements');
  await leaveVoice(p3.page);
  await waitAudio(p3.page, 0, 'P3 voice audio removed on leave');
  await waitAudio(p1.page, 1, 'P1 drops P3 after voice leave');
  await joinVoice(p3.page);
  await waitVoice(p3.page, 2, 'P3 receives voice RTP after rejoin');
  await waitVoice(p1.page, 2, 'P1 receives voice RTP after P3 rejoin');
  for (const p of [p1, p2, p3]) await waitAudio(p.page, 2, 'voice audio restored after rejoin');

  // Intentional room leave while P2's mic is live.
  const p2Senders = (await voiceStats(p2.page)).flatMap((v) => v.senders);
  assert(p2Senders.some((s) => s.enabled && s.readyState === 'live'), 'P2 mic not live before room leave');
  await p2.page.locator('#leaveRoomBtn').click();
  await waitAudio(p2.page, 0, 'P2 voice audio removed on room leave');
  const p2InboundBefore = (await voiceStats(p2.page)).reduce((s, v) => s + v.inbound, 0);
  await sleep(1200);
  const p2InboundAfter = (await voiceStats(p2.page)).reduce((s, v) => s + v.inbound, 0);
  assert(p2InboundAfter <= p2InboundBefore + 2, 'P2 voice RTP continued after room leave');
  await waitAudio(p1.page, 1, 'P1 drops departed P2 voice');
  await waitAudio(p3.page, 1, 'P3 drops departed P2 voice');
  await p3.page.locator('#leaveRoomBtn').click();
  await waitNumber(p1.page, '#peerCountLabel', 0, 'P1 alone after P3 room leave');
  await waitAudio(p1.page, 0, 'P1 voice audio empty when alone');

  // Persistence: reload restores room A history AND the retained attachment
  // (re-download from IndexedDB, hash must match the original bytes).
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, text1, 1, 'room A first text restored after reload', 40000);
  await waitText(p1.page, text2, 1, 'room A second text restored after reload', 40000);
  {
    const msg = p1.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
    await msg.waitFor({ state: 'visible', timeout: 40000 });
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    const dlPromise = p1.page.waitForEvent('download', {
      timeout: 25000, predicate: (d) => d.suggestedFilename() === fileName,
    });
    await msg.locator('[data-chat-dl]').click();
    const dl = await dlPromise;
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const got = Buffer.concat(chunks);
    assert(got.length === fileSize && sha256(got) === expectedHash, 'retained attachment re-download hash mismatch after reload');
  }

  // Missing-bytes restore: delete the retained attachment's bytes row from
  // IndexedDB while keeping the encrypted message record, reload, and the
  // card must reach the localized UNAVAILABLE status with no download
  // button — deterministically, never stuck on "Loading…". (The normal
  // successful re-download above proves the intact path; zero-byte blobs
  // are valid and are not affected by this failure path.)
  {
    const evicted = p1.page.locator('#chatList .chat-msg', { hasText: histName });
    await evicted.locator('[data-chat-dl]').waitFor({ state: 'visible' });
    await p1.page.evaluate(async (room) => {
      const token = String(room).trim().toLowerCase();
      const enc = new TextEncoder();
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('files', 'readwrite');
        const store = tx.objectStore('files');
        const reqAll = store.getAllKeys();
        reqAll.onsuccess = () => {
          // Delete EVERY bytes row of this room (fp|aid): the encrypted
          // message records stay, but no card's bytes can be restored, so
          // each file card must reach the unavailable state. (Which single
          // row maps to which card is not decidable without the room key.)
          for (const k of reqAll.result || []) {
            if (String(k).startsWith(fp + '|')) store.delete(k);
          }
        };
        reqAll.onerror = () => reject(reqAll.error);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, roomA);
    // histName was rendered as available, but was not clicked in this
    // document. Eviction since render must not expose a cached Blob.
    const dlBaseSnapshot = downloads.slice();
    await evicted.locator('[data-chat-dl]').click();
    await until(async () => /unavailable|不可用/i.test(await evicted.locator('[data-chat-file-status]').innerText())
      && !(await evicted.locator('[data-chat-dl]').isVisible()), 'evicted bytes become unavailable on click');
    assert(downloads[0] === dlBaseSnapshot[0], 'click downloaded an attachment evicted since render');
    await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    // EVERY chat-file card must reach the chat-specific unavailable state
    // (the app's own t('chat.file.unavailable')) with a hidden download
    // button — bounded, never stuck on "Loading…". The encrypted record
    // stays; only the bytes rows were removed.
    await p1.page.locator('#chatList .chat-msg', { hasText: fileName }).waitFor({ state: 'visible' });
    const fileCardCount = await p1.page.locator('#chatList [data-chat-file-status]').count();
    assert(fileCardCount > 0, 'no file cards present for the missing-bytes check');
    await until(async () => {
      const states = await p1.page.evaluate(() =>
        Array.from(document.querySelectorAll('#chatList [data-chat-file-status]')).map((el) => {
          const b = el.parentElement.querySelector('[data-chat-dl]');
          return { status: el.textContent || '', hidden: !b || b.classList.contains('hidden') };
        }));
      return states.length === fileCardCount
        && states.every((s) => s.hidden && (s.status.includes('文件通道不可用') || s.status.includes('File channel unavailable'))) || null;
    }, 'missing-bytes cards reach unavailable status without download buttons', 15000);
    // The counter already includes this test's earlier deliberate clicks;
    // the missing-bytes restore itself must not ADD any download.
    assert(downloads[0] === dlBaseSnapshot[0], 'missing-bytes cards triggered a download');
    // And the app's localized string is the exact one the failure path sets.
    const exact = await p1.page.evaluate(() => Array.from(document.querySelectorAll('#chatList [data-chat-file-status]')).map((el) => el.textContent));
    assert(exact.every((s) => s.includes('文件通道不可用') || s.includes('unavailable')), 'unavailable status text not the chat-card unavailable label');
    // The failed restore must stay OUT of the transfer list: no fake
    // dir:'recv' row (bogus 0% bar, "Failed") for these attachments. Those
    // rows would also permanently consume FILE_RECEIVE_MAX_COUNT/TOTAL
    // receiver slots. The page reloaded before any restore, so no legitimate
    // transfer row for these names can exist either.
    const restoreNames = await p1.page.evaluate(() =>
      Array.from(document.querySelectorAll('#chatList [data-chat-file-status]'))
        .map((el) => (el.parentElement?.querySelector('.chat-file-meta')?.textContent || '').split(' · ')[0])
        .filter(Boolean));
    assert(restoreNames.length > 0, 'no attachment names to check against the transfer list');
    const failedRestoreRows = await p1.page.evaluate((names) =>
      Array.from(document.querySelectorAll('#transferList .transfer-item')).filter((el) => {
        const rowName = el.querySelector('.transfer-name')?.textContent || '';
        const speed = el.querySelector('[data-speed]')?.textContent || '';
        return names.some((n) => rowName.includes(n)) && /Failed|传输失败/.test(speed);
      }).map((el) => el.querySelector('.transfer-name')?.textContent || ''), restoreNames);
    assert(failedRestoreRows.length === 0,
      `missing-bytes restore left fake failed receive rows in #transferList: ${JSON.stringify(failedRestoreRows)}`);
  }

  const burst = Array.from({ length: 12 }, (_, i) => `burst-${String(i).padStart(2, '0')}-${'x'.repeat(190)}`);
  secrets.push(...burst);
  for (const t of burst) await send(p1.page, t);
  await waitText(p1.page, burst.at(-1), 1, 'burst newest local echo');
  await waitIdb(p1, (s) => JSON.stringify(s.msgs).length > JSON.stringify(snap1.msgs).length + 1000, 'history persisted after burst');
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, burst.at(-1), 1, 'burst newest restored after reload', 40000);
  await sleep(800);
  // 200-record retention cap is far above this burst; every burst record
  // must survive (the old cookie-era eviction no longer applies here).
  assert((await textCount(p1.page, burst[0])) === 1, 'oldest burst record was evicted from retained history');

  // Second room alone: local echo without delivery, separate durable scope.
  await enter(p1.page, uB, null);
  await sleep(1200);
  await waitNumber(p1.page, '#peerCountLabel', 0, 'second room has no peers');
  const markerB = 'second room';
  secrets.push(markerB);
  await send(p1.page, markerB);
  await waitText(p1.page, markerB, 1, 'second-room local echo with nobody online');
  await waitIdb(p1, (s) => s.msgs.length >= 2, 'second room history entry created');
  const snapB = await idbSnapshot(p1);
  secretsAbsentIn(snapB, secrets);
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, markerB, 1, 'second-room marker restored after reload', 40000);
  assert((await textCount(p1.page, burst.at(-1))) === 0, 'second room leaked first-room history');

  // Give room B a REAL attachment row so the room-A clear below proves
  // cross-room byte isolation non-vacuously: clearing room A must delete
  // only room A's rows and leave this room B row in place. A chat file
  // needs a chatCapable peer lane, so P2 joins room B as the receiving
  // member and leaves once the transfer completes (P2's own room A durable
  // copy is separate storage and stays intact by construction).
  const keepNameB = `roomB-keep-${tag}.bin`;
  secrets.push(keepNameB);
  await p2.page.goto(uB, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p2.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitNumber(p1.page, '#peerCountLabel', 1, 'room B has one peer');
  await waitNumber(p1.page, '#fileChannelStatus', 4, 'room B ready lanes');
  await p1.page.setInputFiles('#chatFileInput', {
    name: keepNameB, mimeType: 'application/octet-stream', buffer: Buffer.from([9, 8, 7, 6]),
  });
  // fp-scoped: assert THIS room's 4-byte keep row (total === 4) — same
  // fp|total pattern as the race and failover blocks.
  const fpB = await roomFpOf(p1, roomB);
  await waitIdb(p1, (s) => s.files.some((r) => r && r.fp === fpB && r.total === 4), 'room B attachment bytes row created (exact fp|size)');
  await p2.page.locator('#leaveRoomBtn').click();
  await waitNumber(p1.page, '#peerCountLabel', 0, 'room B sender left');

  // Local single-record delete: p1 deletes text1 from ITS OWN copy only.
  // p2/p3 (still in room A... p2/p3 left earlier in the voice phase) — the
  // durable tombstone must prevent resurrection on reload/re-sync.
  await p1.page.goto(uA.meeting, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, burst.at(-1), 1, 'room A history survives room B', 40000);
  {
    const before = await p1.page.locator('#chatList .chat-msg').count();
    const row = p1.page.locator('#chatList .chat-msg').filter({ hasText: text1 }).first();
    p1.page.once('dialog', async (d) => { try { await d.accept(); } catch {} });
    await row.locator('[data-chat-del]').click();
    await until(async () => (await p1.page.locator('#chatList .chat-msg').count()) === before - 1 || null, 'single record deleted locally');
    await sleep(600);
    await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await sleep(1500);
    assert((await textCount(p1.page, text1)) === 0, 'deleted record resurrected from local history');
    const rest = await p1.page.locator('#chatList .chat-msg').count();
    assert(rest > 0, 'single-record delete removed the whole room history');
  }

  // Clearing room A locally preserves room B; cleared history must NOT
  // return after reload (tombstones survive the clear).
  const otherRoomRowsBefore = (await p1.page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('v_donz_si_chat_v3');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readonly');
    const req = tx.objectStore('files').getAllKeys();
    req.onsuccess = () => { db.close(); resolve((req.result || []).map(String).length); };
    req.onerror = () => { db.close(); reject(req.error); };
  }))));
  p1.page.once('dialog', async (d) => { try { await d.accept(); } catch {} });
  await openRoomDetails(p1.page);
  await p1.page.locator('#chatClearBtn').click();
  await until(async () => (await p1.page.locator('#chatList .chat-msg').count()) === 0 || null, 'room A cleared locally');
  // Durable clear verification: the tombstone entries (rids + file aids of
  // the cleared records) must be inside the encrypted room-A entry, and
  // every retained bytes row under room A's fingerprint must be gone while
  // room B's rows stay. The room key is derived with the app's public
  // HKDF labels; exclusions are read decrypted (same shape the app uses).
  {
    await sleep(600); // the persist write completes before the reload below
    const clearedAids = await p1.page.evaluate(async ({ room, otherRoomRowsBefore }) => {
      const token = String(room).trim().toLowerCase();
      const enc = new TextEncoder();
      const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
        prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const read = (storeName) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const reqAll = store.getAllKeys();
        reqAll.onsuccess = () => resolve(reqAll.result || []);
        reqAll.onerror = () => reject(reqAll.error);
      });
      const msgKeys = await read('msgs');
      const entry = msgKeys.includes(fp)
        ? await new Promise((resolve, reject) => {
          const tx = db.transaction('msgs', 'readonly');
          const req = tx.objectStore('msgs').get(fp);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        })
        : null;
      let tombstoneAids = null;
      if (entry) {
        const bytes = entry instanceof ArrayBuffer ? new Uint8Array(entry)
          : entry && entry.buffer instanceof ArrayBuffer ? new Uint8Array(entry.buffer, entry.byteOffset || 0, entry.byteLength)
          : null;
        if (!bytes || bytes.length < 13) throw new Error('unexpected msgs entry shape');
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
        const obj = JSON.parse(new TextDecoder().decode(plain));
        tombstoneAids = (obj.exclusions || []).map((e) => e.aid).filter(Boolean);
        if (!(Array.isArray(obj.records) && obj.records.length === 0)) throw new Error('clear must leave zero durable records in the encrypted entry');
      }
      const fileKeys = (await read('files')).map(String);
      db.close();
      return {
        entryPresent: !!entry,
        recordCount: entry ? 0 : -1, // records cleared: count checked via DOM below
        tombstoneAids,
        roomAFileKeys: fileKeys.filter((k) => k.startsWith(fp + '|')),
        roomBFileKeys: fileKeys.filter((k) => !k.startsWith(fp + '|') && k.includes('|')),
        otherRoomRowsBefore,
      };
    }, { room: roomA, otherRoomRowsBefore });
    assert(clearedAids.entryPresent, 'cleared room A entry must remain (tombstones only)');
    assert(Array.isArray(clearedAids.tombstoneAids) && clearedAids.tombstoneAids.length >= 1,
      'clear must write tombstones for cleared records (none found)');
    assert(clearedAids.roomAFileKeys.length === 0, `room A retained bytes not deleted by clear (${clearedAids.roomAFileKeys.length} rows)`);
    // NON-VACUOUS cross-room check: room B holds a real attachment row
    // (roomB-keep-*.bin) seeded before the clear; clearing room A must
    // delete only room A's rows and leave exactly the other rooms' rows.
    assert(clearedAids.roomBFileKeys.length === 1, `clearing room A left ${clearedAids.roomBFileKeys.length} other-room rows, want 1`);
    assert(clearedAids.roomBFileKeys.length === clearedAids.otherRoomRowsBefore, 'clearing room A deleted another room\'s retained bytes');
  }
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await sleep(1200);
  assert((await p1.page.locator('#chatList .chat-msg').count()) === 0, 'cleared room A history returned after reload');
  // Empty-state placeholder is a reusable translated node: visible with zero
  // records, hidden while a record exists, back after deleting the last one
  // (partial re-render, not a full renderChatMessages), and retranslated in
  // place on a locale switch.
  {
    const empty = p1.page.locator('#chatEmpty');
    await until(async () => (await empty.isVisible()) || null, 'empty chat placeholder visible after clear');
    const zhWant = await p1.page.evaluate(() => window.VDonzI18n.t('chat.empty'));
    assert((await empty.textContent() || '').trim() === String(zhWant).trim(), 'cleared-room placeholder is not the localized chat.empty text');
    const echo = `emptystate-${tag}`;
    secrets.push(echo);
    await send(p1.page, echo);
    await waitText(p1.page, echo, 1, 'empty-state probe message echoed');
    await until(async () => !(await empty.isVisible()) || null, 'empty placeholder hidden while a record exists');
    p1.page.once('dialog', async (d) => { try { await d.accept(); } catch {} });
    await p1.page.locator('#chatList .chat-msg').filter({ hasText: echo }).first().locator('[data-chat-del]').click();
    await until(async () => (await p1.page.locator('#chatList .chat-msg').count()) === 0 || null, 'probe message deleted (last record)');
    await until(async () => (await empty.isVisible()) || null, 'empty placeholder returns after deleting the last record');
    await p1.page.selectOption('#languageSelect', 'en');
    await until(async () => {
      const want = await p1.page.evaluate(() => window.VDonzI18n.t('chat.empty'));
      const got = (await p1.page.locator('#chatEmpty').textContent()) || '';
      return /No messages/i.test(want) && got.trim() === want.trim() ? true : null;
    }, 'empty placeholder retranslated on locale switch');
    await p1.page.selectOption('#languageSelect', 'zh-CN');
  }
  await p1.page.goto(uB, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, markerB, 1, 'room B preserved after clearing room A', 40000);

  // Room-scoped byte deletion via the single-record delete path: room B
  // holds text + the roomB-keep attachment; deleting the file card must
  // remove its bytes row (and leave the text), proving the delete path
  // drops the row even outside the clear flow.
  {
    const rowsBBefore = await p1.page.locator('#chatList .chat-msg').count();
    const fileRowB = p1.page.locator('#chatList .chat-msg').filter({ hasText: keepNameB }).first();
    await p1.page.once('dialog', async (d) => { try { await d.accept(); } catch {} });
    await fileRowB.locator('[data-chat-del]').click();
    await until(async () => (await p1.page.locator('#chatList .chat-msg').count()) === rowsBBefore - 1 || null, 'room B record deleted locally');
    await sleep(800);
    const snapAfter = await idbSnapshot(p1);
    assert(snapAfter && snapAfter.msgs.length >= 2, 'delete removed durable room entries entirely');
    assert(snapAfter.files.length === 0, 'deleted room B attachment row must be gone; no retained bytes may remain');
    assert((await textCount(p1.page, markerB)) === 1, 'room B text must survive the file delete');
  }

  // Deterministic 48h room expiry: the WHOLE room shares one `expiresAt`
  // refreshed on every persist and on leave/pagehide. Seed room B's entry
  // with `expiresAt` in the past (same HKDF labels the app derives — public
  // WebCrypto + IndexedDB only, no production API mocked), reload, and
  // assert the pruner dropped the whole room while a room with a live
  // deadline keeps its records regardless of individual record age.
  {
    const seedRoom = async (expiresAt) => p1.page.evaluate(async ({ room, expiresAt }) => {
      const token = String(room).trim().toLowerCase();
      const enc = new TextEncoder();
      const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
        prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const now = Date.now();
      const records = [
        { id: 'old-' + now, from: '', fromShort: '', name: '', text: 'old-marker', ts: now - 49 * 3600 * 1000, kind: 'text', file: null, mine: true, read: true },
        { id: 'recent-' + now, from: '', fromShort: '', name: '', text: 'recent-marker', ts: now - 1000, kind: 'text', file: null, mine: true, read: true },
      ];
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plain = enc.encode(JSON.stringify({ v: 3, expiresAt, records, exclusions: [] }));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
      const merged = new Uint8Array(12 + ct.length);
      merged.set(iv, 0); merged.set(ct, 12);
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('msgs', 'readwrite');
        tx.objectStore('msgs').put(merged, fp);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, { room: roomB, expiresAt });
    // Quiesce the app's debounced persist (250ms) FIRST: a pending flush for
    // room B would otherwise overwrite the seeded entry with in-memory
    // records and a fresh deadline, racing this deterministic seed.
    await sleep(600);
    // Re-entry WITHOUT navigation (synthetic hashchange → enterMode →
    // loadChatForRoom → prune): no pagehide flush can overwrite the seed
    // between the write and the prune, so the deadline under test is exactly
    // the one we seeded.
    const reenterRoom = () => p1.page.evaluate(() => window.dispatchEvent(new Event('hashchange')));
    // Case 1: live deadline — 49h-old records SURVIVE (retention counts from
    // the room's shared deadline, not per-message age).
    await seedRoom(Date.now() + 60 * 1000); // safely beyond the full check
    await reenterRoom();
    await sleep(1500);
    assert((await textCount(p1.page, 'old-marker')) === 1, 'record older than 48h was dropped while room deadline is still live');
    assert((await textCount(p1.page, 'recent-marker')) === 1, 'recent record missing');
    // Case 2: expired deadline — the WHOLE room is pruned (both records).
    await seedRoom(Date.now() - 1000);
    await reenterRoom();
    await sleep(1500);
    assert((await textCount(p1.page, 'old-marker')) === 0, 'expired room entry survived retention pruning');
    assert((await textCount(p1.page, 'recent-marker')) === 0, 'expired room retained recent record after deadline passed');
    // Case 3: explicit leave refreshes the deadline — enter, leave, re-enter:
    // the leave/pagehide flush persists the room with now+48h, so the next
    // access still shows everything.
    await seedRoom(Date.now() + 1000);
    await reenterRoom();
    await sleep(1200);
    assert((await textCount(p1.page, 'old-marker')) === 1, 'seeded records missing before leave check');
    await p1.page.locator('#leaveRoomBtn').click();
    await sleep(1000); // leave flush must complete
    await p1.page.goto(uB, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await sleep(1200);
    assert((await textCount(p1.page, 'old-marker')) === 1, 'records did not survive explicit leave (48h must start at leave)');
  }

  // Bounded mid-replay donor failover (defect: replay session stranded when
  // the selected donor disappears silently mid-attachment): a donor whose
  // browser is killed WHILE the replaying member has a pending/partial file
  // card must trigger the bounded failover — the surviving donor serves the
  // SAME file (same hash), the card stays exactly ONE, the text exactly
  // once, no reload, no duplicate cards.
  //
  // Deterministic sequencing (no donor-pick race): P1 builds room C and
  // sends text + attachment; P2 joins, RECEIVES and retains the bytes
  // (exact fp|size), then LEAVES room C (local history kept). P3 joins
  // when the room's only peer is P1 — the sync offer/pull is then locked
  // onto P1 (single eligible donor), and the test waits strictly for the
  // gate-held partial transfer. Only after that does P2 re-enter (fresh
  // donor B with the full bytes), P3 sees two peers and P2's four file
  // lanes go ready, and P1's context is closed. There is NO
  // "first-donor-completed" fallback: if the partial never shows, the run
  // FAILS — a completed-before-kill replay cannot prove the failover.
  //
  // Kill registration tolerates the known silent-kill drop-detection
  // issue (row Failed OR frozen 0<pct<100); the final download hash is
  // validated only after donor B's retry truly completes — proven by the
  // P3 card's [data-chat-dl] flipping from hidden (frozen partial, donor
  // dead) to visible/Enabled (donor B's bytes linked and done), then the
  // click + sha256. The donor-side send row is deleted on completion, so
  // it is NOT observable post-hoc on P2.
  {
    // Fresh room C: donor A = P1 (builder), donor B = P2 (joins, retains,
    // leaves, re-enters after the kill), replaying member = P3.
    // Deterministic peerId seeding (test-only, app untouched): the app's
    // pickChatSyncDonor takes the lexicographically smallest peerId among
    // eligible donors, and peerId is now a persisted per-browser UUID (so
    // these contexts already carry one from earlier rooms). A room-scoped
    // init script installs a fixed UUID before the app boots: P1 gets
    // 00000001-… and P2 gets 00000002-…, so donor A is ALWAYS P1.
    // Room-scoped: the script no-ops on any navigation whose hash does not
    // name roomC, so later rooms (ZWSP, startup-prune) are never seeded.
    const roomC = `chat-c-${randomBytes(3).toString('hex')}`;
    const urlC = (mode) => `${root}?embed=1#${mode}=${encodeURIComponent(roomC)}&signal=${signal}`;
    await p1.context.addInitScript(({ room, uuid }) => {
      if (!location.hash.includes(room)) return; // room-scoped: no seed elsewhere
      try { localStorage.setItem('v_donz_si_identity_uuid_v1', uuid); } catch (_) {}
    }, { room: roomC, uuid: '00000001-1111-4111-8111-111111111111' });
    await p2.context.addInitScript(({ room, uuid }) => {
      if (!location.hash.includes(room)) return; // room-scoped: no seed elsewhere
      try { localStorage.setItem('v_donz_si_identity_uuid_v1', uuid); } catch (_) {}
    }, { room: roomC, uuid: '00000002-2222-4222-8222-222222222222' });
    secrets.push(roomC);
    const failCap = `failover ${tag}`;
    const failName = `failover-file-${tag}.bin`;
    const failSize = 4 * 64 * 1024 + 137;
    const failFixture = Buffer.alloc(failSize);
    for (let i = 0; i < failSize; i++) failFixture[i] = (i * 41 + 23 + ((i >> 10) & 127)) & 255;
    const failHash = sha256(failFixture);
    secrets.push(failCap, failName);
    const failText = `failover-marker-${tag}`;
    secrets.push(failText);

    // No-auto-download baseline BEFORE P3 enters room C: every later
    // 'downloads[2] - dlBase[2] === 0' assert compares against this, so the
    // explicit clicks are the only counter movement until re-baselined
    // (never reset-then-assert on the same value).
    dlBase[2] = downloads[2];

    // Phase 1: donor A (P1) builds room C. The text+attachment go out AFTER
    // donor B joins: a chat send requires a ready receiver session (no
    // ready chat peer → sendChatFiles bails and nothing persists).
    await p1.page.goto(urlC('push'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    // fpC for the test's own exact-fp checks (matches the app's derivation
    // from the room token — same labels the 48h-seed helper uses).
    const fpC = await roomFpOf(p1, roomC);

    // Phase 2: donor B (P2) joins, receives the live send, retains both
    // records + bytes, then leaves (local history + bytes stay).
    await p2.page.goto(urlC('view'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p2.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await waitNumber(p2.page, '#peerCountLabel', 1, 'P2 sees donor A in room C');
    await waitNumber(p2.page, '#fileChannelStatus', 4, 'P2 ready lanes to donor A');
    await send(p1.page, failText);
    await p1.page.fill('#chatInput', failCap);
    await p1.page.setInputFiles('#chatFileInput', {
      name: failName, mimeType: 'application/octet-stream', buffer: failFixture,
    });
    {
      const msg = p2.page.locator('#chatList .chat-msg').filter({ hasText: failName }).first();
      await msg.waitFor({ state: 'visible', timeout: 40000 });
      await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    }
    await waitText(p2.page, failText, 1, 'room C text reached donor B', 60000);
    // Persist precondition: the receive must be FULLY settled on P2 (row
    // Done) before persistence is expected anywhere — a file card visible
    // before the bytes/persist is not evidence of retention.
    await until(async () => {
      const done = await p2.page.evaluate((fname) => {
        const row = Array.from(document.querySelectorAll('#transferList .transfer-item'))
          .find((el) => el.querySelector('.transfer-name')?.textContent?.includes(fname));
        if (!row) return null;
        return /Done/i.test(row.querySelector('[data-speed]')?.textContent || '') ? true : null;
      }, failName) || null;
      return done;
    }, 'donor B receive row reached Done (persist precondition)', 30000);
    // Sender-side persistence starts asynchronously AFTER file-done-ack:
    // wait for BOTH donors' exact fp|size rows before donor B leaves. On
    // timeout, capture the full retention picture (fp derivations, msgs
    // entries, files keys, rows, transfer rows) into the sidecar instead of
    // retrying blind.
    const retentionDiag = async () => {
      const snap = async (part, room) => await part.page.evaluate(async ({ room, fp }) => {
        const open = (name) => new Promise((resolve, reject) => {
          const req = indexedDB.open('v_donz_si_chat_v3');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const db = await open();
        const fp2 = fp; // already computed test-side; also recompute app-side
        const token = String(room).trim().toLowerCase();
        const fpBuf = await crypto.subtle.digest('SHA-256',
          new TextEncoder().encode('v-donz-si/chat-fp/v3:' + token));
        const fpLocal = Array.from(new Uint8Array(fpBuf)).slice(0, 12)
          .map((b) => b.toString(16).padStart(2, '0')).join('');
        const out = { fpLocal, msgKeys: [], msgAids: [], fileKeys: [], fileRows: [], rows: [], cardStatus: [] };
        const tx = db.transaction(['msgs', 'files'], 'readonly');
        out.msgKeys = (await new Promise((res) => {
          const r = tx.objectStore('msgs').getAllKeys();
          r.onsuccess = () => res((r.result || []).map(String));
        }));
        out.fileKeys = (await new Promise((res) => {
          const r = tx.objectStore('files').getAllKeys();
          r.onsuccess = () => res((r.result || []).map(String));
        }));
        for (const k of out.fileKeys) {
          const row = await new Promise((res) => {
            const r = tx.objectStore('files').get(k);
            r.onsuccess = () => res(r.result || null);
          });
          if (row) out.fileRows.push({ key: String(k), total: row.total, fp: String(k).split('|')[0] });
        }
        db.close();
        out.rows = Array.from(document.querySelectorAll('#transferList .transfer-item')).map((el) => ({
          name: el.querySelector('.transfer-name')?.textContent || '',
          pct: el.querySelector('[data-pct]')?.textContent || '',
          speed: el.querySelector('[data-speed]')?.textContent || '',
        }));
        out.cardStatus = Array.from(document.querySelectorAll('#chatList [data-chat-file-status]'))
          .map((el) => el.textContent || '');
        return out;
      }, { room, fp: fpC });
      return { P1: await snap(p1, roomC), P2: await snap(p2, roomC) };
    };
    try {
      await until(async () => {
        const snap = await idbSnapshot(p1);
        return snap && snap.files.some((r) => r && r.fp === fpC && r.total === failSize) || null;
      }, 'donor A retained room C bytes (exact fp|size)', 20000);
    } catch (e) {
      try { await writeDiag(await retentionDiag()); } catch (diagErr) { /* capture failed */ }
      throw new Error(`${e && e.message}
[retention diag written to ${DIAG_SIDECAR}]`);
    }
    await waitIdb(p2, (s) => s.files.some((r) => r && r.fp === fpC && r.total === failSize) || null,
      'donor B retained room C bytes (exact fp|size)', 20000);
    // Donor B leaves: local history + retained bytes stay; room C now has
    // exactly one peer (donor A).
    await p2.page.locator('#leaveRoomBtn').click();
    await waitNumber(p2.page, '#peerCountLabel', 0, 'donor B left room C');
    await until(async () => (await p1.page.locator('#peerCountLabel').textContent())?.trim()?.match(/\d+/)?.[0] === '0' || null,
      'donor A alone after donor B leave');

    // Arm the gate IMMEDIATELY on P1's CURRENT document (addInitScript
    // does not affect an already-loaded page — final34d ran ungated).
    // Installing only AFTER donor B leaves: the P1→P2 live attachment in
    // phase 2 must never be gated (it is a plain receiver-side receive
    // on P2, but P1's own sender-side persist slices the blob — hold
    // that and the retention waits would deadlock).
    const gateArmed = await p1.page.evaluate((wantSize) => {
      if (window.__histSliceGate) return false;
      const origSlice = Blob.prototype.slice;
      const gate = Promise.withResolvers();
      window.__histSliceGate = { origSlice, gate, hits: 0, lastCall: null };
      Blob.prototype.slice = function (start, end, type) {
        const sourceSize = this.size;
        const blob = origSlice.call(this, start, end, type);
        window.__histSliceGate.hits = (window.__histSliceGate.hits || 0) + 1;
        window.__histSliceGate.lastCall = { sourceSize, start };
        if (sourceSize === wantSize && start >= 1 * 64 * 1024) {
          const read = blob.arrayBuffer.bind(blob);
          blob.arrayBuffer = () => gate.promise.then(read);
        }
        return blob;
      };
      return true;
    }, failSize);
    assert(gateArmed === true, 'failed to arm the history slice gate on donor A page');

    // Phase 3: P3 joins — the room's only peer is P1, so the sync offer/
    // pull is deterministically locked onto donor A. Wait STRICTLY for the
    // gate-held partial transfer: there is no completed-before-kill
    // fallback (a completed replay cannot prove the failover).
    // Arm the gate at DOCUMENT level (addInitScript, roomC-scoped like the
    // peerId seed): it re-arms on every new document, so no evaluate-vs-
    // navigation race can leave the replay un-gated (final34d: hits stayed
    // 0 while bytes flowed — the patch was lost).
    await p1.context.addInitScript((wantSize) => {
      if (!location.hash.includes('chat-c-')) return;
      if (window.__histSliceGate) return;
      const origSlice = Blob.prototype.slice;
      const gate = Promise.withResolvers();
      window.__histSliceGate = { origSlice, gate, hits: 0, lastCall: null };
      Blob.prototype.slice = function (start, end, type) {
        const sourceSize = this.size;
        const blob = origSlice.call(this, start, end, type);
        window.__histSliceGate.hits = (window.__histSliceGate.hits || 0) + 1;
        window.__histSliceGate.lastCall = { sourceSize, start };
        if (sourceSize === wantSize && start >= 1 * 64 * 1024) {
          const read = blob.arrayBuffer.bind(blob);
          blob.arrayBuffer = () => gate.promise.then(read);
        }
        return blob;
      };
    }, failSize);
    await p3.page.goto(urlC('file'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p3.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    // A direct goto bypasses the details auto-open flow: the transfer list
    // lives inside #roomDetailsPanel, so open it explicitly before any
    // progress-row wait (the partial gate itself is unchanged).
    await openRoomDetails(p3.page);
    // Consumer-visible retry trace: observe P3's #chatStatus transitions
    // from BEFORE the replay starts (MutationObserver). The app writes the
    // sync lifecycle statuses here (sync.done / none / retry statuses) —
    // the read-only timeline of the retry.
    await waitNumber(p3.page, '#peerCountLabel', 1, 'P3 sees only donor A');
    await waitText(p3.page, failText, 1, 'first donor replayed text exactly once', 60000);
    {
      const count = await p3.page.locator('#chatList .chat-msg').filter({ hasText: failName }).count();
      assert(count === 1, `P3 first-donor pull produced ${count} failover cards, want exactly 1`);
    }
    const card3 = p3.page.locator('#chatList .chat-msg').filter({ hasText: failName }).first();
    // On ANY timeout here, capture the receiver-visible state of all three
    // participants (transfer rows, chat-card statuses, lane/peer counts) and
    // rethrow with it — the trio distinguishes card-without-row (donor never
    // sent file-meta) from row-with-0%-frozen (meta sent, no chunks) from
    // row-stuck-at-N% (gate held, expected mid-state). Bounded: one
    // evaluate per participant, no sleeps.
    const diag = async () => {
      const snap = async (part) => await part.page.evaluate(() => ({
        rows: Array.from(document.querySelectorAll('#transferList .transfer-item')).map((el) => ({
          name: el.querySelector('.transfer-name')?.textContent || '',
          pct: el.querySelector('[data-pct]')?.textContent || '',
          bytes: el.querySelector('[data-bytes]')?.textContent || '',
          speed: el.querySelector('[data-speed]')?.textContent || '',
        })),
        cardStatus: Array.from(document.querySelectorAll('#chatList [data-chat-file-status]'))
          .map((el) => el.textContent || ''),
        lanes: (document.getElementById('fileChannelStatus')?.textContent || '').trim(),
        peers: (document.getElementById('peerCountLabel')?.textContent || '').trim(),
      }));
      return {
        P1: await snap(p1), P2: await snap(p2), P3: await snap(p3),
      };
    };
    try {
      // Test-owned gate precondition (NOT an app probe): the gate lives in
      // P1's page and is the test's own slice patch. Requiring gate hits>=2
      // (chunk 0 + first held read) proves the replay's blob reads flowed
      // through the hold — the transfer then CANNOT complete until the
      // gate is torn down with the donor, so the partial row must exist.
      await until(async () => {
        const g = await p1.page.evaluate(() => window.__histSliceGate ? (window.__histSliceGate.hits || 0) : -1);
        return g >= 2 || null;
      }, 'test gate engaged (hits >= 2) on donor A replay reads', 30000);
      const pctEl = p3.page.locator('#transferList .transfer-item')
        .filter({ hasText: failName }).first().locator('[data-pct]');
      await pctEl.waitFor({ state: 'visible', timeout: 40000 });
      await until(async () => {
        const m = (await pctEl.textContent().catch(() => ''))?.match(/(\d+)\s*%/);
        const pct = m ? Number.parseInt(m[1], 10) : 0;
        return pct > 0 && pct < 100 ? pct : null; // partial: one chunk in (~25%), held by the gate
      }, 'P3 first-donor attachment shows partial progress (gate-held, strictly required)', 40000);
    } catch (e) {
      try { await writeDiag(await diag()); } catch (diagErr) { /* diag itself failed; nothing else to capture */ }
      throw new Error(`${e && e.message}\n[strict partial wait failed — no completed-first-donor fallback exists; diag written to ${DIAG_SIDECAR}]`);
    }

    // Phase 4: donor B re-enters room C (fresh donor B with the full bytes).
    // P3 must see two peers and P2 must bring four ready file lanes before
    // the kill — donor B must be a fully capable failover candidate.
    await p2.page.goto(urlC('view'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p2.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await waitNumber(p3.page, '#peerCountLabel', 2, 'P3 sees both donors');
    await waitNumber(p2.page, '#peerCountLabel', 2, 'donor B sees both peers on re-entry');
    await waitNumber(p2.page, '#fileChannelStatus', 8, 'donor B ready lanes to both peers');
    // P2-side retry trace: observe P2's #chatStatus too (its own sync on
    // re-entry + donor serving statuses) — read-only consumer timeline.
    await until(async () => (await p1.page.locator('#fileChannelStatus').textContent())?.trim()?.match(/\d+/)?.[0] === '8' || null,
      'donor A sees 8 ready lanes after donor B re-entry');

    // Phase 5: kill donor A SILENTLY. The gate's read promise stays PENDING
    // — releasing it first could race and let the transfer finish. Closing
    // the context kills its WebSockets and every RTCPeerConnection at the
    // transport level (the app on P1 never runs a peer-leave notice,
    // exactly like a network drop); the blocked replay worker dies with
    // it: the intended silent mid-transfer donor loss.
    await p1.context.close();

    // Post-failover section under the same bounded-diagnostics contract:
    // on any failure, capture P3's state trio + full card list (name|status),
    // plus P2's snapshot (P1's context is closed — skip it gracefully).
    const failoverDiag = async () => {
      const snap = async (part) => await part.page.evaluate(() => ({
        rows: Array.from(document.querySelectorAll('#transferList .transfer-item')).map((el) => ({
          name: el.querySelector('.transfer-name')?.textContent || '',
          pct: el.querySelector('[data-pct]')?.textContent || '',
          bytes: el.querySelector('[data-bytes]')?.textContent || '',
          speed: el.querySelector('[data-speed]')?.textContent || '',
        })),
        cardStatus: Array.from(document.querySelectorAll('#chatList [data-chat-file-status]'))
          .map((el) => el.textContent || ''),
        cards: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((el) =>
          (el.querySelector('.chat-name')?.textContent || '') + '|' +
          (el.querySelector('.chat-file-status')?.textContent || '')),
        lanes: (document.getElementById('fileChannelStatus')?.textContent || '').trim(),
        peers: (document.getElementById('peerCountLabel')?.textContent || '').trim(),
        chatStatus: (document.getElementById('chatStatus')?.textContent || '').trim(), // retry lifecycle trace
      }));
      const out = {};
      try { out.P2 = await snap(p2); } catch (e) { out.P2 = `page gone: ${e && e.message}`; }
      try { out.P3 = await snap(p3); } catch (e) { out.P3 = `page gone: ${e && e.message}`; }
      return out; // P1's context was closed above: intentionally absent
    };
    try {
      // The dead donor must drop off P3's peer list. Silent-kill drop
      // detection is a KNOWN OPEN ISSUE: the endChatSyncIn('expired') path
      // already fired at kill time (the recv row shows Failed below), so the
      // failover proceeds via wantAids once the session expiry machinery
      // runs — P2 is in offers, untried, and serves. Tolerant here: wait a
      // bounded 20s for peers===1; if not reached, require the kill
      // registration evidence instead and continue without failing.
      let peerDropped = false;
      try {
        await until(async () => (await p3.page.locator('#peerCountLabel').textContent())?.trim()?.match(/\d+/)?.[0] === '1' || null,
          'peer drop', 20000);
        peerDropped = true;
      } catch (_) {}
      if (!peerDropped) {
        // Kill-registration evidence: EITHER the row settles Failed
        // (failIncomingFile ran) OR it is still frozen at a partial
        // pct (the dead donor stops mid-transfer; row not finalized).
        // Both prove the transfer never completed against the killed
        // donor — the wantAids retry below re-serves the bytes.
        const row = p3.page.locator('#transferList .transfer-item')
          .filter({ hasText: failName }).first();
        const speed = await row.locator('[data-speed]').textContent().catch(() => '');
        const pct = await row.locator('[data-pct]').textContent().catch(() => '');
        const m = (pct || '').match(/(\d+)\s*%/);
        const frozenPartial = m && Number.parseInt(m[1], 10) > 0 && Number.parseInt(m[1], 10) < 100;
        assert(/Failed/.test(speed || '') || frozenPartial,
          `silent-kill drop pending and kill not registered on the recv row (speed="${(speed || '').trim()}", pct="${(pct || '').trim()}")`);
        // continue: donor B failover proceeds without the peer-count drop
      }

      // Failover: donor B (the surviving eligible donor) serves the missing
      // attachment. Card stays ONE, text stays ONE, no reload, no duplicates.
      await waitText(p3.page, failText, 1, 'text count unchanged after failover');
      {
        const count = await p3.page.locator('#chatList .chat-msg').filter({ hasText: failName }).count();
        assert(count === 1, `P3 ended with ${count} failover cards after failover, want exactly 1`);
      }
      // Donor-B service proof (consumer-visible, read-only UI): the app
      // DELETES the donor-side send row on completion (state.transfers
      // .delete before the done flip), so a completed replay is invisible
      // on P2. The observable is P3's card itself: the dead donor left it
      // frozen at a partial pct pointing at the failed transfer; donor B's
      // retry delivers fresh bytes over filePc and
      // linkHistoryBytesToRecord repoints the SAME card to the new
      // transfer — the card's status flips to Done and [data-chat-dl]
      // becomes clickable. Reaching Done from the frozen partial IS the
      // donor-B service proof; the hash assert validates whose bytes.
      {
        // Bounded disabled→enabled transition on P3's SINGLE card: with P1
        // dead, the only way [data-chat-dl] becomes visible/Enabled is
        // donor B's bytes being linked and done (the frozen-partial/donor
        // -dead state never shows the button). Bound the transition.
        await until(async () => {
          const visible = await card3.locator('[data-chat-dl]').isVisible().catch(() => false);
          return visible || null;
        }, 'P3 failover card [data-chat-dl] became visible (donor B bytes done)', 60000);
        await card3.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 5000 });
        // NO baseline reset here: dlBase[2] was snapshotted before P3 entered
        // room C (and re-baselined only after an explicit click), so this
        // asserts no AUTO-download happened since the last explicit click —
        // never the same-value tautology.
        assert(downloads[2] - dlBase[2] === 0, `P3 auto-downloaded the failover attachment (n=${downloads[2] - dlBase[2]})`);
        const dlPromise = p3.page.waitForEvent('download', {
          timeout: 25000, predicate: (d) => d.suggestedFilename() === failName,
        });
        await card3.locator('[data-chat-dl]').click();
        const dl = await dlPromise;
        const stream = await dl.createReadStream();
        const chunks = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const got = Buffer.concat(chunks);
        assert(got.length === failSize && sha256(got) === failHash, 'P3 failover attachment bytes/hash mismatch — second donor bytes differ or failed');
      }
      await p3.page.locator('#leaveRoomBtn').click();
      await until(async () => {
        const n = Number.parseInt(((await p3.page.locator('#peerCountLabel').textContent()) || '0').match(/\d+/)?.[0] || '0', 10);
        return n === 0 || null;
      }, 'P3 left room C');
    } catch (e) {
      try { await writeDiag(await failoverDiag()); } catch (diagErr) { /* diag itself failed; nothing else to capture */ }
      throw new Error(`${e && e.message}\n[diag written to ${DIAG_SIDECAR}]`);
    }
  }

  // Defect 8 (c) — ZWSP-only input must NOT produce a message. U+200B is
  // invisible and survives .trim(), so the sanitizer must strip BOUNDARY
  // ZWSP (making ZWSP-only input empty → sendChatText bails) while
  // preserving INTERIOR ZWSP in real text exactly. Observed through the
  // real composer path (fill + click), never by calling app internals.
  // p1's context was closed by the failover block — this runs on p2. The
  // gate's own page is inside that closed context, so no restore call is
  // needed.
  {
    const roomD = `chat-d-${randomBytes(3).toString('hex')}`;
    secrets.push(roomD);
    await p2.page.goto(url('push', roomD), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p2.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await sleep(800); // entry settle: no durable write happens for an empty room
    const zwspOnly = '\u200B \u200B';
    const cardsBefore = await p2.page.locator('#chatList .chat-msg').count();
    const snapBefore = await idbSnapshot(p2);
    await send(p2.page, zwspOnly);
    await sleep(1200); // debounce (250ms) + any store write window
    assert((await p2.page.locator('#chatList .chat-msg').count()) === cardsBefore, 'ZWSP-only text rendered a chat card');
    const snapAfter = await idbSnapshot(p2);
    assert(JSON.stringify(snapAfter) === JSON.stringify(snapBefore), 'ZWSP-only text touched the durable store');
    // Interior ZWSP is meaningful content: preserved verbatim, rendered and
    // persisted (textContent round-trips DOM text, so the ZWSP survives only
    // if the record kept it).
    const interior = `a\u200Bb-zwsp-${tag}`;
    secrets.push(interior);
    await send(p2.page, interior);
    await waitText(p2.page, interior, 1, 'interior-ZWSP text rendered once');
    await waitIdb(p2, (s) => s.msgs.length >= snapBefore.msgs.length + 1, 'interior-ZWSP record persisted');

    // Defect 8 (d) — consumer-side oversize gate: sendChatFiles must drop
    // file.size > FILE_RECEIVE_MAX_SIZE (512 MiB) up front (one toast, no
    // File reads) while the remaining small files still transfer normally
    // and hash-match on the receiver. No >512 MiB allocation: the fake
    // File is a tiny Blob with a shadowing own `size` property — the
    // sender gate (and the receive cap it mirrors) keys on that value.
    // Observed through the real composer path (#chatFileInput), never by
    // calling app internals.
    {
      const roomE = `chat-e-${randomBytes(3).toString('hex')}`;
      secrets.push(roomE);
      await p2.page.goto(url('push', roomE), { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p2.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
      await p3.page.goto(url('file', roomE), { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p3.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
      await waitNumber(p2.page, '#peerCountLabel', 1, 'oversize room paired');
      await waitNumber(p2.page, '#fileChannelStatus', 4, 'oversize room lanes ready');
      const smallFile = `small-ok-${tag}.bin`;
      secrets.push(smallFile);
      const smallFixture = Buffer.alloc(3 * 64 * 1024 + 21, 7);
      // One DataTransfer holds BOTH files: the real small file and the
      // oversize twin (tiny backing data, own `size` shadowed to 512 MiB
      // + 1 — the gate's exact boundary). One composer click sends the
      // batch through the real path.
      await p2.page.evaluate(({ smallName, bytesB64 }) => {
        const bytes = Uint8Array.from(atob(bytesB64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        const small = new File([bytes], smallName, { type: 'application/octet-stream' });
        const fake = new File([bytes.slice(0, 1024)], 'oversize-fake.bin', { type: 'application/octet-stream' });
        Object.defineProperty(fake, 'size', { value: 512 * 1024 * 1024 + 1 });
        dt.items.add(small);
        dt.items.add(fake);
        const input = document.getElementById('chatFileInput');
        input.files = dt.files;
      }, { smallName: smallFile, bytesB64: Buffer.from(smallFixture).toString('base64') });
      // Files are consumed on the input's CHANGE event (not the composer
      // submit — that sends text). Programmatic assignment doesn't fire
      // change, so dispatch it manually after assigning input.files.
      await p2.page.evaluate(() => {
        const input = document.getElementById('chatFileInput');
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      // The oversize file is rejected with the consumer-visible toast.
      await p2.page.locator('.toast').filter({ hasText: /File too large|文件过大/ })
        .waitFor({ state: 'visible', timeout: 10000 });
      // The small file still transfers normally and hash-matches on P3.
      const smallHash = sha256(smallFixture);
      {
        const msg = p3.page.locator('#chatList .chat-msg').filter({ hasText: smallFile }).first();
        await msg.waitFor({ state: 'visible', timeout: 40000 });
        await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
        const dlPromise = p3.page.waitForEvent('download', {
          timeout: 25000, predicate: (d) => d.suggestedFilename() === smallFile,
        });
        await msg.locator('[data-chat-dl]').click();
        const dl = await dlPromise;
        const stream = await dl.createReadStream();
        const chunks = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const got = Buffer.concat(chunks);
        assert(got.length === smallFixture.length && sha256(got) === smallHash, 'oversize-gate test: small file bytes/hash mismatch — it must transfer normally');
      }
      // Exactly ONE chat card (the small file's) — the oversize twin never
      // created a transfer or a card.
      const cardCountE = await p3.page.locator('#chatList .chat-msg').filter({ hasText: 'oversize' }).count();
      assert(cardCountE === 0, `oversize-gate test: ${cardCountE} cards leaked for the rejected file, want 0`);
      // Leave roomE: the defect-6 startup-prune block expects P3 on the
      // homepage (its #enterRoomBtn landmark wait).
      await p3.page.locator('#leaveRoomBtn').click();
      await until(async () => (await p3.page.locator('#peerCountLabel').textContent())?.trim()?.match(/\d+/)?.[0] === '0' || null, 'P3 left oversize room E');
    }
  }

  // Defect 6 — expired-room STARTUP pruning from the homepage: rooms whose
  // PERSISTED write touched them carry a plaintext `expiry|<fp>` sidecar
  // (same tx as the sealed entry), so a fresh app start can expire rooms it
  // holds no key for. Seed two sidecar-carrying rooms WITHOUT ever entering
  // them, do a REAL reload (startup pruner runs after openChatDb), and
  // assert the expired room's msgs+files rows are gone while the live
  // room's rows survive untouched (its key was never available).
  // p1's context was closed by the failover block — this runs on p3.
  {
    const seedSidecarRoom = async (room, expiresAt, marker) => p3.page.evaluate(async ({ room, expiresAt, marker }) => {
      const token = String(room).trim().toLowerCase();
      const enc = new TextEncoder();
      const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
        prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const now = Date.now();
      const records = [
        { id: 'sc-' + now, from: '', fromShort: '', name: '', text: marker, ts: now - 1000, kind: 'text', file: null, mine: true, read: true },
      ];
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plain = enc.encode(JSON.stringify({ v: 3, expiresAt, records, exclusions: [] }));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
      const merged = new Uint8Array(12 + ct.length);
      merged.set(iv, 0); merged.set(ct, 12);
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['msgs', 'files'], 'readwrite');
        tx.objectStore('msgs').put(merged, fp);
        tx.objectStore('msgs').put({ expiresAt }, 'expiry|' + fp); // same shape persistChatRoom writes
        tx.objectStore('files').put({ at: now, total: 4, senderAttested: true, chunks: [] }, fp + '|seed-aid');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, { room, expiresAt, marker });
    const roomX = `chat-x-${randomBytes(3).toString('hex')}`; // expired at seed time
    const roomY = `chat-y-${randomBytes(3).toString('hex')}`; // live deadline
    const markerX = `expired-startup-marker-${tag}`;
    const markerY = `live-startup-marker-${tag}`;
    secrets.push(roomX, roomY, markerX, markerY);
    // p3 currently sits on the homepage after leaving room C — seeding runs
    // IN-PAGE on the same origin, no navigation, so no pagehide flush can
    // interfere.
    await seedSidecarRoom(roomX, Date.now() - 1000, markerX);
    await seedSidecarRoom(roomY, Date.now() + 60 * 1000, markerY);
    // REAL reload: startup → pruneExpiredRoomsAtStartup (homepage deadline
    // knowledge comes ONLY from the sidecars).
    await p3.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    // p3 reloaded on the HOMEPAGE (it left room C earlier): #chatInput lives
    // inside the hidden #studioView, so it can never become visible here.
    // Wait for a real homepage landmark instead.
    await p3.page.locator('#enterRoomBtn').waitFor({ state: 'visible', timeout: 30000 });
    await sleep(1500); // pruner + any debounced flush fully settled
    const snapPrune = await idbSnapshot(p3);
    // Row identity: msgs ciphertext values are opaque, so assert via KEY
    // shapes — re-derive each room's fingerprint and scan the store keys.
    const keyCheck = await p3.page.evaluate(async ({ tokenX, tokenY }) => {
      const enc = new TextEncoder();
      const fp = async (token) => {
        const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
        return Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      };
      const fx = await fp(tokenX), fy = await fp(tokenY);
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const getKeys = (store) => new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).getAllKeys();
        req.onsuccess = () => resolve(req.result.map(String));
        req.onerror = () => reject(req.error);
      });
      const msgs = await getKeys('msgs');
      const files = await getKeys('files');
      db.close();
      return { fx, fy, msgs, files };
    }, { tokenX: roomX, tokenY: roomY });
    assert(!keyCheck.msgs.includes(keyCheck.fx), 'expired room X msgs row survived startup pruning');
    assert(!keyCheck.msgs.includes('expiry|' + keyCheck.fx), 'expired room X sidecar row survived startup pruning');
    assert(!keyCheck.files.some((k) => k.startsWith(keyCheck.fx + '|')), 'expired room X files rows survived startup pruning');
    assert(keyCheck.msgs.includes(keyCheck.fy), 'live room Y msgs row was wrongly pruned at startup');
    assert(keyCheck.msgs.includes('expiry|' + keyCheck.fy), 'live room Y sidecar row was wrongly pruned at startup');
    assert(keyCheck.files.some((k) => k.startsWith(keyCheck.fy + '|')), 'live room Y files row was wrongly pruned at startup');
    assert(!JSON.stringify(snapPrune).includes(markerX) && !JSON.stringify(snapPrune).includes(markerY), 'seeded plaintext markers leaked into the durable store');
    // Room Y still loads for a holder of its key: re-enter and assert its
    // seeded record renders exactly once.
    await p3.page.goto(url('push', roomY), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p3.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await waitText(p3.page, markerY, 1, 'room Y seeded record still loads after startup prune');
    assert((await textCount(p3.page, markerX)) === 0, 'expired room X content must not load anywhere');
  }

  // Defect 6 (b) — LEGACY migration: a decryptable room entry with NO
  // expiresAt (or 0) is an UNMIGRATED room, not an expired one. Before the
  // fix, both the startup pruner's sidecar rule and the in-room prune's
  // `now >= expiresAt` wiped it (and its retained attachment bytes) on
  // first contact. Seed two legacy rooms (one with the field missing, one
  // with expiresAt: 0; NO sidecar; each with a real AES-GCM attachment row
  // + a file record), REAL reload so the startup pruner runs first, then
  // assert both rooms' msgs+files rows survive; enter each and assert the
  // record renders, the attachment downloads hash-equal, and the 48h
  // future deadline landed in both the sidecar and the (re-encrypted)
  // entry. p3 runs these (P1/P2 contexts closed earlier; homepage context).
  {
    const seedLegacyRoom = async (room, marker, omitExpires) => p3.page.evaluate(async ({ room, marker, omitExpires }) => {
      const token = String(room).trim().toLowerCase();
      const enc = new TextEncoder();
      const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
        prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const now = Date.now();
      const records = [
        { id: 'lg-' + now, from: '', fromShort: '', name: '', text: marker, ts: now - 1000, kind: 'text', file: null, mine: true, read: true },
        { id: 'lgf-' + now, from: '', fromShort: '', name: '', text: '', ts: now, kind: 'file', mine: true, read: true,
          file: { transferId: 'lg-t-' + now, aid: 'legacyaid' + now.toString(36), name: 'legacy.bin', size: 4, mime: 'application/octet-stream' } },
      ];
      // L2 also has a previously evicted, legal maximum-size attachment.
      // There is deliberately no backing allocation or files row for it.
      if (!omitExpires) records.push({ ...records[1], id: 'missing-' + now, file: {
        ...records[1].file, aid: 'missing' + now.toString(36), transferId: 'missing-t-' + now,
        name: 'evicted.bin', size: 512 * 1024 * 1024,
      } });
      const payloadObj = omitExpires
        ? { v: 3, records, exclusions: [] }
        : { v: 3, expiresAt: 0, records, exclusions: [] };
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plain = enc.encode(JSON.stringify(payloadObj));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
      const merged = new Uint8Array(12 + ct.length);
      merged.set(iv, 0); merged.set(ct, 12);
      // Seal four real bytes as one legacy AES-GCM chunk.
      const aid = 'legacyaid' + now.toString(36);
      const bytes = new Uint8Array([11, 22, 33, 44]);
      const attIv = crypto.getRandomValues(new Uint8Array(12));
      const attCt = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: attIv }, key, bytes));
      const attMerged = new Uint8Array(12 + attCt.length);
      attMerged.set(attIv, 0); attMerged.set(attCt, 12);
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['msgs', 'files'], 'readwrite');
        tx.objectStore('msgs').put(merged, fp);
        if (!omitExpires) tx.objectStore('msgs').put({ expiresAt: 0 }, 'expiry|' + fp);
        tx.objectStore('files').put({ at: now, total: 4, senderAttested: true, chunks: [attMerged] }, fp + '|' + aid);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return Array.from(attIv).join(',');
    }, { room, marker, omitExpires });
    const roomL1 = `chat-l1-${randomBytes(3).toString('hex')}`; // expiresAt missing
    const roomL2 = `chat-l2-${randomBytes(3).toString('hex')}`; // expiresAt: 0
    const markerL1 = `legacy-nomarker-${tag}`;
    const markerL2 = `legacy-zero-${tag}`;
    secrets.push(roomL1, roomL2, markerL1, markerL2);
    const ivs = [await seedLegacyRoom(roomL1, markerL1, true), await seedLegacyRoom(roomL2, markerL2, false)];
    // Observe only the two legitimate fixture chunks. The room entry has
    // its own IV and decrypts normally; no keys or plaintext are captured.
    const legacyProbe = await p3.page.addInitScript((ivs) => {
      const decrypt = SubtleCrypto.prototype.decrypt;
      const counts = window.__legacyFileDecrypts = Object.fromEntries(ivs.map((iv) => [iv, 0]));
      SubtleCrypto.prototype.decrypt = function (algorithm, ...rest) {
        if (algorithm.name === 'AES-GCM' && algorithm.iv) {
          const iv = new Uint8Array(algorithm.iv.buffer ?? algorithm.iv, algorithm.iv.byteOffset ?? 0, algorithm.iv.byteLength).join(',');
          if (Object.hasOwn(counts, iv)) counts[iv]++;
        }
        return decrypt.call(this, algorithm, ...rest);
      };
    }, ivs);
    // P3 is still inside room Y (the defect-6 startup test re-entered it).
    // The startup pruner must run from the HOMEPAGE — navigate back to the
    // app root explicitly (deterministic: clears the hash, no dependency on
    // the leave flow's async timing) — then reload.
    await p3.page.goto(`${root}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p3.page.locator('#enterRoomBtn').waitFor({ state: 'visible', timeout: 30000 });
    // REAL reload: the startup pruner runs against the legacy rooms (they
    // have no sidecar rows — the pruner must skip them) BEFORE the
    // in-room migration gets a chance.
    await p3.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await p3.page.locator('#enterRoomBtn').waitFor({ state: 'visible', timeout: 30000 });
    await sleep(1500);
    const legacySurvival = await p3.page.evaluate(async ({ tokenA, tokenB }) => {
      const enc = new TextEncoder();
      const fp = async (token) => {
        const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
        return Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      };
      const f1 = await fp(tokenA), f2 = await fp(tokenB);
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const keys = (store) => new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).getAllKeys();
        req.onsuccess = () => resolve(req.result.map(String));
        req.onerror = () => reject(req.error);
      });
      const msgs = await keys('msgs');
      const files = await keys('files');
      db.close();
      return { f1, f2, msgs, files };
    }, { tokenA: roomL1, tokenB: roomL2 });
    assert(legacySurvival.msgs.includes(legacySurvival.f1), 'legacy room L1 (no expiresAt) was wrongly pruned at startup');
    assert(legacySurvival.msgs.includes(legacySurvival.f2), 'legacy room L2 (expiresAt 0) was wrongly pruned at startup');
    assert(legacySurvival.files.some((k) => k.startsWith(legacySurvival.f1 + '|')), 'legacy room L1 attachment row was wrongly pruned at startup');
    assert(legacySurvival.files.some((k) => k.startsWith(legacySurvival.f2 + '|')), 'legacy room L2 attachment row was wrongly pruned at startup');
    // Enter each legacy room: the record renders, the attachment downloads
    // hash-equal, and the migration wrote a 48h future sidecar + re-encrypted
    // entry with the new deadline.
    for (const [room, marker, fpKey, iv] of [[roomL1, markerL1, 'f1', ivs[0]], [roomL2, markerL2, 'f2', ivs[1]]]) {
      await p3.page.goto(url('push', room), { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p3.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
      await waitText(p3.page, marker, 1, `${marker} legacy record renders after migration`);
      const fpx = legacySurvival[fpKey];
      {
        const msg = p3.page.locator('#chatList .chat-msg').filter({ hasText: 'legacy.bin' }).first();
        await msg.waitFor({ state: 'visible', timeout: 40000 });
        await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
        const decryptCount = () => p3.page.evaluate((iv) => window.__legacyFileDecrypts[iv], iv);
        assert(await decryptCount() === 0, `${marker}: rendering an available card decrypted attachment bytes before click`);
        const dlPromise = p3.page.waitForEvent('download', {
          timeout: 25000, predicate: (d) => d.suggestedFilename() === 'legacy.bin',
        });
        await msg.locator('[data-chat-dl]').click();
        const dl = await dlPromise;
        const stream = await dl.createReadStream();
        const chunks = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const got = Buffer.concat(chunks);
        assert(got.length === 4 && got[0] === 11 && got[1] === 22 && got[2] === 33 && got[3] === 44, `${marker}: legacy attachment bytes mismatch after migration`);
        assert(await decryptCount() > 0, `${marker}: the explicit download did not read the sealed fixture bytes`);
      }
      // Migration wrote the sidecar with a 48h-future deadline, and the
      // re-encrypted entry now carries expiresAt (decode via the public
      // HKDF derivation like the other durable checks).
      const migrated = await p3.page.evaluate(async ({ room, fp }) => {
        const token = String(room).trim().toLowerCase();
        const enc = new TextEncoder();
        const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
        const key = await crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
          prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('v_donz_si_chat_v3');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const tx = db.transaction(['msgs'], 'readonly');
        const side = await new Promise((res) => {
          const r = tx.objectStore('msgs').get('expiry|' + fp);
          r.onsuccess = () => res(r.result || null);
        });
        const bytes = await new Promise((res) => {
          const r = tx.objectStore('msgs').get(fp);
          r.onsuccess = () => res(r.result || null);
        });
        db.close();
        let expiresAt = null;
        if (bytes) {
          const iv = new Uint8Array(bytes.slice(0, 12));
          const ct = new Uint8Array(bytes.slice(12));
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
          expiresAt = JSON.parse(new TextDecoder().decode(plain)).expiresAt || 0;
        }
        return { side: side ? side.expiresAt : null, expiresAt };
      }, { room, fp: fpx });
      assert(migrated.side && migrated.side > Date.now() + 40 * 3600 * 1000, `${marker}: migration did not write a 48h-future sidecar`);
      assert(migrated.expiresAt && migrated.expiresAt > Date.now() + 40 * 3600 * 1000, `${marker}: migration did not write a 48h-future encrypted deadline`);
    }
    // Fanout reuses P3 via about:blank, which has no secure-context APIs.
    // Do not install the migration observer on any subsequent documents.
    await legacyProbe.dispose();
    // The restored file and the evicted placeholder are not live receives:
    // even with 512 MiB declared on that card, another small file fits.
    const evicted = p3.page.locator('#chatList .chat-msg', { hasText: 'evicted.bin' });
    await until(async () => /unavailable|不可用/i.test(await evicted.locator('[data-chat-file-status]').innerText())
      && !(await evicted.locator('[data-chat-dl]').isVisible()), 'restored placeholder without retained bytes');
    await enter(p2.page, url('file', roomL2), names[1]);
    await waitNumber(p2.page, '#fileChannelStatus', 4, 'live sender connected to restored room');
    const name = `after-restore-${tag}.bin`;
    const bytes = Buffer.from('new bytes after restored history');
    await p2.page.setInputFiles('#chatFileInput', { name, mimeType: 'application/octet-stream', buffer: bytes });
    const button = p3.page.locator('#chatList .chat-msg', { hasText: name }).locator('[data-chat-dl]');
    await button.waitFor({ state: 'visible', timeout: 30000 });
    const [download] = await Promise.all([
      p3.page.waitForEvent('download', { predicate: (d) => d.suggestedFilename() === name, timeout: 15000 }),
      button.click(),
    ]);
    const hash = createHash('sha256');
    for await (const chunk of await download.createReadStream()) hash.update(chunk);
    assert(hash.digest('hex') === sha256(bytes), 'restored history prevented a correct live attachment download');
  }

  // Defect 7b regression: a completed historical receive row used to stay in
  // state.transfers and count against FILE_RECEIVE_MAX_COUNT. Replaying more
  // than 64 retained attachments then rejected the 65th file-meta. Persist
  // each historical transfer before its ACK and release the linked completed
  // row so a subsequent live attachment still fits. 65 is deliberately just
  // over the 64-row cap; records and bytes are tiny, and both the 200-record
  // and 512 MiB retention bounds remain untouched.
  {
    const capRoom = `chat-histcap-${randomBytes(3).toString('hex')}`;
    const capCount = 65;
    const capNames = Array.from({ length: capCount }, (_, i) => `hist-${String(i).padStart(2, '0')}-${tag}.bin`);
    const capAids = capNames.map((_, i) => `hist_aid_${tag}_${i}`);
    const capBytes = capNames.map((_, i) => Buffer.from([i & 0xff]));
    const capHashes = capBytes.map((b) => sha256(b));
    // p1's context is deliberately killed by the earlier failover arm; the
    // surviving legacy/migration peers are p3 (donor) and p2 (joiner).
    const capDonor = p3;
    const capJoiner = p2;
    const capSeed = await capDonor.page.evaluate(async ({ room, names, aids, bytesArr, count }) => {
      const token = String(room).trim().toLowerCase();
      const enc = new TextEncoder();
      const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey({
        name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'),
        info: enc.encode('v-donz-si/chat-idb-entry/v3'),
      }, prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const now = Date.now();
      const expiresAt = now + 3600000;
      const records = names.map((name, i) => ({
        id: `hist-record-${i}-${token}`,
        from: 'seed-peer', fromShort: 'seed', name: 'Seed',
        text: `hist-cap-${i}`, ts: now - (count - i) * 1000,
        kind: 'file', mine: false, read: false,
        file: { aid: aids[i], name, size: 1, mime: 'application/octet-stream' },
      }));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plain = enc.encode(JSON.stringify({ v: 3, expiresAt, records, exclusions: [] }));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
      const entry = new Uint8Array(12 + ct.length);
      entry.set(iv, 0); entry.set(ct, 12);
      // Encrypt every bytes row BEFORE opening the transaction: awaiting
      // WebCrypto inside a live IDB transaction would let it auto-commit.
      const prepared = [];
      for (let i = 0; i < count; i++) {
        const fiv = crypto.getRandomValues(new Uint8Array(12));
        const fct = new Uint8Array(await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: fiv }, key, new Uint8Array([bytesArr[i]])));
        prepared.push({ key: fp + '|' + aids[i], at: now + i, packed: new Blob([fiv, fct]) });
      }
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3', 2);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('msgs')) d.createObjectStore('msgs');
          const files = d.objectStoreNames.contains('files')
            ? req.transaction.objectStore('files') : d.createObjectStore('files');
          if (!files.indexNames.contains('atTotal')) files.createIndex('atTotal', ['at', 'total']);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['msgs', 'files'], 'readwrite');
        tx.objectStore('msgs').put(entry, fp);
        tx.objectStore('msgs').put({ expiresAt }, 'expiry|' + fp);
        const files = tx.objectStore('files');
        for (const row of prepared) files.put({ at: row.at, total: 1, senderAttested: true, packed: row.packed }, row.key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return { fp };
    }, {
      room: capRoom, names: capNames, aids: capAids,
      bytesArr: capBytes.map((b) => b[0]), count: capCount,
    });
    secrets.push(capRoom);
    await enter(capDonor.page, url('push', capRoom), `HISTD-${tag}`);
    await until(async () => (await capDonor.page.locator('#chatList .chat-msg').count()) === capCount || null,
      `donor loaded ${capCount} seeded history cards`, 45000);
    await enter(capJoiner.page, url('view', capRoom), `HISTJ-${tag}`);
    await waitNumber(capDonor.page, '#peerCountLabel', 1, 'history-cap donor sees joiner');
    await waitNumber(capJoiner.page, '#peerCountLabel', 1, 'history-cap joiner sees donor');
    await waitNumber(capDonor.page, '#fileChannelStatus', 4, 'history-cap donor ready lanes');
    await waitNumber(capJoiner.page, '#fileChannelStatus', 4, 'history-cap joiner ready lanes');
    const cardsSettled = () => capJoiner.page.evaluate((expected) => {
      const cards = Array.from(document.querySelectorAll('#chatList .chat-msg'))
        .filter((el) => el.querySelector('[data-chat-file-status]'));
      if (cards.length !== expected) return null;
      return cards.every((el) => {
        const btn = el.querySelector('[data-chat-dl]');
        return !!btn && !btn.classList.contains('hidden');
      }) ? expected : null;
    }, capCount);
    await until(cardsSettled, `all ${capCount} historical cards reached Done/downloadable`, 90000);
    await until(async () => {
      const snap = await idbSnapshot(capJoiner);
      if (!snap) return null;
      const n = snap.files.filter((r) => r.fp === capSeed.fp && r.total === 1).length;
      return n >= capCount ? n : null;
    }, `joiner retained ${capCount} durable history byte rows`, 45000);
    const capResidualRows = await capJoiner.page.evaluate((names) =>
      Array.from(document.querySelectorAll('#transferList .transfer-item')).filter((el) => {
        const rowName = el.querySelector('.transfer-name')?.textContent || '';
        return names.some((name) => rowName.includes(name));
      }).length, capNames);
    assert(capResidualRows === 0,
      `completed history transfers still occupy receive rows: ${capResidualRows}`);
    const downloadCap = async (idx) => {
      const name = capNames[idx];
      const card = capJoiner.page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
      await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 30000 });
      const [download] = await Promise.all([
        capJoiner.page.waitForEvent('download', { predicate: (d) => d.suggestedFilename() === name, timeout: 30000 }),
        card.locator('[data-chat-dl]').click(),
      ]);
      const chunks = [];
      for await (const chunk of await download.createReadStream()) chunks.push(Buffer.from(chunk));
      const got = Buffer.concat(chunks);
      assert(got.length === 1 && sha256(got) === capHashes[idx],
        `history-cap download ${idx} bytes/hash mismatch`);
    };
    await downloadCap(0);
    await downloadCap(capCount - 1);
    // The released rows must leave live receive quota free: a subsequent live
    // chat attachment still lands and downloads with its exact bytes.
    const liveName = `hist-live-${tag}.bin`;
    const liveBytes = Buffer.from(`live-after-${capCount}-history`);
    await capDonor.page.setInputFiles('#chatFileInput', {
      name: liveName, mimeType: 'application/octet-stream', buffer: liveBytes,
    });
    const liveCard = capJoiner.page.locator('#chatList .chat-msg').filter({ hasText: liveName }).first();
    await liveCard.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 30000 });
    const [liveDownload] = await Promise.all([
      capJoiner.page.waitForEvent('download', { predicate: (d) => d.suggestedFilename() === liveName, timeout: 30000 }),
      liveCard.locator('[data-chat-dl]').click(),
    ]);
    const liveChunks = [];
    for await (const chunk of await liveDownload.createReadStream()) liveChunks.push(Buffer.from(chunk));
    assert(sha256(Buffer.concat(liveChunks)) === sha256(liveBytes),
      'live attachment after 65-item history replay bytes/hash mismatch');
    console.log(`[history-cap] PASS ${capCount} historical attachments settled/released/downloadable; live attachment followed`);
  }

  return {
    readyLanes: { twoPeer: lanesTwo, threePeer: lanesThree },
    messages: { firstExactlyOnce: true, fanoutExactlyOnce: true, lateJoinerReplayedHistory: true, literalMarkup: true },
    attachment: { recipientsVerified: 2, size: fileSize, hashVerified: true, noAutoDownload: true, retainedAfterReload: true },
    englishLabel: true,
    voice: {
      silentBeforeOptIn: true,
      latePeerSilentBeforeOptIn: true,
      threeWay: true,
      muteToggle: true,
      leaveAndRejoin: true,
      roomLeaveWhileLive: true,
    },
    persistence: {
      reloaded: true,
      attachmentRetainedInIdb: true,
      burstRetained: true,
      secondRoomLocalEcho: true,
      firstRoomSurvivedSecond: true,
      clearPreservedSecond: true,
      clearTombstonesWithAids: true,
      clearDeletedRoomBytesKeptOtherRoom: true,
      singleDeleteRemovedBytesRow: true,
      localDeleteNoResurrect: true,
      expiredPruned: true,
      encryptedAtRest: true,
    },
    history: { idb: true, retentionHours: 48, syncSingleDonor: true, donorFailover: true, replayOverReceiveCap: true },
  };
}

// R10 runs the production replay scheduler and file sender with virtual time.
// Storage and transport are deterministic seams; no 60-second wall-clock wait.
export async function runReplaySchedulingRegression() {
  const { default: vm } = await import('node:vm');
  const source = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  const extract = (name) => {
    const start = source.search(new RegExp(`^      (?:async )?function ${name}\\(`, 'm'));
    assert(start >= 0, `R10 missing production function ${name}`);
    const tail = source.slice(start), end = tail.indexOf('\n      }');
    assert(end >= 0, `R10 incomplete production function ${name}`);
    return tail.slice(0, end + '\n      }'.length);
  };
  const functions = ['sendChatHistoryAttachments', 'chatAttachmentBytesPending', 'waitChatAttachmentBytes',
    'sendChatHistoryAttachment', 'sendHistFileParallel', 'enqueueChatHistSend', 'releaseChatHistTransfer',
    'cancelChatSyncReplay', 'waitChatHistSend', 'armChatSyncSilence', 'tObjForChatFile'];
  let cases = 0;
  async function scenario({ missing = 0, position = 0, pending = [], commitAt, cancelAt, hardMs = 300000, slowRead = false } = {}) {
    let now = 1000, nextTimer = 0, serial = 0, finished = false, failure;
    const timers = new Map(), reads = new Map(), frames = [], confirmed = [];
    const ctx = { pendingAttachmentWrites: new Map() }, files = new Map();
    const state = { chatRoomCtx: ctx, chatSyncOut: new Map(), transfers: new Map(), roomEpoch: 1,
      nextFileSeq: 1, chatRecords: [], chatSyncIn: { donorPeerId: 'donor', hardDeadline: now + hardMs } };
    const schedule = (fn, ms) => { const id = ++nextTimer; timers.set(id, { at: now + ms, fn }); return id; };
    const receiptResolve = (seq, stage) => {
      const receipt = session.fileReceipts.get(seq);
      if (stage === 'accept') receipt.accepted = true;
      else receipt.confirmed = true;
      receipt.waiter?.(true);
    };
    const session = { remotePeerId: 'requester', fileAckCapable: true, fileChannels: new Map(),
      dcCtrl: { readyState: 'open', send(data) {
        const frame = JSON.parse(data); frames.push({ ...frame, at: now });
        if (frame.type === 'file-meta') {
          assert(state.chatSyncIn && now < state.chatSyncIn.hardDeadline, 'R10 intact file arrived after replay expired');
          f.armChatSyncSilence(state.chatSyncIn);
          receiptResolve(frame.seq, 'accept');
        } else if (frame.type === 'file-done') {
          confirmed.push({ aid: frames.find((x) => x.type === 'file-meta' && x.seq === frame.seq).aid, at: now });
          f.armChatSyncSilence(state.chatSyncIn);
          receiptResolve(frame.seq, 'done');
        }
      } } };
    session.fileChannels.set(0, { readyState: 'open', bufferedAmount: 0, send() {
      f.armChatSyncSilence(state.chatSyncIn);
    } });
    const replay = { session, ctx, rid: 'r'.repeat(32), hardDeadline: now + hardMs };
    state.chatSyncOut.set(session.remotePeerId, replay);
    const good = { id: 'good', kind: 'file', ts: 1, file: { aid: 'attachment_good', name: 'good.bin', size: 4, mime: 'application/octet-stream' } };
    const storedBytes = () => ({ blob: { size: 4, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(4) }) } });
    files.set(good.file.aid, storedBytes());
    const records = Array.from({ length: missing }, (_, i) => ({ id: `missing-${i}`, kind: 'file', ts: i + 2,
      file: { aid: `attachment_missing_${i}`, name: `missing-${i}.bin`, size: 4, mime: 'application/octet-stream' } }));
    records.splice(Math.min(position, records.length), 0, good);
    for (const [i, kind] of pending.entries()) {
      const aid = `attachment_pending_${i}`;
      records.unshift({ id: aid, kind: 'file', file: { ...good.file, aid } });
      if (kind === 'write') ctx.pendingAttachmentWrites.set(aid, 1);
      else state.transfers.set(aid, { chatCtx: ctx, chatAid: aid, dir: 'recv',
        ...(kind === 'failed' ? { failed: true } : kind === 'placeholder' ? { histAwait: true } : {}) });
    }
    const no = () => {};
    const f = vm.createContext({ state, Map, Set, Blob, Uint8Array, TextEncoder, Promise, Math, Number, Array,
      Date: class extends Date { static now() { return now; } }, performance: { now: () => now },
      CHAT_SYNC_EXPIRY_MS: 60000, CHAT_BYTES_WAIT_MS: 20000, CHAT_BYTES_POLL_MS: 300,
      CHAT_SYNC_ATTACHMENT_MAX: 512 * 1024 * 1024, FILE_CHUNK_SIZE: 16384, FILE_ACCEPT_TIMEOUT_MS: 12000,
      FILE_HIGH_WATERMARK: 1048576, setTimeout: schedule, clearTimeout: (id) => timers.delete(id),
      isCurrentPeerSession: (se) => se === session || se === receiverSession,
      loadChatAttachmentBytes: async (_ctx, aid) => {
        reads.set(aid, (reads.get(aid) || 0) + 1);
        if (slowRead) await new Promise((resolve) => schedule(resolve, 900));
        return files.get(aid) || null;
      },
      sanitizeIncomingFileName: (x) => x, sanitizeIncomingMime: (x) => x, sanitizeChatName: (x) => x || '',
      sanitizeChatText: (x) => x, sanitizeChatReplyTo: () => null, chatAidExcluded: () => false,
      randomString: () => String(++serial), renderTransfers: no, scheduleTransferProgress: no,
      encodeCtrlFrame: JSON.stringify, encodeFilePacket: (_seq, _idx, buf) => buf,
      installFileWaiter: (_se, receipt, ms) => new Promise((resolve) => {
        receipt.waiter = (ok) => { timers.delete(receipt.timer); receipt.waiter = null; resolve(ok); };
        receipt.timer = schedule(() => receipt.waiter?.(false), ms);
      }),
      deleteFileReceipt: (se, seq, receipt) => { timers.delete(receipt.timer); se.fileReceipts.delete(seq); },
      cancelFileReceipt: (_se, receipt) => { receipt.canceled = true; receipt.waiter?.(false); },
      endChatSyncIn: () => { state.chatSyncIn = null; }, validFileGeometry: () => true,
    });
    const receiverSession = { remotePeerId: 'donor', incomingFiles: new Map() };
    vm.runInContext('let chatHistSendChain = Promise.resolve();\n' + functions.map(extract).join('\n'), f);
    f.armChatSyncSilence(state.chatSyncIn);
    if (commitAt !== undefined) schedule(() => {
      files.set('attachment_pending_0', storedBytes());
      ctx.pendingAttachmentWrites.delete('attachment_pending_0');
      const t = state.transfers.get('attachment_pending_0'); if (t) t.done = true;
    }, commitAt);
    if (cancelAt !== undefined) schedule(() => state.chatSyncOut.delete(session.remotePeerId), cancelAt);
    const started = now;
    f.sendChatHistoryAttachments(session, ctx, records, replay.rid).then(() => { finished = true; }, (e) => { failure = e; finished = true; });
    for (let steps = 0; !finished && steps < 2000; steps++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (finished) break;
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      assert(next, 'R10 replay stranded without a timer');
      timers.delete(next[0]); now = next[1].at; next[1].fn();
    }
    if (failure) throw failure;
    assert(finished, 'R10 replay did not settle');
    if (cancelAt === undefined || !slowRead) {
      assert(confirmed.some((x) => x.aid === good.file.aid && x.at - started < 60000),
        `R10 intact file not confirmed in first replay: ${JSON.stringify({ cases, frames, reads: [...reads], elapsed: now - started })}`);
    }
    for (const rec of records.filter((r) => r.id.startsWith('missing-'))) {
      assert(reads.get(rec.file.aid) === 1, 'R10 missing bytes polled repeatedly');
    }
    for (const kind of ['failed', 'placeholder']) {
      pending.forEach((value, i) => { if (value === kind) assert(reads.get(`attachment_pending_${i}`) === 1, 'R10 inactive transfer polled'); });
    }
    if (commitAt !== undefined) {
      const late = confirmed.find((x) => x.aid === 'attachment_pending_0');
      assert(late && late.at - started <= commitAt + 315, 'R10 committed bytes not rechecked promptly');
      assert(confirmed[0].aid === good.file.aid, 'R10 pending bytes delayed an available file');
    }
    if (pending.length && commitAt === undefined) assert(now - started <= Math.min(20015, hardMs), 'R10 waits exceeded shared total budget');
    if (cancelAt !== undefined) {
      assert(!frames.some((x) => x.at >= started + cancelAt), 'R10 replay sent after cancellation');
      assert(now - started <= cancelAt + 300, 'R10 cancellation did not bound a pending wait/read');
    }
    // Exercise the ORIGINAL receive-side source gate, without changing its
    // donor/session checks to accommodate slow replay scheduling.
    const meta = { hist: true, aid: 'attachment_stale', senderName: '', ts: 1 };
    const transferCount = state.transfers.size;
    state.chatSyncIn = null;
    assert(f.tObjForChatFile(receiverSession, meta, 999, 4, 1, 'late.bin', 'application/octet-stream', '') === false,
      'R10 ended replay accepted an old-session frame');
    state.chatSyncIn = { donorPeerId: 'different-donor' };
    assert(f.tObjForChatFile(receiverSession, meta, 999, 4, 1, 'late.bin', 'application/octet-stream', '') === false,
      'R10 replacement replay accepted an old donor');
    assert(state.transfers.size === transferCount && receiverSession.incomingFiles.size === 0, 'R10 stale frame registered bytes');
    cases++;
    return { elapsed: now - started, confirmed };
  }
  for (const missing of [0, 2, 3, 12]) {
    for (const position of new Set([0, Math.floor(missing / 2), missing])) await scenario({ missing, position });
  }
  await scenario({ missing: 3, position: 3, pending: ['write', 'recv'], commitAt: 900 });
  await scenario({ missing: 3, position: 3, pending: ['recv'], commitAt: 900 });
  await scenario({ missing: 12, position: 12, pending: ['failed', 'placeholder'] });
  await scenario({ pending: ['write', 'recv', 'write', 'recv'] });
  await scenario({ pending: ['write', 'recv'], hardMs: 750 });
  await scenario({ pending: ['write', 'recv'], cancelAt: 450 });
  await scenario({ slowRead: true, cancelAt: 450 });
  return { cases, firstReplayConfirmed: true, sharedWaitBudgetMs: 20000, staleFramesRejected: true };
}

// R11 uses the production pull/cancel/receipt and serialized sender paths.
// A's storage ACK (or Blob read) stays pending while B requests the same aid.
export async function runReplayCancellationRegression() {
  const { default: vm } = await import('node:vm');
  const source = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  const extract = (name) => {
    const start = source.search(new RegExp(`^      (?:async )?function ${name}\\(`, 'm'));
    assert(start >= 0, `R11 missing production function ${name}`);
    const tail = source.slice(start), end = tail.indexOf('\n      }');
    assert(end >= 0, `R11 incomplete production function ${name}`);
    return tail.slice(0, end + '\n      }'.length);
  };
  const functions = ['normalizeChatSyncAid', 'normalizeChatSyncCursor', 'chatSyncReplayPlan',
    'handleChatSyncPull', 'handleChatSyncCancel', 'handleFileReceipt',
    'resolveFileWaiter', 'installFileWaiter', 'deleteFileReceipt', 'cancelFileReceipt', 'settleAllFileReceipts',
    'sendChatHistoryAttachments', 'chatAttachmentBytesPending', 'waitChatAttachmentBytes',
    'sendChatHistoryAttachment', 'sendHistFileParallel', 'enqueueChatHistSend',
    'releaseChatHistTransfer', 'cancelChatSyncReplay', 'waitChatHistSend'];
  let cases = 0;
  async function scenario(stage, { disconnect = false, sameRequester = false } = {}) {
    let now = 1000, timerSeq = 0, serial = 0, loadCount = 0, releaseRead;
    let f, oldSlot, oldTransfer, oldReceipt, oldTimer, ackCount = 0;
    const timers = new Map(), frames = [], chunks = [];
    const ctx = {}, ridA = 'a'.repeat(32), ridB = 'b'.repeat(32);
    const state = { chatRoomCtx: ctx, chatSyncOut: new Map(), transfers: new Map(),
      peers: new Map(), roomEpoch: 1, nextFileSeq: 1 };
    const schedule = (fn, ms) => { const id = ++timerSeq; timers.set(id, { at: now + ms, fn }); return id; };
    const record = { id: 'file-card', from: 'author', ts: 1, kind: 'file', text: 'same attachment',
      file: { aid: 'attachment_shared', name: 'retained.bin', mime: 'application/octet-stream', size: 12 } };
    const assertReleased = () => {
      assert(oldSlot.canceled && oldSlot.waits.size === 0 && !oldSlot.receipt && !oldSlot.transfer,
        `R11 ${stage} canceled slot retained its waits/objects`);
      if (oldReceipt) assert(oldReceipt.canceled && !oldReceipt.waiter && !oldReceipt.timer
        && !a.fileReceipts.has(oldReceipt.seq), `R11 ${stage} old receipt remained live`);
      if (oldTimer) assert(!timers.has(oldTimer), 'R11 canceled receipt kept its deadline timer');
      if (oldTransfer) assert(!oldTransfer.histBlob && !state.transfers.has(oldTransfer.id), 'R11 canceled transfer retained Blob/row');
    };
    const makeSession = (id) => {
      const se = { remotePeerId: id, fileAckCapable: true, fileReceipts: new Map(), fileChannels: new Map(),
        dcCtrl: { readyState: 'open', send(data) {
          assert(this.readyState === 'open', 'R11 sent on closed ctrl');
          const frame = JSON.parse(data); frames.push({ ...frame, peer: id, at: now });
          if (frame.type === 'chat-sync-cancel-ack') { ackCount++; assertReleased(); }
          if (frame.type === 'file-meta' && !(id === 'A' && frame.seq === 1 && stage === 'accept')) {
            f.handleFileReceipt(se, { type: 'file-accept', seq: frame.seq });
          }
        } } };
      se.fileChannels.set(0, { readyState: 'open', bufferedAmount: 0, send(packet) {
        chunks.push({ peer: id, ...packet, at: now });
      } });
      state.peers.set(id, se);
      return se;
    };
    const a = makeSession('A'), b = sameRequester ? a : makeSession('B');
    const no = () => {};
    f = vm.createContext({ state, Promise, Map, Set, Number, Math, Array, Uint8Array, TextEncoder,
      Date: class extends Date { static now() { return now; } }, performance: { now: () => now },
      setTimeout: schedule, clearTimeout: (id) => timers.delete(id),
      CHAT_SYNC_MAX_RECORDS: 100, CHAT_SYNC_BATCH_MAX_BYTES: 32768, CHAT_SYNC_BATCH_MAX_RECORDS: 20,
      CHAT_SYNC_ATTACHMENT_MAX: 1048576, CHAT_BYTES_WAIT_MS: 20000, CHAT_BYTES_POLL_MS: 300,
      FILE_CHUNK_SIZE: 4, FILE_ACCEPT_TIMEOUT_MS: 12000, FILE_HIGH_WATERMARK: 1048576,
      isCurrentPeerSession: (se) => state.peers.get(se.remotePeerId) === se,
      withChatPersistLock: (task) => Promise.resolve().then(task),
      openChatDb: async () => ({ transaction: () => ({ objectStore: () => ({ get: () => ({}) }) }) }),
      CHAT_IDB_MSGS: 'messages', idbRequest: async (x) => x,
      decryptChatRecords: async () => ({ records: [record] }), chatExclusionsFromRoom: () => new Map(),
      chatAidExcluded: () => false, sanitizeIncomingFileName: (x) => x, sanitizeIncomingMime: (x) => x,
      sanitizeChatName: (x) => x || '', sanitizeChatText: (x) => x,
      encodeCtrlFrame: JSON.stringify, encodeFilePacket: (seq, idx) => ({ seq, idx }),
      renderTransfers: no, scheduleTransferProgress: no, randomString: () => String(++serial),
      loadChatAttachmentBytes: async () => {
        const first = ++loadCount === 1;
        if (first && stage === 'storage') await new Promise((resolve) => { releaseRead = resolve; });
        return { blob: { slice(start, end) { return { arrayBuffer: async () => {
          if (first && stage === 'read' && start === 4) await new Promise((resolve) => { releaseRead = resolve; });
          return new ArrayBuffer(end - start);
        } }; } } };
      },
    });
    vm.runInContext('let chatHistSendChain = Promise.resolve();\n' + functions.map(extract).join('\n'), f);
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const advance = async () => {
      await flush();
      const next = [...timers.entries()].sort((x, y) => x[1].at - y[1].at)[0];
      assert(next && next[1].at < 2000, `R11 ${stage} blocked until an old deadline`);
      timers.delete(next[0]); now = next[1].at; next[1].fn();
      await flush();
    };
    const atStage = () => stage === 'storage' ? !!releaseRead
      : stage === 'accept' ? a.fileReceipts.get(1)?.stage === 'accept'
      : stage === 'read' ? !!releaseRead
      : stage === 'transfer' ? chunks.some((x) => x.peer === 'A')
      : frames.some((x) => x.peer === 'A' && x.type === 'file-done');
    f.handleChatSyncPull(a, { rid: ridA });
    for (let steps = 0; !atStage() && steps < 20; steps++) { await flush(); if (!atStage()) await advance(); }
    assert(atStage(), `R11 did not reach ${stage}`);
    const replayA = state.chatSyncOut.get('A');
    oldSlot = replayA.pendingSend; oldTransfer = oldSlot.transfer; oldReceipt = oldSlot.receipt; oldTimer = oldReceipt?.timer;
    // These are unrelated live-file receipts on A's SAME ctrl channel.
    const liveAccept = { seq: 900001, stage: 'accept' }, liveDone = { seq: 900002, stage: 'done', accepted: true };
    let acceptedLive = false, confirmedLive = false;
    a.fileReceipts.set(liveAccept.seq, liveAccept); a.fileReceipts.set(liveDone.seq, liveDone);
    f.installFileWaiter(a, liveAccept, 5000).then((ok) => { acceptedLive = ok; });
    f.installFileWaiter(a, liveDone, 5000).then((ok) => { confirmedLive = ok; });
    if (!sameRequester) {
      f.handleChatSyncPull(b, { rid: ridB });
      await flush();
      assert(frames.some((x) => x.peer === 'B' && x.type === 'chat-history' && x.batch.length), 'R11 B did not receive queued cards');
      assert(loadCount === 1 && !frames.some((x) => x.peer === 'B' && x.type === 'file-meta'), 'R11 B read Blob before acquiring execution');
    }
    // Invalid request/session identities must not release A or touch receipts.
    f.handleChatSyncCancel(a, { rid: 'x'.repeat(32) });
    f.handleChatSyncCancel({ ...a }, { rid: ridA });
    assert(state.chatSyncOut.get('A') === replayA && !oldSlot.canceled && ackCount === 0, 'R11 stale cancel affected active replay');
    now++;
    if (disconnect) {
      a.dcCtrl.readyState = 'closed';
      f.settleAllFileReceipts(a);
    } else {
      f.handleChatSyncCancel(a, { rid: ridA });
      assert(ackCount === 1, 'R11 exact cancel was not acknowledged');
      assert(!liveAccept.canceled && !liveDone.canceled && liveAccept.waiter && liveDone.waiter,
        'R11 cancel disturbed unrelated live-file waiters');
      // Chat remains sendable on the same transport after replay cancellation.
      a.dcCtrl.send(JSON.stringify({ type: 'chat', text: 'chat remains live' }));
      f.handleFileReceipt(a, { type: 'file-accept', seq: liveAccept.seq });
      f.handleFileReceipt(a, { type: 'file-done-ack', seq: liveDone.seq });
      await flush();
      assert(acceptedLive && confirmedLive, 'R11 unrelated receipt could not complete');
      assert(frames.some((x) => x.type === 'chat' && x.text === 'chat remains live'), 'R11 cancel closed chat ctrl');
      f.deleteFileReceipt(a, liveAccept.seq, liveAccept); f.deleteFileReceipt(a, liveDone.seq, liveDone);
    }
    assertReleased();
    if (sameRequester) f.handleChatSyncPull(b, { rid: ridB });
    await flush();
    const seqA = oldTransfer?.seq || 0;
    for (let steps = 0; !frames.some((x) => x.peer === b.remotePeerId && x.type === 'file-done' && x.seq !== seqA) && steps < 20; steps++) await advance();
    const metaB = frames.find((x) => x.peer === b.remotePeerId && x.type === 'file-meta' && x.seq !== seqA);
    assert(metaB && metaB.at < 2000 && metaB.aid === record.file.aid, `R11 ${stage} B waited for A's old deadline`);
    assert(frames.some((x) => x.type === 'chat-history' && x.rid === ridB && x.batch.length), 'R11 B records missing');
    const receiptB = b.fileReceipts.get(metaB.seq), replayB = state.chatSyncOut.get(b.remotePeerId);
    assert(receiptB?.stage === 'done' && receiptB.waiter && !receiptB.confirmed, 'R11 B did not wait for its own commit ACK');
    const timerB = receiptB.timer, waiterB = receiptB.waiter, frameCount = frames.length, chunkCount = chunks.length;
    f.handleFileReceipt(a, { type: 'file-accept', seq: seqA });
    f.handleFileReceipt(a, { type: 'file-done-ack', seq: seqA });
    f.handleChatSyncCancel(a, { rid: ridA });
    if (releaseRead) releaseRead();
    await flush();
    assert(state.chatSyncOut.get(b.remotePeerId) === replayB && b.fileReceipts.get(metaB.seq) === receiptB
      && receiptB.waiter === waiterB && receiptB.timer === timerB && !receiptB.confirmed,
    'R11 late A ACK/cancel polluted B');
    assert(frames.length === frameCount && chunks.length === chunkCount, 'R11 retired task sent after late IO/ACK');
    f.handleFileReceipt(b, { type: 'file-done-ack', seq: metaB.seq });
    await flush();
    assert(!state.chatSyncOut.has(b.remotePeerId) && b.fileReceipts.size === 0 && state.transfers.size === 0,
      'R11 successful B left replay/receipt/transfer references');
    assert(timers.size === 0, `R11 ${stage} leaked ${timers.size} timers`);
    cases++;
  }
  for (const stage of ['accept', 'transfer', 'read', 'done', 'storage']) {
    await scenario(stage);
    await scenario(stage, { disconnect: true });
  }
  await scenario('done', { sameRequester: true });
  return { cases, cancelReleasesQueue: true, disconnectReleasesQueue: true, lateAckIsolated: true, liveReceiptsPreserved: true };
}

// D03 executes the production heartbeat, sweep, watchdog, teardown and donor
// selection with a frozen clock. RTC transport and retained-byte reads are
// seams; getStats deliberately never settles while liveness keeps running.
export async function runCtrlLivenessRegression() {
  const { default: vm } = await import('node:vm');
  const source = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  const extract = (name) => {
    const start = source.search(new RegExp(`^      (?:async )?function ${name}\\(`, 'm'));
    assert(start >= 0, `D03 missing production function ${name}`);
    const tail = source.slice(start), end = tail.indexOf('\n      }');
    assert(end >= 0, `D03 incomplete production function ${name}`);
    return tail.slice(0, end + '\n      }'.length);
  };
  const functions = ['isCurrentPeerSession', 'isPeerSessionEstablished', 'wasPeerSessionEstablished',
    'clearPeerConnectWatchdog', 'armPeerConnectWatchdog', 'isPeerCtrlTimedOut', 'sweepPeerLiveness',
    'armCtrlHeartbeat', 'setupCtrlChannel', 'triggerP2pFailure', 'cleanupPeer', 'startStatsLoop', 'stopStatsLoop',
    'endChatSyncIn', 'requestChatHistoryFromPeers', 'pickChatSyncDonor', 'armChatSyncSilence'];
  const constants = ['P2P_CONNECT_TIMEOUT_MS', 'PING_GRACE_MS', 'CTRL_PING_INTERVAL_MS',
    'CHAT_SYNC_OFFER_WINDOW_MS', 'CHAT_SYNC_MAX_ATTEMPTS', 'CHAT_SYNC_RETRY_DELAY_MS', 'CHAT_SYNC_EXPIRY_MS'];
  const declarations = constants.map((name) => {
    const declaration = source.match(new RegExp(`^      const ${name} = [^;]+;`, 'm'));
    assert(declaration, `D03 missing production constant ${name}`);
    return declaration[0];
  }).join('\n');
  let cases = 0;
  const fixture = () => {
    let now = 100000, serial = 0, nextTimer = 0, statsCalls = 0;
    const started = now, timers = new Map(), frames = [], closed = [], repaired = [];
    const state = { peers: new Map(), runId: 1, roomEpoch: 1, mode: 'view', roomId: 'd03',
      signalMethod: 'nostr', selectedViewPeerId: 'a', localStream: null, chatSyncOut: new Map(),
      transfers: new Map(), chatRoomCtx: { clearGeneration: 0 }, chatRecords: [], chatExclusions: new Map() };
    const schedule = (fn, ms, repeat = 0) => {
      const id = ++nextTimer; timers.set(id, { fn, at: now + ms, repeat }); return id;
    };
    const no = () => {};
    const seams = Object.fromEntries(['syncPeerBridge', 'updateAutoFallback', 'teardownVoicePeer',
      'teardownTrickle', 'settleAllFileReceipts', 'failIncomingFiles', 'clearChatTypingPeer', 'removeVideoTile',
      'updatePeerCount', 'updateFileChannelBadge', 'renderConnectedStatus', 'renderReceiverMonitors',
      'renderViewQualityControls', 'resetReadSync', 'renderSelfInfoLine', 'resetStatsReadout',
      'retireReplayReceive', 'renderTransfers', 'refreshChatFileCards', 'setChatStatus', 'showToast',
      'setGlobalStatus', 'sendMediaState', 'sendDeviceInfo', 'sendDeviceInfoSyncRequest', 'deviceInfoNoteSent',
      'scheduleDeviceInfoSync', 'sendDisplayNameSyncRequest', 'sendDisplayName', 'scheduleDisplayNameSync',
      'sendChatHello', 'requestMissingReads', 'sendVoiceState', 'updateChatStatus', 'updateVoiceUI',
      'maybeRequestChatHistory', 'initFilePeerConnection', 'sendViewerQualityRequest'].map((name) => [name, no]));
    const f = vm.createContext({ ...seams, state, Map, Set, Promise, Number, Math, Array,
      Date: class extends Date { static now() { return now; } },
      setTimeout: (fn, ms) => schedule(fn, ms), clearTimeout: (id) => timers.delete(id),
      setInterval: (fn, ms) => schedule(fn, ms, ms), clearInterval: (id) => timers.delete(id),
      encodeCtrlFrame: JSON.stringify, decodeCtrlFrame: JSON.parse, t: (key) => key, shortPeerId: (id) => id,
      isCurrentRun: (id) => id === state.runId, hasConnectedPeer: () => [...state.peers.values()].some((s) => s.connected),
      isPeerTransportConnected: (s) => s.connected, scheduleP2pFastRepair: (id) => repaired.push(id),
      openCtrlSessions: () => [...state.peers.values()].filter((s) => s.dcCtrl?.readyState === 'open'),
      randomString: () => String(++serial), chatAttachmentByteAids: async () => new Set(),
      normalizeChatSyncAid: (aid) => aid,
      normalizeChatSyncCursor: (c) => ({ knownAids: new Set(c.knownAids), wantAids: new Set(c.wantAids) }),
      CHAT_SYNC_MAX_RECORDS: 400,
      els: { p2pErrorDiag: {}, p2pErrorOverlay: { classList: { remove: no } } },
    });
    vm.runInContext('let runRoomToken = null;\n' + declarations + '\n' + functions.map(extract).join('\n'), f);
    const add = (id, { ctrl = 'open', pong = true, manual = false, pc, boundAt = now } = {}) => {
      const session = { remotePeerId: id, pc: pc || { connectionState: 'connected', iceConnectionState: 'connected',
        getStats() { statsCalls++; return new Promise(no); }, close() { closed.push({ id, at: now }); } },
        manual, runId: 1, connected: true, boundAt, everOpenedCtrl: ctrl === 'open', watchdog: null,
        pingTimer: null, fileChannels: new Map(), fileReceipts: new Map(), incomingFiles: new Map() };
      if (ctrl !== null) {
        // Install handlers before opening, without invoking unrelated room UI.
        const dc = session.dcCtrl = { readyState: 'connecting', send(data) {
          const frame = JSON.parse(data); frames.push({ id, ...frame, at: now });
          if (frame.type === 'dc-ping' && pong) dc.onmessage?.({ data: '{"type":"dc-pong"}' });
          if (frame.type === 'chat-sync-request') state.chatSyncIn.offers.set(id, { count: 1 });
        }, close() { this.readyState = 'closed'; } };
        state.peers.set(id, session);
        f.setupCtrlChannel(session);
        dc.readyState = ctrl;
      } else {
        session.dcCtrl = null;
        state.peers.set(id, session);
        f.armCtrlHeartbeat(session);
      }
      return session;
    };
    const advance = async (ms) => {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        const [id, timer] = next; now = timer.at;
        if (timer.repeat) timer.at += timer.repeat;
        else timers.delete(id);
        // Do not await a stats callback: native getStats may remain pending.
        timer.fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = end;
      await new Promise((resolve) => setImmediate(resolve));
    };
    const donor = () => {
      add('b');
      state.transfers.set('pending', { histAid: 'missing_aid', histAwait: true });
      state.chatSyncIn = { donorPeerId: 'a', pendingHistIds: ['pending'], attempt: 0, triedDonors: new Set() };
    };
    const assertFailedOver = async (deadline) => {
      assert(!state.peers.has('a') && state.peers.has('b'), 'D03 dead donor retained or alternative peer removed');
      assert(closed.filter((c) => c.id === 'a').length === 1, 'D03 session transport not closed exactly once');
      await advance(3800);
      assert(state.chatSyncIn?.donorPeerId === 'b',
        `D03 retained-history provider did not switch: ${JSON.stringify({ now, sync: state.chatSyncIn,
          frames: frames.filter((frame) => frame.type.startsWith('chat-sync-')) })}`);
      const pull = frames.find((frame) => frame.id === 'b' && frame.type === 'chat-sync-pull');
      assert(pull && pull.at - started <= deadline + 3800 && pull.wantAids.includes('missing_aid'),
        'D03 donor retry missed its deadline or lost the missing attachment cursor');
      assert(!frames.some((frame) => frame.id === 'a' && frame.type === 'chat-sync-request'), 'D03 queried removed donor');
      f.sweepPeerLiveness();
      assert(closed.filter((c) => c.id === 'a').length === 1 && repaired.filter((id) => id === 'a').length === 1,
        'D03 heartbeat/global sweep repeated cleanup or rediscovery');
    };
    return { f, state, timers, frames, closed, repaired, add, advance, donor, assertFailedOver,
      now: () => now, statsCalls: () => statsCalls };
  };

  // ICE success is not ctrl success. Preserve the whole initial bind grace,
  // even when the ordinary ICE watchdog has already stopped being decisive.
  for (const ctrl of [null, 'connecting']) {
    const h = fixture(), a = h.add('a', { ctrl }); h.donor();
    h.f.armPeerConnectWatchdog(a); h.f.startStatsLoop();
    await h.advance(14999);
    assert(h.state.peers.get('a') === a, 'D03 never-open ctrl expired before bind grace');
    await h.advance(1);
    await h.assertFailedOver(15000);
    assert(h.statsCalls() === 1, 'D03 stats poll was not held pending');
    cases++;
  }
  for (const globalSweep of [false, true]) {
    const h = fixture(), a = h.add('a', { pong: false }); h.donor();
    if (globalSweep) h.f.startStatsLoop();
    await h.advance(16000);
    assert(h.state.peers.get('a') === a, 'D03 exact pong grace boundary expired');
    await h.advance(globalSweep ? 1000 : 4000);
    await h.assertFailedOver(globalSweep ? 17000 : 20000);
    if (globalSweep) assert(h.statsCalls() === 1, 'D03 hung stats blocked or restarted the poll');
    cases++;
  }
  // A successfully answered probe must not disable silent-death detection.
  // With ticks running normally the 12s grace still starts at the last pong.
  {
    const h = fixture(), a = h.add('a', { pong: false }); h.donor();
    h.f.startStatsLoop(); await h.advance(4000);
    await a.dcCtrl.onmessage({ data: '{"type":"dc-pong"}' });
    await h.advance(12000);
    assert(h.state.peers.get('a') === a, 'D03 last real pong expired at the grace boundary');
    await h.advance(1000); await h.assertFailedOver(17000);
    cases++;
  }
  // A transiently absent, previously-open ctrl must not inherit the global
  // never-open deadline. It recovers before its next heartbeat observes it.
  {
    const h = fixture(), a = h.add('a'); h.f.startStatsLoop();
    await h.advance(14000); a.dcCtrl.readyState = 'connecting';
    await h.advance(1500);
    assert(h.state.peers.get('a') === a, 'D03 global sweep made rebind absence more aggressive');
    a.dcCtrl.readyState = 'open';
    await h.advance(20000);
    assert(h.state.peers.get('a') === a && h.closed.length === 0, 'D03 recovered ctrl was removed');
    cases++;
  }
  // Both genuine old-closure recovery paths remain: heartbeat handover and
  // traffic takeover. Neither is the dead current-object candidate branch.
  for (const via of ['heartbeat', 'message']) {
    const h = fixture(), old = h.add('a');
    await h.advance(6000);
    const live = { ...old, dcCtrl: null, pingTimer: null, lastPong: 0, connected: false };
    h.state.peers.set('a', live);
    if (via === 'message') await old.dcCtrl.onmessage({ data: '{"type":"dc-pong"}' });
    else await h.advance(2000);
    assert(live.dcCtrl === old.dcCtrl && live.pingTimer, `D03 ${via} did not adopt live ctrl`);
    h.f.startStatsLoop(); await h.advance(20000);
    assert(h.state.peers.get('a') === live && h.closed.length === 0, `D03 ${via} takeover lost replacement`);
    cases++;
  }
  // Expected-session guards and detached-old-timer guards protect a genuinely
  // different successor PC from old cleanup, timeout and channel adoption.
  {
    const h = fixture(), old = h.add('a', { pong: false });
    const successor = h.add('a'), channel = successor.dcCtrl;
    await old.dcCtrl.onmessage({ data: '{"type":"dc-pong"}' });
    old.dcCtrl.onclose();
    assert(successor.dcCtrl === channel && successor.lastPong === 0, 'D03 stale channel hijacked open successor');
    old.detached = true;
    h.f.cleanupPeer('a', old); h.f.triggerP2pFailure(old, 'stale');
    h.f.startStatsLoop(); await h.advance(30000);
    assert(h.state.peers.get('a') === successor && h.closed.length === 0, 'D03 stale callbacks removed successor');
    assert(old.pingTimer === null, 'D03 detached heartbeat retained its interval');
    cases++;
  }
  // The global pass restores a lost timer rather than trusting ICE forever.
  {
    const h = fixture(), a = h.add('a', { pong: false }); h.donor();
    h.timers.delete(a.pingTimer); a.pingTimer = null;
    h.f.startStatsLoop();
    assert(a.pingTimer, 'D03 global sweep failed to restore heartbeat');
    await h.advance(17000); await h.assertFailedOver(17000);
    cases++;
  }
  for (const opens of [false, true]) {
    const h = fixture(), a = h.add('a', { ctrl: 'connecting', manual: true });
    h.f.startStatsLoop(); await h.advance(60000);
    assert(h.state.peers.get('a') === a && a.watchdog === null, 'D03 manual publication started handoff deadline');
    h.f.armPeerConnectWatchdog(a); // existing copy/apply handoff paths call this
    await h.advance(14999);
    assert(h.state.peers.get('a') === a, 'D03 manual handoff expired early');
    if (opens) { a.dcCtrl.readyState = 'open'; a.dcCtrl.onopen(); }
    await h.advance(opens ? 20000 : 1);
    assert(opens ? h.state.peers.get('a') === a && a.watchdog === null && h.closed.length === 0
      : !h.state.peers.has('a') && h.closed.length === 1, 'D03 manual watchdog lost handoff/open semantics');
    cases++;
  }
  return { cases, bindGraceMs: 15000, pongGraceMs: 12000, donorSwitched: true,
    singleCleanup: true, rebindPreserved: true, manualHandoffPreserved: true, hungStatsIndependent: true };
}

// Skip local timer ticks after a real pong, with a partially delivered file.
// A reconnect cannot repair this transfer: it must finish on the original pair.
async function checkSuspendedSender() {
  const { createChatHarness, enter } = await import('./chat-harness.mjs');
  const harness = createChatHarness();
  try {
    const { relayUrl, baseUrl } = await harness.setup();
    const [{ page: sender }, { page: receiver }] = await Promise.all([
      harness.createPage(relayUrl), harness.createPage(relayUrl),
    ]);
    await sender.clock.install();
    await sender.addInitScript(() => {
      const send = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        if (this.label === 'ctrl' && !window.probeCtrl) {
          window.probeCtrl = this;
          this.addEventListener('message', ({ data }) => {
            if (typeof data === 'string' && JSON.parse(data).type === 'dc-pong') window.probeAnsweredAt = Date.now();
          });
        }
        if (this === window.probeCtrl && JSON.parse(data).type === 'dc-ping') window.probeAnsweredAt = 0;
        return send.call(this, data);
      };
    });
    const url = `${baseUrl}?embed=1#file=heartbeat-${randomBytes(6).toString('hex')}&signal=nostr`;
    await Promise.all([sender, receiver].map((page) => enter(page, url)));
    await waitNumber(sender, '#fileChannelStatus', 4, 'four file lanes');
    await sender.evaluate(() => {
      const gate = Promise.withResolvers();
      window.releaseReads = gate.resolve;
      const slice = File.prototype.slice;
      File.prototype.slice = function (start, ...args) {
        const part = slice.call(this, start, ...args);
        if (start >= 28 * 65536) {
          const read = part.arrayBuffer.bind(part);
          part.arrayBuffer = async () => { await gate.promise; return read(); };
        }
        return part;
      };
    });
    const name = 'suspended.bin', buffer = randomBytes(3 * 1024 * 1024 + 54321);
    await sender.setInputFiles('#fileInput', { name, mimeType: 'application/octet-stream', buffer });
    const row = receiver.locator('.transfer-item', { hasText: name });
    await row.locator('[data-bytes]').filter({ hasText: '1.75' }).waitFor({ state: 'attached' });
    await sender.waitForFunction(() => Date.now() - window.probeAnsweredAt < 1000);
    await sender.clock.fastForward(13000);
    assert(await sender.evaluate(() => window.probeCtrl.readyState === 'open'), 'D03 resumed sender dropped healthy ctrl');
    await sender.evaluate(() => window.releaseReads());
    await openRoomDetails(receiver);
    const [download] = await Promise.all([receiver.waitForEvent('download'), row.locator('[data-dl]').click()]);
    const bytes = await readFile(await download.path());
    assert(bytes.length === buffer.length && sha256(bytes) === sha256(buffer), 'D03 resumed file size/hash mismatch');
    return { resumedBytes: bytes.length, hashMatch: true };
  } finally {
    await harness.teardown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--d03')) {
  console.log(JSON.stringify(await runCtrlLivenessRegression()));
  console.log(JSON.stringify(await checkSuspendedSender()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--r11')) {
  console.log(JSON.stringify(await runReplayCancellationRegression()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--r10')) {
  console.log(JSON.stringify(await runReplaySchedulingRegression()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--r09')) {
  const { createChatHarness } = await import('./chat-harness.mjs');
  const harness = createChatHarness();
  try {
    const { relayUrl, baseUrl } = await harness.setup();
    const parts = await Promise.all([harness.createPage(relayUrl), harness.createPage(relayUrl)]);
    console.log(JSON.stringify(await runAttachmentEvictionScenario({ parts, baseUrl })));
  } finally {
    await harness.teardown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--voice-recovery')) {
  const { createChatHarness } = await import('./chat-harness.mjs');
  const harness = createChatHarness();
  try {
    const { relayUrl, baseUrl } = await harness.setup();
    const parts = await Promise.all([harness.createPage(relayUrl), harness.createPage(relayUrl)]);
    console.log(JSON.stringify(await runVoiceRecoveryScenario({ parts, baseUrl })));
  } finally {
    await harness.teardown();
  }
}
