// tests/late-join-name.e2e.mjs — targeted regression: A saves a custom ID
// while already in the room; ONLY AFTERWARD B opens the shared meeting link.
// B's remote tile for A must show A's ID promptly (no re-save by A, no ICE
// reconnect), even when A's first real outbound ctrl `display-name` send is
// dropped at the RTCDataChannel.send boundary (transport-level loss; no
// synthetic app MessageEvents are dispatched). The same link must also
// replay A's device-info (UA/device shown in B's peer tile title): A's first
// outbound ctrl `device-info` send is dropped the same way and B must still
// learn A's UA via the request/ack/retry sync.
//
// Local only: 127.0.0.1 static server + minimal local relay (Nostr forward),
// public STUN stripped so only host candidates are used. Run from tests/:
//   npm run test:late-join   (or: node late-join-name.e2e.mjs)

import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { startStaticServer } from './static-assets.mjs';
import { randomBytes } from 'node:crypto';

const TOK = randomBytes(3).toString('hex');
const A_NAME = `LateA-${TOK}`;
const A_NAME2 = `LateB-${TOK}`;
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);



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
async function createPage(relayUrl) {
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
  // Capture real ctrl channels + count outbound device-info-acks (used by
  // the malformed-device-info gate check; no synthetic events dispatched).
  await context.addInitScript(() => {
    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      try {
        if (this.label === 'ctrl') {
          window.__vdsCtrlChannels = window.__vdsCtrlChannels || [];
          if (!window.__vdsCtrlChannels.includes(this)) window.__vdsCtrlChannels.push(this);
          const m = JSON.parse(data);
          if (m && m.type === 'device-info-ack') window.__diAckSends = (window.__diAckSends || 0) + 1;
        }
      } catch {}
      return origSend.call(this, data);
    };
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => log('pageerror', String((e && e.message) || e)));
  return page;
}

async function remoteLabels(page) {
  try {
    return await page.evaluate(() => Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) .tile-label')).map((el) => el.textContent || ''));
  } catch { return null; }
}

async function remoteTileTitles(page) {
  try {
    return await page.evaluate(() => Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local)')).map((el) => el.title || ''));
  } catch { return null; }
}

// Compact state snapshot for failure messages: signaling/devices/ctrl/tiles.
// No room token or meeting URL is ever included.
async function pairDiag(page) {
  return page.evaluate(() => ({
    signal: Array.from(document.querySelectorAll('#nostrStatusList .badge')).map((b) => (b.className || '').replace(/^badge\s*/, '')),
    peers: (document.getElementById('peerCountLabel') || {}).textContent || '',
    status: (document.getElementById('globalStatusText') || {}).textContent || '',
    ctrl: (window.__vdsCtrlChannels || []).map((c) => c.readyState),
    tiles: document.querySelectorAll('#videoGrid .video-tile:not(#tile_local)').length,
    labels: Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) .tile-label')).map((el) => el.textContent || ''),
    localCam: (() => {
      const v = document.querySelector('#tile_local video');
      return v ? { readyState: v.readyState, w: v.videoWidth, tracks: v.srcObject ? v.srcObject.getVideoTracks().length : 0 } : null;
    })(),
    remoteMedia: Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) video'))
      .map((v) => ({ readyState: v.readyState, w: v.videoWidth, tracks: v.srcObject ? v.srcObject.getVideoTracks().length : 0 })),
  })).catch((e) => ({ error: String((e && e.message) || e) }));
}
async function waitWithDiag(page, fn, label, timeout) {
  try {
    await page.waitForFunction(fn, null, { timeout });
  } catch (e) {
    throw new Error(`${label} not ready in ${timeout}ms: ${JSON.stringify(await pairDiag(page))}`);
  }
}
// Relay subscription is usable before a peer enters: entry status becomes
// 'ok' only when the socket's onReady fires, which openNostr does on EOSE
// after its REQ (signaling.js) — the subscription is live, not merely
// connected. renderSignalList draws it as `<span class="badge ok">`.
const waitRelayReady = (page, who) => waitWithDiag(page,
  () => !!document.querySelector('#nostrStatusList .badge.ok'), `${who} relay ready`, 30000);
// The camera really produces a local frame (not merely a visible button).
const waitLocalCamera = (page, who) => waitWithDiag(page, () => {
  const v = document.querySelector('#tile_local video');
  return !!v && v.readyState >= 2 && v.videoWidth > 0;
}, `${who} local camera frame`, 30000);
// The pair's ctrl data channel is open (the transport the loss test targets).
const waitCtrlOpen = (page, who) => waitWithDiag(page,
  () => (window.__vdsCtrlChannels || []).some((c) => c.readyState === 'open'), `${who} ctrl open`, 30000);
