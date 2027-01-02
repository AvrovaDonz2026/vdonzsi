// tests/chat-tombstone.e2e.mjs — focused phase-1 regression for the chat
// exclusion/tombstone + clear-history attachment-byte cleanup work:
//
//   1. A locally deleted file record must NOT reappear via history replay
//      when a donor replays it under a DIFFERENT record id: the durable
//      attachment id (aid) in the tombstone is what still matches.
//   2. clearChatHistory writes tombstones (rids + aids) into the room's
//      durable entry and deletes THAT room's retained attachment rows
//      while another room's rows remain untouched.
//   3. Deleting one room's local copy never touches the donor's copy.
//
// Three real peers: S sends text+file to R and D (all retain). R deletes
// its file card; R leaves, clears, re-enters and pulls history from S/D:
// the file must not resurrect even though the donor stores it under its
// OWN record ids. D must still have its copy and S its retained bytes.
// Room B on R proves clear/delete are room-scoped.
//
// Local only: 127.0.0.1 static server + minimal local Nostr relay,
// host-only ICE, fake devices. Run from tests/: node chat-tombstone.e2e.mjs

import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { startStaticServer } from './static-assets.mjs';
import { createHash, randomBytes } from 'node:crypto';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);



// Minimal local Nostr relay: same shape the app's signal=nostr knob uses.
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

