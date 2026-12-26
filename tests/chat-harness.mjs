// tests/chat-harness.mjs — shared fixture for the two-peer chat e2e suites
// (chat-receipts / chat-enhancements). Imported, never run directly.
// Local static server for the app, a minimal Nostr relay (EVENT fan-out
// only: the rooms use Nostr signaling), Chromium/Firefox page creation with
// host-only ICE and blocked offsite requests, room entry and small wait helpers.

import { chromium, firefox } from 'playwright';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TESTS_DIR, '..');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const allowed = rel === '/index.html' || rel === '/i18n.js' || rel === '/signaling.js' ||
        rel === '/manual-code.js' || rel === '/file-transfer.js' || rel === '/peer-bridge.js' || rel === '/app.js' ||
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

export function startRelay() {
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

export function createChatHarness(log = () => {}) {
  const browsers = [];
  let staticServer = null, wssHandle = null;
  async function setup() {
    const stat = await startStaticServer();
    staticServer = stat.server;
    const relay = await startRelay();
    wssHandle = relay.wss;
    return { relayUrl: `ws://127.0.0.1:${relay.port}`, baseUrl: `http://127.0.0.1:${stat.port}/` };
  }
  async function createPage(relayUrl, {
    browserName = 'chromium',
    headless = !process.env.VDS_HEADED,
    firefoxUserPrefs = {},
    chromiumArgs = [],
  } = {}) {
    if (browserName !== 'chromium' && browserName !== 'firefox') {
      throw new Error(`unknown chat harness browser: ${browserName}`);
    }
    const engine = browserName === 'firefox' ? firefox : chromium;
    let launchOpts;
    if (browserName === 'firefox') {
      // Host-only loopback: avoid mDNS-obfuscated host candidates that may not
      // resolve across engines inside an isolated CI container.
      launchOpts = {
        headless,
        firefoxUserPrefs: {
          'media.peerconnection.ice.obfuscate_host_addresses': false,
          'media.peerconnection.ice.loopback': true,
          ...firefoxUserPrefs,
        },
      };
    } else {
      const args = [
        '--no-sandbox', '--disable-dev-shm-usage',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
        '--window-size=1280,900',
        ...chromiumArgs,
      ];
      launchOpts = { headless, args, ignoreDefaultArgs: ['--use-fake-ui-for-media-stream'] };
      if (process.env.VDS_CHROME_PATH) launchOpts.executablePath = process.env.VDS_CHROME_PATH;
      else launchOpts.channel = 'chromium';
    }
    const browser = await engine.launch(launchOpts);
    browsers.push(browser);
    const contextOptions = {
      acceptDownloads: true,
      viewport: { width: 1280, height: 900 },
    };
    if (browserName === 'chromium') contextOptions.permissions = ['camera', 'microphone'];
    const context = await browser.newContext(contextOptions);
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
    const pageErrors = [];
    page.on('pageerror', (e) => { pageErrors.push(String((e && e.message) || e)); log('pageerror', pageErrors[pageErrors.length - 1]); });
    return { page, context, pageErrors };
  }
  // Mobile touch client: 375x812, hasTouch/isMobile so the coarse-pointer
  // rules apply. Same relay/localStorage/route setup as createPage (Chromium
  // only: Playwright Firefox does not support isMobile).
  async function createTouchPage(relayUrl) {
    const browser = await chromium.launch({
      headless: !process.env.VDS_HEADED,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
      ...(process.env.VDS_CHROME_PATH ? { executablePath: process.env.VDS_CHROME_PATH } : { channel: 'chromium' }),
    });
    browsers.push(browser);
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
    await context.addInitScript((url) => {
      try { localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify([url])); } catch {}
    }, relayUrl);
    await context.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith('http://127.0.0.1')) return route.continue();
      return route.abort();
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => { pageErrors.push(String((e && e.message) || e)); log('pageerror', pageErrors[pageErrors.length - 1]); });
    return { page, context, pageErrors };
  }
  async function teardown() {
    for (const br of browsers) { try { await br.close(); } catch {} }
    try { if (wssHandle) await new Promise((r) => wssHandle.close(() => r())); } catch {}
    try { if (staticServer) await new Promise((r) => staticServer.close(() => r())); } catch {}
  }
  return { setup, createPage, createTouchPage, teardown };
}

export async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let err = '';
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { err = String(e && e.message || e); }
    if (Date.now() >= end) break;
    await sleep(350);
  }
  throw new Error(`timed out waiting for ${label}${err ? ` (${err})` : ''}`);
}

export async function openRoomDetails(page) {
  const panel = page.locator('#roomDetailsPanel');
  if (await panel.isVisible().catch(() => false)) return;
  await page.click('#roomDetailsBtn');
  await panel.waitFor({ state: 'visible', timeout: 20000 });
}
export async function enter(page, url, name) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  if (name) { await openRoomDetails(page); await page.fill('#displayNameInput', name); await page.click('#displayNameSaveBtn'); }
}
export const send = async (page, text) => { await page.fill('#chatInput', text); await page.click('#chatSendBtn'); };
// `until` awaits this, so the probe MUST return the awaited promise.
export const waitText = (page, text, label, timeout = 30000) => until(() =>
  page.evaluate((t) => Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'))
    .some((el) => (el.textContent || '') === t), text), label, timeout);