// Remote media arrived: B's tile for A carries A's video track.
const waitRemoteMedia = (page, who) => waitWithDiag(page,
  () => Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) video'))
    .some((v) => v.srcObject && v.srcObject.getVideoTracks().length > 0), `${who} remote media`, 30000);

let ok = false;
try {
  const stat = await startStaticServer();
  staticServer = stat.server;
  const relay = await startRelay();
  wssHandle = relay.wss;
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;

  const pageA = await createPage(relayUrl);
  log('setup', 'A browser launched');

  // A enters the room first (nostr so the local relay carries signaling).
  // Multi-room shell: drive the embedded engine route directly (?embed=1,
  // top-level = plain fully-visible engine page) so #enterRoomBtn and the
  // in-room controls are on ONE document instead of the shell parent.
  await pageA.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await pageA.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
  await pageA.selectOption('#signalSelect', 'nostr');
  await pageA.click('#enterRoomBtn');
  await pageA.waitForFunction(() => {
    const el = document.querySelector('#meetingUrlInput');
    return el && el.value && el.value.length > 10;
  }, null, { timeout: 20000 });
  // Real readiness before B is allowed in: the local relay subscription is
  // usable, so B's opening hello cannot be published into a void.
  await waitRelayReady(pageA, 'A');
  const meetingUrl = (await pageA.inputValue('#meetingUrlInput')).replace(/([^?#]+)#/, '$1?embed=1#');
  if (!meetingUrl) throw new Error('A: meetingUrlInput empty after #enterRoomBtn');
  log('setup', 'A entered room; meeting link obtained');

  // A starts camera, THEN saves its custom ID (nothing sent yet: no peers).
  await showRoomMedia(pageA);
  await pageA.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
  await pageA.click('#btnStartCam');
  // Capture readiness: the camera must deliver a frame BEFORE B joins; a
  // merely clicked button would let the later loss assertions race capture.
  await waitLocalCamera(pageA, 'A');
  await openRoomDetails(pageA);
  await pageA.fill('#displayNameInput', A_NAME);
  await pageA.click('#displayNameSaveBtn');
  // Sanity: the saved value persisted (input reflects the sanitized name).
  const aSaved = await pageA.inputValue('#displayNameInput');
  if (aSaved !== A_NAME) throw new Error('A: saved ID not reflected in input: ' + JSON.stringify(aSaved));
  log('setup', 'A camera on and custom ID saved BEFORE B joins');

  // Transport loss: drop ONLY the first real ctrl `display-name` and the
  // first real ctrl `device-info` send from A at the DataChannel.send
  // boundary. Everything else passes through.
  await pageA.evaluate(() => {
    window.__dnSends = 0;
    window.__dnDropped = 0;
    window.__diSends = 0;
    window.__diDropped = 0;
    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {

      try {
        const m = JSON.parse(data);
        if (this.label === 'ctrl' && m && m.type === 'display-name') {
          window.__dnSends++;
          if (!window.__dnDropped) { window.__dnDropped = 1; return; }
        }
        if (this.label === 'ctrl' && m && m.type === 'device-info') {
          window.__diSends++;
          if (!window.__diDropped) { window.__diDropped = 1; return; }
        }
      } catch {}
      return origSend.call(this, data);
    };
  });
  log('setup', 'first outbound display-name and device-info from A will be dropped at send boundary');

  // ONLY NOW does B open the shared meeting link.
  const pageB = await createPage(relayUrl);
  await pageB.goto(meetingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await showRoomMedia(pageB);
  await pageB.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
  await pageB.click('#btnStartCam');
  // The dropped display-name/device-info only proves the retry path once the
  // pair's real ctrl channel is open; gate on that (and A's remote media)
  // instead of asserting into a never-established session. All four are
  // independent once B's camera starts, so they run concurrently.
  await Promise.all([
    waitLocalCamera(pageB, 'B'),
    waitCtrlOpen(pageA, 'A'),
    waitCtrlOpen(pageB, 'B'),
    waitRemoteMedia(pageB, 'B'),
  ]);
  log('join', 'B opened meeting link after A saved ID; B camera on; ctrl pair and remote media ready');

  // B's remote tile for A must show A's ID promptly — A never re-saves and
  // no ICE reconnect is forced; recovery must come from ctrl sync alone.
  const waitLabel = async (page, expected, ms = 20000) => {
    const deadline = Date.now() + ms;
    let labels = null;
    while (Date.now() < deadline) {
      labels = await remoteLabels(page);
      if (labels && labels.includes(expected)) return { ok: true, labels };
      await sleep(500);
    }
    return { ok: false, labels };
  };
  const first = await waitLabel(pageB, A_NAME);
  const dropState = await pageA.evaluate(() => ({ sends: window.__dnSends || 0, dropped: window.__dnDropped || 0 })).catch(() => null);
  log('assert', `B remote labels include A ID: ${first.ok}; A display-name sends=${dropState ? dropState.sends : '?'} dropped=${dropState ? dropState.dropped : '?'}`);
  if (!first.ok) {
    const diag = { A: await pairDiag(pageA), B: await pairDiag(pageB) };
    throw new Error('late-join: B never saw A saved custom ID on remote tile; last labels=' + JSON.stringify(first.labels) + ' diag=' + JSON.stringify(diag));
  }
  if (!dropState || dropState.dropped !== 1) throw new Error('late-join: expected exactly 1 dropped initial display-name, got ' + JSON.stringify(dropState));
  if (dropState.sends < 2) throw new Error('late-join: expected a retry/request-driven resend after the drop, sends=' + dropState.sends);
  log('PASS', 'late joiner B shows A pre-saved ID despite dropped first send (ctrl request/retry sync)');

  // Device-info replay: B's tile for A must carry A's UA in its title even
  // though A's first device-info send was dropped — recovered via the
  // device-info request/ack/retry sync on the same ctrl link.
  {
    const deadline = Date.now() + 20000;
    let titles = null;
    while (Date.now() < deadline) {
      titles = await remoteTileTitles(pageB);
      if (titles && titles.some((t) => t.includes('User-Agent:') || /Mozilla\/5\.0/.test(t))) break;
      await sleep(500);
    }
    const diState = await pageA.evaluate(() => ({ sends: window.__diSends || 0, dropped: window.__diDropped || 0 })).catch(() => null);
    log('assert', `B tile title carries A UA/device after dropped first device-info: ${JSON.stringify(titles)}; A device-info sends=${diState ? diState.sends : '?'} dropped=${diState ? diState.dropped : '?'}`);
    if (!titles || !titles.some((t) => t.includes('Mozilla/5.0') || t.includes('User-Agent:'))) throw new Error('late-join: B never learned A UA/device info on tile title; last titles=' + JSON.stringify(titles));
    if (!diState || diState.dropped !== 1) throw new Error('late-join: expected exactly 1 dropped initial device-info, got ' + JSON.stringify(diState));
    if (diState.sends < 2) throw new Error('late-join: expected a device-info retry/request-driven resend after the drop, sends=' + diState.sends);
    log('PASS', 'late joiner B shows A UA/device info despite dropped first device-info send (ctrl request/retry sync)');
  }
  // Reverse direction on the same link: existing member A must also learn
  // the newcomer B's UA/device info (both sides announce on ctrl open).
  {
    const deadline = Date.now() + 20000;
    let titles = null;
    while (Date.now() < deadline) {
      titles = await remoteTileTitles(pageA);
      if (titles && titles.some((t) => t.includes('Mozilla/5.0'))) break;
      await sleep(500);
    }
    log('assert', `A tile title carries newcomer B UA/device info: ${JSON.stringify(titles)}`);
    if (!titles || !titles.some((t) => t.includes('Mozilla/5.0'))) throw new Error('late-join: A never learned newcomer B UA/device info on tile title; last titles=' + JSON.stringify(titles));
    log('PASS', 'existing member A shows newcomer B UA/device info (both sides announce on ctrl open)');
  }

  // Malformed device-info must not satisfy the sync gate: with sync already
  // complete, A sends one malformed device-info on the real ctrl channel.
  // B must keep its learned UA and must NOT ack the invalid payload
  // (sanitize-first: no received flag, no ack, retry stays armed).
  {
    const acksBefore = await pageB.evaluate(() => window.__diAckSends || 0).catch(() => null);
    const sent = await pageA.evaluate(() => {
      const ch = (window.__vdsCtrlChannels || []).find((c) => c.label === 'ctrl' && c.readyState === 'open');
      if (!ch) return false;
      ch.send(JSON.stringify({ type: 'device-info', device: { os: 'bogus-os', browser: 42, ua: 123 } }));
      return true;
    }).catch(() => false);
    if (!sent) throw new Error('invalid-device: no open ctrl channel captured on A to send malformed payload');
    await sleep(2500);
    const acksAfter = await pageB.evaluate(() => window.__diAckSends || 0).catch(() => null);
    const titles = await remoteTileTitles(pageB);
    log('assert', `malformed device-info: B acks before=${acksBefore} after=${acksAfter} titles=${JSON.stringify(titles)}`);
    if (acksBefore === null || acksAfter === null) throw new Error('invalid-device: ack counter unavailable on B');
    if (acksAfter !== acksBefore) throw new Error(`invalid-device: B acked malformed device-info (acks ${acksBefore} -> ${acksAfter})`);
    if (!titles || !titles.some((t) => t.includes('Mozilla/5.0'))) throw new Error('invalid-device: B lost A UA after malformed device-info; titles=' + JSON.stringify(titles));
    log('PASS', 'malformed device-info not acked and learned UA preserved (sanitize-first gate)');
  }

  // B has already spoken anonymously. No new message, reload or reconnect
  // may be required to update A's existing bubble, quote and pending reply.
  {
    if (await pageA.locator('#roomDetailsCloseBtn').isVisible()) await pageA.click('#roomDetailsCloseBtn');
    const text = 'before-first-id';
    await pageB.fill('#chatInput', text);
    await pageB.click('#chatSendBtn');
    const bubble = pageA.locator('#chatList .chat-msg').filter({ hasText: text });
    const fallback = await bubble.locator('.chat-name').innerText();
    if (!fallback.startsWith('…')) throw new Error('B should start without a custom ID');
    await bubble.locator('[data-chat-reply]').click();
    await pageA.fill('#chatInput', 'quoted');
    await pageA.click('#chatSendBtn');
    await pageA.locator('#chatList .chat-quote-author').waitFor({ state: 'visible' });
    await pageA.locator('#chatList .chat-msg:not(.chat-self) [data-chat-reply]').click();
    await openRoomDetails(pageB);
    for (const name of ['首次设置', '更名', '']) {
      await pageB.fill('#displayNameInput', name);
      await pageB.click('#displayNameSaveBtn');
      await pageA.waitForFunction((expected) => [
        '.room-member[data-connection="direct"] .room-member-name',
        '#chatList .chat-msg:not(.chat-self) .chat-name', '#chatList .chat-quote-author', '#chatReplyAuthor'
      ].every((selector) => document.querySelector(selector)?.textContent === expected), name || fallback, { timeout: 10000 });
    }
    log('PASS', 'first ID, rename and clear update existing messages, quotes, reply bar and membership together');
  }

  // Rebind monotonicity: repeatedly save/clear from A so its per-peer rev
  // climbs above 1, then force a full in-room signaling restart (every peer
  // torn down and rediscovered — a REAL rebind through bindPeerSession).
  // The new session must inherit localDisplayNameRev; a post-rebind save at
  // rev 1 would otherwise be rejected by B as stale and never acked.
  for (const nm of [A_NAME2, '', A_NAME]) {
    await openRoomDetails(pageA);
    await pageA.fill('#displayNameInput', nm);
    await pageA.click('#displayNameSaveBtn');
    await sleep(300);
  }
  const mid = await waitLabel(pageB, A_NAME);
  if (!mid.ok) throw new Error('rebind-prep: B did not converge after rename/clear/rename; last=' + JSON.stringify(mid.labels));
  log('rebind', 'A rev climbed via rename -> clear -> rename; B converged');

  await pageA.click('#signalConfigBtn', { timeout: 10000 });
  await pageA.waitForSelector('#signalApplyBtn:not(.hidden)', { state: 'visible', timeout: 10000 });
  await pageA.click('#signalApplyBtn', { timeout: 10000 });
  log('rebind', 'A clicked apply-saved-nodes (full signaling restart)');
  await sleep(1000);
  await openRoomDetails(pageA);
  await pageA.fill('#displayNameInput', A_NAME2);
  await pageA.click('#displayNameSaveBtn');
  const after = await waitLabel(pageB, A_NAME2, 25000);
  if (!after.ok) throw new Error('rebind: B never saw post-rebind renamed ID (stale rev rejected?); last=' + JSON.stringify(after.labels));
  log('PASS', 'post-rebind rename at inherited rev accepted by B (no stale rejection)');

  // Clear after rebind must also propagate (rev keeps climbing, never resets).
  await openRoomDetails(pageA);
  await pageA.fill('#displayNameInput', '');
  await pageA.click('#displayNameSaveBtn');
  {
    const deadline = Date.now() + 15000;
    let cleared = false;
    while (Date.now() < deadline && !cleared) {
      const labels = await remoteLabels(pageB);
      cleared = !!(labels && labels.length > 0 && !labels.includes(A_NAME2) && !labels.includes(A_NAME));
      if (!cleared) await sleep(500);
    }
    if (!cleared) throw new Error('rebind-clear: B still shows custom ID after A cleared it');
  }
  log('PASS', 'post-rebind clear propagates to B');
  ok = true;
} catch (e) {
  console.log('[FAIL +' + elapsed() + 's] ' + String((e && e.message) || e));
} finally {
  for (const b of browsers) { try { await b.close(); } catch {} }
  try { if (wssHandle) await new Promise((r) => wssHandle.close(() => r())); } catch {}
  try { if (staticServer) await new Promise((r) => staticServer.close(() => r())); } catch {}
}
process.exit(ok ? 0 : 1);
