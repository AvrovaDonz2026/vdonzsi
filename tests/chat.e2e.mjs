// tests/chat.e2e.mjs — chat, attachment, voice and cookie-history acceptance.
// Invoked by the harness as runChatScenario({ parts, baseUrl }): parts are
// three existing Chromium peers (meeting/view/file) with the harness relay,
// offline routing, fake devices and window.__vds.pcs already installed.
// Assertions use only the public DOM contract (#chatList .chat-msg/.chat-text/
// .chat-name, [data-chat-dl], #voiceAudioWrap audio) plus RTC stats.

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

// Cookie helpers (baseline delta; identity is internal, never returned).
// Unfiltered read: a Secure history cookie on an http loopback origin is
// omitted by URL-filtered context.cookies(url); filter by hostname locally.
const histCookies = async (part, url, base) => {
  const host = new URL(url).hostname;
  return (await part.context.cookies()).filter((c) => c.domain === host && !base.has(c.name));
};
const digestOf = (cs) => sha256(Buffer.from(JSON.stringify(cs.map((c) => [c.name, c.value]))));
async function waitCookies(part, url, base, pred, label) {
  return until(async () => { const cs = await histCookies(part, url, base); return pred(cs) ? cs : null; }, label, 20000);
}
function checkCookie(cs, { secrets, host, secureOrigin, state }) {
  assert(cs.length === 1, `expected exactly one history cookie, got ${cs.length}`);
  const c = cs[0];
  if (state.name && c.name !== state.name) throw new Error('history cookie identity changed across rooms');
  state.name = c.name;
  assert(c.domain === host, `history cookie not host-only (domain=${c.domain})`);
  assert(c.path === '/', `history cookie path=${c.path}`);
  assert(c.sameSite === 'Strict', `history cookie SameSite=${c.sameSite}, want Strict`);
  if (secureOrigin) assert(c.secure === true, 'history cookie is not Secure');
  assert(Buffer.byteLength(`${c.name}=${c.value || ''}`, 'utf8') <= 3072, 'history cookie exceeds 3072B budget');
  for (const s of secrets) assert(s && !String(c.value || '').includes(s), 'history cookie contains plaintext');
  return c;
}

