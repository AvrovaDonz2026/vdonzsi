// tests/storage.e2e.mjs — storage-only durable-history regressions for
// Chromium AND Firefox (no WebRTC, no media, no 48h sleeps):
//
//   1. Expired positive entry: a sealed room entry with a PAST expiresAt
//      sidecar loses its msgs entry, its sidecar AND every filePc bytes row
//      of that room at startup; another live room's rows survive untouched.
//   2. Zero/missing migration: an entry with expiresAt 0 or no sidecar is
//      UNMIGRATED legacy data and must NOT be pruned at startup.
//   3. Live over-cap prune: entering a room whose sealed entry holds more
//      than the per-room record cap trims it to the newest cap on load while
//      that room's attachment bytes survive (live room policy).
//   4. Cross-tab freshness: a second tab's startup prune is visible from the
//      first tab's IndexedDB view (one shared origin store, no sleeps).
//
// Everything is seeded/read through the app's PUBLIC storage format
// (WebCrypto HKDF/AES-GCM + IndexedDB, same labels as app.js) and observed
// through the app's own startup path. No app internals are called.
//
// Local only. Run from tests/: npm run test:storage (needs both browsers:
//   npx playwright install chromium firefox)

import { chromium, firefox } from 'playwright';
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
const assert = (c, m) => { if (!c) throw new Error(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      if (url.pathname === '/__seed.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<!DOCTYPE html><title>seed</title>');
      }
      const allowed = rel === '/index.html' || rel === '/i18n.js' || rel === '/signaling.js'
        || rel === '/manual-code.js' || rel === '/file-transfer.js' || rel === '/app.js' || rel === '/styles.css' || rel.startsWith('/vendor/');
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

// Minimal local Nostr relay: answers every subscription with EOSE. Enough
// for the room-entry path to open its signaling socket locally.
function startRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      if (Array.isArray(msg) && msg[0] === 'REQ') { try { ws.send(JSON.stringify(['EOSE', String(msg[1] || '')])); } catch {} }
    });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({ wss, port: wss.address().port })));
}

