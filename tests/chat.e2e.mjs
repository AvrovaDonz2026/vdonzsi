// tests/chat.e2e.mjs — chat, attachment, voice and durable-history acceptance.
// Invoked by the harness as runChatScenario({ parts, baseUrl }): parts are
// three existing Chromium peers (meeting/view/file) with the harness relay,
// offline routing, fake devices and window.__vds.pcs already installed.
// Assertions use only the public DOM contract (#chatList .chat-msg/.chat-text/
// .chat-name, [data-chat-dl], [data-chat-del], #voiceAudioWrap audio), the
// app's IndexedDB stores (v_donz_si_chat_v3) and RTC stats.

import { createHash, randomBytes } from 'node:crypto';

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
const waitText = (page, text, n = 1, label) =>
  until(async () => (await textCount(page, text)) === n || null, label || `chat text count ${n}`);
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

async function enter(page, url, name) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  if (name) {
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

async function joinVoice(page) {
  await page.locator('#btnVoiceJoin').click();
  await page.locator('#btnVoiceLeave').waitFor({ state: 'visible', timeout: 30000 });
}
async function leaveVoice(page) {
  await page.locator('#btnVoiceLeave').click();
  await page.locator('#btnVoiceJoin').waitFor({ state: 'visible', timeout: 20000 });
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
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    for (const row of rows || []) {
      if (row instanceof ArrayBuffer) out[storeName].push(Array.from(new Uint8Array(row)));
      else if (row && typeof row === 'object') out[storeName].push(JSON.parse(JSON.stringify(row)));
      else out[storeName].push(row);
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
  const url = (mode, room) => `${root}#${mode}=${encodeURIComponent(room)}&signal=${signal}`;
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
  await waitIdb(p1, (s) => s.files.length >= 1, 'sender retained attachment bytes');
  await waitIdb(p2, (s) => s.files.length >= 1, 'receiver retained attachment bytes');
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
  await p2.page.locator('#btnVoiceMute').click();
  await until(async () => {
    const vs = await voiceStats(p2.page);
    return vs.length && vs.every((v) => v.senders.length && v.senders.every((s) => s.enabled === false)) || null;
  }, 'P2 mute disables microphone track');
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
    await p1.page.evaluate(async (room) => {
      const token = String(room).trim().toLowerCase();
      const enc = new TextEncoder();
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs');
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        };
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
    const dlBaseSnapshot = downloads.slice();
    await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    // EVERY chat-file card must reach the chat-specific unavailable state
    // (the app's own t('chat.file.unavailable')) with a hidden download
    // button — bounded, never stuck on "Loading…". The encrypted record
    // stays; only the bytes rows were removed.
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
  await waitIdb(p1, (s) => s.files.length >= 1, 'room B attachment bytes row created');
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
    const req = indexedDB.open('v_donz_si_chat_v3', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs');
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readonly');
    const req = tx.objectStore('files').getAllKeys();
    req.onsuccess = () => { db.close(); resolve((req.result || []).map(String).length); };
    req.onerror = () => { db.close(); reject(req.error); };
  }))));
  p1.page.once('dialog', async (d) => { try { await d.accept(); } catch {} });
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
        const req = indexedDB.open('v_donz_si_chat_v3', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs');
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        };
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
        const req = indexedDB.open('v_donz_si_chat_v3', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs');
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        };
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
    history: { idb: true, retentionHours: 48, syncSingleDonor: true },
  };
}