export async function runChatScenario({ parts, baseUrl } = {}) {
  assert(Array.isArray(parts) && parts.length === 3, 'parts must supply three peers (meeting/view/file)');
  assert(typeof baseUrl === 'string' && baseUrl, 'baseUrl is required');
  const [p1, p2, p3] = parts;
  for (const p of parts) assert(p && p.page && p.context, 'each part must supply { page, context }');
  const downloads = [0, 0, 0];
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
  const cookieState = { name: null };
  const secrets = [...names, roomA, roomB];
  const ci = () => ({ secrets, host: base.hostname, secureOrigin: base.protocol === 'https:' || local, state: cookieState });

  const baseline = new Set((await p1.context.cookies()).map((c) => c.name));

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
  let cookies = await waitCookies(p1, baseUrl, baseline, (cs) => cs.length === 1, 'history cookie created');
  checkCookie(cookies, ci());
  let cookieDigest = digestOf(cookies);

  // Late joiner gets no earlier history; all three connect.
  await enter(p3.page, uA.file, names[2]);
  await waitNumber(p3.page, '#peerCountLabel', 2, 'P3 sees two peers');
  await Promise.all([p1, p2, p3].map((p) => waitNumber(p.page, '#fileChannelStatus', 8, 'ready lanes = 8')));
  const lanesThree = await Promise.all([p1, p2, p3].map((p) => numberIn(p.page, '#fileChannelStatus')));
  await sleep(1000);
  assert((await textCount(p3.page, text1)) === 0, 'late joiner received earlier history');

  // Routine text 2: live fan-out exactly once on every peer.
  const text2 = `hello ${tag}-two`;
  await send(p1.page, text2);
  for (const p of [p1, p2, p3]) await waitText(p.page, text2, 1, 'fan-out text exactly once');
  assert((await senderName(p3.page, text2)) === names[0], 'P3 sender label mismatch on fan-out text');
  secrets.push(text2);
  cookies = await waitCookies(p1, baseUrl, baseline, (cs) => digestOf(cs) !== cookieDigest, 'cookie updated after second text');
  checkCookie(cookies, ci());
  cookieDigest = digestOf(cookies);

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
  for (const [part, idx, label] of recipients) {
    const msg = part.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
    await msg.waitFor({ state: 'visible', timeout: 40000 });
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    assert(downloads[idx] === 0, `${label} auto-downloaded a chat attachment`);
  }
  for (const [part, idx, label] of recipients) {
    const msg = part.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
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
  cookies = await waitCookies(p1, baseUrl, baseline, (cs) => digestOf(cs) !== cookieDigest, 'cookie updated after attachment');
  checkCookie(cookies, ci());
  cookieDigest = digestOf(cookies);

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

  // Persistence: reload restores room A; burst evicts oldest stored records.
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, text1, 1, 'room A first text restored after reload', 40000);
  await waitText(p1.page, text2, 1, 'room A second text restored after reload', 40000);
  cookies = await histCookies(p1, baseUrl, baseline);
  checkCookie(cookies, ci());
  cookieDigest = digestOf(cookies);

  const burst = Array.from({ length: 12 }, (_, i) => `burst-${String(i).padStart(2, '0')}-${'x'.repeat(190)}`);
  secrets.push(...burst);
  for (const t of burst) await send(p1.page, t);
  await waitText(p1.page, burst.at(-1), 1, 'burst newest local echo');
  cookies = await waitCookies(p1, baseUrl, baseline, (cs) => digestOf(cs) !== cookieDigest, 'cookie updated after burst');
  checkCookie(cookies, ci());
  cookieDigest = digestOf(cookies);
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, burst.at(-1), 1, 'burst newest restored after reload', 40000);
  await sleep(800);
  assert((await textCount(p1.page, burst[0])) === 0, 'oldest burst record was not evicted from stored history');

  // Second room alone: local echo without delivery, one packed cookie.
  await enter(p1.page, uB, null);
  await sleep(1200);
  await waitNumber(p1.page, '#peerCountLabel', 0, 'second room has no peers');
  const markerB = 'second room';
  secrets.push(markerB);
  cookies = await histCookies(p1, baseUrl, baseline);
  checkCookie(cookies, ci());
  const digestBeforeB = digestOf(cookies);
  await send(p1.page, markerB);
  await waitText(p1.page, markerB, 1, 'second-room local echo with nobody online');
  cookies = await waitCookies(p1, baseUrl, baseline, (cs) => digestOf(cs) !== digestBeforeB, 'cookie updated for second room');
  checkCookie(cookies, ci());
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, markerB, 1, 'second-room marker restored after reload', 40000);
  assert((await textCount(p1.page, burst.at(-1))) === 0, 'second room leaked first-room history');

  // Room A survives room B; clearing A preserves B.
  await p1.page.goto(uA.meeting, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, burst.at(-1), 1, 'room A history survives room B', 40000);
  cookies = await histCookies(p1, baseUrl, baseline);
  checkCookie(cookies, ci());
  const digestBeforeClear = digestOf(cookies);
  p1.page.once('dialog', async (d) => { try { await d.accept(); } catch {} });
  await p1.page.locator('#chatClearBtn').click();
  await until(async () => (await p1.page.locator('#chatList .chat-msg').count()) === 0 || null, 'room A cleared locally');
  cookies = await waitCookies(p1, baseUrl, baseline, (cs) => digestOf(cs) !== digestBeforeClear, 'cookie updated after clearing room A');
  checkCookie(cookies, ci());
  await p1.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await sleep(1200);
  assert((await p1.page.locator('#chatList .chat-msg').count()) === 0, 'cleared room A history returned after reload');
  await p1.page.goto(uB, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(p1.page, markerB, 1, 'room B preserved after clearing room A', 40000);

  return {
    readyLanes: { twoPeer: lanesTwo, threePeer: lanesThree },
    messages: { firstExactlyOnce: true, fanoutExactlyOnce: true, lateJoinerMissedHistory: true, literalMarkup: true },
    attachment: { recipientsVerified: 2, size: fileSize, hashVerified: true, noAutoDownload: true },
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
      burstEvictedOldest: true,
      secondRoomLocalEcho: true,
      firstRoomSurvivedSecond: true,
      clearPreservedSecond: true,
    },
    cookie: { count: 1, bounded: true, strict: true },
  };
}
