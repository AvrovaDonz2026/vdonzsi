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
import { startStaticServer as startAppStaticServer } from './static-assets.mjs';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);
const assert = (c, m) => { if (!c) throw new Error(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


function startStaticServer() {
  return startAppStaticServer({
    routes: {
      '/__seed.html': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!DOCTYPE html><title>seed</title>');
      },
    },
  });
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
  const writeEntry = async (token, records, expiresAt, withSidecar, exclusions = []) => {
    const { key, fp } = await derive(token);
    const bytes = await seal(key, { v: 3, expiresAt, records, exclusions });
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
  // ---- v4 attachment fixture (row version/own key/AAD as the app writes) ----
  const deriveAttachment = async (token) => {
    const prk = await crypto.subtle.importKey('raw', enc.encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
    const attachmentKey = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('v-donz-si/chat-salt/v2'), info: enc.encode('v-donz-si/chat-idb-attachment/v4') },
      prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const fpBuf = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/chat-fp/v3:' + token));
    const fp = Array.from(new Uint8Array(fpBuf)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
    return { attachmentKey, fp };
  };
  const fillPattern = (size, seed) => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = (i * 31 + seed) & 255;
    return out;
  };
  const writeFileRowV4 = async (token, aid, sizes, opts = {}) => {
    const { attachmentKey, fp } = await deriveAttachment(token);
    const entryKey = opts.useEntryKey ? (await derive(token)).key : attachmentKey;
    const total = sizes.reduce((a, b) => a + b, 0);
    const totalChunks = total === 0 ? 0 : sizes.length;
    const attested = opts.attested === true;
    const parts = [];
    for (let chunkIdx = 0; chunkIdx < sizes.length; chunkIdx++) {
      const plain = fillPattern(sizes[chunkIdx], (opts.seed || 0) + chunkIdx);
      const aad = enc.encode(JSON.stringify([4, fp, aid, total, chunkIdx, totalChunks, attested]));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, entryKey, plain));
      const merged = new Uint8Array(12 + ct.length);
      merged.set(iv, 0); merged.set(ct, 12);
      parts.push(merged);
    }
    const packedParts = opts.swap && parts.length > 1 ? parts.slice().reverse() : parts;
    const row = {
      at: Date.now(),
      total: opts.storedTotal != null ? opts.storedTotal : total,
      senderAttested: attested,
      packed: new Blob(packedParts),
    };
    // Fixture-only version control: production always writes v: 4. Tests can
    // simulate a stripped discriminator or an unknown future version.
    if (opts.omitVersion) delete row.v;
    else row.v = opts.version !== undefined ? opts.version : 4;
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put(row, fp + '|' + aid);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    db.close();
    return { total };
  };
  // Old (pre-version) packed layout: one iv||cipher record per 1 MiB chunk
  // under the record-entry key, no AAD. Must remain readable until expiry.
  const writeFileRowLegacyPacked = async (token, aid, size, seed, opts = {}) => {
    const { key, fp } = await derive(token);
    const parts = [];
    for (let offset = 0; offset < size; offset += 1024 * 1024) {
      const plain = fillPattern(Math.min(1024 * 1024, size - offset), seed);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
      const merged = new Uint8Array(12 + ct.length);
      merged.set(iv, 0); merged.set(ct, 12);
      parts.push(merged);
    }
    let packed = new Blob(parts);
    // Fixture-only geometry tamper: append bytes no legitimate writer emitted.
    if (opts.trailingBytes > 0) packed = new Blob([packed, new Uint8Array(opts.trailingBytes)]);
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put({ at: Date.now(), total: size, senderAttested: false, packed }, fp + '|' + aid);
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
  const fileKeys = async () => {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readonly');
      const req = tx.objectStore('files').getAllKeys();
      req.onsuccess = () => { db.close(); resolve((req.result || []).map(String)); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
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
  return {
    derive, seal, open, openDb, writeEntry, writeFileRow, snapshot, readEntry, fileKeys,
    deriveAttachment, fillPattern, writeFileRowV4, writeFileRowLegacyPacked,
  };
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

const patternBytes = (size, seed) => {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed) & 255;
  return b;
};
const patternChunks = (sizes, seed) => Buffer.concat(sizes.map((n, i) => patternBytes(n, seed + i)));

async function downloadCardBytes(page, name) {
  const card = page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
  await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout: 30000 });
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    card.locator('[data-chat-dl]').click(),
  ]);
  return { name: dl.suggestedFilename(), buf: await fs.readFile(await dl.path()) };
}

async function expectNoDownloadAndUnavailable(page, name, label) {
  const card = page.locator('#chatList .chat-msg').filter({ hasText: name }).first();
  const btn = card.locator('[data-chat-dl]');
  await btn.waitFor({ state: 'visible', timeout: 30000 });
  const gotDownload = page.waitForEvent('download', { timeout: 2500 }).then(() => true).catch(() => false);
  await btn.click();
  assert(!(await gotDownload), `${label}: tampered v4 row must not decrypt/download`);
  await poll(async () => {
    const text = await card.locator('[data-chat-file-status]').textContent().catch(() => '');
    return /unavailable|不可用/i.test(text || '') ? text : null;
  }, `${label}: card reports unavailable`, 15000);
}