let ok = false;
try {
  const stat = await startStaticServer();
  const statServer = stat.server;
  const relay = await startRelay();
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;

  async function createPage(storageMode = 'normal') {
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
    const context = await browser.newContext({
      permissions: ['camera', 'microphone'], acceptDownloads: true,
      viewport: { width: 1280, height: 900 }
    });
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
    await context.addInitScript((mode) => {
      // Keep native IDB requests: failure aborts their actual upgrade;
      // delay holds actual successful-open delivery, not a fake timer.
      const probe = window.__r03Storage = { mode, opens: 0, successes: 0, failures: 0, held: 0, released: false };
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      probe.release = () => { probe.released = true; release(); };
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = function (name, ...args) {
        const req = open(name, ...args);
        if (name !== 'v_donz_si_chat_v3') return req;
        probe.opens++;
        if (mode === 'failed') {
          req.addEventListener('upgradeneeded', (event) => {
            event.stopImmediatePropagation();
            req.transaction.abort();
          }, { capture: true });
          req.addEventListener('error', () => { probe.failures++; });
        } else if (mode === 'delayed' && !probe.released) {
          let handler;
          Object.defineProperty(req, 'onsuccess', {
            configurable: true,
            get: () => handler,
            set: (value) => { handler = value; },
          });
          req.addEventListener('success', async (event) => {
            probe.held++;
            await gate;
            probe.successes++;
            handler?.call(req, event);
          });
        } else {
          req.addEventListener('success', () => { probe.successes++; });
        }
        return req;
      };
    }, storageMode);
    await context.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith('http://127.0.0.1')) return route.continue();
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => log('pageerror', String((e && e.message) || e)));
    return { page, close: async () => { try { await browser.close(); } catch {} } };
  }

  const enter = async (page, url, name) => {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    if (name) { await openRoomDetails(page); await page.fill('#displayNameInput', name); await page.click('#displayNameSaveBtn'); }
  };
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
  const send = async (page, text) => { await page.fill('#chatInput', text); await page.click('#chatSendBtn'); };
  const texts = (page) => page.evaluate(() =>
    Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'), (el) => el.textContent || ''));
  const textCount = async (page, t) => (await texts(page)).filter((x) => x === t).length;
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
  const waitText = (page, t, n = 1, label) => until(async () => (await textCount(page, t)) === n || null, label || `text ${t}`);
  const waitNumber = (page, sel, n, label) => until(async () => {
    const m = (String(await page.textContent(sel)) || '').match(/\d+/);
    return (m && Number(m[0]) === n) || null;
  }, label);

  // Durable-store reads (public WebCrypto + IndexedDB only; app labels).
  // Every read runs INSIDE a page's JS context (browser-only APIs); the
  // helper mirrors the app's HKDF/SHA-256 derivation labels exactly.
  async function readRoomEntry(page, room, seed = null) {
    return page.evaluate(async ({ roomToken, seed }) => {
      const token = String(roomToken).trim().toLowerCase();
      const enc = new TextEncoder();
      const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
        prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
      const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      const expiryKey = 'expiry|' + fp;
      let seededEntry = null;
      if (seed) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const plain = enc.encode(JSON.stringify({ records: seed.records, exclusions: seed.exclusions || [], expiresAt: seed.expiresAt }));
        const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
        seededEntry = new Uint8Array(iv.length + cipher.length);
        seededEntry.set(iv); seededEntry.set(cipher, iv.length);
      }
      const db = await new Promise((resolve, reject) => {
        const req = seed ? indexedDB.open('v_donz_si_chat_v3', 1) : indexedDB.open('v_donz_si_chat_v3');
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs');
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const { entry, sidecar } = await new Promise((resolve, reject) => {
          const tx = db.transaction('msgs', seededEntry ? 'readwrite' : 'readonly');
          const store = tx.objectStore('msgs');
          if (seededEntry) {
            store.put(seededEntry, fp);
            store.delete(expiryKey);
          }
          let entry = null;
          let sidecar = null;
          const entryReq = store.get(fp);
          const sidecarReq = store.get(expiryKey);
          entryReq.onsuccess = () => { entry = entryReq.result; };
          sidecarReq.onsuccess = () => { sidecar = sidecarReq.result; };
          tx.oncomplete = () => resolve({ entry, sidecar });
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('chat IDB transaction aborted'));
        });
        if (!entry) return null;
        const bytes = entry instanceof ArrayBuffer ? new Uint8Array(entry)
          : entry && entry.buffer instanceof ArrayBuffer ? new Uint8Array(entry.buffer, entry.byteOffset || 0, entry.byteLength)
          : null;
        if (!bytes || bytes.length < 13) return null;
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
        return { fp, ...JSON.parse(new TextDecoder().decode(plain)), sidecar };
      } finally { db.close(); }
    }, { roomToken: room, seed });
  }
  async function readFileKeys(page) {
    return page.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('v_donz_si_chat_v3');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).then((db) => new Promise((resolve, reject) => {
      try {
        const tx = db.transaction('files', 'readonly');
        const req = tx.objectStore('files').getAllKeys();
        req.onsuccess = () => { db.close(); resolve((req.result || []).map(String)); };
        req.onerror = () => { db.close(); reject(req.error); };
      } catch (e) { db.close(); reject(e); }
    })));
  }

  // R03: hold the first read of two real sends so the third attachment is
  // genuinely queued. Probe the native send boundary (ctrl AND file lanes),
  // not application state: a forgotten filename must never leave the sender.
  // Run just these cases with: node tests/chat-tombstone.e2e.mjs --r03
  for (const storageMode of ['normal', 'failed', 'delayed']) {
    const sender = await createPage(storageMode);
    const receiver = await createPage();
    const card = (page, name) => page.locator('#chatList .chat-msg').filter({ hasText: name });
    async function downloadHash(page, name) {
      const button = card(page, name).locator('[data-chat-dl]');
      await button.waitFor({ state: 'visible', timeout: 15000 });
      const pending = page.waitForEvent('download', { timeout: 15000 });
      await button.click();
      const dl = await pending;
      assert(dl.suggestedFilename() === name, `R03 wrong download name: ${dl.suggestedFilename()}`);
      const stream = await dl.createReadStream();
      const chunks = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return sha256(Buffer.concat(chunks));
    }
    async function deleteOne(page, name) {
      page.once('dialog', (dialog) => dialog.accept());
      await card(page, name).locator('[data-chat-del]').click();
      await card(page, name).waitFor({ state: 'detached' });
    }
    try {
      for (const mode of ['single', 'batch', 'clear', 'active']) {
        const label = `${storageMode}/${mode}`;
        const room = `r03-${storageMode}-${mode}-${TOK}`;
        const roomUrl = `${baseUrl}?embed=1#file=${room}&signal=nostr`;
        // Hash-only navigation reuses the app and its released open gate.
        // Each case must exercise a fresh native database-open lifecycle.
        await Promise.all([sender, receiver].map((p) => p.page.goto('about:blank')));
        await enter(sender.page, roomUrl);
        await enter(receiver.page, roomUrl);
        await Promise.all([sender, receiver].map((p) => p.page.waitForFunction(() =>
          Number(document.querySelector('#fileChannelStatus')?.textContent.match(/\d+/)?.[0]) === 4)));
        await sender.page.waitForFunction((storage) => {
          const p = window.__r03Storage;
          if (storage === 'failed') return p.failures > 0;
          if (storage === 'delayed') return p.held > 0 && p.successes === 0 && !p.released;
          return p.successes > 0 && !/loading|加载/i.test(document.querySelector('#chatStatus')?.textContent || '');
        }, storageMode);
        // A live text establishes chat capability before the attachment gate.
        const marker = `r03-ready-${storageMode}-${mode}-${TOK}`;
        await send(receiver.page, marker);
        await sender.page.locator('#chatList .chat-text').filter({ hasText: marker }).waitFor();
        const fileNames = [1, 2, 3].map((n) => `r03-${storageMode}-${mode}-${n}-${TOK}.bin`);
        const fixture = Buffer.alloc(4096, 37);
        const queuedFixture = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 17 + 3) & 255));
        const fixtureFor = (name) => name === fileNames[2] ? queuedFixture : fixture;
        await sender.page.evaluate((names) => {
          const probe = window.__r03 = { frames: [], reads: [], released: false };
          let release;
          const gate = new Promise((resolve) => { release = resolve; });
          probe.release = () => { probe.released = true; release(); };
          const origSlice = File.prototype.slice;
          const origRead = Blob.prototype.arrayBuffer;
          File.prototype.slice = function (...args) {
            const blob = origSlice.apply(this, args);
            if (names.includes(this.name)) {
              const name = this.name;
              blob.arrayBuffer = async function () {
                probe.reads.push(name);
                await gate;
                return origRead.call(this);
              };
            }
            return blob;
          };
          const origSend = RTCDataChannel.prototype.send;
          RTCDataChannel.prototype.send = function (data) {
            const result = origSend.call(this, data);
            if (this.label === 'ctrl' && typeof data === 'string') {
              const msg = JSON.parse(data);
              if (Number.isInteger(msg.seq)) probe.frames.push({ type: msg.type, seq: msg.seq, name: msg.name });
            } else if (data instanceof ArrayBuffer && data.byteLength >= 8) {
              probe.frames.push({ type: 'chunk', seq: new DataView(data).getUint32(0, true) });
            }
            return result;
          };
        }, fileNames);
        await sender.page.setInputFiles('#chatFileInput', fileNames.map((name) => ({
          name, mimeType: 'application/octet-stream', buffer: fixtureFor(name),
        })));
        await sender.page.waitForFunction(() => new Set(window.__r03.reads).size === 2, null, { timeout: 15000 });
        const before = await sender.page.evaluate(() => window.__r03.frames.slice());
        const metas = before.filter((frame) => frame.type === 'file-meta');
        assert(metas.length === 2 && metas.every((frame, i) => frame.name === fileNames[i]),
          `R03 ${label} must hold exactly the first two sends: ${JSON.stringify(before)}`);
        const thirdSeq = metas[1].seq + 1;
        assert(await card(sender.page, fileNames[2]).count() === 1, `R03 ${mode} third card not queued`);
        assert(await card(receiver.page, fileNames[2]).count() === 0, `R03 ${mode} third metadata sent before deletion`);
        if (mode === 'single') {
          await deleteOne(sender.page, fileNames[2]);
        } else if (mode === 'batch') {
          const extra = `r03-batch-selected-${storageMode}-${TOK}`;
          await send(sender.page, extra);
          await card(sender.page, fileNames[2]).click({ button: 'right' });
          await sender.page.locator('#chatContextMenu [data-chat-action="select"]').click();
          await card(sender.page, extra).click();
          assert(await sender.page.locator('#chatList .chat-selected').count() === 2, 'R03 batch must select two records');
          sender.page.once('dialog', (dialog) => dialog.accept());
          await sender.page.locator('#chatSelectionDelete').click();
          await card(sender.page, fileNames[2]).waitFor({ state: 'detached' });
          assert(await card(sender.page, extra).count() === 0, 'R03 batch selected text survived');
        } else if (mode === 'clear') {
          await openRoomDetails(sender.page);
          sender.page.once('dialog', (dialog) => dialog.accept());
          await sender.page.locator('#chatClearBtn').click();
          await sender.page.waitForFunction(() => document.querySelectorAll('#chatList .chat-msg').length === 0);
          await sender.page.click('#roomDetailsBtn');
        } else {
          // Metadata already exists remotely: deletion must explicitly abort,
          // even while its native read is held, not claim remote withdrawal.
          await deleteOne(sender.page, fileNames[0]);
        }
        if (mode === 'active' || mode === 'clear') {
          const aborted = mode === 'clear' ? fileNames.slice(0, 2) : [fileNames[0]];
          for (const name of aborted) {
            await receiver.page.waitForFunction((fileName) => Array.from(document.querySelectorAll('#chatList .chat-msg'))
              .some((el) => el.textContent.includes(fileName) && /failed|失败/i.test(el.textContent)), name);
            assert(!await card(receiver.page, name).locator('[data-chat-dl]').isVisible(),
              `R03 ${mode} aborted attachment became downloadable`);
          }
        }
        await sender.page.evaluate(() => window.__r03.release());
        const completed = mode === 'clear' ? [] : mode === 'active' ? fileNames.slice(1) : fileNames.slice(0, 2);
        for (const name of completed) {
          assert(await downloadHash(receiver.page, name) === sha256(fixtureFor(name)), `R03 ${label} ${name} delivery corrupted`);
        }
        // Subsequent real deliveries are queue-drain barriers. An accidentally
        // retained third task would have dispatched before these tasks.
        const barriers = [1, 2].map((n) => `r03-barrier-${storageMode}-${mode}-${n}-${TOK}.bin`);
        await sender.page.setInputFiles('#chatFileInput', barriers.map((name) => ({
          name, mimeType: 'application/octet-stream', buffer: fixture,
        })));
        for (const name of barriers) {
          assert(await downloadHash(receiver.page, name) === sha256(fixture), `R03 ${label} subsequent ${name} did not complete`);
        }
        if (storageMode === 'delayed') {
          const pending = await sender.page.evaluate(() => ({ held: window.__r03Storage.held, successes: window.__r03Storage.successes }));
          assert(pending.held > 0 && pending.successes === 0, `R03 ${label} open was not pending through queue drain`);
          await sender.page.evaluate(() => window.__r03Storage.release());
          await sender.page.waitForFunction(() => window.__r03Storage.successes > 0
            && !/loading|加载/i.test(document.querySelector('#chatStatus')?.textContent || ''));
          // Delivery after native-open recovery also must not revive the task.
          const recovered = `r03-recovered-${mode}-${TOK}.bin`;
          await sender.page.setInputFiles('#chatFileInput', { name: recovered, mimeType: 'application/octet-stream', buffer: fixture });
          assert(await downloadHash(receiver.page, recovered) === sha256(fixture), `R03 ${label} post-open delivery failed`);
          barriers.push(recovered);
        }
        const frames = await sender.page.evaluate(() => window.__r03.frames.slice());
        if (mode !== 'active') {
          assert(!frames.some((frame) => frame.seq === thirdSeq), `R03 ${mode} deleted queued task sent frames: ${JSON.stringify(frames)}`);
          assert(await card(receiver.page, fileNames[2]).count() === 0, `R03 ${mode} deleted queued card reached receiver`);
        }
        for (const name of [...completed, ...barriers]) {
          const seq = frames.find((frame) => frame.type === 'file-meta' && frame.name === name)?.seq;
          assert(seq && frames.some((frame) => frame.seq === seq && frame.type === 'file-done')
            && !frames.some((frame) => frame.seq === seq && frame.type === 'file-abort'),
          `R03 ${mode} surviving send did not finish normally: ${JSON.stringify(frames)}`);
        }
        for (const meta of metas.filter((_, i) => mode === 'clear' || (mode === 'active' && i === 0))) {
          const terminal = frames.filter((frame) => frame.seq === meta.seq && (frame.type === 'file-abort' || frame.type === 'file-done' || frame.type === 'chunk'));
          assert(terminal.length === 1 && terminal[0].type === 'file-abort',
            `R03 ${mode} canceled in-flight send faked completion: ${JSON.stringify(terminal)}`);
          assert(await card(receiver.page, meta.name).count() === 1
            && /failed|失败/i.test(await card(receiver.page, meta.name).innerText()),
          `R03 ${mode} must retain the explicit failed remote card`);
        }
        log(`R03-${label}`, 'PASS 64-byte queued deletion zero frames/cards; initial and subsequent survivors verified; in-flight cancellation explicit');
      }
    } finally {
      await sender.close();
      await receiver.close();
    }
  }

  if (!process.argv.includes('--r03')) {
  // Three peers: S (sender), R (deleter/clearer), D (second donor).
  const s = await createPage();
  const r = await createPage();
  const d = await createPage();
  log('launch', 'three browsers up');

  const roomA = `tomb-a-${TOK}`;
  const roomB = `tomb-b-${TOK}`;
  const url = (mode, room) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;
  const names = [`S-${TOK}`, `R-${TOK}`, `D-${TOK}`];
  await enter(s.page, url('push', roomA), names[0]);
  await enter(d.page, url('view', roomA), names[2]);
  await waitNumber(s.page, '#peerCountLabel', 1, 'S sees one peer');
  await waitNumber(d.page, '#peerCountLabel', 1, 'D sees one peer');
  await waitNumber(s.page, '#fileChannelStatus', 4, 'S ready lanes');
  await waitNumber(d.page, '#fileChannelStatus', 4, 'D ready lanes');
  await enter(r.page, url('file', roomA), names[1]);
  await waitNumber(r.page, '#peerCountLabel', 2, 'R sees two peers');
  await Promise.all([s, d, r].map((p) => waitNumber(p.page, '#fileChannelStatus', 8, 'ready lanes = 8')));

  // S sends text + a chat attachment; R and D retain both.
  const text1 = `hello-${TOK}`;
  await send(s.page, text1);
  for (const p of [r, d]) await waitText(p.page, text1, 1, 'text reaches peer');
  await waitText(s.page, text1, 1, 'sender echo');

  const fileName = `tomb-${TOK}.bin`;
  const fileSize = 64 * 1024 + 17;
  const fixture = Buffer.alloc(fileSize);
  for (let i = 0; i < fileSize; i++) fixture[i] = (i * 29 + 7) & 255;
  const fixtureHash = sha256(fixture);
  await s.page.fill('#chatInput', `receipt-${TOK}`);
  await s.page.setInputFiles('#chatFileInput', { name: fileName, mimeType: 'application/octet-stream', buffer: fixture });
  for (const p of [r, d]) {
    const msg = p.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
    await msg.waitFor({ state: 'visible', timeout: 40000 });
    await msg.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
  }
  // R downloads to prove its copy is real; then deletes it LOCALLY.
  {
    const msg = r.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
    const dlPromise = r.page.waitForEvent('download', { timeout: 25000, predicate: (dd) => dd.suggestedFilename() === fileName });
    await msg.locator('[data-chat-dl]').click();
    const dl = await dlPromise;
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const got = Buffer.concat(chunks);
    assert(got.length === fileSize && sha256(got) === fixtureHash, 'R downloaded copy hash mismatch');
  }
  await sleep(1200); // receiver-side persistChatAttachmentBytes + prune settle
  {
    const keys = await readFileKeys(r.page);
    const entry = await readRoomEntry(r.page, roomA);
    const mat = { fp: entry.fp };
    assert(keys.some((k) => k.startsWith(mat.fp + '|')), `R must retain the file bytes row before delete (keys=${JSON.stringify(keys)})`);
  }
  {
    await r.page.once('dialog', async (dd) => { try { await dd.accept(); } catch {} });
    const row = r.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).first();
    const rBefore = await r.page.locator('#chatList .chat-msg').count();
    await row.locator('[data-chat-del]').click();
    await until(async () => (await r.page.locator('#chatList .chat-msg').count()) === rBefore - 1 || null, 'R file card deleted locally');
    await sleep(800);
    const keys = await readFileKeys(r.page);
    const entry = await readRoomEntry(r.page, roomA);
    const mat = { fp: entry.fp };
    assert(!keys.some((k) => k.startsWith(mat.fp + '|')), `R delete must remove the bytes row (keys=${JSON.stringify(keys)})`);
    // deleteChatRecord reports SUCCESS via the 'chat.deleted' toast; a
    // storage failure would surface the dirty-status toast instead — assert
    // the success toast text appeared and the dirty text never did.
    const dirtyText = '未能完成清理';
    await until(async () => {
      const toasts = await r.page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((el) => el.textContent || ''));
      return toasts.some((t) => t.includes('已删除') || t.toLowerCase().includes('deleted')) || null;
    }, 'R delete success toast', 8000);
    await sleep(200);
    const toasts2 = await r.page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((el) => el.textContent || ''));
    assert(!toasts2.some((t) => t.includes(dirtyText)), `R delete surfaced dirty status toast: ${JSON.stringify(toasts2)}`);
  }

  // R leaves and clears, then re-enters: donors S/D replay history — the
  // deleted file must NOT resurrect even under the donors' own record ids,
  // while the text still replays (only the deleted record is excluded).
  await r.page.locator('#leaveRoomBtn').click();
  await sleep(1200);
  // Clear while home (fresh ctx) is a no-op for durability; clearing the
  // retained entry happens on re-entry instead. Verify room B isolation
  // and tombstone persistence on the durable entry directly.
  {
    const persisted = await readRoomEntry(r.page, roomA);
    assert(persisted && Array.isArray(persisted.records) && persisted.records.length >= 1,
      `R room A durable entry must keep its remaining record (records=${JSON.stringify(persisted && persisted.records && persisted.records.length)})`);
    assert(Array.isArray(persisted.exclusions) && persisted.exclusions.some((e) => e.aid),
      `R room A entry must hold an aid tombstone after delete (exclusions=${JSON.stringify(persisted.exclusions)})`);
  }
  // Re-enter: replay pulls text1 again but never the deleted file.
  await enter(r.page, url('file', roomA), null);
  await waitText(r.page, text1, 1, 'text replays after re-entry');
  await sleep(3000); // bounded replay window; a resurrecting card would land here
  assert((await r.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).count()) === 0,
    'deleted file resurrected from donor replay under a donor record id');
  const rTexts = await texts(r.page);
  assert(!rTexts.some((t) => t.includes(`receipt-${TOK}`)), 'deleted file caption must not replay after the record was excluded');

  // Room-scoped byte cleanup: send an old text and file in room B (R joined
  // by S so a chatCapable file lane exists), then clear room B — its bytes
  // row must go while room A's donors' rows are untouched.
  await enter(r.page, url('push', roomB), null);
  await enter(s.page, url('view', roomB), names[0]);
  await waitNumber(r.page, '#peerCountLabel', 1, 'room B has one peer');
  await waitNumber(r.page, '#fileChannelStatus', 4, 'room B ready lanes');
  const bOldText = `roomB-old-${TOK}`;
  const bPeerAfterClearText = `roomB-peer-after-clear-${TOK}`;
  const bPostClearText = `roomB-post-clear-${TOK}`;
  await send(r.page, bOldText);
  await waitText(r.page, bOldText, 1, 'room B old text sent');
  await waitText(s.page, bOldText, 1, 'room B old text reaches donor');
  const bFile = `roomB-${TOK}.bin`;
  await r.page.setInputFiles('#chatFileInput', { name: bFile, mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024, 7) });
  await r.page.locator('#chatList .chat-msg').filter({ hasText: bFile }).first().waitFor({ state: 'visible', timeout: 20000 });
  await sleep(1500); // byte and record persistence settle
  await s.page.locator('#leaveRoomBtn').click();
  await waitNumber(r.page, '#peerCountLabel', 0, 'room B sender left');
  await sleep(600);
  const persistedBeforeClear = await readRoomEntry(r.page, roomB);
  const bOldRecord = persistedBeforeClear.records.find((rec) => rec.kind === 'text' && rec.text === bOldText);
  const bFileRecord = persistedBeforeClear.records.find((rec) => rec.kind === 'file' && rec.file && rec.file.name === bFile);
  assert(bOldRecord && bFileRecord && bFileRecord.file.aid,
    `room B must persist the old text and file before clear (records=${JSON.stringify(persistedBeforeClear.records)})`);
  {
    const keys = await readFileKeys(r.page);
    assert(keys.some((k) => k.startsWith(persistedBeforeClear.fp + '|')), `room B must retain its bytes row before clear (keys=${JSON.stringify(keys)})`);
  }
  await r.page.once('dialog', async (dd) => { try { await dd.accept(); } catch {} });
  await openRoomDetails(r.page);
  await r.page.locator('#chatClearBtn').click();
  await until(async () => (await r.page.locator('#chatList .chat-msg').count()) === 0 || null, 'room B cleared locally');
  await sleep(1000);
  {
    const persistedB = await readRoomEntry(r.page, roomB);
    const keys = await readFileKeys(r.page);
    assert(!keys.some((k) => k.startsWith(persistedB.fp + '|')), `room B clear must delete its bytes rows (keys=${JSON.stringify(keys)})`);
    assert(Array.isArray(persistedB.exclusions) && persistedB.exclusions.some((e) => e.id === bOldRecord.id)
      && persistedB.exclusions.some((e) => e.id === bFileRecord.id && e.aid === bFileRecord.file.aid),
      `room B clear must persist old record and aid tombstones (exclusions=${JSON.stringify(persistedB.exclusions)})`);
  }
  // Clear success state: 'chat.cleared' toast must have shown and the
  // dirty-status toast must never appear.
  await until(async () => {
    const toasts = await r.page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((el) => el.textContent || ''));
    return toasts.some((t) => t.includes('已清空') || t.toLowerCase().includes('cleared')) || null;
  }, 'room B clear success toast', 8000);
  {
    const toasts = await r.page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((el) => el.textContent || ''));
    assert(!toasts.some((t) => t.includes('未能完成清理')), `room B clear surfaced dirty status toast: ${JSON.stringify(toasts)}`);
  }
  // S rejoins as a donor after clear and sends a new peer record; R then
  // sends locally too, exercising persistChatRecordForSend before leave.
  await enter(s.page, url('view', roomB), null);
  await waitNumber(r.page, '#peerCountLabel', 1, 'room B donor rejoins after clear');
  await waitNumber(s.page, '#fileChannelStatus', 4, 'room B donor lanes after clear');
  await send(s.page, bPeerAfterClearText);
  await waitText(r.page, bPeerAfterClearText, 1, 'new peer text reaches clearer');
  await send(r.page, bPostClearText);
  await waitText(s.page, bPostClearText, 1, 'post-clear text reaches donor');
  await r.page.locator('#leaveRoomBtn').click();
  await waitNumber(s.page, '#peerCountLabel', 0, 'room B clearer leaves');
  await sleep(1200); // leave flush settles
  await enter(r.page, url('push', roomB), null);
  await waitNumber(r.page, '#peerCountLabel', 1, 'room B clearer re-enters');
  await waitNumber(r.page, '#fileChannelStatus', 4, 'room B re-entry lanes');
  await waitText(r.page, bPeerAfterClearText, 1, 'peer text survives re-entry');
  await waitText(r.page, bPostClearText, 1, 'post-clear text survives re-entry');
  await sleep(2500); // bounded donor replay window
  assert((await textCount(r.page, bOldText)) === 0, 'cleared room B text resurrected after re-entry');
  assert((await r.page.locator('#chatList .chat-msg').filter({ hasText: bFile }).count()) === 0,
    'cleared room B file resurrected after re-entry');
  {
    const persistedB = await readRoomEntry(r.page, roomB);
    const durableTexts = persistedB.records.filter((rec) => rec.kind === 'text').map((rec) => rec.text);
    assert(durableTexts.includes(bPeerAfterClearText) && durableTexts.includes(bPostClearText),
      `room B must retain both new texts (records=${JSON.stringify(persistedB.records)})`);
    assert(!durableTexts.includes(bOldText), `room B durable history resurrected cleared text (records=${JSON.stringify(persistedB.records)})`);
    assert(Array.isArray(persistedB.exclusions) && persistedB.exclusions.some((e) => e.id === bOldRecord.id)
      && persistedB.exclusions.some((e) => e.id === bFileRecord.id && e.aid === bFileRecord.file.aid),
      `room B leave/re-entry lost old tombstones (exclusions=${JSON.stringify(persistedB.exclusions)})`);
  }
  // Room-scoped cleanup must not touch the donor's other-room rows or its
  // own room A record and attachment copy.
  {
    const persistedS = await readRoomEntry(s.page, roomA);
    const sKeys = (await readFileKeys(s.page)).filter((k) => k.startsWith(persistedS.fp + '|'));
    assert(sKeys.length >= 1, `room B clear must not delete donor S's room A rows (keys=${JSON.stringify(sKeys)})`);
  }
  {
    const persistedS = await readRoomEntry(s.page, roomA);
    const sKeys = (await readFileKeys(s.page)).filter((k) => k.startsWith(persistedS.fp + '|'));
    assert(sKeys.length >= 1, `donor S must still retain its attachment bytes (keys=${JSON.stringify(sKeys)})`);
  }
  // D still has its file card (its copy untouched by R's delete/clear).
  await waitText(d.page, text1, 1, 'D keeps its text');
  assert((await d.page.locator('#chatList .chat-msg').filter({ hasText: fileName }).count()) === 1,
    "donor D lost its own copy when R deleted R's copy");

  // R is still in room B with S, and already has tombstones from its first
  // clear. A second clear races an accepted, partially delivered attachment.
  {
    const plain = `ordinary-${TOK}.bin`;
    const mid = `inflight-${TOK}.bin`;
    const next = `after-tail-${TOK}.bin`;
    const file = (name, buffer) => ({ name, buffer, mimeType: 'application/octet-stream' });
    const card = (page, name) => page.locator('#chatList .chat-msg', { hasText: name });
    const plainButton = r.page.locator('#transferList .transfer-item', { hasText: plain }).locator('[data-dl]');
    await s.page.setInputFiles('#fileInput', file(plain, Buffer.from('ordinary transfer')));
    // The transfer list lives in the closed-by-default details panel: open it
    // (real toggle) before any visibility wait or download click there.
    await openRoomDetails(r.page);
    await plainButton.waitFor({ state: 'visible' });

    // Deliver one real frame; queue the rest on the sender until after clear.
    // Holding file-done as well prevents its control-lane timer from racing
    // the test. No app state is read or written, and frames are not altered.
    await s.page.evaluate(() => {
      const send = RTCDataChannel.prototype.send;
      const tail = [];
      let first = true;
      RTCDataChannel.prototype.send = function (data) {
        if (/^file-\d+$/.test(this.label) && typeof data !== 'string') {
          if (first) { first = false; return send.call(this, data); }
          // Native send snapshots mutable buffers before returning.
          const frame = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
            : data instanceof ArrayBuffer ? data.slice(0) : data;
          tail.push([this, frame]);
          return;
        }
        if (this.label === 'ctrl' && typeof data === 'string' && data.includes('"file-done"') && JSON.parse(data).type === 'file-done') {
          tail.push([this, data]);
          return;
        }
        return send.call(this, data);
      };
      window.__tailGate = {
        tail,
        release() {
          RTCDataChannel.prototype.send = send;
          for (const [dc, data] of tail) send.call(dc, data);
          delete window.__tailGate;
        },
      };
    });
    try {
      await s.page.setInputFiles('#chatFileInput', file(mid, Buffer.alloc(256 * 1024 + 7, 5)));
      await s.page.waitForFunction(() => window.__tailGate.tail.some(([dc]) => /^file-\d+$/.test(dc.label)));
      await card(r.page, mid).waitFor({ state: 'visible' });
      const progress = r.page.locator('#transferList .transfer-item', { hasText: mid }).locator('[data-pct]');
      await until(async () => {
        const pct = (await progress.textContent({ timeout: 1000 }))?.match(/(\d+)\s*%/);
        return pct && +pct[1] > 0 && +pct[1] < 100;
      }, 'R received a partial attachment while S holds the real tail');
      r.page.once('dialog', (dialog) => dialog.accept());
      await openRoomDetails(r.page);
      await r.page.locator('#chatClearBtn').click();
      await card(r.page, mid).waitFor({ state: 'detached' });
    } finally {
      await s.page.evaluate(() => window.__tailGate.release());
    }

    // A second real attachment traverses the same lanes and commits on R.
    // This is the completion barrier for checking the released old tail.
    await s.page.setInputFiles('#chatFileInput', file(next, Buffer.from('post-clear bytes')));
    await card(r.page, next).locator('[data-chat-dl]').waitFor({ state: 'visible' });
    // Chat-card download buttons are not in the details panel; nothing to open here.
    const entry = await until(async () => {
      const e = await readRoomEntry(r.page, roomB);
      const rec = e?.records.find((x) => x.file?.name === next);
      return rec && (await readFileKeys(r.page)).includes(`${e.fp}|${rec.file.aid}`) && e;
    }, 'post-clear attachment metadata and bytes committed');
    const roomFileKeys = (await readFileKeys(r.page)).filter((key) => key.startsWith(entry.fp + '|'));
    assert(!entry.records.some((rec) => rec.file?.name === mid) && roomFileKeys.length === 1,
      'released tail persisted a cleared card or extra bytes beside the new attachment');
    assert(await card(r.page, mid).count() === 0
      && !(await r.page.locator('.transfer-item', { hasText: mid }).locator('[data-dl]').isVisible()),
      'cleared attachment returned as a card or downloadable transfer');
    assert(entry.exclusions.some((ex) => ex.id === bOldRecord.id)
      && entry.exclusions.some((ex) => ex.aid === bFileRecord.file.aid), 'later receive lost prior clear exclusions');
    await openRoomDetails(r.page);
    assert(await plainButton.isVisible(), 'chat clear removed the ordinary received file download');
    const [ordinaryDownload] = await Promise.all([
      r.page.waitForEvent('download', { predicate: (d) => d.suggestedFilename() === plain, timeout: 15000 }),
      plainButton.click(),
    ]);
    const hash = createHash('sha256');
    for await (const chunk of await ordinaryDownload.createReadStream()) hash.update(chunk);
    assert(hash.digest('hex') === sha256('ordinary transfer'), 'chat clear invalidated the ordinary file bytes');
    await send(r.page, `tail-finished-${TOK}`);
    await waitText(s.page, `tail-finished-${TOK}`, 1, 'clearer can send after the late tail');
    log('active-clear', 'PASS pre-clear receive dropped after tail; ordinary file, exclusions and new sends survived');
  }

  // Retention eviction vs the attachment lifecycle: trimming the oldest
  // records beyond the 200 cap must never release a LIVE receive transfer
  // (hist !== true, even though its bytes are durable). Its page download and
  // its IndexedDB row must both remain available; only a matching durable
  // HISTORICAL transfer whose record is already gone may be released.
  {
    const evictName = `evict-${TOK}.bin`;
    const evictBytes = Buffer.alloc(48 * 1024 + 11, 9);
    const evictHash = sha256(evictBytes);
    const evictCard = (page) => page.locator('#chatList .chat-msg').filter({ hasText: evictName }).first();
    await s.page.setInputFiles('#chatFileInput', { name: evictName, mimeType: 'application/octet-stream', buffer: evictBytes });
    await evictCard(r.page).locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 40000 });
    await sleep(1500); // receiver-side persistChatAttachmentBytes settles
    const seeded = await readRoomEntry(r.page, roomB);
    const seededRec = seeded.records.find((rec) => rec.file && rec.file.name === evictName);
    assert(seededRec && seededRec.file.aid, 'eviction fixture attachment record missing from the durable entry');
    const seededKeys = await readFileKeys(r.page);
    assert(seededKeys.includes(`${seeded.fp}|${seededRec.file.aid}`),
      `eviction fixture attachment bytes missing before eviction (keys=${JSON.stringify(seededKeys)})`);
    const beforeCount = await r.page.locator('#chatList .chat-msg').count();
    // Local sends fan out to S and append on R; >200 records force the oldest
    // (the attachment card) out while its live receive transfer survives.
    await r.page.evaluate(({ n, prefix }) => {
      const input = document.getElementById('chatInput');
      const btn = document.getElementById('chatSendBtn');
      for (let i = 0; i < n; i++) {
        input.value = prefix + i;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        btn.click();
      }
    }, { n: 205, prefix: `evict-fill-${TOK}-` });
    await until(async () => (await r.page.locator('#chatList .chat-msg').count()) === 200
      || null, 'R retention cap reached after eviction burst', 45000);
    assert(await evictCard(r.page).count() === 0, 'evicted attachment card survived the >200-record trim');
    assert(await r.page.locator('#chatList .chat-msg').count() === 200,
      `retention cap exceeded after eviction burst (was ${beforeCount})`);
    const liveDl = r.page.locator('#transferList .transfer-item', { hasText: evictName }).locator('[data-dl]');
    await openRoomDetails(r.page);
    await liveDl.waitFor({ state: 'visible', timeout: 15000 });
    const [dl] = await Promise.all([
      r.page.waitForEvent('download', { predicate: (d) => d.suggestedFilename() === evictName, timeout: 20000 }),
      liveDl.click(),
    ]);
    const gotHash = createHash('sha256');
    for await (const chunk of await dl.createReadStream()) gotHash.update(chunk);
    assert(gotHash.digest('hex') === evictHash, 'record eviction destroyed the live attachment download bytes');
    const afterKeys = await readFileKeys(r.page);
    assert(afterKeys.includes(`${seeded.fp}|${seededRec.file.aid}`),
      'record eviction deleted the durable attachment byte row (IDB must remain the source)');
    await waitText(s.page, `evict-fill-${TOK}-204`, 1, 'eviction burst reached the donor');
    log('eviction', 'PASS live attachment transfer + IDB bytes survive >200-record eviction; download still works');
  }

  // Legacy IndexedDB migration races a load-boundary clear and live messages.
  // Seed the durable entry through browser WebCrypto/IDB, then exercise the
  // real hashchange and send/clear controls before the room context exists.
  {
    const legacy = await createPage();
    const legacyRoom = `legacy-migration-${TOK}`;
    const legacyText = `legacy-kept-${TOK}`;
    const temporaryText = `legacy-cleared-${TOK}`;
    const postClearText = `legacy-post-clear-${TOK}`;
    const excludedText = `legacy-excluded-${TOK}`;
    const excludedFileCaption = `legacy-file-excluded-${TOK}`;
    const excludedFileName = `legacy-excluded-${TOK}.bin`;
    const validId = `legacy-valid-${TOK}`;
    const excludedTextId = `legacy-text-id-${TOK}`;
    const excludedFileId = `legacy-file-copy-${TOK}`;
    const fileTombstoneId = `legacy-file-tomb-${TOK}`;
    const excludedAid = `legacy-aid-${TOK}`;
    // Create the v1 database before the production homepage can open and
    // upgrade it. The app then runs unmodified against this same origin.
    const seedUrl = `${baseUrl}?legacy-seed`;
    await legacy.page.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
    await legacy.page.goto(seedUrl);
    const seed = await readRoomEntry(legacy.page, legacyRoom, {
      expiresAt: 0,
      records: [
        { id: validId, from: 'legacy-peer', fromShort: 'legacy', name: 'Legacy', text: legacyText, ts: Date.now() - 2000, kind: 'text', file: null, mine: false, read: false },
        { id: excludedTextId, from: 'legacy-peer', fromShort: 'legacy', name: 'Legacy', text: excludedText, ts: Date.now() - 1500, kind: 'text', file: null, mine: false, read: false },
        { id: excludedFileId, from: 'legacy-peer', fromShort: 'legacy', name: 'Legacy', text: excludedFileCaption, ts: Date.now() - 1000, kind: 'file', file: { aid: excludedAid, name: excludedFileName, size: 12, mime: 'application/octet-stream' }, mine: false, read: false },
      ],
      exclusions: [
        { id: excludedTextId, ts: Date.now() - 500 },
        { id: fileTombstoneId, ts: Date.now() - 400, aid: excludedAid },
      ],
    });
    assert(seed && seed.expiresAt === 0 && !seed.sidecar, 'legacy seed must have a zero deadline and no expiry sidecar');
    // Retained attachment bytes for THIS room: the clear must remove them.
    await legacy.page.evaluate(async (key) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').put({ at: Date.now(), total: 12, senderAttested: false, chunks: [] }, key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, `${seed.fp}|${excludedAid}`);
    // The room URL below is an embedded engine URL (?embed=1) and embedMode
    // is fixed at load: boot the app on that route so the hashchange enters
    // the room directly instead of joining a shell iframe this page cannot
    // drive. The v1 DB seeded above is same-origin either way.
    await legacy.page.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await legacy.page.locator('#chatInput').waitFor({ state: 'attached', timeout: 30000 });
    legacy.page.once('dialog', async (dialog) => { await dialog.accept(); });
    const { temporaryId, postClearId } = await legacy.page.evaluate(({ roomUrl, temporaryText, postClearText }) => {
      history.replaceState(null, '', roomUrl);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      const input = document.querySelector('#chatInput');
      const send = (text) => {
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#chatSendBtn').click();
        const row = Array.from(document.querySelectorAll('#chatList .chat-msg'))
          .find((el) => (el.querySelector('.chat-text')?.textContent || '') === text);
        if (!row) throw new Error('send did not render its chat row');
        return row.dataset.chatId;
      };
      const temporaryId = send(temporaryText);
      document.querySelector('#chatClearBtn').click();
      if (document.querySelectorAll('#chatList .chat-msg').length) throw new Error('clear did not synchronously remove the pre-context message');
      const postClearId = send(postClearText);
      return { temporaryId, postClearId };
    }, { roomUrl: `${baseUrl}?embed=1#push=${encodeURIComponent(legacyRoom)}&signal=manual`, temporaryText, postClearText });
    assert(temporaryId && postClearId && temporaryId !== postClearId, 'load-boundary messages must have distinct DOM record ids');
    // Clear contract (all entry formats, zero-deadline legacy included): a
    // clear that lands before the room context exists wipes the room's PRIOR
    // durable history and attachment bytes and tombstones the records; only
    // messages sent AFTER the clear survive. The zero-deadline seeded entry
    // must therefore NOT be migrated back into the cleared room.
    await until(() => legacy.page.evaluate((txt) =>
      Array.from(document.querySelectorAll('#chatList .chat-text'), (el) => el.textContent || '').includes(txt), postClearText),
      'post-clear text renders after the pre-context clear', 30000);
    const migrated = await until(async () => {
      const entry = await readRoomEntry(legacy.page, legacyRoom);
      if (!entry || !(entry.expiresAt > 0) || !Array.isArray(entry.records)) return null;
      const texts = entry.records.filter((rec) => rec.kind === 'text').map((rec) => rec.text);
      const exclusions = Array.isArray(entry.exclusions) ? entry.exclusions : [];
      return texts.length === 1 && texts[0] === postClearText
        && exclusions.some((x) => x && x.id === validId) ? entry : null;
    }, 'pre-context clear wipes the zero-deadline entry and keeps only post-clear text', 30000);
    const visibleRows = await legacy.page.evaluate(() => Array.from(document.querySelectorAll('#chatList .chat-msg'), (row) => ({
      id: row.dataset.chatId,
      text: row.querySelector('.chat-text')?.textContent || '',
      file: row.querySelector('.chat-file-meta')?.textContent || '',
    })));
    assert(!visibleRows.some((row) => row.id === validId || row.id === excludedTextId || row.id === excludedFileId),
      `cleared/excluded legacy rows rendered: ${JSON.stringify(visibleRows)}`);
    assert(!visibleRows.some((row) => [legacyText, temporaryText, excludedText, excludedFileCaption].includes(row.text)),
      `cleared legacy text rendered: ${JSON.stringify(visibleRows)}`);
    assert(!visibleRows.some((row) => row.file.includes(excludedFileName)), `excluded legacy file card rendered: ${JSON.stringify(visibleRows)}`);
    assert(visibleRows.some((row) => row.text === postClearText), `post-clear text missing from the UI (${JSON.stringify(visibleRows)})`);
    const now = Date.now();
    const retentionMs = 48 * 60 * 60 * 1000;
    assert(migrated.expiresAt >= now + retentionMs - 60000 && migrated.expiresAt <= now + retentionMs,
      `cleared room entry must carry a fresh 48h deadline (expiresAt=${migrated.expiresAt}, now=${now})`);
    assert(migrated.sidecar && migrated.sidecar.expiresAt === migrated.expiresAt,
      `cleared room entry must write the matching expiry sidecar (entry=${migrated.expiresAt}, sidecar=${JSON.stringify(migrated.sidecar)})`);
    const migratedTexts = migrated.records.filter((rec) => rec.kind === 'text').map((rec) => rec.text);
    assert(migrated.records.some((rec) => rec.id === postClearId),
      `post-clear live text must persist (records=${JSON.stringify(migrated.records)})`);
    assert(!migrated.records.some((rec) => rec.id === validId || rec.id === temporaryId || rec.id === excludedTextId || rec.id === excludedFileId)
      && !migrated.records.some((rec) => rec.file && rec.file.aid === excludedAid)
      && !migratedTexts.includes(legacyText) && !migratedTexts.includes(temporaryText)
      && !migratedTexts.includes(excludedText) && !migratedTexts.includes(excludedFileCaption),
      `clear must not persist prior durable or excluded records (records=${JSON.stringify(migrated.records)})`);
    assert(Array.isArray(migrated.exclusions)
      && migrated.exclusions.some((entry) => entry.id === validId)
      && migrated.exclusions.some((entry) => entry.id === excludedTextId)
      && migrated.exclusions.some((entry) => entry.id === fileTombstoneId && entry.aid === excludedAid)
      && migrated.exclusions.some((entry) => entry.id === excludedFileId && entry.aid === excludedAid)
      && migrated.exclusions.some((entry) => entry.id === temporaryId)
      && !migrated.exclusions.some((entry) => entry.id === postClearId),
      `clear must tombstone prior/seeded records and keep post-clear ids live (exclusions=${JSON.stringify(migrated.exclusions)})`);
    const legacyKeys = await readFileKeys(legacy.page);
    assert(!legacyKeys.some((k) => k.startsWith(seed.fp + '|')),
      `clear must remove the room's retained attachment byte rows (keys=${JSON.stringify(legacyKeys)})`);
    // Post-clear message survives leave + re-entry; cleared legacy history must not revive.
    await legacy.page.click('#leaveRoomBtn');
    await legacy.page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(legacyRoom)}&signal=manual`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await legacy.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await until(() => legacy.page.evaluate((txt) =>
      Array.from(document.querySelectorAll('#chatList .chat-text'), (el) => el.textContent || '').includes(txt), postClearText),
      'post-clear text survives leave/re-entry', 30000);
    const legacyReloadVisible = await legacy.page.evaluate(() => Array.from(document.querySelectorAll('#chatList .chat-text'), (el) => el.textContent || ''));
    assert(!legacyReloadVisible.includes(legacyText),
      `cleared legacy text revived after leave/re-entry (visible=${JSON.stringify(legacyReloadVisible)})`);
    await legacy.close();
    log('legacy-migration', 'PASS pre-context clear wipes the zero-deadline entry and tombstones prior ids');
  }

  // Pure zero-deadline migration WITHOUT a clear: entering an unmigrated room
  // still preserves eligible history, drops seeded exclusions, and refreshes
  // the room deadline + sidecar. (Migration is an ACCESS-path contract and
  // must not be confused with clear-survival.)
  {
    const mig = await createPage();
    const migRoom = `legacy-noclear-${TOK}`;
    const migKeepId = `mig-keep-${TOK}`;
    const migKeepText = `mig-kept-${TOK}`;
    const migExcludedId = `mig-excluded-${TOK}`;
    const migExcludedText = `mig-excluded-text-${TOK}`;
    const seedUrl = `${baseUrl}?mig-seed`;
    await mig.page.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
    await mig.page.goto(seedUrl);
    await readRoomEntry(mig.page, migRoom, {
      expiresAt: 0,
      records: [
        { id: migKeepId, from: 'legacy-peer', fromShort: 'legacy', name: 'Legacy', text: migKeepText, ts: Date.now() - 2000, kind: 'text', file: null, mine: false, read: false },
        { id: migExcludedId, from: 'legacy-peer', fromShort: 'legacy', name: 'Legacy', text: migExcludedText, ts: Date.now() - 1000, kind: 'text', file: null, mine: false, read: false },
      ],
      exclusions: [{ id: migExcludedId, ts: Date.now() - 500 }],
    });
    await mig.page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(migRoom)}&signal=manual`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await mig.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await until(() => mig.page.evaluate((txt) =>
      Array.from(document.querySelectorAll('#chatList .chat-text'), (el) => el.textContent || '').includes(txt), migKeepText),
      'unmigrated room renders eligible history on access', 30000);
    const migrated = await until(async () => {
      const entry = await readRoomEntry(mig.page, migRoom);
      if (!entry || !(entry.expiresAt > 0) || !Array.isArray(entry.records)) return null;
      const ids = entry.records.map((rec) => rec.id);
      const exclusions = Array.isArray(entry.exclusions) ? entry.exclusions : [];
      return ids.includes(migKeepId) && !ids.includes(migExcludedId)
        && exclusions.some((x) => x && x.id === migExcludedId) ? entry : null;
    }, 'zero-deadline entry migrates on access without a clear', 30000);
    const migVisible = await mig.page.evaluate(() => Array.from(document.querySelectorAll('#chatList .chat-text'), (el) => el.textContent || ''));
    assert(migVisible.includes(migKeepText) && !migVisible.includes(migExcludedText),
      `migration without a clear must keep eligible history only (visible=${JSON.stringify(migVisible)})`);
    assert(migrated.sidecar && migrated.sidecar.expiresAt === migrated.expiresAt,
      'migration without a clear must write the matching expiry sidecar');
    await mig.close();
    log('legacy-migration-no-clear', 'PASS zero-deadline entry migrates on access without a clear');
  }

  // Clear during the initial room load, while state.chatRoomCtx is still null.
  // Gate: wrap WebCrypto deriveKey and hold only the room-material derivation
  // ('v-donz-si/chat-idb-entry/v3' is its sole call site), so the load is
  // provably suspended between openChatDb and adopting its context. Existing
  // encrypted attachment bytes for the room must be removed by that clear and
  // stay removed after the load settles and after a full reload.
  {
    const slow = await createPage();
    const slowRoom = `load-clear-${TOK}`;
    const otherRoom = `load-clear-other-${TOK}`;
    const seedId = `slow-file-${TOK}`;
    const seedAid = `slow_aid_${TOK}`;
    const otherAid = `other_aid_${TOK}`;
    const seedUrl = `${baseUrl}?slow-seed`;
    await slow.page.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
    await slow.page.goto(seedUrl);
    const seeded = await readRoomEntry(slow.page, slowRoom, {
      expiresAt: Date.now() + 48 * 60 * 60 * 1000,
      records: [
        { id: seedId, from: 'slow-peer', fromShort: 'slow', name: 'Slow', text: `slow-caption-${TOK}`, ts: Date.now() - 1000, kind: 'file', file: { aid: seedAid, name: `slow-${TOK}.bin`, size: 32, mime: 'application/octet-stream' }, mine: false, read: false },
      ],
      exclusions: [],
    });
    const other = await readRoomEntry(slow.page, otherRoom, { expiresAt: Date.now() + 48 * 60 * 60 * 1000, records: [], exclusions: [] });
    assert(seeded && seeded.fp && other && other.fp, 'slow-load room entries must seed');
    await slow.page.evaluate(async ({ rows }) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction('files', 'readwrite');
          const store = tx.objectStore('files');
          for (const [key, total] of rows) store.put({ at: Date.now(), total, senderAttested: false, chunks: [] }, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    }, { rows: [[`${seeded.fp}|${seedAid}`, 32], [`${other.fp}|${otherAid}`, 4]] });
    let keys = await readFileKeys(slow.page);
    assert(keys.includes(`${seeded.fp}|${seedAid}`) && keys.includes(`${other.fp}|${otherAid}`),
      `slow-load fixture attachment rows must exist (keys=${JSON.stringify(keys)})`);
    // Gate the room-material derivation of the next page load. The app's
    // deriveChatRoomMaterial is the only caller using this info string, so a
    // hit proves the load is past openChatDb and before ctx adoption.
    await slow.page.addInitScript(() => {
      if (localStorage.getItem('__chatGateDisabled')) return;
      const orig = SubtleCrypto.prototype.deriveKey;
      const dec = new TextDecoder();
      const gate = { hits: 0, released: false };
      let resolveGate;
      gate.promise = new Promise((resolve) => { resolveGate = resolve; });
      window.__chatGate = gate;
      window.__chatGateRelease = () => { gate.released = true; resolveGate(); };
      SubtleCrypto.prototype.deriveKey = function (algorithm, ...rest) {
        const info = algorithm && algorithm.info;
        if (!gate.released && info && info.byteLength
          && dec.decode(new Uint8Array(info)) === 'v-donz-si/chat-idb-entry/v3') {
          gate.hits++;
          return gate.promise.then(() => orig.call(this, algorithm, ...rest));
        }
        return orig.call(this, algorithm, ...rest);
      };
    });
    const roomUrl = `${baseUrl}?embed=1#push=${encodeURIComponent(slowRoom)}&signal=manual`;
    await slow.page.goto(roomUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await slow.page.waitForFunction(() => window.__chatGate && window.__chatGate.hits >= 1, null, { timeout: 15000 });
    // The load is now suspended before it adopts its context (chatRoomCtx is
    // still null). Clear has no records to confirm and must do the durable
    // work itself; its own derivation also queues on the gate, so release
    // right after the click.
    await openRoomDetails(slow.page);
    await slow.page.evaluate(() => { document.querySelector('#chatClearBtn').click(); });
    await slow.page.evaluate(() => {
      localStorage.setItem('__chatGateDisabled', '1');
      window.__chatGateRelease();
    });
    await until(async () => {
      const toasts = await slow.page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((el) => el.textContent || ''));
      const status = (await slow.page.textContent('#chatStatus')) || '';
      return toasts.some((t) => t.includes('已清空') || t.toLowerCase().includes('cleared')) || status.includes('已清空') || null;
    }, 'load-boundary clear success', 15000);
    await until(async () => {
      const status = (await slow.page.textContent('#chatStatus')) || '';
      return !status.includes('正在读取本机历史') || null;
    }, 'slow-load settles after release', 20000);
    await sleep(1500);
    keys = await readFileKeys(slow.page);
    assert(!keys.some((k) => k.startsWith(seeded.fp + '|')),
      `load-boundary clear must remove the room's attachment bytes (keys=${JSON.stringify(keys)})`);
    assert(keys.includes(`${other.fp}|${otherAid}`),
      `load-boundary clear must not touch another room's attachment bytes (keys=${JSON.stringify(keys)})`);
    const cleared = await readRoomEntry(slow.page, slowRoom);
    assert(cleared && Array.isArray(cleared.records) && cleared.records.length === 0,
      `load-boundary clear must persist an empty record set (records=${JSON.stringify(cleared && cleared.records)})`);
    assert(Array.isArray(cleared.exclusions) && cleared.exclusions.some((e) => e.id === seedId && e.aid === seedAid),
      `load-boundary clear must tombstone the seeded record id and aid (exclusions=${JSON.stringify(cleared.exclusions)})`);
    assert((await slow.page.locator('#chatList .chat-msg').count()) === 0, 'cleared history must not render after the load settles');
    // Full reload without the gate: nothing may recreate the row or the card.
    await slow.page.goto(roomUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await slow.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await sleep(2000);
    keys = await readFileKeys(slow.page);
    assert(!keys.some((k) => k.startsWith(seeded.fp + '|')),
      `attachment bytes must stay removed after reload (keys=${JSON.stringify(keys)})`);
    assert((await slow.page.locator('#chatList .chat-msg').count()) === 0, 'cleared history revived after reload');
    await slow.close();
    log('load-boundary-clear', 'PASS clear during the initial room-material load removes and keeps removed the room attachment bytes');
  }
  // Authorized pre-context clear completed ACROSS a room switch: clear while
  // the room-material derivation is held, send one post-clear message, switch
  // to room B BEFORE releasing the derivation, then release. The clear must
  // still durably remove A's pre-clear ids/bytes, keep the post-clear message,
  // and leave B untouched (same page: hashchange switch, no navigation).
  {
    const sw = await createPage();
    const swRoomA = `switch-clear-a-${TOK}`;
    const swRoomB = `switch-clear-b-${TOK}`;
    const swOldId = `switch-old-${TOK}`;
    const swOldAid = `switch_old_${TOK}`;
    const swOldText = `switch-old-text-${TOK}`;
    const swPostText = `switch-post-${TOK}`;
    const swBId = `switch-b-${TOK}`;
    const swBText = `switch-b-text-${TOK}`;
    const swBAid = `switch_b_${TOK}`;
    const swSeedUrl = `${baseUrl}?switch-seed`;
    await sw.page.route(swSeedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
    await sw.page.goto(swSeedUrl);
    const swA = await readRoomEntry(sw.page, swRoomA, {
      expiresAt: Date.now() + 3600000,
      records: [{ id: swOldId, from: 'p', fromShort: 'p', name: 'P', text: swOldText, ts: Date.now() - 1000, kind: 'file', file: { aid: swOldAid, name: `switch-old-${TOK}.bin`, size: 4, mime: 'application/octet-stream' }, mine: false, read: false }],
      exclusions: [],
    });
    const swB = await readRoomEntry(sw.page, swRoomB, {
      expiresAt: Date.now() + 3600000,
      records: [{ id: swBId, from: 'p', fromShort: 'p', name: 'P', text: swBText, ts: Date.now() - 900, kind: 'text', file: null, mine: false, read: false }],
      exclusions: [],
    });
    assert(swA && swA.fp && swB && swB.fp, 'switch-clear fixtures must seed');
    await sw.page.evaluate(async ({ rows }) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('v_donz_si_chat_v3');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('files', 'readwrite');
        for (const [key] of rows) tx.objectStore('files').put({ at: Date.now(), total: 4, senderAttested: false, chunks: [] }, key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, { rows: [[`${swA.fp}|${swOldAid}`], [`${swB.fp}|${swBAid}`]] });
    await sw.page.addInitScript(() => {
      if (localStorage.getItem('__switchGateDisabled')) return;
      const orig = SubtleCrypto.prototype.deriveKey;
      const dec = new TextDecoder();
      const gate = { hits: 0, released: false };
      let resolveGate;
      gate.promise = new Promise((resolve) => { resolveGate = resolve; });
      window.__switchGate = gate;
      window.__switchGateRelease = () => { gate.released = true; resolveGate(); };
      SubtleCrypto.prototype.deriveKey = function (algorithm, ...rest) {
        const info = algorithm && algorithm.info;
        if (!gate.released && info && info.byteLength
          && dec.decode(new Uint8Array(info)) === 'v-donz-si/chat-idb-entry/v3') {
          gate.hits++;
          return gate.promise.then(() => orig.call(this, algorithm, ...rest));
        }
        return orig.call(this, algorithm, ...rest);
      };
    });
    const swUrlA = `${baseUrl}?embed=1#push=${encodeURIComponent(swRoomA)}&signal=manual`;
    const swUrlB = `${baseUrl}?embed=1#push=${encodeURIComponent(swRoomB)}&signal=manual`;
    await sw.page.goto(swUrlA, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sw.page.waitForFunction(() => window.__switchGate && window.__switchGate.hits >= 1, null, { timeout: 15000 });
    await sw.page.evaluate(({ urlB, text }) => {
      document.querySelector('#chatClearBtn').click();
      const input = document.querySelector('#chatInput');
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#chatSendBtn').click();
      history.replaceState(null, '', urlB);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      localStorage.setItem('__switchGateDisabled', '1');
      window.__switchGateRelease();
    }, { urlB: swUrlB, text: swPostText });
    // Room B must load normally and stay untouched.
    await sw.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await until(() => sw.page.evaluate((txt) => (document.getElementById('chatList')?.textContent || '').includes(txt), swBText),
      'room B history renders after the switch', 30000);
    const swBVisible = await sw.page.evaluate(() => document.getElementById('chatList')?.textContent || '');
    assert(!swBVisible.includes(swPostText), 'room A post-clear text leaked into room B');
    // The authorized clear must have committed for room A despite the switch.
    await until(async () => {
      const e = await readRoomEntry(sw.page, swRoomA);
      if (!e || !Array.isArray(e.records)) return null;
      const ex = Array.isArray(e.exclusions) ? e.exclusions : [];
      return e.records.some((r) => r.text === swPostText) && !e.records.some((r) => r.id === swOldId)
        && ex.some((x) => x && x.id === swOldId) ? e : null;
    }, 'switched-room clear committed for the captured room', 30000);
    const swKeys = await readFileKeys(sw.page);
    assert(!swKeys.some((k) => k.startsWith(swA.fp + '|')),
      `captured room attachment bytes survived the switched clear (keys=${JSON.stringify(swKeys)})`);
    assert(swKeys.includes(`${swB.fp}|${swBAid}`), 'other room attachment bytes were touched by the switched clear');
    const swBEntry = await readRoomEntry(sw.page, swRoomB);
    assert(swBEntry && swBEntry.records.some((r) => r.id === swBId) && !swBEntry.records.some((r) => r.text === swPostText),
      `room B durable history was altered (${JSON.stringify(swBEntry && swBEntry.records)})`);
    // Re-enter A: only the post-clear message remains.
    await sw.page.evaluate((urlA) => {
      history.replaceState(null, '', urlA);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }, swUrlA);
    await until(() => sw.page.evaluate((txt) => (document.getElementById('chatList')?.textContent || '').includes(txt), swPostText),
      'post-clear text survives switching back to the cleared room', 30000);
    const swAVisible = await sw.page.evaluate(() => document.getElementById('chatList')?.textContent || '');
    assert(!swAVisible.includes(swOldText), `cleared room revived its old text after re-entry (${JSON.stringify(swAVisible)})`);
    await sw.close();
    log('clear-then-switch', 'PASS authorized pre-context clear committed for the captured room across an immediate switch; other room untouched');
  }

  log('result', 'PASS tombstone/byte-cleanup regression');
  }
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
  process.exitCode = 1;
} finally {
  process.exit(ok ? 0 : 1);
}
