// tests/signaling-media.e2e.mjs — local real-Chromium fixture for the
// signaling + media defects batch:
//   #10  viewer quality-v1: a viewer's requested ceiling reaches the sender and
//        the sender's RTP parameters are restored when the viewer goes back to
//        "auto" (the real push/view flow over a real local transport).
//   MQTT over a local ws broker: two peers discover each other and exchange a
//        chat message through ordinary MQTT pub/sub (the vendored mqtt client).
//   Conference voice independence: voice is its own RTCPeerConnection, so
//        leaving voice tears only it down while media and chat stay up, and
//        mute toggles only the mic track.
//
// Local only: 127.0.0.1 static server + two relay fakes (minimal MQTT 3.1.1
// broker on ws, minimal Nostr relay on ws). No live/public network, no
// production writes: the app under test is served read-only from this repo.

import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { startStaticServer } from './static-assets.mjs';
import fs from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { openSignalSocket } from '../signaling.js';
import * as nobleCurves from '../vendor/noble/curves/secp256k1.js';
import * as nobleHashes from '../vendor/noble/hashes/sha2.js';
import { randomBytes as nobleRandomBytes } from '../vendor/noble/hashes/utils.js';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (cond, msg) => { if (!cond) throw new Error(msg); };

async function waitFor(probe, { timeout = 20000, interval = 250, label = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let lastErr = null;
  for (;;) {
    try { const v = await probe(); if (v) return v; } catch (e) { lastErr = e; }
    if (Date.now() >= end) {
      throw new Error(`timed out waiting for ${label}${lastErr ? ' (last error: ' + (lastErr.message || lastErr) + ')' : ''}`);
    }
    await sleep(interval);
  }
}

// ---------------- Nostr transport eligibility (Node-level fake relay) ----------------
// Finite defensive checks of the published eligibility contract: our own relay
// echo is dropped, stale/future timestamps and oversized tag sets are rejected
// before crypto, a positively verified event is delivered once, and a valid
// fresh event still reaches onMessage. No network, no load, no exploit payload.
class FakeRelaySocket {
  static OPEN = 1;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeRelaySocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      try { this.onopen?.(); } catch {}
    });
  }
  send(data) { this.sent.push(String(data)); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    try { this.onclose?.(); } catch {}
  }
  deliver(message) { try { this.onmessage?.({ data: JSON.stringify(message) }); } catch {} }
}

const localHex = (bytes) => Buffer.from(bytes).toString('hex');
function signNostrEvent(priv, { content, createdAt, tags, kind = 20000 }) {
  const pubkey = localHex(nobleCurves.schnorr.getPublicKey(priv));
  const event = { pubkey, created_at: createdAt, kind, tags, content };
  const id = nobleHashes.sha256(new TextEncoder().encode(
    JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content])));
  return { ...event, id: localHex(id), sig: localHex(nobleCurves.schnorr.sign(id, priv)) };
}

async function runNostrEligibilityChecks() {
  const topic = 'v-donz-si/elig-' + randomBytes(4).toString('hex');
  const RealWebSocket = globalThis.WebSocket;
  const received = [];
  let checks = 0;
  FakeRelaySocket.instances.length = 0;
  globalThis.WebSocket = FakeRelaySocket;
  let socket = null;
  try {
    socket = openSignalSocket('nostr', {
      url: 'ws://127.0.0.1:1', topic,
      onReady: () => {},
      onMessage: (text) => received.push(text),
      onClose: () => {},
    });
    const ws = await waitFor(() => {
      const candidate = FakeRelaySocket.instances[0];
      return candidate && candidate.sent.length ? candidate : null;
    }, { timeout: 5000, interval: 25, label: 'fake relay REQ' });
    const req = JSON.parse(ws.sent[0]);
    ok(Array.isArray(req) && req[0] === 'REQ', 'nostr REQ shape');
    const subId = String(req[1]);
    ws.deliver(['EOSE', subId]);
    await waitFor(() => socket.send('probe-'.repeat(8)) === true,
      { timeout: 5000, interval: 25, label: 'nostr socket usable' });
    const ownEvent = ws.sent.map((raw) => {
      try { return JSON.parse(raw); } catch { return null; }
    }).filter((m) => Array.isArray(m) && m[0] === 'EVENT').pop()[1];
    ws.deliver(['EVENT', subId, ownEvent]); // relay echo of OUR publish
    await sleep(50);
    ok(received.length === 0, `own Nostr echo must be dropped before crypto (got ${received.length})`);
    checks++;

    const priv = nobleRandomBytes(32);
    const now = Math.floor(Date.now() / 1000);
    const base = { content: 'A'.repeat(40), createdAt: now, tags: [['t', topic]] };
    const ineligible = [
      signNostrEvent(priv, { ...base, createdAt: now - 121 }),                    // stale
      signNostrEvent(priv, { ...base, createdAt: now + 121 }),                    // future
      signNostrEvent(priv, { ...base, kind: 20001 }),                             // wrong kind
      signNostrEvent(priv, { ...base, tags: [['t', topic + '-other']] }),         // wrong topic
      signNostrEvent(priv, { ...base, tags: [['t', topic], ...Array.from({ length: 16 }, () => ['x', 'y'])] }), // >16 tags
      signNostrEvent(priv, { ...base, tags: [['t', topic], ['x', 'y'.repeat(1100)]] }), // >1024 tag chars
    ];
    // Signing can cross a second boundary and make now + 121 eligible.
    // Freeze only synchronous delivery, not the socket setup or wait loops.
    const edges = [-120, 120].map((delta) => signNostrEvent(priv, {
      ...base, createdAt: now + delta, content: (delta < 0 ? 'P' : 'F').repeat(40),
    }));
    const realNow = Date.now;
    try {
      Date.now = () => now * 1000;
      for (const event of ineligible) ws.deliver(['EVENT', subId, event]);
      ok(received.length === 0, `ineligible Nostr events must not reach onMessage (got ${received.length})`);
      checks++;
      for (const event of edges) ws.deliver(['EVENT', subId, event]);
      ok(received.length === edges.length && edges.every((event, i) => received[i] === event.content),
        'both inclusive Nostr clock boundaries must be accepted');
      checks++;
    } finally {
      Date.now = realNow;
    }
    received.length = 0;

    const valid = signNostrEvent(priv, { ...base, content: 'V'.repeat(40) });
    ws.deliver(['EVENT', subId, valid]);
    ws.deliver(['EVENT', subId, valid]); // duplicate id: positive cache hit, no second delivery
    await sleep(80);
    ok(received.length === 1 && received[0] === 'V'.repeat(40),
      `valid Nostr event delivered exactly once (got ${received.length})`);
    checks++;
    return { checks };
  } finally {
    try { socket?.close(); } catch {}
    globalThis.WebSocket = RealWebSocket;
  }
}

// ---------------- minimal instrumentation (pass-through only) ----------------
// Wraps the native RTCPeerConnection purely to record it for read-only
// assertions and to strip public STUN from local runs. It never fabricates
// SDP, peers or messages.
function vdsInstrument() {
  const V = { pcs: [] };
  window.__vds = V;
  const Orig = window.RTCPeerConnection;
  if (!Orig) return;
  // Record ctrl channels for targeted reconnect regressions. This is
  // read-only for the app: the native object and send path are untouched.
  const origCreateDataChannel = Orig.prototype.createDataChannel;
  if (typeof origCreateDataChannel === 'function' && !Orig.prototype.__vdsDcRecorded) {
    Orig.prototype.__vdsDcRecorded = true;
    Orig.prototype.createDataChannel = function (label, opts) {
      const dc = origCreateDataChannel.call(this, label, opts);
      try { (this.__vdsDcs || (this.__vdsDcs = [])).push({ label, dc }); } catch (_) {}
      return dc;
    };
  }
  window.RTCPeerConnection = function (cfg, ...rest) {
    const cleaned = cfg && Array.isArray(cfg.iceServers)
      ? { ...cfg, iceServers: cfg.iceServers.filter((s) => !s || !String((s && s.urls) || '').includes('stun')) }
      : cfg;
    const pc = new Orig(cleaned, ...rest);
    V.pcs.push({ pc });
    return pc;
  };
  window.RTCPeerConnection.prototype = Orig.prototype;
}

// ---------------- static server (same-origin app.js/styles.css + modules) ----------------


// ---------------- minimal MQTT 3.1.1 broker over ws (QoS 0 only) ----------------
// Implements exactly what signaling.js openMqtt needs: CONNECT -> CONNACK,
// SUBSCRIBE -> SUBACK (granted QoS 0), PUBLISH fan-out to topic subscribers,
// PINGREQ -> PINGRESP, DISCONNECT/close cleanup.
function startMqttBroker() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const clients = new Set(); // { ws, subs: Set<string> }
  // One-shot SUBACK decline (0x80) of the next subscription, like a broker
  // refusing a topic; the client's real callback then receives the error.
  const state = { decline: 0, declined: 0, pings: 0, publishes: 0 };
  const sendPacket = (ws, type, flags, body) => {
    const remaining = body.length;
    // MQTT remaining-length variable encoding (1-2 bytes is enough here).
    const lenBytes = [];
    let n = remaining;
    do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; lenBytes.push(b); } while (n > 0);
    const pkt = Buffer.concat([Buffer.from([(type << 4) | flags, ...lenBytes]), body]);
    try { ws.send(pkt); } catch {}
  };
  let pending = new Map();
  wss.on('connection', (ws) => {
    const client = { ws, subs: new Set() };
    clients.add(client);
    pending.set(ws, Buffer.alloc(0));
    ws.on('message', (data) => {
      let buf = Buffer.concat([pending.get(ws) || Buffer.alloc(0), Buffer.from(data)]);
      for (;;) {
        if (buf.length < 2) break;
        const type = buf[0] >> 4;
        const flags = buf[0] & 0x0f;
        let mul = 1, remaining = 0, i = 1, bad = false;
        for (;;) {
          if (i >= buf.length) { bad = true; break; }
          const b = buf[i++];
          remaining += (b & 0x7f) * mul;
          mul *= 128;
          if (!(b & 0x80)) break;
          if (mul > 128 * 128 * 128) { bad = true; break; }
        }
        if (bad || buf.length < i + remaining) break;
        const body = buf.subarray(i, i + remaining);
        buf = buf.subarray(i + remaining);
        if (type === 1) { // CONNECT
          sendPacket(ws, 2, 0, Buffer.from([0x00, 0x00])); // CONNACK: session present 0, accepted
        } else if (type === 8) { // SUBSCRIBE
          // Payload: packet id (2 bytes), then topic filters.
          let off = 2;
          let granted = [];
          while (off + 2 <= body.length) {
            const topic = body.toString('utf8', off + 2, off + 2 + body.readUInt16BE(off));
            off += 2 + body.readUInt16BE(off) + 1;
            if (state.decline > 0) {
              state.decline--;
              state.declined++;
              granted.push(0x80); // declined: topic is NOT registered
            } else {
              client.subs.add(topic);
              granted.push(0x00);
            }
          }
          const pktId = body.subarray(0, 2);
          sendPacket(ws, 9, 0, Buffer.concat([pktId, Buffer.from(granted)])); // SUBACK
        } else if (type === 10) { // UNSUBSCRIBE
          // Payload: packet id (2 bytes), then topic filters.
          let off = 2;
          while (off + 2 <= body.length) {
            const topic = body.toString('utf8', off + 2, off + 2 + body.readUInt16BE(off));
            off += 2 + body.readUInt16BE(off);
            client.subs.delete(topic);
          }
          sendPacket(ws, 11, 0, body.subarray(0, 2)); // UNSUBACK
        } else if (type === 3) { // PUBLISH (QoS 0)
          state.publishes++;
          const topicLen = body.readUInt16BE(0);
          const topic = body.toString('utf8', 2, 2 + topicLen);
          const payload = body.subarray(2 + topicLen);
          const publish = Buffer.concat([Buffer.from([topicLen >> 8, topicLen & 0xff]), Buffer.from(topic), payload]);
          for (const c of clients) {
            if (c.subs.has(topic)) sendPacket(c.ws, 3, 0, publish);
          }
        } else if (type === 12) { // PINGREQ
          state.pings++;
          sendPacket(ws, 13, 0, Buffer.alloc(0));
        } else if (type === 14) { // DISCONNECT
          try { ws.close(); } catch {}
        }
        // PUBACK (4) is never requested at QoS 0; ignore anything else.
      }
      pending.set(ws, buf);
    });
    ws.on('close', () => { clients.delete(client); pending.delete(ws); });
    ws.on('error', () => { clients.delete(client); pending.delete(ws); });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({
    wss,
    port: wss.address().port,
    // Actual broker state: live topic subscriptions across clients. Used
    // instead of inferring "subscribed" from any UI text.
    subsCount: () => { let n = 0; for (const c of clients) n += c.subs.size; return n; },
    declineNext: () => { state.decline++; },
    declinedCount: () => state.declined,
    pingCount: () => state.pings,
    publishCount: () => state.publishes,
  })));
}