let ok = false;
const results = {};
const storageCases = new Set((process.env.VDS_STORAGE_CASES || '').split(',').filter(Boolean));
const runCase = (group) => !storageCases.size || storageCases.has(group)
  || (storageCases.has('r01') && group.startsWith('r01-'));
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
    // Deterministic gate for the chat entry decrypt: arm only for the next
    // same-origin navigation (sessionStorage marker), skip the startup
    // retention decrypt (1), and hold the entry decrypt until released.
    await context.addInitScript(() => {
      const g = { arm: false, skip: 0, hits: 0, release: null };
      window.__vdsGate = g;
      try {
        if (sessionStorage.getItem('vds-gate-pending') === '1') {
          sessionStorage.removeItem('vds-gate-pending');
          g.arm = true;
          g.skip = 1; // pruneChatRetention decrypts first
        }
      } catch {}
      const orig = crypto.subtle.decrypt.bind(crypto.subtle);
      crypto.subtle.decrypt = function (...args) {
        if (!g.arm) return orig(...args);
        if (g.skip > 0) { g.skip--; return orig(...args); }
        g.hits++;
        return orig(...args).then((val) => new Promise((resolve) => { g.release = () => resolve(val); }));
      };
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => log(name + ':pageerror', String((e && e.message) || e)));
    const home = async (p) => {
      await p.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
    };

    if (!runCase('migration')) await home(page);
    // Legacy upgrade arm FIRST, on a clean profile: seed the OLD v1 schema
    // and rows BEFORE the app is ever visited, then let the real app open
    // upgrade the DB in place. Never pins the app to v1.
    if (runCase('migration')) {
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
      await page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(upTok)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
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
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
    }

    // ---- Gated load vs durable writes: a pre-merge flush (pagehide) must not
    // replace the stored snapshot; the merge must preserve served records +
    // exclusions and write them once after loading, including attachment bytes.
    if (runCase('r01-load')) {
      const gateTok = `st-gate-${TOK}`;
      const gateAid = 'gateaid1';
      const gateRecs = [
        { id: 'gate-old-1', from: 'p', name: 'P', text: 'gated-old', ts: 10, kind: 'text' },
        { id: 'gate-old-2', from: 'p', name: 'P', text: '', ts: 11, kind: 'file',
          file: { transferId: 'seed-gate', aid: gateAid, name: 'gate.bin', size: 4096, mime: 'application/octet-stream' } },
      ];
      await callHelpers(page, async (h, t) => {
        await h.writeEntry(t.tok, t.recs, Date.now() + 3600000, true, [{ id: 'gate-gone', ts: 9 }]);
        await h.writeFileRowV4(t.tok, t.aid, [4096], { seed: 41 });
      }, { tok: gateTok, recs: gateRecs, aid: gateAid });
      await page.evaluate(() => sessionStorage.setItem('vds-gate-pending', '1'));
      // A hash-only goto would reuse the current document and never rerun
      // the init script, and the embed route is a DIFFERENT document from
      // the plain home page (the marker is consumed by the first navigation).
      // Load the embed route armed, then enter the room via the hash so the
      // entry load runs under the gate in this same document.
      await page.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      const gateUrl = `${baseUrl}?embed=1#push=${encodeURIComponent(gateTok)}&signal=nostr`;
      await page.evaluate((u) => { window.location.hash = new URL(u).hash; }, gateUrl);
      await poll(() => page.evaluate(() => !!(window.__vdsGate && window.__vdsGate.hits >= 1)),
        `${name} chat entry decrypt gated`, 30000);
      // A pagehide during loading asks for a flush synchronously. It must be
      // deferred (not write the empty pre-merge record set), then honored once
      // after the merge with the complete snapshot + exclusions.
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      await page.evaluate(() => {
        const g = window.__vdsGate;
        g.arm = false;
        if (g.release) g.release();
        g.release = null;
      });
      await poll(() => page.evaluate(() =>
        (document.getElementById('chatList')?.textContent || '').includes('gated-old')),
      `${name} merged stored record visible`, 20000);
      const merged = await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: gateTok });
        return e && Array.isArray(e.records) && e.records.length === 2
          && Array.isArray(e.exclusions) && e.exclusions.some((x) => x && x.id === 'gate-gone') ? e : null;
      }, `${name} post-merge durable snapshot kept served records + exclusion`, 20000);
      assert(merged.records.some((r) => r.text === 'gated-old'),
        `${name} gated load durable snapshot lost the served record: ${JSON.stringify(merged.records)}`);
      // Reload from the durable store (no gate): history and its attachment
      // must come back from the post-merge write.
      await page.goto(gateUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      await poll(() => page.evaluate(() =>
        (document.getElementById('chatList')?.textContent || '').includes('gated-old')),
      `${name} reloaded gated history visible`, 20000);
      const got = await downloadCardBytes(page, 'gate.bin');
      assert(got.name === 'gate.bin', `${name} gated attachment filename: ${got.name}`);
      const expected = patternChunks([4096], 41);
      assert(got.buf.length === expected.length && got.buf.equals(expected),
        `${name} gated attachment bytes wrong: len=${got.buf.length}`);
      log(name, 'gated load kept durable records/exclusion and the v4 attachment');
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
    }

    // ---- Loading status: must be cleared after the real load (never cached
    // forever), and its stored translation KEY + args must re-render on a
    // locale switch (chat.too.long's {max} is the observable arg).
    if (runCase('baseline')) {
      const statusTok = `st-status-${TOK}`;
      const statusText = `status-loaded-${TOK}`;
      await callHelpers(page, async (h, t) => {
        await h.writeEntry(t.tok, [
          { id: 'status-1', from: 'p', name: 'P', text: t.txt, ts: 10, kind: 'text' },
        ], Date.now() + 3600000, true);
      }, { tok: statusTok, txt: statusText });
      await page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(statusTok)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      await poll(() => page.evaluate((txt) =>
        (document.getElementById('chatList')?.textContent || '').includes(txt), statusText),
      `${name} status-load record visible`, 20000);
      const settledStatus = await poll(async () => {
        const s = (await page.textContent('#chatStatus')) || '';
        return !/正在读取|Loading local history/i.test(s) ? s : null;
      }, `${name} loading status cleared after load`, 20000);
      assert(/尚无在线对端|No peers online/.test(settledStatus),
        `${name} loading status stayed cached after load: ${JSON.stringify(settledStatus)}`);
      // 2001 code points > CHAT_TEXT_MAX_CODEPOINTS: an interpolated status.
      // Playwright fill() routes textareas through keyboard insertion, which
      // respects maxlength="2000". Set the value natively so this exercises
      // the app's over-limit branch without changing production UX.
      // The default UI language follows navigator.languages, which is English
      // on most runners, so pin zh-CN through the real control before
      // asserting the Chinese status text (the switch below still checks the
      // en re-translation of the stored key + {max} arg).
      await page.selectOption('#languageSelect', 'zh-CN');
      const tooLongValue = 'x'.repeat(2001);
      await page.locator('#chatInput').evaluate((el, v) => {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, tooLongValue);
      const actualTooLongLength = await page.locator('#chatInput').evaluate((el) => el.value.length);
      assert(actualTooLongLength === 2001,
        `${name} too-long fixture was clamped before send (length=${actualTooLongLength})`);
      await page.click('#chatSendBtn');
      const zhStatus = await poll(async () => {
        const s = (await page.textContent('#chatStatus')) || '';
        return /消息过长/.test(s) && s.includes('2000') ? s : null;
      }, `${name} too-long status rendered with max arg`, 15000);
      await page.selectOption('#languageSelect', 'en');
      const enStatus = await poll(async () => {
        const s = (await page.textContent('#chatStatus')) || '';
        return /Message too long/.test(s) && s.includes('2000') ? s : null;
      }, `${name} too-long status re-translated to en with max arg`, 15000);
      assert(enStatus.includes('2000'), `${name} en status lost the max arg: ${zhStatus} -> ${enStatus}`);
      await page.selectOption('#languageSelect', 'zh-CN');
      await poll(async () => {
        const s = (await page.textContent('#chatStatus')) || '';
        return /消息过长/.test(s) && s.includes('2000') ? s : null;
      }, `${name} too-long status re-translated back to zh`, 15000);
      await page.fill('#chatInput', '');
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      log(name, 'loading status cleared after load; interpolated status re-rendered on language switches');
    }

    // ---- Clear during a suspended IDB read/decrypt: the stale stored
    // snapshot must not resurrect. The user can keep sending while the clear's
    // durable half waits, then leave, re-enter and reload: the post-clear send
    // survives and the cleared rid/aid tombstones stay durable.
    if (runCase('r01-load')) {
      const clearTok = `st-cleargate-${TOK}`;
      const oldId = `cleargate-old-${TOK}`;
      const oldFileId = `cleargate-file-${TOK}`;
      const oldAid = 'cleargateaid1';
      const oldText = `cleargate-old-text-${TOK}`;
      const oldName = `cleargate-old-${TOK}.bin`;
      const postText = `cleargate-post-${TOK}`;
      await callHelpers(page, async (h, t) => {
        await h.writeEntry(t.tok, [
          { id: t.oldId, from: 'p', name: 'P', text: t.oldText, ts: 10, kind: 'text' },
          { id: t.oldFileId, from: 'p', name: 'P', text: '', ts: 11, kind: 'file',
            file: { transferId: 'seed-clear', aid: t.oldAid, name: t.oldName, size: 1024, mime: 'application/octet-stream' } },
        ], Date.now() + 3600000, true);
        await h.writeFileRowV4(t.tok, t.oldAid, [1024], { seed: 61 });
      }, { tok: clearTok, oldId, oldFileId, oldAid, oldText, oldName });
      await page.evaluate(() => sessionStorage.setItem('vds-gate-pending', '1'));
      // Same arming rule as the gate block above: the marker arms only the
      // NEXT document, so load the embed route armed and enter by hash.
      await page.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      const clearUrl = `${baseUrl}?embed=1#push=${encodeURIComponent(clearTok)}&signal=nostr`;
      await page.evaluate((u) => { window.location.hash = new URL(u).hash; }, clearUrl);
      await poll(() => page.evaluate(() => !!(window.__vdsGate && window.__vdsGate.hits >= 1)),
        `${name} clear-arm entry decrypt suspended`, 30000);
      const acceptClear = (dialog) => dialog.accept();
      page.once('dialog', acceptClear);
      await page.locator('#roomDetailsBtn').click();
      await page.locator('#roomDetailsPanel').waitFor({ state: 'visible', timeout: 20000 });
      await page.locator('#chatClearBtn').click();
      // Loading has no visible records and may show no confirmation dialog;
      // do not leave a handler that could accept a later scenario's dialog.
      page.off('dialog', acceptClear);
      // Live send during the clear window: appended locally and must survive.
      await page.fill('#chatInput', postText);
      await page.click('#chatSendBtn');
      await poll(() => page.evaluate((txt) =>
        (document.getElementById('chatList')?.textContent || '').includes(txt), postText),
      `${name} post-clear live send rendered while decrypt suspended`, 20000);
      const duringStatus = (await page.textContent('#chatStatus')) || '';
      assert(!/正在读取|Loading local history/i.test(duringStatus),
        `${name} live status during clear was clobbered by loading: ${JSON.stringify(duringStatus)}`);
      await page.evaluate(() => {
        const g = window.__vdsGate;
        g.arm = false;
        if (g.release) g.release();
        g.release = null;
      });
      const cleared = await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: clearTok });
        if (!e || !Array.isArray(e.records)) return null;
        const texts = e.records.filter((r) => r.kind === 'text').map((r) => r.text);
        const exclusions = Array.isArray(e.exclusions) ? e.exclusions : [];
        if (texts.length !== 1 || texts[0] !== postText) return null;
        if (!exclusions.some((x) => x && x.id === oldId)) return null;
        if (!exclusions.some((x) => x && x.id === oldFileId && x.aid === oldAid)) return null;
        const keys = await callHelpers(page, async (h) => h.fileKeys(), {});
        return keys.some((k) => k.startsWith(e.fp + '|')) ? null : { e, keys };
      }, `${name} suspended-clear durable tombstones + post-clear send only`, 30000);
      await poll(async () => {
        const s = (await page.textContent('#chatStatus')) || '';
        return !/正在读取|Loading local history/i.test(s) ? s : null;
      }, `${name} loading status not restored after clear settles`, 20000);
      const uiHasOld = await page.evaluate(({ oldText, oldName }) => {
        const list = document.getElementById('chatList');
        return !!list && (list.textContent || '').includes(oldText)
          || Array.from(list?.querySelectorAll('.chat-file-meta') || []).some((m) => (m.textContent || '').includes(oldName));
      }, { oldText, oldName });
      assert(!uiHasOld, `${name} cleared stored history resurfaced in the UI after the suspended clear`);
      // Leave + re-enter (no peers: durable reload only).
      await page.click('#leaveRoomBtn');
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await page.goto(clearUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      await poll(() => page.evaluate((txt) =>
        (document.getElementById('chatList')?.textContent || '').includes(txt), postText),
      `${name} post-clear send survives leave/re-entry`, 20000);
      const reentry = await page.evaluate(({ oldText, oldName }) => {
        const list = document.getElementById('chatList');
        return {
          oldText: !!list && (list.textContent || '').includes(oldText),
          oldFile: Array.from(list?.querySelectorAll('.chat-file-meta') || []).some((m) => (m.textContent || '').includes(oldName)),
        };
      }, { oldText, oldName });
      assert(!reentry.oldText && !reentry.oldFile,
        `${name} cleared history resurrected after leave/re-entry: ${JSON.stringify(reentry)}`);
      // Real reload, then the same room again: tombstones remain durable.
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await page.goto(clearUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      await poll(() => page.evaluate((txt) =>
        (document.getElementById('chatList')?.textContent || '').includes(txt), postText),
      `${name} post-clear send survives reload`, 20000);
      const afterReload = await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: clearTok });
        if (!e) return null;
        const exclusions = Array.isArray(e.exclusions) ? e.exclusions : [];
        return exclusions.some((x) => x && x.id === oldId)
          && exclusions.some((x) => x && x.id === oldFileId && x.aid === oldAid) ? e : null;
      }, `${name} clear tombstones remain after reload`, 20000);
      assert(!afterReload.records.some((r) => r.id === oldId || r.id === oldFileId),
        `${name} cleared stored records were persisted after reload: ${JSON.stringify(afterReload.records)}`);
      assert(cleared.keys.every((k) => !k.startsWith(cleared.e.fp + '|')),
        `${name} cleared attachment byte rows survived the suspended clear: ${JSON.stringify(cleared.keys)}`);
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      log(name, 'clear during suspended decrypt kept only post-clear send; tombstones survive leave/reload');
    }

    // Hold room-key derivation BEFORE loadChatForRoom adopts its context.
    // Real sends in that interval must retain insertion intent. A clear in
    // the same interval must discard its snapshot, not later cross-tab sends.
    if (runCase('r01-load')) for (const clear of [false, true]) {
      const token = `st-r01-prectx-${clear}-${TOK}`;
      const url = `${baseUrl}?embed=1#push=${encodeURIComponent(token)}&signal=manual`;
      const oldId = `prectx-old-${clear}`;
      const writer = await context.newPage();
      await writer.goto(`${baseUrl}__seed.html`, { waitUntil: 'domcontentloaded' });
      await callHelpers(writer, async (h, t) => h.writeEntry(t.token,
        [{ id: t.oldId, from: 'p', text: 'prectx-before', ts: 1, kind: 'text', read: true }],
        Date.now() + 3600000, true), { token, oldId });
      if (clear) {
        await writer.goto(url, { waitUntil: 'domcontentloaded' });
        await writer.waitForFunction(() => document.querySelector('.chat-msg .chat-text')?.textContent === 'prectx-before');
      }
      await page.goto(`${baseUrl}?embed=1`, { waitUntil: 'domcontentloaded' });
      await page.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      await page.evaluate((url) => {
        const derive = crypto.subtle.deriveKey.bind(crypto.subtle);
        const gate = window.__r01DeriveGate = { claimed: false, release: null };
        crypto.subtle.deriveKey = function (...args) {
          if (gate.claimed) return derive(...args);
          gate.claimed = true;
          return derive(...args).then((key) => new Promise((resolve) => { gate.release = () => resolve(key); }));
        };
        window.location.hash = new URL(url).hash;
      }, url);
      await page.waitForFunction(() => !!window.__r01DeriveGate.release);
      if (clear) {
        if (!await page.locator('#roomDetailsPanel').isVisible()) await page.locator('#roomDetailsBtn').click();
        await page.locator('#chatClearBtn').click();
        await poll(async () => {
          const entry = await callHelpers(writer, async (h, t) => h.readEntry(t.token), { token });
          return entry?.records.length === 0 && entry.exclusions.some((t) => t.id === oldId);
        }, `${name} R01 pre-context clear committed while load derivation gated`);
        await writer.fill('#chatInput', 'prectx-cross-tab-after-clear');
        await writer.locator('#chatSendBtn').click();
        await poll(async () => {
          const entry = await callHelpers(writer, async (h, t) => h.readEntry(t.token), { token });
          return entry?.records.length === 1 && entry.records[0].text === 'prectx-cross-tab-after-clear';
        }, `${name} R01 cross-tab post-clear send committed before load reads`);
      }
      const localText = clear ? 'prectx-local-after-clear' : 'prectx-valid-unsaved';
      await page.fill('#chatInput', localText);
      await page.locator('#chatSendBtn').click();
      await page.evaluate(() => window.__r01DeriveGate.release());
      const expected = [clear ? 'prectx-cross-tab-after-clear' : 'prectx-before', localText];
      const durable = await poll(async () => {
        const entry = await callHelpers(writer, async (h, t) => h.readEntry(t.token), { token });
        return entry?.records.length === 2 && entry.records.every((rec, i) => rec.text === expected[i]) ? entry : null;
      }, `${name} R01 pre-context sends survive completed load${clear ? '/clear' : ''}`);
      await page.waitForFunction((texts) => {
        const records = Array.from(document.querySelectorAll('.chat-msg .chat-text'));
        return records.length === texts.length && records.every((el, i) => el.textContent === texts[i]);
      }, expected);
      const observer = await context.newPage();
      await observer.goto(url, { waitUntil: 'domcontentloaded' });
      await observer.waitForFunction(() => document.querySelectorAll('.chat-msg').length === 2);
      assert(JSON.stringify(await observer.locator('.chat-msg').evaluateAll((els) => els.map((el) => el.dataset.chatId)))
        === JSON.stringify(durable.records.map((rec) => rec.id)), `${name} R01 pre-context observer ids/order changed`);
      if (clear) assert(!durable.exclusions.some((t) => durable.records.some((rec) => rec.id === t.id)),
        `${name} R01 pre-context post-clear send was tombstoned`);
      await observer.close();
      await page.locator('#leaveRoomBtn').click();
      await page.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      await writer.close();
      log(name, `R01 pre-context ${clear ? 'clear plus cross-tab/local post-click sends' : 'local unsaved send'} preserved on fresh page`);
    }

    // ---- R01: two same-origin room tabs intentionally hold different
    // snapshots. A stale tab leaving must merge only its incremental intent;
    // it must not replace an append, clear tombstone, or single-delete from
    // the other tab. A third fresh page observes the durable result, so this
    // covers the actual browser/IndexedDB boundary rather than page internals.
    if (runCase('r01-basic')) {
      const r01Tok = `st-r01-${TOK}`;
      const r01Url = `${baseUrl}?embed=1#push=${encodeURIComponent(r01Tok)}&signal=nostr`;
      const baseText = `r01-base-${TOK}`;
      const appendText = `r01-append-${TOK}`;
      const clearText = `r01-clear-${TOK}`;
      const deleteText = `r01-delete-${TOK}`;
      const openRoom = async (p) => {
        await p.goto(r01Url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await p.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      };
      const send = async (p, text) => {
        await p.fill('#chatInput', text);
        await p.click('#chatSendBtn');
        await poll(() => p.evaluate((v) => (document.getElementById('chatList')?.textContent || '').includes(v), text),
          `${name} R01 sent ${text}`, 20000);
      };
      const r01B = await context.newPage();
      const r01C = await context.newPage();
      await openRoom(page);
      await send(page, baseText);
      await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: r01Tok });
        return e && e.records.some((r) => r.text === baseText) ? e : null;
      }, `${name} R01 baseline durable`, 20000);

      // B loads the baseline and then stays stale while A appends.
      await openRoom(r01B);
      await poll(() => r01B.evaluate((v) => (document.getElementById('chatList')?.textContent || '').includes(v), baseText),
        `${name} R01 stale tab baseline`, 20000);
      await send(page, appendText);
      await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: r01Tok });
        return e && e.records.some((r) => r.text === appendText) ? e : null;
      }, `${name} R01 append durable before stale leave`, 20000);
      await r01B.locator('#leaveRoomBtn').click();
      await r01B.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: r01Tok });
        return e && e.records.some((r) => r.text === appendText) ? e : null;
      }, `${name} R01 stale leave preserves append`, 20000);
      await page.locator('#leaveRoomBtn').click();
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });

      // Re-enter both tabs with a shared snapshot, then A clears while B is
      // stale. B's reverse leave must not resurrect the cleared cards.
      await openRoom(page);
      await openRoom(r01B);
      await poll(() => r01B.evaluate((v) => (document.getElementById('chatList')?.textContent || '').includes(v), appendText),
        `${name} R01 clear stale tab loaded`, 20000);
      page.once('dialog', (dialog) => dialog.accept().catch(() => {}));
      await page.locator('#roomDetailsBtn').click();
      await page.locator('#roomDetailsPanel').waitFor({ state: 'visible', timeout: 20000 });
      await page.locator('#chatClearBtn').click();
      await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: r01Tok });
        return e && e.records.length === 0 && e.exclusions.some((x) => x && x.id) ? e : null;
      }, `${name} R01 clear durable tombstones`, 20000);
      await r01B.locator('#leaveRoomBtn').click();
      await r01B.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await page.locator('#leaveRoomBtn').click();
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await openRoom(r01C);
      await poll(() => r01C.evaluate(() => !(document.getElementById('chatList')?.textContent || '').includes('r01-append-')),
        `${name} R01 clear not resurrected on observer`, 20000);
      await r01C.locator('#leaveRoomBtn').click();
      await r01C.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });

      // Single delete has its own tombstone identity. Keep a second card so
      // the observer proves this is not an accidental whole-room replacement.
      await openRoom(page);
      await send(page, clearText);
      await send(page, deleteText);
      await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: r01Tok });
        return e && e.records.some((r) => r.text === deleteText) ? e : null;
      }, `${name} R01 delete fixture durable`, 20000);
      await openRoom(r01B);
      await poll(() => r01B.evaluate((v) => (document.getElementById('chatList')?.textContent || '').includes(v), deleteText),
        `${name} R01 delete stale tab loaded`, 20000);
      page.once('dialog', (dialog) => dialog.accept().catch(() => {}));
      await page.locator('.chat-msg').filter({ hasText: deleteText }).locator('[data-chat-del]').click();
      await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: r01Tok });
        return e && !e.records.some((r) => r.text === deleteText)
          && e.exclusions.some((x) => x && x.id) ? e : null;
      }, `${name} R01 single delete durable tombstone`, 20000);
      await r01B.locator('#leaveRoomBtn').click();
      await r01B.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await page.locator('#leaveRoomBtn').click();
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await openRoom(r01C);
      await poll(() => r01C.evaluate((v) => {
        const text = document.getElementById('chatList')?.textContent || '';
        return text.includes(v.keep) && !text.includes(v.drop);
      }, { keep: clearText, drop: deleteText }), `${name} R01 observer keeps non-deleted card`, 20000);
      await r01C.locator('#leaveRoomBtn').click();
      await r01C.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      await r01B.close();
      await r01C.close();
      log(name, 'R01 cross-tab append/clear/single-delete stale-leave regression passed');
    }

    // ---- R01 retained-window regressions: use real composer events in
    // independent manual rooms and observe exact durable ids/order on NEW
    // pages, both before and after the stale page's ordinary leave button.
    for (const staleCount of [200, 1].filter((count) => runCase('r01-window') || runCase(`r01-window-${count}`))) {
      const token = `st-r01-window-${staleCount}-${TOK}`;
      const url = `${baseUrl}?embed=1#push=${encodeURIComponent(token)}&signal=manual`;
      const stale = await context.newPage();
      const open = async (p) => {
        await p.goto(url, { waitUntil: 'domcontentloaded' });
        await p.locator('#chatInput').waitFor({ state: 'visible' });
      };
      const sendRange = async (p, first, last) => {
        await p.evaluate(({ first, last }) => {
          const input = document.getElementById('chatInput');
          for (let i = first; i <= last; i++) {
            input.value = `m${i}`;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('chatSendBtn').click();
          }
        }, { first, last });
        await p.waitForFunction((text) => Array.from(document.querySelectorAll('.chat-msg .chat-text'))
          .some((el) => el.textContent === text), `m${last}`);
      };
      const read = () => callHelpers(page, async (h, t) => h.readEntry(t.token), { token });
      const expectedTexts = Array.from({ length: 200 }, (_, i) => `m${staleCount + i + 1}`);
      const observe = async (expectedIds, label) => {
        const observer = await context.newPage();
        try {
          await open(observer);
          await observer.waitForFunction((texts) => {
            const records = Array.from(document.querySelectorAll('.chat-msg'));
            return records.length === texts.length && records.every((el, i) =>
              el.querySelector('.chat-text')?.textContent === texts[i]);
          }, expectedTexts);
          const ids = await observer.locator('.chat-msg').evaluateAll((els) => els.map((el) => el.dataset.chatId));
          assert(JSON.stringify(ids) === JSON.stringify(expectedIds), `${name} ${label}: wrong ids/order`);
        } finally { await observer.close(); }
      };
      await open(page);
      await sendRange(page, 1, staleCount);
      await poll(async () => {
        const entry = await read();
        return entry?.records.length === staleCount && entry.records.at(-1)?.text === `m${staleCount}`;
      }, `${name} R01 first ${staleCount} sends durable`);
      await open(stale);
      await stale.waitForFunction((count) => document.querySelectorAll('.chat-msg').length === count, staleCount);
      await sendRange(page, staleCount + 1, staleCount + 200);
      const latest = await poll(async () => {
        const entry = await read();
        return entry?.records.length === 200 && entry.records.every((rec, i) => rec.text === expectedTexts[i]) ? entry : null;
      }, `${name} R01 latest window durable`);
      const expectedIds = latest.records.map((rec) => rec.id);
      await observe(expectedIds, `R01 ${staleCount}-record stale window before leave`);
      await stale.locator('#leaveRoomBtn').click();
      await stale.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      await observe(expectedIds, `R01 ${staleCount}-record stale window after leave`);
      await page.locator('#leaveRoomBtn').click();
      await page.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      await stale.close();
      log(name, `R01 stale m1..m${staleCount} leave preserved exact latest 200 ids/order on fresh pages`);
    }

    // Gate the clear's captured-entry decrypt, then let an independent tab
    // really send after the click. Its clock intentionally runs behind A's:
    // the storage boundary must not infer age from a sender's timestamp.
    if (runCase('r01-clear')) {
      const token = `st-r01-clear-cross-${TOK}`;
      const url = `${baseUrl}?embed=1#push=${encodeURIComponent(token)}&signal=manual`;
      const oldId = `cross-old-${TOK}`;
      const sender = await context.newPage();
      await callHelpers(page, async (h, t) => h.writeEntry(t.token,
        [{ id: t.oldId, from: 'p', name: 'P', text: 'before-clear', ts: 1, kind: 'text' }],
        Date.now() + 3600000, true), { token, oldId });
      for (const p of [page, sender]) {
        await p.goto(url, { waitUntil: 'domcontentloaded' });
        await p.waitForFunction(() => document.querySelector('.chat-msg .chat-text')?.textContent === 'before-clear');
      }
      await page.evaluate(() => { window.__vdsGate.arm = true; window.__vdsGate.skip = 0; });
      const acceptClear = (dialog) => dialog.accept();
      page.once('dialog', acceptClear);
      if (!await page.locator('#roomDetailsPanel').isVisible()) await page.locator('#roomDetailsBtn').click();
      await page.locator('#roomDetailsPanel').waitFor({ state: 'visible' });
      await page.locator('#chatClearBtn').click();
      page.off('dialog', acceptClear);
      await page.waitForFunction(() => window.__vdsGate.hits === 1 && !!window.__vdsGate.release);
      const messages = ['after-clear', 'after-clear-with-older-clock'];
      await sender.evaluate((messages) => {
        const now = Date.now;
        for (const [i, text] of messages.entries()) {
          if (i) Date.now = () => now() - 60000;
          const input = document.getElementById('chatInput');
          input.value = text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('chatSendBtn').click();
        }
        Date.now = now;
      }, messages);
      const sent = await poll(async () => {
        const entry = await callHelpers(sender, async (h, t) => h.readEntry(t.token), { token });
        return entry?.records.length === 3 && entry.records.slice(1).every((rec, i) => rec.text === messages[i]) ? entry : null;
      }, `${name} R01 post-click cross-tab sends committed while clear gated`);
      const expectedIds = sent.records.slice(1).map((rec) => rec.id);
      // A fresh observer proves both messages were committed BEFORE releasing
      // A's clear, not just queued in the sender's live DOM.
      const observerBefore = await context.newPage();
      await observerBefore.goto(url, { waitUntil: 'domcontentloaded' });
      await observerBefore.waitForFunction(() => document.querySelectorAll('.chat-msg').length === 3);
      assert(JSON.stringify(await observerBefore.locator('.chat-msg').evaluateAll((els) => els.slice(1).map((el) => el.dataset.chatId)))
        === JSON.stringify(expectedIds), `${name} R01 before-clear-release observer ids`);
      await observerBefore.close();
      await page.evaluate(() => {
        window.__vdsGate.arm = false;
        window.__vdsGate.release();
        window.__vdsGate.release = null;
      });
      const cleared = await poll(async () => {
        const entry = await callHelpers(sender, async (h, t) => h.readEntry(t.token), { token });
        return entry?.records.length === 2 && entry.exclusions.some((t) => t.id === oldId) ? entry : null;
      }, `${name} R01 clear commits only pre-click tombstones`);
      assert(JSON.stringify(cleared.records.map((rec) => rec.id)) === JSON.stringify(expectedIds),
        `${name} R01 clear changed post-click ids/order`);
      assert(!cleared.exclusions.some((t) => expectedIds.includes(t.id)), `${name} R01 new send was tombstoned`);
      const observerAfter = await context.newPage();
      await observerAfter.goto(url, { waitUntil: 'domcontentloaded' });
      await observerAfter.waitForFunction((messages) => {
        const els = Array.from(document.querySelectorAll('.chat-msg'));
        return els.length === messages.length && els.every((el, i) => el.querySelector('.chat-text')?.textContent === messages[i]);
      }, messages);
      assert(JSON.stringify(await observerAfter.locator('.chat-msg').evaluateAll((els) => els.map((el) => el.dataset.chatId)))
        === JSON.stringify(expectedIds), `${name} R01 after-clear-release observer ids/order`);
      await observerAfter.close();
      await sender.locator('#leaveRoomBtn').click();
      await sender.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      await page.locator('#leaveRoomBtn').click();
      await page.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      await sender.close();
      log(name, 'R01 gated clear preserves post-click cross-tab sends and excludes only pre-click ids');
    }

    // A closing cached connection can throw synchronously when the boundary
    // transaction is created. That storage failure must not abort the clear's
    // immediate UI half or turn into an unhandled click-handler rejection.
    if (runCase('r01-clear')) {
      const token = `st-r01-closing-${TOK}`;
      const url = `${baseUrl}?embed=1#push=${encodeURIComponent(token)}&signal=manual`;
      await callHelpers(page, async (h, t) => h.writeEntry(t.token,
        [{ id: 'closing-old', from: 'p', text: 'closing-db-record', ts: 1, kind: 'text', read: true }],
        Date.now() + 3600000, true), { token });
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('.chat-msg .chat-text')?.textContent === 'closing-db-record');
      await page.selectOption('#languageSelect', 'en');
      const errors = [];
      const onError = (error) => errors.push(error.message);
      page.on('pageerror', onError);
      await page.evaluate(() => {
        const original = IDBDatabase.prototype.transaction;
        let armed = true;
        IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
          if (armed && mode === 'readonly' && Array.isArray(stores) && stores.includes('msgs') && stores.includes('files')) {
            armed = false;
            this.close();
          }
          return original.call(this, stores, mode, ...rest);
        };
      });
      page.once('dialog', (dialog) => dialog.accept());
      if (!await page.locator('#roomDetailsPanel').isVisible()) await page.locator('#roomDetailsBtn').click();
      await page.locator('#chatClearBtn').click();
      await page.waitForFunction(() => document.querySelectorAll('.chat-msg').length === 0
        && /cleanup did not complete|Local history unavailable/.test(document.getElementById('chatStatus')?.textContent || ''));
      assert(errors.length === 0, `${name} R01 closing database caused an unhandled clear error: ${errors.join('; ')}`);
      page.off('pageerror', onError);
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      log(name, 'R01 closing cached database still clears UI synchronously and reports durable failure without page errors');
    }

    // A real unsaved local insertion must survive a compare/retry against a
    // newer full window. Once acknowledged, its already-queued second flush
    // must not reinsert it if another tab evicts it before that flush commits.
    if (runCase('r01-inserts')) {
      const token = `st-r01-inserts-${TOK}`;
      const url = `${baseUrl}?embed=1#push=${encodeURIComponent(token)}&signal=manual`;
      const writer = await context.newPage();
      await callHelpers(page, async (h, t) => h.writeEntry(t.token,
        [{ id: 'insert-baseline', from: 'p', text: 'insert-baseline', kind: 'text', ts: 1, read: true }],
        Date.now() + 3600000, true), { token });
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('.chat-msg .chat-text')?.textContent === 'insert-baseline');
      await writer.goto(`${baseUrl}__seed.html`, { waitUntil: 'domcontentloaded' });
      await page.evaluate(() => {
        const original = crypto.subtle.encrypt.bind(crypto.subtle);
        const gate = window.__r01WriteGate = { hits: 0, release: null };
        crypto.subtle.encrypt = function (...args) {
          const n = ++gate.hits;
          if (n !== 1 && n !== 3) return original(...args);
          return new Promise((resolve) => { gate.release = () => resolve(original(...args)); });
        };
        const now = Date.now;
        Date.now = () => now() - 60000;
        const input = document.getElementById('chatInput');
        input.value = 'valid-unsaved-local';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('chatSendBtn').click();
        Date.now = now;
        window.dispatchEvent(new Event('pagehide'));
      });
      await page.waitForFunction(() => window.__r01WriteGate.hits === 1 && !!window.__r01WriteGate.release);
      const seedWindow = async (start) => {
        const records = Array.from({ length: 200 }, (_, i) => ({
          id: `insert-m${start + i}`, from: 'p', text: `insert-m${start + i}`, ts: start + i, kind: 'text', read: true,
        }));
        await callHelpers(writer, async (h, t) => h.writeEntry(t.token, t.records, Date.now() + 3600000, true), { token, records });
        return records;
      };
      const firstWindow = await seedWindow(2);
      await page.evaluate(() => { const gate = window.__r01WriteGate; const release = gate.release; gate.release = null; release(); });
      await page.waitForFunction(() => window.__r01WriteGate.hits === 3 && !!window.__r01WriteGate.release);
      const inserted = await callHelpers(writer, async (h, t) => h.readEntry(t.token), { token });
      assert(JSON.stringify(inserted.records.slice(0, -1).map((rec) => rec.id))
        === JSON.stringify(firstWindow.slice(1).map((rec) => rec.id)), `${name} R01 unsaved insert displaced the wrong retained ids`);
      assert(inserted.records.at(-1)?.text === 'valid-unsaved-local', `${name} R01 valid unsaved insertion lost on compare/retry`);
      const secondWindow = await seedWindow(202);
      const before = await callHelpers(writer, async (h, t) => h.readEntry(t.token), { token });
      await page.evaluate(() => { const gate = window.__r01WriteGate; const release = gate.release; gate.release = null; release(); });
      await poll(async () => {
        const entry = await callHelpers(writer, async (h, t) => h.readEntry(t.token), { token });
        return entry?.revision > (before.revision || 0) ? entry : null;
      }, `${name} R01 acknowledged-insert queued flush completes after compare/retry`);
      await page.locator('#leaveRoomBtn').click();
      await page.locator('#enterRoomBtn').waitFor({ state: 'visible' });
      const observer = await context.newPage();
      await observer.goto(url, { waitUntil: 'domcontentloaded' });
      await observer.waitForFunction(() => document.querySelectorAll('.chat-msg').length === 200);
      assert(JSON.stringify(await observer.locator('.chat-msg').evaluateAll((els) => els.map((el) => el.dataset.chatId)))
        === JSON.stringify(secondWindow.map((rec) => rec.id)), `${name} R01 acknowledged insertion resurrected after later eviction`);
      await observer.close();
      await writer.close();
      log(name, 'R01 unsaved insert survives retry; acknowledged insert cannot resurrect from queued flush/retry/leave');
    }

    if (runCase('baseline')) {
    // ---- IDB onversionchange: a newer same-origin tab invalidates the cached
    // connection. Later chat writes (including CONCURRENT opens) must reopen at
    // the current version instead of failing or adopting two handles.
    {
      const reopenTok = `st-reopen-${TOK}`;
      const reopenUrl = `${baseUrl}?embed=1#push=${encodeURIComponent(reopenTok)}&signal=nostr`;
      await page.goto(reopenUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      const first = `reopen-first-${TOK}`;
      await page.fill('#chatInput', first);
      await page.click('#chatSendBtn');
      await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: reopenTok });
        return e && e.records.some((r) => r.text === first) ? e : null;
      }, `${name} reopen baseline record persisted`, 25000);
      const bumped = await page.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('v_donz_si_chat_v3', 3);
          req.onupgradeneeded = () => {
            const d = req.result;
            if (!d.objectStoreNames.contains('msgs')) d.createObjectStore('msgs');
            let files;
            if (!d.objectStoreNames.contains('files')) files = d.createObjectStore('files');
            else files = req.transaction.objectStore('files');
            if (!files.indexNames.contains('atTotal')) files.createIndex('atTotal', ['at', 'total']);
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
          req.onblocked = () => reject(new Error('version upgrade blocked by the app connection'));
        });
        const version = db.version;
        db.close();
        return version;
      });
      assert(bumped >= 3, `${name} versionchange fixture did not upgrade the DB (version=${bumped})`);
      const second = `reopen-second-${TOK}`;
      const third = `reopen-third-${TOK}`;
      const errors = [];
      const onPageError = (e) => errors.push(String((e && e.message) || e));
      page.on('pageerror', onPageError);
      await page.evaluate(({ second, third }) => {
        const input = document.getElementById('chatInput');
        const send = (text) => {
          input.value = text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('chatSendBtn').click();
        };
        // Two persist calls enter openChatDb concurrently after the cached
        // handle was nulled by onversionchange.
        send(second);
        send(third);
      }, { second, third });
      const reopened = await poll(async () => {
        const e = await callHelpers(page, async (h, t) => h.readEntry(t.tok), { tok: reopenTok });
        if (!e) return null;
        const txt = e.records.filter((r) => r.kind === 'text').map((r) => r.text);
        return txt.includes(first) && txt.includes(second) && txt.includes(third) ? e : null;
      }, `${name} concurrent writes after versionchange reopened and persisted`, 30000);
      page.off('pageerror', onPageError);
      assert(errors.length === 0, `${name} versionchange reopen raised page errors: ${JSON.stringify(errors)}`);
      assert(reopened.records.length >= 3, `${name} reopened write lost records: ${JSON.stringify(reopened.records)}`);
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
      log(name, `versionchange reopen: v${bumped} concurrent writes persisted without errors`);
    }

    // ---- Attachment v4: separate key + AAD bound to fp/aid/geometry/trust,
    // including multi-chunk and zero-byte rows; tampered rows fail closed
    // (never a legacy fallback); legacy packed rows stay readable.
    {
      const v4Tok = `st-v4-${TOK}`;
      const v4Recs = [
        { id: 'v4-reg', from: 'p', name: 'P', text: '', ts: 20, kind: 'file',
          file: { transferId: 'seed-a', aid: 'v4aid-reg', name: 'v4-reg.bin', size: 4096, mime: 'application/octet-stream' } },
        { id: 'v4-multi', from: 'p', name: 'P', text: '', ts: 21, kind: 'file',
          file: { transferId: 'seed-b', aid: 'v4aid-multi', name: 'v4-multi.bin', size: 1024 * 1024 + 1234, mime: 'application/octet-stream' } },
        { id: 'v4-empty', from: 'p', name: 'P', text: '', ts: 22, kind: 'file',
          file: { transferId: 'seed-c', aid: 'v4aid-empty', name: 'v4-empty.bin', size: 0, mime: 'application/octet-stream' } },
      ];
      await callHelpers(page, async (h, t) => {
        await h.writeEntry(t.tok, t.recs, Date.now() + 3600000, true);
        await h.writeFileRowV4(t.tok, 'v4aid-reg', [4096], { seed: 11 });
        await h.writeFileRowV4(t.tok, 'v4aid-multi', [1024 * 1024, 1234], { seed: 23 });
        await h.writeFileRowV4(t.tok, 'v4aid-empty', [0], { seed: 31 });
      }, { tok: v4Tok, recs: v4Recs });
      await page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(v4Tok)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      const reg = await downloadCardBytes(page, 'v4-reg.bin');
      assert(reg.name === 'v4-reg.bin' && reg.buf.equals(patternChunks([4096], 11)),
        `${name} v4 regular attachment roundtrip failed (len=${reg.buf.length})`);
      const multi = await downloadCardBytes(page, 'v4-multi.bin');
      assert(multi.name === 'v4-multi.bin' && multi.buf.equals(patternChunks([1024 * 1024, 1234], 23)),
        `${name} v4 multi-chunk attachment roundtrip failed (len=${multi.buf.length})`);
      const empty = await downloadCardBytes(page, 'v4-empty.bin');
      assert(empty.name === 'v4-empty.bin' && empty.buf.length === 0,
        `${name} v4 zero-byte attachment roundtrip failed (len=${empty.buf.length})`);
      log(name, 'v4 regular/multi/empty attachment rows roundtrip with owned key + AAD');

      const tamperTok = `st-v4t-${TOK}`;
      const tamperRecs = [
        { id: 't-order', from: 'p', name: 'P', text: '', ts: 30, kind: 'file',
          file: { transferId: 'seed-o', aid: 'tamper-order', name: 'tamper-order.bin', size: 1024 * 1024 + 100, mime: 'application/octet-stream' } },
        { id: 't-size', from: 'p', name: 'P', text: '', ts: 31, kind: 'file',
          file: { transferId: 'seed-s', aid: 'tamper-size', name: 'tamper-size.bin', size: 4096, mime: 'application/octet-stream' } },
        { id: 't-key', from: 'p', name: 'P', text: '', ts: 32, kind: 'file',
          file: { transferId: 'seed-k', aid: 'tamper-key', name: 'tamper-key.bin', size: 4096, mime: 'application/octet-stream' } },
      ];
      await callHelpers(page, async (h, t) => {
        await h.writeEntry(t.tok, t.recs, Date.now() + 3600000, true);
        await h.writeFileRowV4(t.tok, 'tamper-order', [1024 * 1024, 100], { seed: 43, swap: true });
        await h.writeFileRowV4(t.tok, 'tamper-size', [4096], { seed: 47, storedTotal: 4097 });
        await h.writeFileRowV4(t.tok, 'tamper-key', [4096], { seed: 53, useEntryKey: true });
      }, { tok: tamperTok, recs: tamperRecs });
      await page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(tamperTok)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      await expectNoDownloadAndUnavailable(page, 'tamper-order.bin', `${name} changed chunk order`);
      await expectNoDownloadAndUnavailable(page, 'tamper-size.bin', `${name} changed total`);
      await expectNoDownloadAndUnavailable(page, 'tamper-key.bin', `${name} changed key`);
      log(name, 'v4 AAD/key/geometry tampering fails closed (no legacy fallback)');

      const lpTok = `st-lp-${TOK}`;
      const lpRecs = [{ id: 'lp1', from: 'p', name: 'P', text: '', ts: 40, kind: 'file',
        file: { transferId: 'seed-lp', aid: 'lpaid1', name: 'legacy-packed.bin', size: 1234, mime: 'application/octet-stream' } }];
      await callHelpers(page, async (h, t) => {
        await h.writeEntry(t.tok, t.recs, Date.now() + 3600000, true);
        await h.writeFileRowLegacyPacked(t.tok, 'lpaid1', 1234, 17);
      }, { tok: lpTok, recs: lpRecs });
      await page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(lpTok)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      const lp = await downloadCardBytes(page, 'legacy-packed.bin');
      assert(lp.name === 'legacy-packed.bin' && lp.buf.equals(patternChunks([1234], 17)),
        `${name} legacy packed attachment read failed (len=${lp.buf.length})`);
      log(name, 'legacy packed (no v) attachment row still readable');
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
    }

    // ---- Legacy packed geometry: the payload must be exactly the expected
    // record set. A genuine pre-version zero-byte row keeps an EMPTY packed
    // Blob and stays readable; a v4 zero-byte row with its discriminator
    // stripped carries one 28-byte record and must NOT be accepted as legacy;
    // trailing bytes and unknown versions fail closed.
    {
      const geomTok = `st-geom-${TOK}`;
      const geomRecs = [
        { id: 'geom-zero', from: 'p', name: 'P', text: '', ts: 50, kind: 'file',
          file: { transferId: 'seed-geom-z', aid: 'geom-zero', name: 'legacy-zero.bin', size: 0, mime: 'application/octet-stream' } },
        { id: 'geom-strip', from: 'p', name: 'P', text: '', ts: 51, kind: 'file',
          file: { transferId: 'seed-geom-s', aid: 'geom-strip', name: 'v4-empty-noversion.bin', size: 0, mime: 'application/octet-stream' } },
        { id: 'geom-trail', from: 'p', name: 'P', text: '', ts: 52, kind: 'file',
          file: { transferId: 'seed-geom-t', aid: 'geom-trail', name: 'legacy-trailing.bin', size: 8, mime: 'application/octet-stream' } },
        { id: 'geom-unknown', from: 'p', name: 'P', text: '', ts: 53, kind: 'file',
          file: { transferId: 'seed-geom-u', aid: 'geom-unknown', name: 'unknown-version.bin', size: 8, mime: 'application/octet-stream' } },
      ];
      await callHelpers(page, async (h, t) => {
        await h.writeEntry(t.tok, t.recs, Date.now() + 3600000, true);
        await h.writeFileRowLegacyPacked(t.tok, 'geom-zero', 0, 3);
        await h.writeFileRowV4(t.tok, 'geom-strip', [0], { seed: 31, omitVersion: true });
        await h.writeFileRowLegacyPacked(t.tok, 'geom-trail', 8, 5, { trailingBytes: 1 });
        await h.writeFileRowV4(t.tok, 'geom-unknown', [8], { seed: 7, version: 5 });
      }, { tok: geomTok, recs: geomRecs });
      await page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(geomTok)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#chatInput', { state: 'visible', timeout: 30000 });
      const zero = await downloadCardBytes(page, 'legacy-zero.bin');
      assert(zero.name === 'legacy-zero.bin' && zero.buf.length === 0,
        `${name} genuine zero-byte legacy packed row must stay readable (len=${zero.buf.length})`);
      await expectNoDownloadAndUnavailable(page, 'v4-empty-noversion.bin', `${name} v4 zero row with stripped version`);
      await expectNoDownloadAndUnavailable(page, 'legacy-trailing.bin', `${name} legacy packed trailing byte`);
      await expectNoDownloadAndUnavailable(page, 'unknown-version.bin', `${name} unknown attachment row version`);
      log(name, 'legacy packed geometry: zero-byte legacy kept; stripped-v4/trailing/unknown rejected');
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('#enterRoomBtn', { state: 'visible', timeout: 20000 });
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
    await page.goto(`${baseUrl}?embed=1#push=${encodeURIComponent(overcap)}&signal=nostr`, { waitUntil: 'domcontentloaded', timeout: 30000 });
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
    }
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
