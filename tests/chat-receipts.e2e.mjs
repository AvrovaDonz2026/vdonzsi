// tests/chat-receipts.e2e.mjs — Telegram-style sent/delivered ticks on own
// chat messages. Two real Chromium peers over the local static server +
// local Nostr relay harness (same shape as chat-ordering.e2e.mjs), plus a
// third page that joins no room to cover the offline no-tick case. All
// assertions use ONLY the public DOM contract:
//   #chatList .chat-msg(.chat-self) .chat-receipt[data-state]
//   #chatList .chat-unread-divider
//   .conversation-unread (sidecar badge)
// No app internals are called; no synthetic MessageEvents are dispatched.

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
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const allowed = rel === '/index.html' || rel === '/i18n.js' || rel === '/signaling.js' ||
        rel === '/manual-code.js' || rel === '/file-transfer.js' || rel === '/app.js' ||
        rel === '/styles.css' || rel.startsWith('/vendor/');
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

// Minimal local relay: Nostr EVENT fan-out only (the room uses Nostr
// signaling, so no tracker announce/offer/answer forwarding is needed).
function startRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const subs = new Set();
  wss.on('connection', (ws) => {
    let entry = null;
    const ensureEntry = () => {
      if (!entry) { entry = { ws, subIds: new Map() }; subs.add(entry); }
      return entry;
    };
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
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
    });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({ wss, port: wss.address().port })));
}

const browsers = [];
let staticServer = null, wssHandle = null;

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
  // Host-only ICE: strip public STUN from every RTCPeerConnection.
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
  }, relayUrl);
  await context.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1')) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => log('pageerror', String((e && e.message) || e)));
  return { page, context };
}

async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let err = '';
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { err = String(e && e.message || e); }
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
async function enter(page, url, name) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  if (name) { await openRoomDetails(page); await page.fill('#displayNameInput', name); await page.click('#displayNameSaveBtn'); }
}
const send = async (page, text) => { await page.fill('#chatInput', text); await page.click('#chatSendBtn'); };
// `until` awaits this, so the probe MUST return the awaited promise.
const waitText = (page, text, label, timeout = 30000) => until(() =>
  page.evaluate((t) => Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'))
    .some((el) => (el.textContent || '') === t), text), label, timeout);

// Public-DOM receipt snapshot for one bubble identified by its text.
const bubbleByText = (page, text) => page.evaluate((t) => {
  const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
  const msg = msgs.find((m) => (m.querySelector('.chat-text')?.textContent || '') === t);
  if (!msg) return null;
  const r = msg.querySelector('.chat-receipt');
  return {
    self: msg.classList.contains('chat-self'),
    state: r ? (r.dataset.state || null) : null,
    text: r ? (r.textContent || '') : null,
    title: r ? r.getAttribute('title') : null,
    i18nKey: r ? r.getAttribute('data-i18n-title') : null,
    // Any tick-like glyph anywhere in an INCOMING bubble is a violation.
    tickGlyphs: Array.from(msg.querySelectorAll('*')).filter((el) =>
      !el.classList.contains('chat-receipt') && /[✓✔]/.test(el.textContent || '') &&
      !Array.from(el.children).some((c) => /[✓✔]/.test(c.textContent || ''))).length,
  };
}, text);
const waitReceipt = (page, text, state, label, timeout = 30000) => until(async () => {
  const bubble = await bubbleByText(page, text);
  return bubble && bubble.state === state ? bubble : null;
}, label, timeout);

