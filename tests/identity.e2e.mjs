// tests/identity.e2e.mjs — focused identity regression (0 build, static app).
//
//  1. Each browser profile generates a stable UUID once (browser fingerprint
//     signals + crypto.getRandomValues entropy) persisted in localStorage
//     under v_donz_si_identity_uuid_v1 and reused across reloads/rooms.
//  2. Two independent browser profiles that choose the SAME human display ID
//     still have distinct UUIDs; their peer tile titles carry both the human
//     display name and the short UUID so the two are distinguishable.
//  3. Chat sender labels and reply quotes show the human display name, never
//     the raw UUID; a late joiner receives both the name and the UUID mapping.
//
// Local only: 127.0.0.1 static server + minimal local Nostr relay, host-only
// ICE, fake camera. Run from tests/: node identity.e2e.mjs

import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const TOK = randomBytes(3).toString('hex');
const SAME_NAME = `SameID-${TOK}`;
const UUID_KEY = 'v_donz_si_identity_uuid_v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const allowed = rel === '/index.html' || rel === '/i18n.js' || rel === '/signaling.js' || rel === '/manual-code.js' || rel === '/file-transfer.js' || rel === '/peer-bridge.js' || rel === '/app.js' || rel === '/styles.css' || rel.startsWith('/vendor/');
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

// Minimal in-process Nostr relay: REQ -> EOSE + broadcast matching EVENT by
// its `t` topic tag (same wire shape the app's signaling.js uses).
function startRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const subs = new Set();
  wss.on('connection', (ws) => {
    const entry = { ws, subIds: new Map() };
    subs.add(entry);
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!Array.isArray(msg)) return;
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
    ws.on('close', () => { subs.delete(entry); });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({ wss, port: wss.address().port })));
}

const browsers = [];
let staticServer = null, wssHandle = null;

async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let err = '';
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { err = e.message; }
    if (Date.now() >= end) break;
    await sleep(350);
  }
  throw new Error(`timed out waiting for ${label}${err ? ` (${err})` : ''}`);
}

async function openRoomDetails(page) {
  const panel = page.locator('#roomDetailsPanel');
  if (await panel.isVisible().catch(() => false)) return;
  await page.click('#roomDetailsBtn');
  await panel.waitFor({ state: 'visible', timeout: 20000 });
}
async function closeRoomDetails(page) {
  const btn = page.locator('#roomDetailsCloseBtn');
  if (await btn.isVisible().catch(() => false)) await btn.click();
}
async function showRoomMedia(page) {
  const panel = page.locator('#roomMediaPanel');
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
  // Capture real ctrl channels (readiness only; nothing synthetic dispatched).
  await context.addInitScript(() => {
    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      try {
        if (this.label === 'ctrl') {
          window.__vdsCtrlChannels = window.__vdsCtrlChannels || [];
          if (!window.__vdsCtrlChannels.includes(this)) window.__vdsCtrlChannels.push(this);
        }
      } catch {}
      return origSend.call(this, data);
    };
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => log('pageerror', String((e && e.message) || e)));
  return page;
}

const readUuid = (page) => page.evaluate((k) => {
  try { return localStorage.getItem(k) || ''; } catch (_) { return ''; }
}, UUID_KEY);
const remoteLabels = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) .tile-label')).map((el) => el.textContent || ''));
const remoteTitles = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local)')).map((el) => el.title || ''));
const selfInfo = (page) => page.evaluate(() => {
  const el = document.querySelector('#selfInfoLine');
  return { line: el ? el.textContent || '' : '', title: el ? el.title || '' : '' };
});
const chatSnapshot = (page, text) => page.evaluate((t) => {
  const el = Array.from(document.querySelectorAll('#chatList .chat-msg'))
    .find((m) => m.querySelector('.chat-text')?.textContent === t);
  return el ? {
    name: el.querySelector('.chat-name')?.textContent?.trim() || '',
    quoteAuthor: el.querySelector('.chat-quote-author')?.textContent?.trim() || '',
  } : null;
}, text);
const waitChatText = (page, text, label = `chat text ${text}`) => until(
  () => page.evaluate((t) => Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => el.textContent === t), text),
  label, 30000);