// ---------------- minimal Nostr relay over ws (REQ/EVENT/CLOSE) ----------------
// The app's encrypted rooms subscribe with `['REQ', subId, {kinds:[20000], '#t':[topic], limit:0}]`
// and publish `['EVENT', ev]`; the relay forwards events by topic (NIP-01 t tag).
function startNostrRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const subs = new Set(); // { ws, subIds: Map(subId -> Set(topics)) }
  let requests = 0;
  wss.on('connection', (ws) => {
    let entry = null;
    const ensure = () => (entry ||= { ws, subIds: new Map() });
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!Array.isArray(msg)) return;
      if (msg[0] === 'REQ') {
        requests++;
        const subId = String(msg[1] || '');
        const filter = msg[2] || {};
        const topics = Array.isArray(filter['#t']) ? filter['#t'].map(String) : [];
        ensure().subIds.set(subId, new Set(topics));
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
        ensure().subIds.delete(String(msg[1] || ''));
      }
    });
    ws.on('close', () => { if (entry) subs.delete(entry); });
    subs.add(ensure());
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({
    wss, port: wss.address().port, requestCount: () => requests,
  })));
}

// ---------------- app helpers ----------------
const peerCount = (page) => page.evaluate(() => {
  const m = (document.getElementById('peerCountLabel')?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
});
const chatTexts = (page) => page.evaluate(() =>
  Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).map((el) => el.textContent || ''));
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
async function openRoomDetails(page) {
  const panel = page.locator('#roomDetailsPanel');
  if (await panel.isVisible().catch(() => false)) return;
  await page.click('#roomDetailsBtn');
  await panel.waitFor({ state: 'visible', timeout: 20000 });
}
async function enterRoom(page, url) {
  // Multi-room shell: legacy engine tests drive the embedded engine route
  // directly (?embed=1) so in-room behaviour is exercised unchanged.
  const engineUrl = url.replace(/([^?#]+)#/, '$1?embed=1#');
  await page.goto(engineUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  // Direct hash URLs auto-enter the room: never click #startPushBtn.
  await page.waitForSelector('#leaveRoomBtn', { state: 'visible', timeout: 30000 });
}
async function enterShellRoom(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('.room-frame.is-visible', { state: 'attached', timeout: 30000 });
  await page.waitForFunction(() => {
    const frame = document.querySelector('.room-frame.is-visible');
    return frame && frame.getAttribute('aria-hidden') === 'false';
  }, null, { timeout: 30000 });
}
async function sendChat(page, text) {
  await page.fill('#chatInput', text);
  await page.click('#chatSendBtn');
}

async function main() {
  const browsers = [];
  const stat = await startStaticServer();
  const broker = await startMqttBroker();
  const relay = await startNostrRelay();
  const mqttWs = `ws://127.0.0.1:${broker.port}`;
  const nostrWs = `ws://127.0.0.1:${relay.port}`;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;
  // Instrumented local Tracker endpoint (assigned in the auto arm below; the
  // route filter needs it to allow that exact ws origin).
  const trackerWsInRoute = { url: 'ws://127.0.0.1:0' };
  const results = { mode: 'local', mqtt: null, mqttDecline: null, mqttKeepalive: null, nostrEligibility: null, viewer: null, voice: null, verdict: 'INCOMPLETE' };
  log('setup', `static :${stat.port}, mqtt ws :${broker.port}, nostr ws :${relay.port}`);
  try {
    results.nostrEligibility = await runNostrEligibilityChecks();
    log('nostr-eligibility', `PASS ${results.nostrEligibility.checks} cheap-gate checks (own echo/tags/time/dedup)`);
    const launchBrowser = async () => {
      const browser = await chromium.launch({
        headless: !process.env.VDS_HEADED,
        channel: process.env.VDS_CHROME_PATH ? undefined : 'chromium',
        ...(process.env.VDS_CHROME_PATH ? { executablePath: process.env.VDS_CHROME_PATH } : {}),
        args: [
          '--no-sandbox', '--disable-dev-shm-usage',
          '--use-fake-device-for-media-stream',
          '--use-fake-ui-for-media-stream',
          '--autoplay-policy=no-user-gesture-required',
          '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
          '--window-size=1280,900'
        ]
      });
      browsers.push(browser);
      return browser;
    };
    // Each participant: real Chromium process, fake camera/mic, only the two
    // local relay endpoints stored (the app whitelists ws://127.0.0.1), and
    // offsite traffic aborted like the other local harnesses.
    const createParticipant = async ({ allowWs = true, trackerUrl = null, accelMqttKeepalive = false } = {}) => {
      const browser = await launchBrowser();
      const context = await browser.newContext({
        permissions: ['camera', 'microphone'],
        acceptDownloads: true,
        viewport: { width: 1280, height: 900 },
        userAgent: `VdsSigMedia-${TOK}`
      });
      // HTTP isolation: only this static app origin (context.route covers
      // HTTP(S) only, never WebSocket upgrades).
      await context.route('**/*', (route) => {
        const u = route.request().url();
        if (u.startsWith(baseUrl)) return route.continue();
        return route.abort();
      });
      // WebSocket isolation: connect only to the exact local fixture URLs;
      // every other ws/wss URL is closed WITHOUT any outbound attempt.
      await context.routeWebSocket(/.*/, (ws) => {
        const u = ws.url();
        const exact = [mqttWs, nostrWs, trackerWsInRoute.url].filter(Boolean);
        const allowedHere = allowWs && exact.some((x) => u === x || u.startsWith(x + '/'));
        if (allowedHere) { ws.connectToServer(); return; }
        ws.close();
      });
      // ONE deterministic config script for every local endpoint family
      // (MQTT, Nostr, Tracker) - never two competing init-script writes.
      await context.addInitScript(({ mqtt, nostr, tracker }) => {
        try { localStorage.setItem('v_donz_si_mqtt_v1', JSON.stringify([mqtt])); } catch {}
        try { localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify([nostr])); } catch {}
        try { localStorage.setItem('v_donz_si_trackers_v2', JSON.stringify(tracker ? [tracker] : [])); } catch {}
      }, { mqtt: mqttWs, nostr: nostrWs, tracker: trackerUrl });
      await context.addInitScript(vdsInstrument);
      if (accelMqttKeepalive) {
        // Fixture acceleration only: the real MQTT client keeps keepalive 30 s
        // (its manager ticks every 15 s; PINGREQ on the 2nd tick). Compress
        // that fixture tick and the 25 s hello cadence so the test observes
        // real PINGREQ/PUBLISH frames without a 30–45 s baseline. No app code
        // reads these timings.
        await context.addInitScript(() => {
          window.__vdsCspViolations = [];
          const record = (ev) => {
            try { window.__vdsCspViolations.push({ directive: ev.violatedDirective || '', blocked: ev.blockedURI || '' }); } catch {}
          };
          window.addEventListener('securitypolicyviolation', record);
          document.addEventListener('securitypolicyviolation', record);
          const origSetInterval = window.setInterval;
          window.setInterval = function (fn, ms, ...args) {
            if (ms === 15000) ms = 250;       // MQTT keepalive manager tick
            else if (ms === 25000) ms = 300;  // hello presence cadence
            return origSetInterval.call(this, fn, ms, ...args);
          };
        });
      }
      const page = await context.newPage();
      return { browser, context, page };
    };

    // ================= MQTT over local ws: discovery + chat =================
    {
      log('mqtt', 'two peers over the local MQTT broker only');
      const room = `mqtt-${randomBytes(3).toString('hex')}`;
      const a = await createParticipant();
      const b = await createParticipant();
      await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=mqtt`);
      await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=mqtt`);
      const seenAt = await waitFor(() => Promise.all([peerCount(a.page), peerCount(b.page)])
        .then(([na, nb]) => na >= 1 && nb >= 1 ? { a: na, b: nb } : null),
      { label: 'A and B mutually discover each other over MQTT', timeout: 30000 });
      const text = `mqtt-hello-${TOK}`;
      await waitFor(() => a.page.locator('#chatInput').isVisible(), { label: 'A chat input visible' });
      await sendChat(a.page, text);
      await waitFor(() => chatTexts(b.page).then((list) => list.includes(text)), { label: 'B receives chat over MQTT', timeout: 20000 });
      const echoed = await waitFor(() => chatTexts(a.page).then((list) => list.includes(text)), { label: 'A local echo', timeout: 10000 });
      ok(echoed, 'A did not echo its own chat');
      const mqttStatus = await a.page.evaluate(() => (document.getElementById('signalSummary')?.textContent || '').trim());
      results.mqtt = { peers: seenAt, chatDelivered: true, summary: mqttStatus };
      log('mqtt', `PASS discovery + chat over local ws broker (${JSON.stringify(seenAt)})`);
      await a.browser.close();
      await b.browser.close();
    }

    // ============ R07: ordinary shell delegates apply to its visible Nostr frame ============
    {
      log('r07', 'ordinary shell and direct embed node apply');
      const room = `r07-${randomBytes(3).toString('hex')}`;
      const shell = await createParticipant();
      const direct = await createParticipant();
      await enterShellRoom(shell.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=nostr`);
      await enterRoom(direct.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=nostr`);
      const shellFrame = shell.page.frameLocator('.room-frame.is-visible');
      await waitFor(() => shellFrame.locator('#signalSummary').textContent().then((text) => /[1-9]\d*\s*\/\s*/.test(text || '') ? true : null),
        { label: 'R07 shell Nostr frame ready', timeout: 30000 });
      await shell.page.click('#signalConfigBtn');
      await shell.page.waitForSelector('#signalApplyBtn', { state: 'visible', timeout: 10000 });
      const beforeReq = relay.requestCount();
      await shell.page.click('#signalApplyBtn');
      await waitFor(() => Promise.resolve(relay.requestCount() === beforeReq + 1 ? true : null),
        { label: 'R07 exactly one Nostr re-subscribe', timeout: 20000, interval: 100 });
      await waitFor(() => shell.page.locator('#toastWrap .toast').last().textContent()
        .then((text) => /Nostr|信令|re-address|重新/i.test(text || '') ? true : null),
      { label: 'R07 explicit apply result', timeout: 10000 });
      ok(await shell.page.locator('#signalConfigBtn').isVisible(), 'R07 shell node panel unavailable');
      const shellDelta = relay.requestCount() - beforeReq;
      await direct.page.click('#signalConfigBtn');
      await direct.page.waitForSelector('#signalApplyBtn', { state: 'visible', timeout: 10000 });
      const directBefore = relay.requestCount();
      await direct.page.click('#signalApplyBtn');
      await waitFor(() => Promise.resolve(relay.requestCount() === directBefore + 1 ? true : null),
        { label: 'R07 direct embed re-subscribe', timeout: 20000, interval: 100 });
      await shell.browser.close();
      await direct.browser.close();
      results.r07 = { shellDelegated: true, directEmbed: true, shellResubscribeDelta: shellDelta, directResubscribeDelta: relay.requestCount() - directBefore };
      log('r07', `PASS shell capability/apply + direct embed (${JSON.stringify(results.r07)})`);
    }

    // ============ MQTT keepalive: real PINGREQ under CSP, socket stays usable ============
    // CSP is `worker-src 'none'`; the vendored client's default 'auto' timer
    // variant builds a Blob Worker and would never tick, so no PINGREQ would
    // be sent. timerVariant 'native' must keep the real keepalive alive.
    {
      log('mqtt-keepalive', 'accelerated keepalive: native timers must send real PINGREQ');
      const room = `mqtt-ka-${randomBytes(3).toString('hex')}`;
      const a = await createParticipant({ accelMqttKeepalive: true });
      const b = await createParticipant({ accelMqttKeepalive: true });
      await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=mqtt`);
      await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=mqtt`);
      await waitFor(() => peerCount(b.page).then((n) => n >= 1),
        { label: 'keepalive peers discovered', timeout: 30000 });
      const basePings = broker.pingCount();
      const basePublishes = broker.publishCount();
      await waitFor(() => Promise.resolve(broker.pingCount() >= basePings + 2 ? true : null),
        { label: 'real PINGREQ frames reached the broker', timeout: 10000, interval: 100 });
      await waitFor(() => Promise.resolve(broker.publishCount() > basePublishes ? true : null),
        { label: 'MQTT publish still flows after keepalive ticks', timeout: 10000, interval: 100 });
      const summary = await a.page.evaluate(() => (document.getElementById('signalSummary')?.textContent || '').trim());
      const ready = summary.match(/(\d+)\s*\/\s*(\d+)/);
      ok(ready && Number(ready[1]) >= 1, `MQTT slot not ready after keepalive: ${summary}`);
      const workerViolations = await a.page.evaluate(() =>
        (window.__vdsCspViolations || []).filter((v) => /worker/i.test(v.directive || '')));
      ok(workerViolations.length === 0,
        `timerVariant native must not attempt a Worker: ${JSON.stringify(workerViolations)}`);
      results.mqttKeepalive = { pingDelta: broker.pingCount() - basePings, signals: summary, workerViolations: 0 };
      log('mqtt-keepalive', `PASS PINGREQ=${results.mqttKeepalive.pingDelta}, summary=${summary}, no worker CSP violation`);
      await a.browser.close();
      await b.browser.close();
    }

    // ============ keepEstablished settings apply: live PC-bound work survives ============
    // Retained established sessions must keep chat, file lanes and voice
    // usable across a signaling restart; their eventual death must still
    // clean up through the normal close path.
    {
      log('keep-established', 'settings apply while chat/file/voice are live');
      const room = `keep-${randomBytes(3).toString('hex')}`;
      const a = await createParticipant();
      const b = await createParticipant();
      await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=mqtt`);
      await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=mqtt`);
      await waitFor(() => Promise.all([peerCount(a.page), peerCount(b.page)])
        .then(([na, nb]) => (na >= 1 && nb >= 1 ? true : null)),
      { label: 'keep-established peers discovered', timeout: 30000 });
      // Voice: its own PC must survive the signaling ownership change.
      await ensureVoiceActionsOpen(a.page);
      await a.page.click('#btnVoiceJoin');
      await ensureVoiceActionsOpen(b.page);
      await b.page.click('#btnVoiceJoin');
      await waitFor(() => a.page.locator('#btnVoiceMute').isVisible(),
        { label: 'A joined voice before apply', timeout: 20000 });
      await waitFor(() => b.page.locator('#voiceAudioWrap audio').count().then((n) => n >= 1),
        { label: 'A voice reached B before apply', timeout: 30000 });
      // Require a real, connected modern-trickle PC on the applying page and
      // retain both its identity AND the previous owner object. The post-apply
      // assertions then prove this SAME native PC survived, its old ICE owner
      // is dead/cleared, and (via the chat below and the parked mid-flight
      // file completing afterwards) control on it is still usable.
      const retainedPcIndex = await a.page.evaluate(() => {
        const pcs = window.__vds?.pcs || [];
        const index = pcs.findIndex(({ pc }) => pc.connectionState === 'connected'
          && pc._trickle && pc._trickle.dead !== true);
        if (index >= 0) {
          pcs[index].pc.__keepRetained = true;
          pcs[index].pc.__keepOldTrickle = pcs[index].pc._trickle;
        }
        return index;
      });
      ok(retainedPcIndex >= 0,
        'no connected retained PC owned a live trickle state before settings apply');
      // Real mid-flight transfer across the panel Apply: start a genuine
      // 180 KiB send now and park every chunk read after the first AT THE
      // SENDER (same File.slice/Blob.arrayBuffer seam as the other local
      // harnesses, scoped by this exact file name+size). Chunk 0 crosses
      // the real file lane, the rest stay unread, and only then does the
      // real panel Apply run. The gate is always released (proof of pending
      // is above; failures below still release it in the enclosing finally).
      const fileName = `keep-file-${TOK}.bin`;
      const fileBytes = Buffer.alloc(180 * 1024);
      for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 31 + 7) & 0xff;
      let receivedBeforeApply = null;
      let parkedReadsBeforeApply = 0;
      let fileSha256 = '';
      let namedFileResults = null;
      const releaseKeepFileGate = async () => {
        try {
          await a.page.evaluate(() => {
            const s = window.__keepFileGate;
            if (!s || s.released) return;
            s.released = true;
            File.prototype.slice = s.origSlice;
            s.gate.resolve();
          });
        } catch (_) {}
      };
      try {
        const armed = await a.page.evaluate(({ name, size }) => {
          if (window.__keepFileGate) throw new Error('keep-established: stale file gate');
          const origSlice = File.prototype.slice;
          const gate = Promise.withResolvers();
          const s = { origSlice, gate, parked: 0, released: false };
          window.__keepFileGate = s;
          File.prototype.slice = function (start, end, type) {
            const blob = origSlice.call(this, start, end, type);
            if (!s.released && this.name === name && this.size === size && start >= 64 * 1024) {
              const read = blob.arrayBuffer.bind(blob);
              blob.arrayBuffer = () => { s.parked++; return gate.promise.then(read); };
            }
            return blob;
          };
          return true;
        }, { name: fileName, size: fileBytes.length });
        ok(armed === true, 'failed to arm the sender file-chunk gate');
        await a.page.setInputFiles('#fileInput', {
          name: fileName, mimeType: 'application/octet-stream', buffer: fileBytes,
        });
        await waitFor(() => a.page.evaluate(() => (window.__keepFileGate?.parked || 0) > 0),
          { label: 'a real sender chunk read parked mid-transfer', timeout: 20000 });
        parkedReadsBeforeApply = await a.page.evaluate(() => window.__keepFileGate.parked);
        receivedBeforeApply = await waitFor(() => b.page.evaluate((name) => {
          const row = Array.from(document.querySelectorAll('.transfer-item'))
            .find((el) => (el.textContent || '').includes(name));
          if (!row) return null;
          const m = (row.querySelector('[data-bytes]')?.textContent || '').match(/([\d.]+)\s*(B|KB|MB|GB)/);
          const mult = { B: 1, KB: 1024, MB: 1024 * 1024, GB: 1024 * 1024 * 1024 };
          const bytes = m ? Math.round(Number(m[1]) * mult[m[2]]) : 0;
          return { bytes, done: /完成|Done/.test(row.textContent || ''), saved: !!row.querySelector('[data-dl]') };
        }, fileName).then((s) => (s && s.bytes >= 64 * 1024 ? s : null)),
        { label: 'first file chunk reached B before apply', timeout: 20000 });
        ok(!receivedBeforeApply.done && !receivedBeforeApply.saved,
          `file was not mid-flight before apply: ${JSON.stringify(receivedBeforeApply)}`);
        const senderPending = await a.page.evaluate((name) => {
          const row = Array.from(document.querySelectorAll('.transfer-item'))
            .find((el) => (el.textContent || '').includes(name));
          return row ? { done: /完成|Done/.test(row.textContent || ''), saved: !!row.querySelector('[data-dl]') } : null;
        }, fileName);
        ok(senderPending && !senderPending.done && !senderPending.saved,
          `sender did not report a pending transfer before apply: ${JSON.stringify(senderPending)}`);
        // Apply saved settings (same local endpoint) through the real panel.
        await a.page.click('#signalConfigBtn');
        await a.page.waitForSelector('#signalApplyBtn', { state: 'visible', timeout: 10000 });
        await a.page.click('#signalApplyBtn');
        await waitFor(() => peerCount(a.page).then((n) => (n >= 1 ? true : null)),
          { label: 'established peer retained after settings apply', timeout: 20000 });
        const retainedPc = await a.page.evaluate(() => {
          const entry = (window.__vds?.pcs || []).find(({ pc }) => pc.__keepRetained);
          if (!entry) return null;
          return {
            connected: entry.pc.connectionState === 'connected',
            hasTrickle: !!entry.pc._trickle,
            candSink: entry.pc._candSink != null,
            oldTrickleDead: entry.pc.__keepOldTrickle?.dead === true,
            oldFlushTimer: entry.pc.__keepOldTrickle?.flushTimer ?? null,
          };
        });
        ok(retainedPc && retainedPc.connected,
          `retained native PC did not survive settings apply: ${JSON.stringify(retainedPc)}`);
        // The old owner must be DEAD and detached, not merely absent from the
        // PC: chat/file below then prove control on this same retained PC.
        ok(retainedPc.hasTrickle === false && retainedPc.candSink === false
          && retainedPc.oldTrickleDead === true && retainedPc.oldFlushTimer === null,
          `old trickle/ICE owner was not disposed on the retained PC: ${JSON.stringify(retainedPc)}`);
        ok(await a.page.locator('#btnVoiceMute').isVisible(), 'voice join state lost after settings apply');
        ok(await b.page.locator('#voiceAudioWrap audio').count() >= 1, 'remote voice audio lost after settings apply');
        const chatText = `keep-chat-${TOK}`;
        await sendChat(a.page, chatText);
        await waitFor(() => chatTexts(b.page).then((list) => list.includes(chatText)),
          { label: 'chat over the retained session', timeout: 20000 });
        // Same native PC and old-owner disposal are proven; release the
        // parked reads and require the transfer to finish normally.
        await releaseKeepFileGate();
        await waitFor(() => b.page.evaluate((name) => {
          const row = Array.from(document.querySelectorAll('.transfer-item'))
            .find((el) => (el.textContent || '').includes(name));
          return !!(row && /完成|Done/.test(row.textContent || '') && row.querySelector('[data-dl]'));
        }, fileName), { label: 'file transfer completed on B after apply', timeout: 30000 });
        await waitFor(() => a.page.evaluate((name) => {
          const row = Array.from(document.querySelectorAll('.transfer-item'))
            .find((el) => (el.textContent || '').includes(name));
          return !!(row && /完成|Done/.test(row.textContent || ''));
        }, fileName), { label: 'sender completed the transfer after apply', timeout: 30000 });
        // Verify the receiver's ACTUAL browser download: click its real Save
        // button, then compare the downloaded bytes' length and sha256.
        const [download] = await Promise.all([
          b.page.waitForEvent('download', { timeout: 25000, predicate: (d) => d.suggestedFilename() === fileName }),
          (async () => { await openRoomDetails(b.page); await b.page.locator('.transfer-item').filter({ hasText: fileName }).locator('button[data-dl]').click(); })(),
        ]);
        const chunks = [];
        for await (const chunk of await download.createReadStream()) chunks.push(Buffer.from(chunk));
        const received = Buffer.concat(chunks);
        fileSha256 = createHash('sha256').update(received).digest('hex');
        const wantSha256 = createHash('sha256').update(fileBytes).digest('hex');
        ok(received.length === fileBytes.length && received.equals(fileBytes) && fileSha256 === wantSha256,
          `receiver download mismatch: ${received.length} bytes sha256=${fileSha256}, want ${fileBytes.length} sha256=${wantSha256}`);
        // Named-file boundaries on the SAME live lanes. Pure dot names are
        // refused by the sender before any row/meta exists, so no peer has to
        // reject an already-accepted file. '.env' keeps the existing path
        // normalization (leading dot dropped) and stays byte-identical.
        const senderRowCount = () => a.page.locator('.transfer-item').count();
        const receiverRowCount = () => b.page.locator('.transfer-item').count();
        const rowsBeforeInvalid = [await senderRowCount(), await receiverRowCount()];
        for (const name of ['.', '..']) {
          await a.page.evaluate((dotName) => {
            const dt = new DataTransfer();
            dt.items.add(new File(['dot'], dotName, { type: 'text/plain' }));
            const input = document.getElementById('fileInput');
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }, name);
          await waitFor(() => a.page.evaluate(() =>
            Array.from(document.querySelectorAll('#toastWrap .toast'))
              .some((el) => /文件名无效|Invalid file name/i.test(el.textContent || ''))),
          { label: `pure-dot file name ${JSON.stringify(name)} rejected locally`, timeout: 8000 });
        }
        ok(await senderRowCount() === rowsBeforeInvalid[0], 'pure-dot file created a sender transfer row');
        await b.page.waitForTimeout(150);
        ok(await receiverRowCount() === rowsBeforeInvalid[1], 'pure-dot file reached a receiver');
        const dotenvBytes = Buffer.from(`TOKEN_${TOK}=1\n`);
        await a.page.setInputFiles('#fileInput', { name: '.env', mimeType: 'text/plain', buffer: dotenvBytes });
        const envRow = b.page.locator('.transfer-item').filter({ hasText: 'env' }).first();
        await waitFor(() => envRow.evaluate((row) =>
          /完成|Done/.test(row.textContent || '') && !!row.querySelector('[data-dl]')),
        { label: '.env transfer completed on B under the existing env name', timeout: 30000 });
        const [envDownload] = await Promise.all([
          b.page.waitForEvent('download', {
            timeout: 25000,
            // Chromium appends the preferred extension for text/plain when the
            // sanitized name ("env") has no extension; accept both suggestions.
            predicate: (d) => d.suggestedFilename() === 'env' || d.suggestedFilename() === 'env.txt',
          }),
          (async () => { await openRoomDetails(b.page); await envRow.locator('button[data-dl]').click(); })(),
        ]);
        const envChunks = [];
        for await (const chunk of await envDownload.createReadStream()) envChunks.push(Buffer.from(chunk));
        ok(Buffer.concat(envChunks).equals(dotenvBytes), '.env download bytes changed');
        const zeroName = `zero-${TOK}.bin`;
        await a.page.setInputFiles('#fileInput', { name: zeroName, mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) });
        const zeroRow = b.page.locator('.transfer-item').filter({ hasText: zeroName }).first();
        await waitFor(() => zeroRow.evaluate((row) =>
          /完成|Done/.test(row.textContent || '') && !!row.querySelector('[data-dl]')),
        { label: 'zero-byte file completed on B', timeout: 30000 });
        const [zeroDownload] = await Promise.all([
          b.page.waitForEvent('download', { timeout: 25000, predicate: (d) => d.suggestedFilename() === zeroName }),
          (async () => { await openRoomDetails(b.page); await zeroRow.locator('button[data-dl]').click(); })(),
        ]);
        const zeroChunks = [];
        for await (const chunk of await zeroDownload.createReadStream()) zeroChunks.push(Buffer.from(chunk));
        ok(Buffer.concat(zeroChunks).length === 0, 'zero-byte download was not empty');
        namedFileResults = {
          pureDotsRejected: 2,
          dotenvName: 'env',
          dotenvDownloadName: envDownload.suggestedFilename(),
          dotenvBytes: dotenvBytes.length,
          zeroBytes: 0
        };
      } finally {
        await releaseKeepFileGate();
      }
      // Abrupt peer death (no leave message): the retained session's own
      // close/liveness path must still remove it from A.
      await b.browser.close();
      await waitFor(() => peerCount(a.page).then((n) => (n === 0 ? true : null)),
        { label: 'retained session death cleaned up on A', timeout: 35000 });
      results.keepEstablished = {
        chat: true, file: true, voiceKept: true, peerCleaned: true,
        filePendingBeforeApply: { parkedReads: parkedReadsBeforeApply, receivedBytes: receivedBeforeApply?.bytes ?? null },
        fileSha256,
        namedFiles: namedFileResults
      };
      log('keep-established', 'PASS chat/file/voice survived apply; parked mid-flight file completed byte-identically; abrupt peer death cleaned up');
      await a.browser.close();
    }

    // ================= MQTT declined SUBACK, then app-owned retry =================
    // The broker declines the next subscription once (SUBACK 0x80). The app
    // must not become ready (no registered subscription, no peers), and its
    // own bounded retry must succeed once the broker is healthy again.
    // NOTE: this covers a DECLINED grant; it does not claim a malformed grant
    // (the vendored client never delivers one to the callback).
    {
      log('mqtt-decline', 'broker declines the next subscription once');
      broker.declineNext();
      const room = `mqtt-dec-${randomBytes(3).toString('hex')}`;
      const a = await createParticipant();
      const b = await createParticipant();
      await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=mqtt`);
      await waitFor(() => Promise.resolve(broker.declinedCount() >= 1 ? true : null),
        { label: 'declined SUBACK observed by the broker', timeout: 15000, interval: 100 });
      const subsAtDecline = broker.subsCount();
      const peersAtDecline = await peerCount(a.page);
      ok(subsAtDecline === 0, `a declined subscription was still registered (subs=${subsAtDecline})`);
      ok(peersAtDecline === 0, `A reported peers after a declined subscription (${peersAtDecline})`);
      // Broker healthy; B joins. A's own retry (not a test reconnect) must resubscribe.
      await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=mqtt`);
      await waitFor(() => Promise.all([peerCount(a.page), peerCount(b.page)])
        .then(([na, nb]) => (na >= 1 && nb >= 1 ? { na, nb } : null)),
      { label: 'A retried and discovered B after the broker recovered', timeout: 40000 });
      const text = `mqtt-decline-chat-${TOK}`;
      await sendChat(a.page, text);
      await waitFor(() => chatTexts(b.page).then((list) => list.includes(text)),
        { label: 'chat after recovered MQTT subscription', timeout: 20000 });
      results.mqttDecline = { declined: broker.declinedCount(), subsAtDecline, peersAtDecline, discoveredAfterRetry: true, chatAfterRetry: true };
      log('mqtt-decline', 'PASS declined SUBACK not ready; app retry rediscovered peer and chat flowed');
      await a.browser.close();
      await b.browser.close();
    }

    // ================= #10 viewer quality ceiling + restoration =================
    // Exact Playwright flow: A pushes (real camera), B views. B asks for a
    // 4000 kbps ceiling, A's sender must reflect min(push cap, 4000 kbps);
    // B goes back to auto, A must restore its push cap.
    {
      log('viewer', 'A pushes camera, B views; B requests a 4000 kbps ceiling');
      const room = `view-${randomBytes(3).toString('hex')}`;
      const a = await createParticipant();
      const b = await createParticipant();
      await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=mqtt`);
      await a.page.selectOption('#selBitrate', '20000');
      await showRoomMedia(a.page);
      await ensureVoiceActionsOpen(a.page);
      await a.page.click('#btnStartCam');
      await waitFor(() => a.page.locator('#tile_local video').evaluate((v) => v.readyState >= 2 && v.videoWidth > 0), { label: 'A local camera live' });
      await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=mqtt`);
      // The viewer-quality controls exist only in the view page (mode 'view').
      await b.page.waitForSelector('#viewQualitySource', { state: 'visible', timeout: 20000 });
      await waitFor(() => peerCount(b.page).then((n) => n >= 1), { label: 'B sees A', timeout: 30000 });
      await waitFor(() => b.page.locator('#viewQualitySource').evaluate((el) => !el.disabled && Array.from(el.options).some((o) => o.value)), { label: 'view quality source available', timeout: 30000 });
      // Sender-side encoding parameters for the video sender (read-only).
      const readMaxBitrate = () => a.page.evaluate(() => {
        const pcs = window.__vds?.pcs || [];
        for (const pc of pcs) {
          if (!pc || !pc.pc || typeof pc.pc.getSenders !== 'function') continue;
          for (const s of pc.pc.getSenders()) {
            if (s.track && s.track.kind === 'video') {
              const enc = (s.getParameters().encodings || [])[0];
              return enc ? enc.maxBitrate : null;
            }
          }
        }
        return null;
      });
      const baseline = await waitFor(() => readMaxBitrate().then((v) => (v ? v : null)), { label: 'baseline maxBitrate' });
      ok(baseline === 20000000, `baseline maxBitrate expected the 20 Mbps push cap, got ${baseline}`);
      await b.page.selectOption('#viewQualityBitrate', '4000');
      await waitFor(() => readMaxBitrate().then((v) => v === 4000000), { label: 'ceiling 4 Mbps applied on A', timeout: 15000 });
      const statusApplied = await waitFor(() => b.page.evaluate(() => {
        const s = (document.getElementById('viewQualityStatus')?.textContent || '').trim();
        return /已应用|applied/i.test(s) ? s : null;
      }), { label: 'B shows applied status', timeout: 15000 });
      await b.page.selectOption('#viewQualityBitrate', 'auto');
      await waitFor(() => readMaxBitrate().then((v) => v === baseline), { label: 'restored to push cap', timeout: 15000 });
      // Capture cancel and concurrency through the real media buttons. A
      // rejected prompt must leave the active stream's ended handler intact;
      // superseded concurrent results must be stopped, never adopted.
      const activeTrackId = await a.page.evaluate(() =>
        document.querySelector('#tile_local video')?.srcObject?.getVideoTracks()[0]?.id || '');
      ok(activeTrackId, 'viewer push had no active video track before capture cancel test');
      await a.page.evaluate(() => {
        const md = navigator.mediaDevices;
        const nativeGum = md.getUserMedia.bind(md);
        const nativeGdm = md.getDisplayMedia?.bind(md);
        window.__capRestore = () => {
          Object.defineProperty(md, 'getUserMedia', { configurable: true, value: nativeGum });
          if (nativeGdm) Object.defineProperty(md, 'getDisplayMedia', { configurable: true, value: nativeGdm });
        };
        Object.defineProperty(md, 'getUserMedia', {
          configurable: true,
          value: () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
        });
        if (nativeGdm) {
          Object.defineProperty(md, 'getDisplayMedia', {
            configurable: true,
            value: () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
          });
        }
      });
      await showRoomMedia(a.page);
      await a.page.click('#btnStartCam');
      await waitFor(() => a.page.evaluate((id) => {
        const video = document.querySelector('#tile_local video');
        return video?.srcObject?.getVideoTracks()[0]?.id === id && !document.querySelector('#btnStopMedia').disabled;
      }, activeTrackId), { label: 'canceled camera prompt kept the active stream', timeout: 10000 });
      await showRoomMedia(a.page);
      await a.page.click('#btnStartScreen');
      await waitFor(() => a.page.evaluate((id) => {
        const video = document.querySelector('#tile_local video');
        return video?.srcObject?.getVideoTracks()[0]?.id === id;
      }, activeTrackId), { label: 'canceled screen prompt kept the active stream', timeout: 10000 });
      await a.page.evaluate((id) => {
        const track = document.querySelector('#tile_local video')?.srcObject?.getVideoTracks()[0];
        if (track && track.id === id) track.dispatchEvent(new Event('ended'));
      }, activeTrackId);
      await waitFor(() => a.page.evaluate(() =>
        !document.querySelector('#tile_local') && document.querySelector('#btnStopMedia')?.disabled === true),
      { label: 'active stream ended handler survived canceled prompts', timeout: 10000 });
      // Concurrent starts: resolve the NEWER request first, then the older.
      // The older stream must be stopped and never become active.
      await a.page.evaluate(() => {
        window.__capRestore();
        const md = navigator.mediaDevices;
        const nativeGum = md.getUserMedia.bind(md);
        const pending = [];
        window.__capStreams = {};
        Object.defineProperty(md, 'getUserMedia', {
          configurable: true,
          value: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
        });
        window.__capPending = pending;
        window.__capResolve = (index, label) => {
          const request = pending.splice(index, 1)[0];
          if (!request) return false;
          const canvas = document.createElement('canvas');
          canvas.width = 160;
          canvas.height = 90;
          const ctx = canvas.getContext('2d');
          let frame = 0;
          const timer = setInterval(() => {
            ctx.fillStyle = `hsl(${(frame++ * 17) % 360},70%,50%)`;
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }, 50);
          const stream = canvas.captureStream(10);
          stream.__label = label;
          stream.__stopTest = () => clearInterval(timer);
          window.__capStreams[label] = stream;
          request.resolve(stream);
          return true;
        };
      });
      await showRoomMedia(a.page);
      await a.page.click('#btnStartCam');
      await a.page.click('#btnStartCam');
      await waitFor(() => a.page.evaluate(() => window.__capPending.length >= 2),
        { label: 'two concurrent camera requests pending', timeout: 10000 });
      await a.page.evaluate(() => window.__capResolve(1, 'second'));
      await waitFor(() => a.page.evaluate(() => {
        const video = document.querySelector('#tile_local video');
        return video?.srcObject?.__label === 'second';
      }), { label: 'newest concurrent capture became active', timeout: 10000 });
      await a.page.evaluate(() => window.__capResolve(0, 'first'));
      await waitFor(() => a.page.evaluate(() =>
        window.__capStreams.first.getTracks().every((track) => track.readyState === 'ended')),
      { label: 'superseded concurrent stream stopped', timeout: 10000 });
      const concurrent = await a.page.evaluate(() => ({
        label: document.querySelector('#tile_local video')?.srcObject?.__label || '',
        tiles: document.querySelectorAll('#tile_local').length,
      }));
      ok(concurrent.label === 'second' && concurrent.tiles === 1,
        `concurrent capture adopted the wrong stream: ${JSON.stringify(concurrent)}`);
      await a.page.evaluate(() => {
        const track = document.querySelector('#tile_local video')?.srcObject?.getVideoTracks()[0];
        if (track) track.dispatchEvent(new Event('ended'));
      });
      await waitFor(() => a.page.evaluate(() => !document.querySelector('#tile_local')),
        { label: 'concurrent active stream ended cleanly', timeout: 10000 });
      await a.page.evaluate(() => {
        window.__capRestore();
        Object.values(window.__capStreams || {}).forEach((stream) => stream.__stopTest?.());
      });

      // R02: a permission prompt that resolves after A -> B (and after
      // A -> B -> A) must be stopped rather than adopted by the current room.
      // The resolver is held in-page so the room transitions happen while the
      // original getUserMedia promise is still pending.
      const roomA = `r02-a-${TOK}`;
      const roomB = `r02-b-${TOK}`;
      await a.page.evaluate(() => {
        const md = navigator.mediaDevices;
        window.__r02NativeGum = md.getUserMedia.bind(md);
        window.__r02Pending = [];
        Object.defineProperty(md, 'getUserMedia', {
          configurable: true,
          value: () => new Promise((resolve, reject) => window.__r02Pending.push({ resolve, reject })),
        });
        window.__r02MakeVideo = (label) => {
          const canvas = document.createElement('canvas');
          canvas.width = 160; canvas.height = 90;
          const stream = canvas.captureStream(10);
          stream.__label = label;
          window.__r02Streams ||= {};
          window.__r02Streams[label] = stream;
          return stream;
        };
        window.__r02ResolveVideo = (label) => {
          const req = window.__r02Pending.shift();
          if (!req) return false;
          req.resolve(window.__r02MakeVideo(label));
          return true;
        };
        window.__r02ResolveNativeAudio = async () => {
          const req = window.__r02Pending.shift();
          if (!req) return false;
          window.__r02VoiceStream = await window.__r02NativeGum({ audio: true });
          req.resolve(window.__r02VoiceStream);
          return true;
        };
      });
      await showRoomMedia(a.page);
      await a.page.click('#btnStartCam');
      await waitFor(() => a.page.evaluate(() => window.__r02Pending.length === 1), { label: 'R02 A->B camera prompt pending' });
      await a.page.evaluate((id) => { window.location.hash = `#push=${encodeURIComponent(id)}&signal=manual`; }, roomB);
      await waitFor(() => a.page.locator('#roomIdentityValue').textContent().then((text) => text === roomB), { label: 'R02 entered room B' });
      await a.page.evaluate(() => window.__r02ResolveVideo('after-a-to-b'));
      await waitFor(() => a.page.evaluate(() => window.__r02Streams['after-a-to-b'].getTracks().every((track) => track.readyState === 'ended')), { label: 'R02 A->B stale camera stopped' });
      ok(await a.page.locator('#tile_local').count() === 0, 'R02 A->B stale camera mounted a local tile');

      await a.page.evaluate((id) => { window.location.hash = `#push=${encodeURIComponent(id)}&signal=manual`; }, roomA);
      await waitFor(() => a.page.locator('#roomIdentityValue').textContent().then((text) => text === roomA), { label: 'R02 returned to room A' });
      await showRoomMedia(a.page);
      await a.page.click('#btnStartCam');
      await waitFor(() => a.page.evaluate(() => window.__r02Pending.length === 1), { label: 'R02 A->B->A camera prompt pending' });
      await a.page.evaluate((id) => { window.location.hash = `#push=${encodeURIComponent(id)}&signal=manual`; }, roomB);
      await waitFor(() => a.page.locator('#roomIdentityValue').textContent().then((text) => text === roomB), { label: 'R02 second transition entered B' });
      await a.page.evaluate((id) => { window.location.hash = `#push=${encodeURIComponent(id)}&signal=manual`; }, roomA);
      await waitFor(() => a.page.locator('#roomIdentityValue').textContent().then((text) => text === roomA), { label: 'R02 second transition returned A' });
      await a.page.evaluate(() => window.__r02ResolveVideo('after-a-to-b-to-a'));
      await waitFor(() => a.page.evaluate(() => window.__r02Streams['after-a-to-b-to-a'].getTracks().every((track) => track.readyState === 'ended')), { label: 'R02 A->B->A stale camera stopped' });
      ok(await a.page.locator('#tile_local').count() === 0, 'R02 A->B->A stale camera mounted a local tile');

      // Authorization during leave must not create an audio-only voice PC or
      // announce voice state after the room has changed.
      await ensureVoiceActionsOpen(a.page);
      await a.page.click('#btnVoiceJoin');
      await waitFor(() => a.page.evaluate(() => window.__r02Pending.length === 1), { label: 'R02 voice authorization pending' });
      const audioPcsBeforeR02 = await a.page.evaluate(() => (window.__vds?.pcs || []).filter(({ pc }) => {
        if (!pc || pc.signalingState === 'closed') return false;
        const trs = pc.getTransceivers();
        return trs.length > 0 && trs.every((tr) => (((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'audio'));
      }).length);
      await a.page.evaluate((id) => { window.location.hash = `#push=${encodeURIComponent(id)}&signal=manual`; }, roomB);
      await waitFor(() => a.page.locator('#roomIdentityValue').textContent().then((text) => text === roomB), { label: 'R02 voice leave entered B' });
      await a.page.evaluate(() => window.__r02ResolveNativeAudio());
      await waitFor(() => a.page.evaluate((want) => (window.__vds?.pcs || []).filter(({ pc }) => {
        if (!pc || pc.signalingState === 'closed') return false;
        const trs = pc.getTransceivers();
        return trs.length > 0 && trs.every((tr) => (((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'audio'));
      }).length === want, audioPcsBeforeR02), { label: 'R02 stale voice did not join', timeout: 10000 });
      const r02VoiceStreamEnded = await a.page.evaluate(() => {
        const streams = [...Object.values(window.__r02Streams || {}), window.__r02VoiceStream].filter(Boolean);
        return streams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended'));
      });
      ok(r02VoiceStreamEnded, 'R02 stale camera stream was not ended after room transitions');
      await a.page.evaluate(() => Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: window.__r02NativeGum }));
      results.viewer = { baseline, requested: 4000000, statusApplied, restored: baseline, captureGuards: { canceled: 2, concurrentAdopted: concurrent.label, roomSwitch: true, voiceAuthorizationLeave: true } };
      log('viewer', `PASS ceiling applied (${statusApplied}) and restored to ${baseline}; capture cancel/concurrency guarded`);
      await a.browser.close();
      await b.browser.close();
    }

    // ================= conference voice independence =================
    // Two peers in a room. Joining voice adds a separate voice PC; leaving
    // voice tears only it down (media PC and chat stay up), and mute toggles
    // only the microphone track.
    {
      log('voice', 'two peers; join voice, mute/unmute, leave voice');
      const room = `voice-${randomBytes(3).toString('hex')}`;
      const a = await createParticipant();
      const b = await createParticipant();
      await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=mqtt`);
      await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=mqtt`);
      await waitFor(() => peerCount(b.page).then((n) => n >= 1), { label: 'B sees A', timeout: 30000 });
      const countPcs = (page) => page.evaluate(() => (window.__vds?.pcs || []).filter((x) => x && x.pc).length);
      const mediaPcsBefore = await countPcs(a.page);
      // A starts its camera (meeting media, which includes a mic track) BEFORE
      // joining voice, so the two audio senders are genuinely separate tracks
      // on separate PCs.
      await showRoomMedia(a.page);
      await a.page.click('#btnStartCam');
      await waitFor(() => a.page.locator('#tile_local video').evaluate((v) => v.readyState >= 2 && v.videoWidth > 0), { label: 'A camera preview live' });
      const mainAudioState = () => a.page.evaluate(() => {
        const out = [];
        for (const x of (window.__vds?.pcs || [])) {
          const pc = x && x.pc;
          if (!pc || pc.signalingState === 'closed') continue;
          const hasVideo = pc.getTransceivers().some((tr) => ((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'video');
          if (!hasVideo) continue; // meeting/media PC only
          for (const s of pc.getSenders()) if (s.track && s.track.kind === 'audio' && s.track.readyState === 'live') out.push(s.track.enabled);
        }
        return out;
      });
      await waitFor(() => mainAudioState().then((l) => l.length >= 1), { label: 'meeting mic sender live on A', timeout: 20000 });
      await ensureVoiceActionsOpen(a.page);
      await waitFor(() => a.page.locator('#btnVoiceJoin').isVisible(), { label: 'voice join visible on A' });
      await a.page.click('#btnVoiceJoin');
      await waitFor(() => a.page.locator('#btnVoiceMute').isVisible(), { label: 'voice mute visible (joined)', timeout: 20000 });
      await ensureVoiceActionsOpen(b.page);
      await waitFor(() => b.page.locator('#btnVoiceJoin').isVisible(), { label: 'voice join visible on B' });
      await b.page.click('#btnVoiceJoin');
      await waitFor(() => b.page.locator('#btnVoiceMute').isVisible(), { label: 'B joined voice', timeout: 20000 });
      // The voice PC is audio-only; the media PC carries no audio, so the only
      // live audio senders on A (filled by replaceTrack) belong to voice.
      // Closed native PCs are excluded: the app closes the voice PC on leave
      // (teardownVoicePeer), but a closed Chromium PC still returns its
      // stopped transceivers, so without this it would count forever.
      const AUDIO_ONLY_PC = `((pc) => {
        if (!pc || pc.signalingState === 'closed' || pc.connectionState === 'closed') return false;
        const t = pc.getTransceivers();
        return t.length > 0 && t.every((tr) => ((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'audio');
      })`;
      const countAudioOnlyPcs = () => a.page.evaluate(`(() => (window.__vds?.pcs || []).filter((x) => x && x.pc && ${AUDIO_ONLY_PC}(x.pc)).length)()`);
      const micEnabled = () => a.page.evaluate(`(() => {
        const out = [];
        for (const x of (window.__vds?.pcs || [])) {
          if (!x || !x.pc || !${AUDIO_ONLY_PC}(x.pc)) continue;
          for (const s of x.pc.getSenders()) if (s.track && s.track.kind === 'audio' && s.track.readyState === 'live') out.push(s.track.enabled);
        }
        return out;
      })()`);
      await waitFor(() => countAudioOnlyPcs().then((n) => n >= 1), { label: 'voice PC added on A', timeout: 20000 });
      // Remote audio element appears once the voice track arrives.
      await waitFor(() => b.page.locator('#voiceAudioWrap audio').count().then((n) => n >= 1), { label: 'B receives A voice audio', timeout: 30000 });
      await waitFor(() => micEnabled().then((list) => list.length >= 1), { label: 'voice mic sender bound on A', timeout: 20000 });
      // Voice mute (#btnVoiceMute) affects ONLY the voice track; the meeting
      // mic (#btnToggleMute) affects only the meeting track. No mutual
      // exclusion is imposed: both can be live at once.
      await ensureVoiceActionsOpen(a.page);
      await a.page.click('#btnVoiceMute');
      await waitFor(() => micEnabled().then((list) => list.length >= 1 && list.every((e) => e === false)), { label: 'voice mute disables only the voice mic track' });
      await waitFor(() => mainAudioState().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'meeting mic stays enabled after voice mute' });
      await ensureVoiceActionsOpen(a.page);
      await a.page.click('#btnVoiceMute');
      await waitFor(() => micEnabled().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'voice unmute re-enables the voice track' });
      // Meeting mute then leaves voice untouched.
      await a.page.click('#btnToggleMute');
      await waitFor(() => mainAudioState().then((list) => list.length >= 1 && list.every((e) => e === false)), { label: 'meeting mute disables only the meeting mic track' });
      await waitFor(() => micEnabled().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'voice mic stays enabled after meeting mute' });
      await a.page.click('#btnToggleMute');
      await waitFor(() => mainAudioState().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'meeting unmute re-enables the meeting track' });
      // Reconnect attempt with a NEW attemptId over the real ctrl channel must
      // close the stale audio-only PC and answer on a fresh one instead of
      // reusing the old connection.
      const voiceOffer = await (async () => {
        for (const [fromPage, toPage] of [[a.page, b.page], [b.page, a.page]]) {
          const sdp = await fromPage.evaluate(() => {
            for (const { pc } of (window.__vds?.pcs || [])) {
              if (!pc || pc.signalingState === 'closed' || pc.localDescription?.type !== 'offer') continue;
              const trs = pc.getTransceivers();
              const audioOnly = trs.length > 0 && trs.every((tr) =>
                (((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'audio'));
              if (audioOnly) return pc.localDescription.sdp;
            }
            return null;
          });
          if (sdp) return { fromPage, toPage, sdp };
        }
        return null;
      })();
      ok(voiceOffer, 'no voice initiator offer found for stale-attempt replacement');
      const staleAttempt = 'v_stale_' + randomBytes(4).toString('hex');
      ok(await voiceOffer.fromPage.evaluate(({ sdp, attemptId }) => {
        for (const { pc } of (window.__vds?.pcs || [])) {
          for (const rec of (pc?.__vdsDcs || [])) {
            if (rec.label === 'ctrl' && rec.dc.readyState === 'open') {
              rec.dc.send(JSON.stringify({ type: 'voice-offer', attemptId, sdp }));
              return true;
            }
          }
        }
        return false;
      }, { sdp: voiceOffer.sdp, attemptId: staleAttempt }), 'failed to send stale voice offer over ctrl');
      const replaced = await waitFor(() => voiceOffer.toPage.evaluate(() => {
        const audioPcs = (window.__vds?.pcs || []).map(({ pc }) => pc).filter((pc) => {
          if (!pc) return false;
          const trs = pc.getTransceivers();
          return trs.length > 0 && trs.every((tr) =>
            (((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'audio'));
        });
        const fresh = audioPcs.some((pc) => pc.signalingState === 'stable'
          && pc.remoteDescription?.type === 'offer' && pc.localDescription?.type === 'answer');
        const closed = audioPcs.filter((pc) => pc.signalingState === 'closed').length;
        return fresh && closed >= 1 ? { fresh, closed } : null;
      }), { label: 'stale voicePc replaced by a fresh answered connection', timeout: 20000 });
      // Leave voice: the audio-only voice PC goes, the media peer stays, chat works.
      const audioOnlyWhileJoined = await countAudioOnlyPcs();
      await ensureVoiceActionsOpen(a.page);
      await a.page.click('#btnVoiceLeave');
      await waitFor(() => a.page.locator('#btnVoiceJoin').isVisible(), { label: 'voice left (join visible again)' });
      await waitFor(() => countAudioOnlyPcs().then((n) => n === 0), { label: 'voice PC removed on leave', timeout: 15000 });
      // Both endpoints must drop the remote voice element (the app removes the
      // audio element and stream on voice-stop/teardown). B had A's audio.
      await waitFor(() => b.page.locator('#voiceAudioWrap audio').count().then((n) => n === 0), { label: 'B remote voice element removed after A leaves', timeout: 15000 });
      ok(await peerCount(a.page) >= 1, 'peer connection died with voice leave');
      // Same media PC, video still live after voice leave.
      const mediaAfter = await a.page.evaluate(() => {
        const out = [];
        for (const x of (window.__vds?.pcs || [])) {
          const pc = x && x.pc;
          if (!pc || pc.signalingState === 'closed') continue;
          const hasVideo = pc.getTransceivers().some((tr) => ((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'video');
          if (hasVideo) { const v = pc.getSenders().find((s) => s.track && s.track.kind === 'video'); out.push({ state: pc.connectionState, videoLive: !!(v && v.track.readyState === 'live') }); }
        }
        return out;
      });
      ok(mediaAfter.length === 1 && mediaAfter[0].videoLive, 'meeting media PC/video did not survive voice leave: ' + JSON.stringify(mediaAfter));
      const text = `voice-independent-${TOK}`;
      await sendChat(a.page, text);
      await waitFor(() => chatTexts(b.page).then((list) => list.includes(text)), { label: 'chat still delivered after voice leave', timeout: 20000 });
      results.voice = { mediaPcsBefore, audioOnlyWhileJoined, audioOnlyAfterLeave: 0, chatAfterLeave: true, separateMicTracks: true, staleReplacement: replaced, mediaSurvived: mediaAfter[0] };
      log('voice', `PASS voice independent of media (audio-only PCs ${audioOnlyWhileJoined} -> 0, media peer kept; separate mic tracks)`);
      await a.browser.close();
      await b.browser.close();
    }
    // Focused run: `VDS_SIGNALING_CASE=legacy-glare` skips the auto/Tracker
    // discovery cases below but still executes the legacy-glare regression.
    const onlyGlare = process.env.VDS_SIGNALING_CASE === 'legacy-glare';
    // ================= auto preference: encrypted before Tracker =================
    // Real local Tracker endpoint patterned on meeting.e2e.mjs's relay: every
    // socket and its parsed messages are recorded, a new peer's real
    // `announce.offers` are forwarded to existing same-room sockets, and
    // genuine answers are routed to `to_peer_id`. No fabricated SDP or IDs.
    const trackerSockets = [];
    const trackerRooms = new Map();
    const trackerWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    trackerWss.on('connection', (ws) => {
      const rec = { ws, peerId: null, infoHash: null, messages: [] };
      trackerSockets.push(rec);
      ws.on('message', (data) => {
        let msg; try { msg = JSON.parse(String(data)); } catch { return; }
        if (!msg || Array.isArray(msg) || msg.action !== 'announce' || !msg.info_hash || !msg.peer_id) return;
        rec.messages.push(msg);
        rec.peerId = String(msg.peer_id);
        rec.infoHash = String(msg.info_hash);
        if (!trackerRooms.has(rec.infoHash)) trackerRooms.set(rec.infoHash, new Map());
        const room = trackerRooms.get(rec.infoHash);
        room.set(rec.peerId, rec);
        const fwd = (targetId, payload) => {
          const target = room.get(targetId);
          if (target && target.ws.readyState === 1) { try { target.ws.send(JSON.stringify(payload)); } catch {} }
        };
        if (Array.isArray(msg.offers)) {
          for (const [pid, target] of room) {
            if (pid === rec.peerId || target.ws.readyState !== 1) continue;
            for (const offer of msg.offers) {
              if (offer && offer.offer_id && offer.offer) fwd(pid, { action: 'announce', info_hash: rec.infoHash, peer_id: rec.peerId, offer_id: offer.offer_id, offer: offer.offer });
            }
          }
        }
        if (msg.to_peer_id && msg.offer_id && msg.answer) {
          fwd(String(msg.to_peer_id), { action: 'announce', info_hash: rec.infoHash, peer_id: rec.peerId, to_peer_id: String(msg.to_peer_id), offer_id: msg.offer_id, answer: msg.answer });
        }
      });
      ws.on('close', () => {
        const room = trackerRooms.get(rec.infoHash);
        if (rec.peerId && room && room.get(rec.peerId) === rec) room.delete(rec.peerId);
      });
    });
    // Evidence helpers over the REAL recorded messages only.
    const trackerMsgs = (peerId) => trackerSockets.filter((s) => s.peerId === peerId).flatMap((s) => s.messages);
    const trackerOffers = (peerId) => trackerMsgs(peerId).reduce((n, m) => n + (Array.isArray(m.offers) ? m.offers.length : 0), 0);
    const trackerAnswers = (fromPeerId) => trackerSockets.filter((s) => s.peerId === fromPeerId)
      .flatMap((s) => s.messages.filter((m) => m.answer && m.to_peer_id && m.offer_id));
    try {
      const trackerPort = await new Promise((resolve) => trackerWss.on('listening', () => resolve(trackerWss.address().port)));
      const trackerWs = `ws://127.0.0.1:${trackerPort}`;
      trackerWsInRoute.url = trackerWs;

      // (a) Encrypted-first: two REAL peers with genuine bidirectional chat,
      // and no Tracker at all past the 2s grace. B is explicit MQTT first; A
      // is auto. A's clock is paused BEFORE entering so the grace and the 30s
      // evidence expiry are driven deterministically (real sockets/WebRTC are
      // unaffected); the clock advances in small slices only while waiting
      // for a real event so timer-driven app work still runs.
      if (!onlyGlare) {
        log('auto', 'encrypted-first: B explicit MQTT, A auto with paused clock');
        trackerSockets.length = 0;
        const room = `auto-${randomBytes(3).toString('hex')}`;
        const b = await createParticipant({ trackerUrl: trackerWs });
        const a = await createParticipant({ trackerUrl: trackerWs });
        await a.page.clock.install();
        await a.page.clock.pauseAt(new Date());
        const withClock = (probe, opts) => waitFor(async () => {
          try { await a.page.clock.runFor(200); } catch {}
          return probe();
        }, opts);
        await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=mqtt`);
        await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=auto`);
        const pair = await withClock(() => Promise.all([peerCount(a.page), peerCount(b.page)])
          .then(([na, nb]) => (na >= 1 && nb >= 1 ? { na, nb } : null)),
        { label: 'auto peers discover each other over encrypted signaling', timeout: 30000 });
        const aText = `auto-a-${TOK}`;
        const bText = `auto-b-${TOK}`;
        await sendChat(b.page, bText);
        await withClock(() => chatTexts(a.page).then((l) => l.includes(bText)), { label: 'A receives genuine chat from B', timeout: 20000 });
        await sendChat(a.page, aText);
        await withClock(() => chatTexts(b.page).then((l) => l.includes(aText)), { label: 'B receives genuine chat from A', timeout: 20000 });
        // Cross the 2s grace with the pair up: Tracker must never start.
        await a.page.clock.runFor(2200);
        const connectionsDuringGrace = trackerSockets.length;
        ok(connectionsDuringGrace === 0, `Tracker connected despite encrypted discovery: ${connectionsDuringGrace}`);
        const subsBeforeLeave = broker.subsCount();
        ok(subsBeforeLeave > 0, 'no MQTT subscription before B leaves');
        await b.page.locator('#leaveRoomBtn').click();
        await withClock(() => peerCount(a.page).then((n) => (n === 0 ? true : null)), { label: 'A alone after B left', timeout: 20000 });
        const subsAfterLeave = broker.subsCount();
        ok(subsAfterLeave > 0, 'A lost its broker subscription when B left (idle subscribe required)');
        // Evidence expiry (30s) and grace (2s) are independent timers: run
        // past both and A must open the Tracker and announce by itself.
        await a.page.clock.runFor(33000);
        const ownSock = await waitFor(() => (trackerSockets.find((s) => s.peerId) || null),
          { label: "A's own first Tracker announce after evidence expiry", timeout: 20000 });
        ok(trackerMsgs(ownSock.peerId).some((m) => Array.isArray(m.offers)), 'A announced no offers after evidence expiry');
        results.auto = {
          pair, chatBothWays: true, trackerSocketsDuringGrace: connectionsDuringGrace,
          subsBeforeLeave, subsAfterLeave, firstAnnounceOffers: trackerOffers(ownSock.peerId)
        };
        log('auto', `PASS encrypted-first: no Tracker past the grace; after expiry A announced ${results.auto.firstAnnounceOffers} offers (MQTT subs ${subsBeforeLeave}->${subsAfterLeave})`);
        await a.browser.close();
        await b.browser.close();
      }

      // (b) Solo auto peer, then a Tracker-only peer: the REAL offer/answer
      // handshake on A's own socket, bidirectional chat, and A's own 25s
      // re-announce cycle with refreshed offers while MQTT stays subscribed.
      if (!onlyGlare) {
        log('auto', 'solo auto peer: real Tracker handshake + 25s re-announce');
        trackerSockets.length = 0;
        const room = `auto-solo-${randomBytes(3).toString('hex')}`;
        const a = await createParticipant({ trackerUrl: trackerWs });
        await a.page.clock.install();
        await a.page.clock.pauseAt(new Date());
        await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=auto`);
        // No encrypted peer: after the 2s grace the Tracker fallback starts.
        await a.page.clock.runFor(2200);
        const aSock = await waitFor(() => (trackerSockets.find((s) => s.peerId) || null),
          { label: "lone auto peer's initial Tracker announce", timeout: 20000 });
        const aPeerId = aSock.peerId;
        ok(trackerOffers(aPeerId) > 0, 'lone auto peer announced no offers');
        const subsBefore = broker.subsCount();
        ok(subsBefore > 0, 'lone auto peer has no MQTT subscription');
        const b = await createParticipant({ trackerUrl: trackerWs });
        await enterRoom(b.page, `${baseUrl}#view=${encodeURIComponent(room)}&signal=tracker`);
        const withClock = (probe, opts) => waitFor(async () => {
          try { await a.page.clock.runFor(200); } catch {}
          return probe();
        }, opts);
        const bSock = await waitFor(() => (trackerSockets.find((s) => s.peerId && s.peerId !== aPeerId) || null),
          { label: "Tracker-only peer's announce", timeout: 20000 });
        const bPeerId = bSock.peerId;
        const bOfferIds = trackerMsgs(bPeerId).flatMap((m) => (Array.isArray(m.offers) ? m.offers.map((o) => o.offer_id) : []));
        ok(bOfferIds.length > 0, 'Tracker-only peer announced no offers');
        // A's answer must arrive on A's OWN socket, addressed to B, for one
        // of B's real offer ids.
        const answer = await withClock(() => trackerAnswers(aPeerId)
          .find((m) => m.to_peer_id === bPeerId && bOfferIds.includes(m.offer_id)) || null,
        { label: "A's legitimate answer to B's offer", timeout: 30000 });
        ok(answer && answer.answer && typeof answer.answer === 'object', 'A answer missing or not a real answer object');
        // Real bidirectional chat over the established Tracker connection.
        const aText = `solo-a-${TOK}`;
        const bText = `solo-b-${TOK}`;
        await sendChat(b.page, bText);
        await withClock(() => chatTexts(a.page).then((l) => l.includes(bText)), { label: 'A receives chat from Tracker peer', timeout: 20000 });
        await sendChat(a.page, aText);
        await waitFor(() => chatTexts(b.page).then((l) => l.includes(aText)), { label: 'Tracker peer receives chat from A', timeout: 20000 });
        // A's installed clock drives the next 25s announce cycle: the offer
        // pool was consumed by the handshake, so A's OWN offers count rises.
        const offersBefore = trackerOffers(aPeerId);
        await a.page.clock.runFor(25000);
        const refreshed = await waitFor(() => { const n = trackerOffers(aPeerId); return n > offersBefore ? n : null; },
          { label: "A's own re-announce with refreshed offers", timeout: 15000 });
        const subsAfter = broker.subsCount();
        ok(subsAfter > 0, 'MQTT subscription dropped during the Tracker cycle');
        results.autoFallback = {
          trackerConnections: trackerSockets.length, answerTo: answer.to_peer_id,
          answerOfferId: answer.offer_id, offersBefore, offersAfter: refreshed, mqttSubs: subsAfter
        };
        log('auto', `PASS real Tracker handshake (answer to ${answer.to_peer_id} for ${answer.offer_id}); own offers ${offersBefore} -> ${refreshed}; MQTT subs ${subsAfter}`);
        await a.browser.close();
        await b.browser.close();
      }

      // (c) Legacy tracker glare through normal camera starts. Both local
      // offers are held until each side has one, then delivered together; the
      // polite peer must roll back, answer and retry its own track change.
      {
        log('legacy-glare', 'held simultaneous camera renegotiations; polite rollback retains tracks');
        trackerSockets.length = 0;
        const room = `glare-${randomBytes(3).toString('hex')}`;
        const a = await createParticipant({ trackerUrl: trackerWs });
        const b = await createParticipant({ trackerUrl: trackerWs });
        await enterRoom(a.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=tracker`);
        await enterRoom(b.page, `${baseUrl}#push=${encodeURIComponent(room)}&signal=tracker`);
        await waitFor(() => Promise.all([peerCount(a.page), peerCount(b.page)])
          .then(([na, nb]) => (na >= 1 && nb >= 1 ? true : null)),
        { label: 'tracker glare peers connected', timeout: 40000 });
        const armHold = (page) => page.evaluate(() => {
          if (!window.__glareGate) {
            const proto = RTCDataChannel.prototype;
            const nativeSend = proto.send;
            const held = [];
            proto.send = function (data) {
              if (window.__glareHold && typeof data === 'string' && data.includes('"type":"renegotiate-offer"')) {
                held.push({ dc: this, data, send: nativeSend });
                return;
              }
              return nativeSend.call(this, data);
            };
            window.__glareGate = {
              count: () => held.length,
              release() {
                window.__glareHold = false;
                const batch = held.splice(0);
                window.__glareReleased = batch.map(({ data }) => {
                  try { return JSON.parse(data); } catch { return { raw: data }; }
                });
                batch.forEach(({ dc, data, send }) => { try { send.call(dc, data); } catch {} });
                return batch.length;
              },
            };
          }
          window.__glareHold = true;
        });
        await Promise.all([armHold(a.page), armHold(b.page)]);
        await Promise.all([a.page.click('#btnStartCam'), b.page.click('#btnStartCam')]);
        await waitFor(() => Promise.all([a.page, b.page].map((page) => page.evaluate(() => ({
          held: window.__glareGate?.count() || 0,
          localOffer: (window.__vds?.pcs || []).some(({ pc }) => pc.signalingState === 'have-local-offer'
            && pc.getTransceivers().some((tr) => (((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'video'))),
        })))).then(([sa, sb]) => (sa.held >= 1 && sb.held >= 1 && sa.localOffer && sb.localOffer ? { sa, sb } : null)),
        { label: 'both legacy local offers held before delivery', timeout: 30000 });
        await Promise.all([a.page, b.page].map((page) => page.evaluate(() => {
          window.__glareFrames = [];
          const proto = RTCDataChannel.prototype;
          const prev = proto.send;
          proto.send = function (data) {
            try {
              if (this.label === 'ctrl' && typeof data === 'string') {
                const m = JSON.parse(data);
                if (m && /^renegotiate-(offer|answer)$/.test(m.type)) {
                  window.__glareFrames.push({ dir: 'out', type: m.type, pc: this.__ffPc, at: Math.round(performance.now()) });
                }
              }
            } catch {}
            return prev.call(this, data);
          };
        })));
        const released = await Promise.all([a.page, b.page].map((page) =>
          page.evaluate(() => window.__glareGate.release())));
        ok(released.every((n) => n >= 1), `held renegotiation offers not released: ${released}`);
        const remoteVideoLive = (page) => waitFor(() => page.evaluate(() => {
          const video = document.querySelector('#videoGrid .video-tile:not(#tile_local) video');
          return !!(video && video.readyState >= 2 && video.videoWidth > 0);
        }), { label: 'remote tracker video live after glare', timeout: 40000 });
        const glareDiag = (page) => page.evaluate(async () => {
          const video = document.querySelector('#videoGrid .video-tile:not(#tile_local) video');
          const localVideo = document.querySelector('#tile_local video');
          return {
            frames: window.__glareFrames || [],
            events: (window.__glareReleased || []).map(({ type, sdp } = {}) => ({
              type,
              media: sdp ? String(sdp).split(/\r?\n/).filter((line) => /^(m=|a=mid|a=ssrc|a=sendrecv|a=sendonly|a=recvonly|a=inactive|b=)/.test(line)) : [],
            })),
            pcs: (window.__vds?.pcs || []).map((entry, idx) => {
              const pc = entry.pc;
              return {
                idx, file: !!entry.__vdsTrace?.hasFileChannel, state: pc.signalingState, connection: pc.connectionState,
                local: entry.__vdsTrace?.localUfragHash || null,
                remote: entry.__vdsTrace?.remoteUfragHash || null,
                channels: (window.__vds?.dataChannels || []).filter((dc) => dc.__ffPc === idx)
                  .map((dc) => ({ label: dc.label, state: dc.readyState })),
                transceivers: pc.getTransceivers().map((tr) => ({
                  mid: tr.mid, direction: tr.direction, current: tr.currentDirection,
                  senderKind: tr.sender?.track?.kind || null,
                  senderId: tr.sender?.track?.id || null,
                  senderLive: tr.sender?.track?.readyState || null,
                  senderEnabled: tr.sender?.track?.enabled ?? null,
                  senderMuted: tr.sender?.track?.muted ?? null,
                  stopped: !!tr.stopped,
                  senderParams: (() => {
                    try {
                      const p = tr.sender.getParameters();
                      return { encodings: p.encodings || [], codecs: p.codecs || [] };
                    } catch (e) { return { error: String(e) }; }
                  })(),
                  receiverKind: tr.receiver?.track?.kind || null,
                  receiverId: tr.receiver?.track?.id || null,
                  receiverLive: tr.receiver?.track?.readyState || null,
                })),
              };
            }),
            mediaSdp: (window.__vds?.pcs || []).map((entry, idx) => {
              const pc = entry.pc;
              if (pc.connectionState !== 'connected' || entry.__vdsTrace?.hasFileChannel) return null;
              if (!pc.getTransceivers().some((tr) =>
                (((tr.receiver && tr.receiver.track) || (tr.sender && tr.sender.track) || {}).kind === 'video'))) return null;
              return {
                idx,
                local: pc.localDescription ? { type: pc.localDescription.type, sdp: pc.localDescription.sdp } : null,
                remote: pc.remoteDescription ? { type: pc.remoteDescription.type, sdp: pc.remoteDescription.sdp } : null,
              };
            }).filter(Boolean),
            stats: await Promise.all((window.__vds?.pcs || []).map(async (entry, idx) => {
              const rows = [];
              for (const report of (await entry.pc.getStats()).values()) {
                if ((report.type === 'inbound-rtp' || report.type === 'outbound-rtp') && report.kind === 'video') {
                  rows.push({
                    idx, type: report.type, mid: report.mid || null,
                    ssrc: report.ssrc || null, codecId: report.codecId || null,
                    bytes: report.bytesReceived ?? report.bytesSent ?? 0,
                    packets: report.packetsReceived ?? report.packetsSent ?? 0,
                    frames: report.framesDecoded ?? report.framesEncoded ?? 0,
                    keyFrames: report.keyFramesDecoded ?? report.keyFramesEncoded ?? 0,
                    width: report.frameWidth ?? null,
                    timestamp: report.timestamp ?? null,
                  });
                }
              }
              return rows;
            })).then((x) => x.flat()),
            video: video ? {
              readyState: video.readyState, width: video.videoWidth,
              tracks: video.srcObject ? video.srcObject.getTracks().map((t) => ({ kind: t.kind, id: t.id, state: t.readyState, muted: t.muted })) : [],
              currentTime: video.currentTime, paused: video.paused,
            } : null,
            localVideo: localVideo ? {
              readyState: localVideo.readyState, width: localVideo.videoWidth,
              currentTime: localVideo.currentTime, paused: localVideo.paused,
              tracks: localVideo.srcObject ? localVideo.srcObject.getTracks().map((t) => ({
                kind: t.kind, id: t.id, state: t.readyState, enabled: t.enabled,
                muted: t.muted, settings: t.getSettings(),
              })) : [],
            } : null,
          };
        });
        try {
          await Promise.all([remoteVideoLive(a.page), remoteVideoLive(b.page)]);
        } catch (e) {
          const [da, db] = await Promise.all([glareDiag(a.page), glareDiag(b.page)]);
          console.log('GLARE-DIAG', JSON.stringify({ a: da, b: db }));
          throw e;
        }
        // The remote tile must be the actual on-screen tile: the side
        // controls can be scrolled, so scroll it into view and keep the
        // viewport/foreground check inside every sample. A legitimate
        // renegotiation may RESET currentTime (receiver recreated); that
        // re-baselines on the next probe instead of failing, but each peer
        // must still show bounded forward progress. No any-peer shortcut.
        const remoteSample = (page) => page.evaluate(() => {
          const video = document.querySelector('#videoGrid .video-tile:not(#tile_local) video');
          if (!video) return null;
          const r = video.getBoundingClientRect();
          return {
            onScreen: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0
              && r.top < innerHeight && r.left < innerWidth,
            foreground: document.visibilityState === 'visible',
            readyState: video.readyState, width: video.videoWidth,
            paused: video.paused, t: video.currentTime,
          };
        });
        const waitRemoteAdvance = async (page, label) => {
          await page.locator('#videoGrid .video-tile:not(#tile_local)').first().scrollIntoViewIfNeeded();
          // Converge before taking a baseline: the receiver is live and its
          // playback time is not moving backwards.
          await waitFor(async () => {
            const s1 = await remoteSample(page);
            await sleep(600);
            const s2 = await remoteSample(page);
            if (!s1 || !s2 || !s2.onScreen || !s2.foreground || s2.readyState < 2 || !(s2.width > 0)) return null;
            return s2.t >= s1.t ? s2 : null;
          }, { label: `${label} receiver converged before glare baseline`, timeout: 30000 });
          return waitFor(async () => {
            const s1 = await remoteSample(page);
            if (!s1 || !s1.onScreen || !s1.foreground || s1.readyState < 2 || !(s1.width > 0)) return null;
            await sleep(900);
            const s2 = await remoteSample(page);
            if (!s2 || !s2.onScreen || !s2.foreground) return null;
            if (s2.t < s1.t) return null; // renegotiation reset: next probe re-baselines
            return s2.t > s1.t ? { t1: s1.t, t2: s2.t } : null;
          }, { label: `${label} remote video advances after glare`, timeout: 40000 });
        };
        let frames;
        try {
          frames = await Promise.all([waitRemoteAdvance(a.page, 'A'), waitRemoteAdvance(b.page, 'B')]);
        } catch (e) {
          const [da, db] = await Promise.all([glareDiag(a.page), glareDiag(b.page)]);
          console.log('GLARE-DIAG', JSON.stringify({ a: da, b: db }));
          throw e;
        }
        ok(frames.every(({ t1, t2 }) => t2 > t1), `remote video did not advance after glare: ${JSON.stringify(frames)}`);
        const liveTracks = await Promise.all([a.page, b.page].map((page) => page.evaluate(() => {
          let live = 0;
          for (const { pc } of (window.__vds?.pcs || [])) {
            if (!pc || pc.signalingState === 'closed') continue;
            for (const sender of pc.getSenders()) {
              if (sender.track?.kind === 'video' && sender.track.readyState === 'live') live++;
            }
          }
          return live;
        })));
        ok(liveTracks.every((n) => n >= 1), `local video sender lost after glare: ${liveTracks}`);
        results.glare = { released, frames, liveTracks };
        log('legacy-glare', `PASS polite rollback/retry retained local tracks (released ${released.join('/')}, live ${liveTracks.join('/')})`);
        await a.browser.close();
        await b.browser.close();
      }
    } finally {
      try { trackerWss.clients.forEach((c) => c.terminate()); } catch {}
      try { trackerWss.close(); } catch {}
    }

    results.verdict = 'PASS';
    log('done', 'PASS MQTT signaling + viewer quality ceiling/restore + voice independence + auto Tracker preference (local)');
  } finally {
    for (const b of browsers) { try { await b.close(); } catch {} }
    try { broker.wss.close(); } catch {}
    try { relay.wss.close(); } catch {}
    try { stat.server.close(); } catch {}
    if (process.env.VDS_EVIDENCE_PATH) {
      try { await fs.writeFile(process.env.VDS_EVIDENCE_PATH, JSON.stringify(results, null, 2)); } catch {}
    }
  }
  process.exit(results.verdict === 'PASS' ? 0 : 1);
}

main().catch((e) => {
  console.error('[fail]', e && (e.stack || e.message || e));
  process.exit(1);
});
