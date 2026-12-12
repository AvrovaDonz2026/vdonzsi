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

// ---------------- minimal instrumentation (pass-through only) ----------------
// Wraps the native RTCPeerConnection purely to record it for read-only
// assertions and to strip public STUN from local runs. It never fabricates
// SDP, peers or messages.
function vdsInstrument() {
  const V = { pcs: [] };
  window.__vds = V;
  const Orig = window.RTCPeerConnection;
  if (!Orig) return;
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
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const allowed = rel === '/index.html' || rel === '/app.js' || rel === '/styles.css' ||
        rel === '/i18n.js' || rel === '/signaling.js' || rel === '/manual-code.js' || rel === '/file-transfer.js' || rel.startsWith('/vendor/');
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

// ---------------- minimal MQTT 3.1.1 broker over ws (QoS 0 only) ----------------
// Implements exactly what signaling.js openMqtt needs: CONNECT -> CONNACK,
// SUBSCRIBE -> SUBACK (granted QoS 0), PUBLISH fan-out to topic subscribers,
// PINGREQ -> PINGRESP, DISCONNECT/close cleanup.
function startMqttBroker() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const clients = new Set(); // { ws, subs: Set<string> }
  // One-shot SUBACK decline (0x80) of the next subscription, like a broker
  // refusing a topic; the client's real callback then receives the error.
  const state = { decline: 0, declined: 0 };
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
          const topicLen = body.readUInt16BE(0);
          const topic = body.toString('utf8', 2, 2 + topicLen);
          const payload = body.subarray(2 + topicLen);
          const publish = Buffer.concat([Buffer.from([topicLen >> 8, topicLen & 0xff]), Buffer.from(topic), payload]);
          for (const c of clients) {
            if (c.subs.has(topic)) sendPacket(c.ws, 3, 0, publish);
          }
        } else if (type === 12) { // PINGREQ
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
  })));
}

// ---------------- minimal Nostr relay over ws (REQ/EVENT/CLOSE) ----------------
// The app's encrypted rooms subscribe with `['REQ', subId, {kinds:[20000], '#t':[topic], limit:0}]`
// and publish `['EVENT', ev]`; the relay forwards events by topic (NIP-01 t tag).
function startNostrRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const subs = new Set(); // { ws, subIds: Map(subId -> Set(topics)) }
  wss.on('connection', (ws) => {
    let entry = null;
    const ensure = () => (entry ||= { ws, subIds: new Map() });
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!Array.isArray(msg)) return;
      if (msg[0] === 'REQ') {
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
  return new Promise((resolve) => wss.on('listening', () => resolve({ wss, port: wss.address().port })));
}

// ---------------- app helpers ----------------
const peerCount = (page) => page.evaluate(() => {
  const m = (document.getElementById('peerCountLabel')?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
});
const chatTexts = (page) => page.evaluate(() =>
  Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).map((el) => el.textContent || ''));
async function enterRoom(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  // Direct hash URLs auto-enter the room: never click #startPushBtn.
  await page.waitForSelector('#leaveRoomBtn', { state: 'visible', timeout: 30000 });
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
  const results = { mode: 'local', mqtt: null, mqttDecline: null, viewer: null, voice: null, verdict: 'INCOMPLETE' };
  log('setup', `static :${stat.port}, mqtt ws :${broker.port}, nostr ws :${relay.port}`);
  try {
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
    const createParticipant = async ({ allowWs = true, trackerUrl = null } = {}) => {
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
      await waitFor(() => peerCount(b.page).then((n) => n >= 1), { label: 'B discovers A over MQTT', timeout: 30000 });
      const seenAt = { a: await peerCount(a.page), b: await peerCount(b.page) };
      ok(seenAt.a >= 1 && seenAt.b >= 1, `MQTT peers not mutually discovered: ${JSON.stringify(seenAt)}`);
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
      results.viewer = { baseline, requested: 4000000, statusApplied, restored: baseline };
      log('viewer', `PASS ceiling applied (${statusApplied}) and restored to ${baseline}`);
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
      await waitFor(() => a.page.locator('#btnVoiceJoin').isVisible(), { label: 'voice join visible on A' });
      await a.page.click('#btnVoiceJoin');
      await waitFor(() => a.page.locator('#btnVoiceMute').isVisible(), { label: 'voice mute visible (joined)', timeout: 20000 });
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
      await a.page.click('#btnVoiceMute');
      await waitFor(() => micEnabled().then((list) => list.length >= 1 && list.every((e) => e === false)), { label: 'voice mute disables only the voice mic track' });
      await waitFor(() => mainAudioState().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'meeting mic stays enabled after voice mute' });
      await a.page.click('#btnVoiceMute');
      await waitFor(() => micEnabled().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'voice unmute re-enables the voice track' });
      // Meeting mute then leaves voice untouched.
      await a.page.click('#btnToggleMute');
      await waitFor(() => mainAudioState().then((list) => list.length >= 1 && list.every((e) => e === false)), { label: 'meeting mute disables only the meeting mic track' });
      await waitFor(() => micEnabled().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'voice mic stays enabled after meeting mute' });
      await a.page.click('#btnToggleMute');
      await waitFor(() => mainAudioState().then((list) => list.length >= 1 && list.every((e) => e === true)), { label: 'meeting unmute re-enables the meeting track' });
      // Leave voice: the audio-only voice PC goes, the media peer stays, chat works.
      const audioOnlyWhileJoined = await countAudioOnlyPcs();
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
      results.voice = { mediaPcsBefore, audioOnlyWhileJoined, audioOnlyAfterLeave: 0, chatAfterLeave: true, separateMicTracks: true, mediaSurvived: mediaAfter[0] };
      log('voice', `PASS voice independent of media (audio-only PCs ${audioOnlyWhileJoined} -> 0, media peer kept; separate mic tracks)`);
      await a.browser.close();
      await b.browser.close();
    }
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
      {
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
      {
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