let ok = false;
try {
  const stat = await startStaticServer();
  staticServer = stat.server;
  const relay = await startRelay();
  wssHandle = relay.wss;
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;

  // Two independent browser profiles (separate contexts/localStorage); the
  // browser defaults make their fingerprint signals identical, proving the
  // UUID is not UA/fingerprint-only and differs via crypto entropy.
  const pageA = await createPage(relayUrl);
  const pageB = await createPage(relayUrl);

  const homeUuid = async (page, who) => {
    await page.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#startPushBtn', { state: 'visible', timeout: 20000 });
    const first = await readUuid(page);
    if (!UUID_RE.test(first)) throw new Error(`${who}: persisted identity UUID missing/invalid on first load: ${JSON.stringify(first)}`);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#startPushBtn', { state: 'visible', timeout: 20000 });
    const second = await readUuid(page);
    if (second !== first) throw new Error(`${who}: identity UUID changed across reload: ${JSON.stringify({ first, second })}`);
    log('setup', `${who} UUID persisted across reload: ${first.slice(0, 8)}…`);
    return first;
  };
  const uuidA = await homeUuid(pageA, 'A');
  const uuidB = await homeUuid(pageB, 'B');
  if (uuidA === uuidB) throw new Error('identity: independent browser profiles share the same UUID ' + uuidA);
  if (uuidA.slice(0, 8) === uuidB.slice(0, 8)) throw new Error('identity: short UUID display collision: ' + JSON.stringify({ uuidA, uuidB }));
  log('setup', 'PASS two independent profiles with identical default fingerprint signals have distinct UUIDs');

  // A creates the push room on the local relay, starts camera, and saves the
  // shared human display ID BEFORE B joins.
  await pageA.selectOption('#signalSelect', 'nostr');
  await pageA.click('#startPushBtn');
  await pageA.waitForFunction(() => {
    const el = document.querySelector('#meetingUrlInput');
    return el && el.value && el.value.length > 10;
  }, null, { timeout: 20000 });
  await until(() => pageA.evaluate(() => !!document.querySelector('#nostrStatusList .badge.ok')), 'A relay ready', 30000);
  const meetingUrl = (await pageA.inputValue('#meetingUrlInput')).replace(/([^?#]+)#/, '$1?embed=1#');
  if (!meetingUrl) throw new Error('A: meetingUrlInput empty after #startPushBtn');
  await showRoomMedia(pageA);
  await pageA.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
  await pageA.click('#btnStartCam');
  await until(() => pageA.evaluate(() => {
    const v = document.querySelector('#tile_local video');
    return !!v && v.readyState >= 2 && v.videoWidth > 0;
  }), 'A local camera frame', 30000);
  await openRoomDetails(pageA);
  await pageA.fill('#displayNameInput', SAME_NAME);
  await pageA.click('#displayNameSaveBtn');
  await closeRoomDetails(pageA);
  log('setup', 'A entered room, camera live, display ID saved before B joins');

  // B (late joiner, separate profile) joins and picks the SAME human ID.
  await pageB.goto(meetingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await showRoomMedia(pageB);
  await pageB.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
  await pageB.click('#btnStartCam');
  await until(() => pageB.evaluate(() => {
    const v = document.querySelector('#tile_local video');
    return !!v && v.readyState >= 2 && v.videoWidth > 0;
  }), 'B local camera frame', 30000);
  await openRoomDetails(pageB);
  await pageB.fill('#displayNameInput', SAME_NAME);
  await pageB.click('#displayNameSaveBtn');
  await closeRoomDetails(pageB);
  log('setup', 'B joined with the SAME display ID in a separate browser profile');

  // In-room UUID must be the same persisted UUID generated on the home page.
  if ((await readUuid(pageA)) !== uuidA) throw new Error('A: UUID changed after entering the room');
  if ((await readUuid(pageB)) !== uuidB) throw new Error('B: UUID changed after entering the room');

  const shortA = uuidA.slice(0, 8), shortB = uuidB.slice(0, 8);
  await Promise.all([
    until(() => pageA.evaluate(() => (window.__vdsCtrlChannels || []).some((c) => c.readyState === 'open')), 'A ctrl open', 40000),
    until(() => pageB.evaluate(() => (window.__vdsCtrlChannels || []).some((c) => c.readyState === 'open')), 'B ctrl open', 40000),
    until(() => pageA.evaluate(() => Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) video'))
      .some((v) => v.srcObject && v.srcObject.getVideoTracks().length > 0)), 'A remote media', 40000),
    until(() => pageB.evaluate(() => Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) video'))
      .some((v) => v.srcObject && v.srcObject.getVideoTracks().length > 0)), 'B remote media', 40000),
  ]);

  // Late joiner B sees A's display name AND UUID mapping; A sees B's too,
  // despite the identical display name. Remote tile titles carry both.
  await until(async () => {
    const [tA, tB] = await Promise.all([remoteTitles(pageA), remoteTitles(pageB)]);
    const aOk = tA.some((t) => t.includes(SAME_NAME) && t.includes('UUID: ' + shortB));
    const bOk = tB.some((t) => t.includes(SAME_NAME) && t.includes('UUID: ' + shortA));
    return aOk && bOk;
  }, 'both peers resolve human ID + short UUID mapping', 30000);
  const labelsA = await remoteLabels(pageA);
  const labelsB = await remoteLabels(pageB);
  if (!labelsA.includes(SAME_NAME) || !labelsB.includes(SAME_NAME)) {
    throw new Error('remote tile labels did not show the shared display ID: ' + JSON.stringify({ labelsA, labelsB }));
  }
  // Member list also carries each member's short UUID so duplicate names are
  // distinguishable there.
  await until(async () => {
    const [mA, mB] = await Promise.all([
      pageA.evaluate(() => document.querySelector('#roomMemberList')?.textContent || ''),
      pageB.evaluate(() => document.querySelector('#roomMemberList')?.textContent || ''),
    ]);
    return mA.includes('UUID: ' + shortA) && mA.includes('UUID: ' + shortB)
      && mB.includes('UUID: ' + shortA) && mB.includes('UUID: ' + shortB);
  }, 'member list short UUIDs visible to both', 30000);
  log('identity', `PASS remote titles/member list map display ID + short UUIDs (${shortA}, ${shortB})`);

  // Self info line/title carries the local short UUID (and the human ID).
  for (const [page, who, short] of [[pageA, 'A', shortA], [pageB, 'B', shortB]]) {
    const info = await selfInfo(page);
    if (!info.line.includes(SAME_NAME)) throw new Error(`${who}: self info missing display ID`);
    if (!info.line.includes('UUID: ' + short)) throw new Error(`${who}: self info missing short UUID: ${JSON.stringify(info)}`);
    if (!info.title.includes('UUID: ' + short)) throw new Error(`${who}: self info title missing short UUID: ${JSON.stringify(info)}`);
  }
  log('identity', 'PASS self info line/title carries the local short UUID');

  // Chat sender label is the human display name, never the UUID.
  const msgText = `identity-msg-${TOK}`;
  await pageA.fill('#chatInput', msgText);
  await pageA.click('#chatSendBtn');
  await waitChatText(pageB, msgText, 'B receives A chat text');
  const senderOnB = await chatSnapshot(pageB, msgText);
  if (!senderOnB || senderOnB.name !== SAME_NAME) {
    throw new Error('B chat sender label did not use the human display ID: ' + JSON.stringify(senderOnB));
  }
  if (senderOnB.name.includes(uuidA)) throw new Error('B chat sender label leaked the raw UUID');
  log('chat', 'PASS sender label uses the human display ID, not the UUID');

  // Reply quote resolves to the human display name (not the UUID).
  const replyText = `identity-reply-${TOK}`;
  await pageB.locator('#chatList .chat-msg').filter({ hasText: msgText }).first().locator('[data-chat-reply]').click();
  await pageB.locator('#chatReplyBar').waitFor({ state: 'visible', timeout: 15000 });
  await pageB.fill('#chatInput', replyText);
  await pageB.click('#chatSendBtn');
  await waitChatText(pageB, replyText, 'B renders own reply bubble');
  const replyOnB = await chatSnapshot(pageB, replyText);
  if (!replyOnB || replyOnB.quoteAuthor !== SAME_NAME) {
    throw new Error('reply quote author did not use the human display ID: ' + JSON.stringify(replyOnB));
  }
  if (replyOnB.quoteAuthor.includes(uuidA) || replyOnB.quoteAuthor.includes(uuidB)) {
    throw new Error('reply quote author leaked a raw UUID');
  }
  await waitChatText(pageA, replyText, 'A receives B reply text');
  const chatDom = await pageB.evaluate(() => document.querySelector('#chatList')?.textContent || '');
  if (chatDom.includes(uuidA) || chatDom.includes(uuidB)) throw new Error('chat timeline leaked a raw UUID');
  log('chat', 'PASS reply quote author uses the human display ID, not the UUID');

  ok = true;
  log('done', 'PASS identity: persisted distinct UUIDs, short UUID titles/self info, chat shows human ID');
} catch (e) {
  console.error('[FAIL] ' + (e && e.stack || e));
} finally {
  for (const b of browsers) { try { await b.close(); } catch {} }
  try { if (wssHandle) await new Promise((r) => wssHandle.close(() => r())); } catch {}
  try { if (staticServer) await new Promise((r) => staticServer.close(() => r())); } catch {}
}
process.exit(ok ? 0 : 1);