// Page-side helpers built from the app's public storage format. This
// function is stringified into the page, so it must stay self-contained.
function storageHelpers() {
  const enc = new TextEncoder();
  const derive = async (token) => {
    const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
      prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
    const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
    return { key, fp };
  };
  const seal = async (key, obj) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    const merged = new Uint8Array(12 + ct.length);
    merged.set(iv, 0); merged.set(ct, 12);
    return merged;
  };
  const open = async (key, bytes) => {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    return JSON.parse(new TextDecoder().decode(plain));
  };
  // Open at the CURRENT version (no fixed number): a version bump by the app
  // upgrades in place. onupgradeneeded still creates the stores on a fresh
  // origin. To seed the OLD v1 schema first (real upgrade test), call
  // openDb(1) once on a clean profile before the app is visited.
  const openDb = (version) => new Promise((resolve, reject) => {
    const req = version ? indexedDB.open('v_donz_si_chat_v3', version) : indexedDB.open('v_donz_si_chat_v3');
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs');
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const writeEntry = async (token, records, expiresAt, withSidecar) => {
    const { key, fp } = await derive(token);
    const bytes = await seal(key, { v: 3, expiresAt, records, exclusions: [] });
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('msgs', 'readwrite');
      tx.objectStore('msgs').put(bytes, fp);
      if (withSidecar) tx.objectStore('msgs').put({ expiresAt }, 'expiry|' + fp);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    db.close();
  };
  const writeFileRow = async (token, aid, bytesLen) => {
    const { key, fp } = await derive(token);
    const plain = new Uint8Array(bytesLen).fill(7);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
    const merged = new Uint8Array(12 + ct.length);
    merged.set(iv, 0); merged.set(ct, 12);
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put({ at: Date.now(), total: bytesLen, senderAttested: false, chunks: [merged] }, fp + '|' + aid);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    db.close();
  };
  const snapshot = async (tokens) => {
    const fps = {};
    for (const [name, tok] of Object.entries(tokens)) fps[name] = (await derive(tok)).fp;
    const db = await openDb();
    const data = await new Promise((resolve, reject) => {
      const tx = db.transaction(['msgs', 'files'], 'readonly');
      const msgKeys = tx.objectStore('msgs').getAllKeys();
      const msgVals = tx.objectStore('msgs').getAll();
      const fileKeys = tx.objectStore('files').getAllKeys();
      tx.oncomplete = () => resolve({ msgKeys: msgKeys.result.map(String), msgVals: msgVals.result, fileKeys: fileKeys.result.map(String) });
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    const out = {};
    for (const [name, fp] of Object.entries(fps)) {
      const idx = data.msgKeys.indexOf(fp);
      out[name] = {
        hasEntry: idx >= 0,
        hasSidecar: data.msgKeys.includes('expiry|' + fp),
        files: data.fileKeys.filter((k) => k.startsWith(fp + '|')).length,
      };
    }
    return out;
  };
  const readEntry = async (token) => {
    const { key, fp } = await derive(token);
    const db = await openDb();
    const bytes = await new Promise((resolve, reject) => {
      const tx = db.transaction('msgs', 'readonly');
      const req = tx.objectStore('msgs').get(fp);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return bytes ? open(key, bytes) : null;
  };
  return { derive, seal, open, openDb, writeEntry, writeFileRow, snapshot, readEntry };
}

function callHelpers(page, fn, arg) {
  const src = `(async () => { const h = (${storageHelpers.toString()})(); return (${fn.toString()})(h, ${JSON.stringify(arg)}); })()`;
  return page.evaluate(src);
}

async function poll(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(150);
  }
  throw new Error(`timeout: ${label} (last=${JSON.stringify(last)})`);
}

let ok = false;
const results = {};
const browsers = [];
let staticServer = null, wssHandle = null;
try {
  const stat = await startStaticServer();
  staticServer = stat.server;
  const relay = await startRelay();
  wssHandle = relay.wss;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;
  const relayUrl = `ws://127.0.0.1:${relay.port}`;

  // BOTH engines are required by default (CI installs Firefox for push/PR).
  // VDS_STORAGE_ENGINES is an explicit debug-only subset, never a silent skip.
  const wanted = process.env.VDS_STORAGE_ENGINES
    ? process.env.VDS_STORAGE_ENGINES.split(',').map((x) => x.trim()).filter(Boolean)
    : ['chromium', 'firefox'];
  const engines = [['chromium', chromium], ['firefox', firefox]].filter(([n]) => wanted.includes(n));
  assert(engines.length > 0, 'VDS_STORAGE_ENGINES selected no known engine');
  for (const [name, engine] of engines) {
    let browser;
    try {
      // Full Chromium (channel 'chromium'), matching the meeting/late-join/
      // signaling harnesses: CI installs with --no-shell, so the default
      // headless_shell lookup would not exist. Firefox keeps its defaults.
      browser = await engine.launch(name === 'chromium'
        ? { channel: 'chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] }
        : {});
    } catch (e) {
      // Required by default: a missing browser is a FAILURE, not a skip.
      throw new Error(`${name} unavailable (install it: npx playwright install ${name}): ${String(e && e.message || e).split('\n')[0]}`);
    }
    browsers.push(browser);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    // Keep every offsite request local/aborted; signaling uses the local relay.
    await context.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith('http://127.0.0.1')) return route.continue();
      return route.abort();
    });
    await context.addInitScript((url) => {
      try { localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify([url])); } catch {}
    }, relayUrl);
    const page = await context.newPage();
    page.on('pageerror', (e) => log(name + ':pageerror', String((e && e.message) || e)));
    const home = async (p) => {
      await p.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p.waitForSelector('#startPushBtn', { state: 'visible', timeout: 20000 });
    };

    // Legacy upgrade arm FIRST, on a clean profile: seed the OLD v1 schema
    // and rows BEFORE the app is ever visited, then let the real app open
    // upgrade the DB in place. Never pins the app to v1.
    {
      const upTok = `st-up-${TOK}`;
      const upAid = 'upaid1';
      // A fresh page starts at about:blank, which has no localhost origin:
      // WebCrypto/IndexedDB need a real same-origin document first.
      await page.goto(`${baseUrl}__seed.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      const seeded = await page.evaluate(async ({ tok, aid }) => {
        const enc = new TextEncoder();
        const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + tok), 'HKDF', false, ['deriveKey']);
        const key = await crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
          prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + tok));
        const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
        // OLD v1 schema exactly as the previous app created it.
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('v_donz_si_chat_v3', 1);
          req.onupgradeneeded = () => { req.result.createObjectStore('msgs'); req.result.createObjectStore('files'); };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ v: 3, expiresAt: Date.now() + 3600000, records: [{ id: 'u1', from: 'p', name: 'P', text: 'upgraded', ts: 5, kind: 'text' }, { id: 'u2', from: 'p', name: 'P', text: '', ts: 6, kind: 'file', file: { transferId: 'lg-up', aid, name: 'legacy.bin', size: 8, mime: 'application/octet-stream' } }], exclusions: [] }))));
        const merged = new Uint8Array(12 + ct.length); merged.set(iv, 0); merged.set(ct, 12);
        const plain = new Uint8Array(8).fill(5);
        const iv2 = crypto.getRandomValues(new Uint8Array(12));
        const ct2 = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv2 }, key, plain));
        const merged2 = new Uint8Array(12 + ct2.length); merged2.set(iv2, 0); merged2.set(ct2, 12);
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['msgs', 'files'], 'readwrite');
          tx.objectStore('msgs').put(merged, fp);
          tx.objectStore('msgs').put({ expiresAt: Date.now() + 3600000 }, 'expiry|' + fp);
          tx.objectStore('files').put({ at: Date.now(), total: 8, senderAttested: false, chunks: [merged2] }, fp + '|' + aid);
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
        });
        const out = { version: db.version, stores: Array.from(db.objectStoreNames) };
        // Close the v1 handle: with a tab still holding it open the app's
        // open would be blocked and never upgrade.
        db.close();
        return out;
      }, { tok: upTok, aid: upAid });
      assert(seeded.version === 1 && seeded.stores.includes('msgs') && seeded.stores.includes('files'),
        `${name} v1 schema seed failed: ${JSON.stringify(seeded)}`);
      // First app visit on this profile: the app's open must upgrade in place.
      await home(page);
      const upgraded = await page.evaluate(async ({ tok, aid }) => {
        const enc = new TextEncoder();
        const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + tok), 'HKDF', false, ['deriveKey']);
        const key = await crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-entry/v3') },
          prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + tok));
        const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('v_donz_si_chat_v3');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const out = await new Promise((resolve, reject) => {
          const tx = db.transaction(['msgs', 'files'], 'readonly');
          const entry = tx.objectStore('msgs').get(fp);
          const row = tx.objectStore('files').get(fp + '|' + aid);
          const fileStore = tx.objectStore('files');
          const indexes = Array.from(fileStore.indexNames);
          tx.oncomplete = () => resolve({ version: db.version, entry: entry.result, row: row.result, indexes });
          tx.onerror = () => reject(tx.error);
        });
        let plain = null;
        try {
          const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: out.entry.slice(0, 12) }, key, out.entry.slice(12));
          plain = JSON.parse(new TextDecoder().decode(plainBuf));
        } catch (_) { plain = null; }
        db.close();
        return { version: out.version, text: plain && plain.records && plain.records[0] && plain.records[0].text, hasRow: !!out.row, indexes: out.indexes };
      }, { tok: upTok, aid: upAid });
      // Required: the app's schema is v2 with the metadata-only files index.
      // If production is still v1 this arm fails loudly instead of skipping.
      assert(upgraded.version >= 2, `${name} app DB did not upgrade to v2 (got ${upgraded.version})`);
      assert(upgraded.text === 'upgraded' && upgraded.hasRow, `${name} v1 rows must survive the in-place upgrade: ${JSON.stringify(upgraded)}`);
      assert(upgraded.indexes.includes('atTotal'), `${name} v2 files store must expose the atTotal index: ${JSON.stringify(upgraded.indexes)}`);
      log(name, `v1 -> v${upgraded.version} in-place upgrade kept old rows (indexes=${JSON.stringify(upgraded.indexes)})`);
      // User-visible legacy attachment: the migrated card must become
      // available (Done + download button) from the retained bytes, without
      // any peer. The room is entered for real, then the card is read.
      await page.goto(`${baseUrl}#push=${encodeURIComponent(upTok)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      const legacyCard = await poll(async () => {
        const ok = await page.evaluate(() => {
          const card = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((el) =>
            Array.from(el.querySelectorAll('.chat-file-meta')).some((m) => (m.textContent || '').includes('legacy.bin')));
          if (!card) return null;
          const btn = card.querySelector('[data-chat-dl]');
          const status = card.querySelector('[data-chat-file-status]');
          const visible = !!btn && !btn.classList.contains('hidden') && btn.getClientRects().length > 0;
          return visible ? { status: status ? status.textContent || '' : '' } : null;
        });
        return ok;
      }, `${name} legacy attachment card becomes downloadable`, 30000);
      log(name, `legacy attachment available after upgrade: ${JSON.stringify(legacyCard)}`);
      // Click the real card download and verify the migrated v1 bytes are
      // actually decryptable at click time: the download must carry the
      // original legacy.bin filename and the exact seeded 8 bytes of value 5.
      {
        const card = page.locator('#chatList .chat-msg').filter({ hasText: 'legacy.bin' }).first();
        const [dl] = await Promise.all([
          page.waitForEvent('download', { timeout: 30000 }),
          card.locator('[data-chat-dl]').click(),
        ]);
        assert(dl.suggestedFilename() === 'legacy.bin', `${name} legacy download filename: ${dl.suggestedFilename()}`);
        const buf = await fs.readFile(await dl.path());
        assert(buf.length === 8 && buf.every((b) => b === 5), `${name} legacy attachment bytes wrong: len=${buf.length}`);
        log(name, 'legacy attachment download delivered legacy.bin with the exact seeded bytes');
      }
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#startPushBtn', { state: 'visible', timeout: 20000 });
    }

    const expired = `st-exp-${TOK}`;
    const live = `st-live-${TOK}`;
    const legacy = `st-leg-${TOK}`;
    const overcap = `st-cap-${TOK}`;
    const xtab = `st-x-${TOK}`;
    const tokens = { expired, live, legacy, overcap, xtab };

    // Seed: expired room (entry + past sidecar + 2 bytes rows), live room
    // (entry + future sidecar + 1 bytes row), legacy room (expiresAt 0, no
    // sidecar, 1 bytes row), over-cap room (205 records + future sidecar +
    // 1 bytes row).
    await callHelpers(page, async (h, t) => {
      await h.writeEntry(t.expired, [{ id: 'e1', from: 'p', name: 'P', text: 'expired', ts: 1, kind: 'text' }], Date.now() - 60000, true);
      await h.writeFileRow(t.expired, 'eaid1', 64);
      await h.writeFileRow(t.expired, 'eaid2', 64);
      await h.writeEntry(t.live, [{ id: 'l1', from: 'p', name: 'P', text: 'live', ts: 2, kind: 'text' }], Date.now() + 3600000, true);
      await h.writeFileRow(t.live, 'laid1', 64);
      await h.writeEntry(t.legacy, [{ id: 'g1', from: 'p', name: 'P', text: 'legacy', ts: 3, kind: 'text' }], 0, false);
      await h.writeFileRow(t.legacy, 'gaid1', 64);
      const recs = Array.from({ length: 205 }, (_, i) => ({ id: 'c' + i, from: 'p', name: 'P', text: 'cap-' + i, ts: 1000 + i, kind: 'text' }));
      await h.writeEntry(t.overcap, recs, Date.now() + 3600000, true);
      await h.writeFileRow(t.overcap, 'caid1', 64);
    }, tokens);

    // Startup prune runs on the NEXT app start.
    await home(page);
    {
      const done = await poll(async () => {
        const snap = await callHelpers(page, async (h, t) => h.snapshot(t), tokens);
        return !snap.expired.hasEntry && !snap.expired.hasSidecar && snap.expired.files === 0 ? snap : null;
      }, `${name} expired room pruned at startup`);
      assert(done.live.hasEntry && done.live.hasSidecar && done.live.files === 1,
        `${name} live room must survive the startup prune: ${JSON.stringify(done.live)}`);
      assert(done.legacy.hasEntry && !done.legacy.hasSidecar && done.legacy.files === 1,
        `${name} legacy zero-deadline entry must NOT be pruned at startup: ${JSON.stringify(done.legacy)}`);
      assert(done.overcap.hasEntry && done.overcap.files === 1, `${name} over-cap room seeded`);
      log(name, `startup prune: ${JSON.stringify({ expired: done.expired, live: done.live, legacy: done.legacy })}`);
    }

    // Live over-cap prune: enter the over-cap room (local relay only). On
    // load the room's entry is trimmed to the newest cap while its bytes row
    // survives (room-level expiry policy for the live room).
    await page.goto(`${baseUrl}#push=${encodeURIComponent(overcap)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
    {
      const entry = await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.overcap), tokens);
        return e && Array.isArray(e.records) && e.records.length <= 200 ? e : null;
      }, `${name} over-cap entry trimmed on load`);
      const snap = await callHelpers(page, async (h, t) => h.snapshot(t), tokens);
      assert(entry.records.some((r) => r.id === 'c204') && !entry.records.some((r) => r.id === 'c0'),
        `${name} over-cap trim must keep the NEWEST records and drop the oldest`);
      assert(snap.overcap.files >= 1, `${name} live room attachment bytes must survive the over-cap prune`);
      log(name, `over-cap trimmed to ${entry.records.length} while bytes survived`);
    }

    // Cross-tab freshness: seed an expired room, then open a SECOND tab in
    // the same context; its startup prune must be visible from this first
    // tab's IndexedDB view (shared origin store, bounded poll only).
    await home(page);
    await callHelpers(page, async (h, t) => {
      await h.writeEntry(t.xtab, [{ id: 'x1', from: 'p', name: 'P', text: 'x', ts: 4, kind: 'text' }], Date.now() - 60000, true);
      await h.writeFileRow(t.xtab, 'xaid1', 64);
    }, tokens);
    const pageB = await context.newPage();
    await home(pageB);
    {
      const snapA = await poll(async () => {
        const s = await callHelpers(page, async (h, t) => h.snapshot(t), tokens);
        return !s.xtab.hasEntry && !s.xtab.hasSidecar && s.xtab.files === 0 ? s : null;
      }, `${name} second tab's prune visible from the first tab`);
      assert(snapA.live.hasEntry, `${name} live room still intact after cross-tab prune`);
      log(name, 'cross-tab prune visible from the first tab');
    }
    await pageB.close();
    await context.close();
    results[name] = 'passed';
  }
  const ran = Object.values(results).filter((v) => v === 'passed').length;
  assert(ran === engines.length, `only ${ran}/${engines.length} storage engines passed`);
  ok = true;
  log('result', 'PASS storage-only pruning (' + Object.entries(results).map(([k, v]) => k + '=' + v).join(', ') + ')');
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
} finally {
  for (const b of browsers) { try { await b.close(); } catch {} }
  try { if (wssHandle) await new Promise((r) => wssHandle.close(() => r())); } catch {}
  try { if (staticServer) await new Promise((r) => staticServer.close(() => r())); } catch {}
}
process.exit(ok ? 0 : 1);