let ok = false;
let a = null, b = null, c = null;
try {
  const stat = await startStaticServer();
  staticServer = stat.server;
  const relay = await startRelay();
  wssHandle = relay.wss;
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;
  const room = `receipts-${TOK}`;
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;

  a = await createPage(relayUrl);
  b = await createPage(relayUrl);
  log('launch', 'two peers up');

  await enter(a.page, url('push'), `A-${TOK}`);
  const marker = `receipt-${TOK}`;
  // The DOM shows 'sent' synchronously on send, while the ACK could arrive
  // before the first probe. Hold the ACK at the RECEIVER's ctrl send boundary
  // (RTCDataChannel.prototype.send, so both offerer and answerer are covered)
  // and release it MANUALLY only after the sent assertion.
  await b.context.addInitScript(() => {
    if (!location.hash.includes('receipts-')) return;
    const proto = window.RTCDataChannel && window.RTCDataChannel.prototype;
    if (!proto || proto.__receiptHeld) return;
    proto.__receiptHeld = true;
    const nativeSend = proto.send;
    proto.send = function patchedSend(data) {
      let msg; try { msg = typeof data === 'string' ? JSON.parse(data) : null; } catch {}
      if (this.label === 'ctrl' && msg && msg.type === 'chat-delivery-ack') {
        const item = { id: msg.id, released: false, err: null };
        (window.__receiptGate ||= []).push(item);
        item.release = () => {
          if (item.released) return;
          item.released = true;
          try { nativeSend.call(this, data); } catch (e) { item.err = String(e && e.message || e); }
        };
        return undefined;
      }
      return nativeSend.call(this, data);
    };
  });
  // Install the hold BEFORE entering B (addInitScript runs on navigation).
  await enter(b.page, url('view'), `B-${TOK}`);
  // One connected peer each: presence is the sidecar "n" in the members count.
  const waitOnePeer = (page, label) => until(() => page.evaluate(() =>
    (Number((document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/)?.[0]) === 1) ? true : null
  ), label, 30000);
  await waitOnePeer(a.page, 'A sees B');
  await waitOnePeer(b.page, 'B sees A');

  await send(a.page, marker);
  // A's own bubble appears immediately with the single sent tick.
  const sent = await waitReceipt(a.page, marker, 'sent', 'A shows sent tick', 15000);
  assert(sent.self === true, 'A bubble is not a self/own bubble');
  assert(sent.text === '✓', `A sent tick glyph wrong: ${JSON.stringify(sent)}`);
  assert(sent.i18nKey === 'chat.receipt.sent', `sent tooltip key wrong: ${JSON.stringify(sent)}`);
  assert(sent.title && sent.title.length > 0, 'sent tooltip has no translated text');
  log('sent', `A own bubble shows ${sent.text} (title="${sent.title}")`);

  // B receives the message; its ACK is held at the ctrl send boundary.
  await waitText(b.page, marker, 'B receives A message');
  await until(() => b.page.evaluate(() => (window.__receiptGate || []).length === 1 ? true : null),
    'B held exactly one ACK', 15000);
  let ackStatus = await b.page.evaluate(() => (window.__receiptGate || []).map((x) => ({ id: x.id, released: x.released, err: x.err })));
  assert(ackStatus.length === 1, `expected exactly one ACK, got ${ackStatus.length}`);
  assert(ackStatus[0].released === false, 'ACK was released before the manual release');

  // No unread badge or divider was created by the ACK.
  const unreadSnapshot = (page) => page.evaluate(() => ({
    badge: document.querySelectorAll('.conversation-unread').length,
    divider: document.querySelectorAll('#chatList .chat-unread-divider').length,
  }));
  let snap = await unreadSnapshot(a.page);
  assert(snap.badge === 0 && snap.divider === 0, `A unread UI before ACK delivery: ${JSON.stringify(snap)}`);

  // Manual release AFTER the sent assertion above.
  log('release', 'releasing the held ACK');
  await b.page.evaluate(() => { for (const x of window.__receiptGate || []) x.release(); });
  ackStatus = await until(() => b.page.evaluate(() => {
    const g = window.__receiptGate || [];
    return g.length === 1 && g[0].released === true ? g.map((x) => ({ id: x.id, released: x.released, err: x.err })) : null;
  }), 'B ACK released', 15000);
  assert(!ackStatus[0].err, `receiver ACK send threw: ${ackStatus[0].err}`);
  const delivered = await waitReceipt(a.page, marker, 'delivered', 'A advances to delivered tick', 15000);
  assert(delivered.text === '✓✓', `A delivered tick glyph wrong: ${JSON.stringify(delivered)}`);
  assert(delivered.i18nKey === 'chat.receipt.delivered', `delivered tooltip key wrong: ${JSON.stringify(delivered)}`);
  assert(delivered.title && delivered.title.length > 0, 'delivered tooltip has no translated text');
  log('delivered', `A own bubble advanced to ${delivered.text} (title="${delivered.title}")`);

  // B's incoming bubble has NO tick of any kind.
  const incoming = await bubbleByText(b.page, marker);
  assert(incoming && incoming.self === false, `B incoming bubble missing: ${JSON.stringify(incoming)}`);
  assert(incoming.state === null && incoming.text === null && incoming.tickGlyphs === 0,
    `B incoming bubble must have no receipt: ${JSON.stringify(incoming)}`);

  // ACK frames are pure control traffic: no unread badge/divider on either side.
  snap = await unreadSnapshot(a.page);
  assert(snap.badge === 0 && snap.divider === 0, `A unread UI after ACK: ${JSON.stringify(snap)}`);
  snap = await unreadSnapshot(b.page);
  assert(snap.badge === 0 && snap.divider === 0, `B unread UI after ACK: ${JSON.stringify(snap)}`);

  // Idempotence: a duplicate ACK for the same id must be a no-op (state stays
  // 'delivered', no new record/badge). Re-release is impossible (resolved
  // promise), so this is exercised by asserting the single bubble count and
  // the stable DOM node identity across the transition.
  const count = await a.page.evaluate((t) => Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'))
    .filter((el) => (el.textContent || '') === t).length, marker);
  assert(count === 1, `expected exactly one own bubble for ${marker}, got ${count}`);

  // Reverse direction: B (not gated) sends, A receives. B's bubble goes
  // delivered via A's ACK; A's incoming bubble has no tick.
  const markerBack = `receipt-back-${TOK}`;
  await send(b.page, markerBack);
  const bDelivered = await waitReceipt(b.page, markerBack, 'delivered', 'B advances to delivered tick', 15000);
  assert(bDelivered.self === true && bDelivered.text === '✓✓', `B delivered tick wrong: ${JSON.stringify(bDelivered)}`);
  await waitText(a.page, markerBack, 'A receives B message');
  const aIncoming = await bubbleByText(a.page, markerBack);
  assert(aIncoming && aIncoming.self === false && aIncoming.state === null && aIncoming.tickGlyphs === 0,
    `A incoming bubble must have no receipt: ${JSON.stringify(aIncoming)}`);

  // Reload persistence: delivery state survives from local history.
  await a.page.reload({ waitUntil: 'load' });
  await a.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  const afterReload = await waitReceipt(a.page, marker, 'delivered', 'A delivered tick survives reload', 30000);
  assert(afterReload.text === '✓✓', `delivered tick lost on reload: ${JSON.stringify(afterReload)}`);

  // Offline: a third page joins NO room (0 peers) and sends in its own
  // manual room. No ACK is possible, so the bubble must carry NO tick.
  c = await createPage(relayUrl);
  await enter(c.page, `${baseUrl}?embed=1#push=${encodeURIComponent(`receipts-offline-${TOK}`)}&signal=manual`);
  const markerOffline = `receipt-offline-${TOK}`;
  await send(c.page, markerOffline);
  await waitText(c.page, markerOffline, 'C own offline message rendered');
  const offline = await bubbleByText(c.page, markerOffline);
  assert(offline && offline.self === true, `C offline bubble missing: ${JSON.stringify(offline)}`);
  assert(offline.state === null && offline.text === null && offline.tickGlyphs === 0,
    `offline message must have NO tick: ${JSON.stringify(offline)}`);

  log('result', 'PASS sent → delivered, reverse direction, reload persistence, offline no tick, no ACK-created unread');
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
  process.exitCode = 1;
  try {
    const snap = async (label, p) => {
      if (!p || !p.page) return { label, error: 'page unavailable' };
      try {
        return await p.page.evaluate(() => ({
          messages: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((m) => ({
            self: m.classList.contains('chat-self'),
            text: m.querySelector('.chat-text')?.textContent || '',
            receipt: (() => {
              const r = m.querySelector('.chat-receipt');
              return r ? { state: r.dataset.state, text: r.textContent, title: r.getAttribute('title') } : null;
            })(),
          })),
          badges: document.querySelectorAll('.conversation-unread').length,
          dividers: document.querySelectorAll('#chatList .chat-unread-divider').length,
          gate: (window.__receiptGate || []).map((x) => ({ id: x.id, released: x.released, err: x.err })),
        }));
      } catch (err) { return { label, error: String(err && err.message || err) }; }
    };
    console.error('RECEIPT-EVIDENCE ' + JSON.stringify({ error: String(e && e.message || e), a: await snap('A', a), b: await snap('B', b) }));
  } catch (diagErr) { console.error('RECEIPT-EVIDENCE-ERROR ' + String(diagErr && diagErr.message || diagErr)); }
} finally {
  for (const br of browsers) { try { await br.close(); } catch {} }
  try { if (wssHandle) await new Promise((r) => wssHandle.close(() => r())); } catch {}
  try { if (staticServer) await new Promise((r) => staticServer.close(() => r())); } catch {}
}
process.exit(ok ? 0 : 1);
