// tests/firefox.e2e.mjs — focused real Firefox <-> Chromium interoperability
// gate over the shared local-Nostr chat harness (no mocks, no Chromium
// fallback, no skip): Chromium peer A, Firefox peer B.
//
// Covers:
//   1. Bidirectional text delivery ticks: Chromium -> Firefox and reverse,
//      delivered tick on the sender, incoming bubbles have no receipt.
//   2. Real multi-chunk attachment Chromium -> Firefox downloaded and SHA-256
//      verified; reverse 0-byte attachment Firefox -> Chromium downloaded and
//      SHA-256 verified.
//   3. Close Chromium peer first, then reload Firefox: retained texts and
//      received attachment bytes must come from local storage (no peer replay),
//      with re-download SHA-256 matching.
//   4. No page errors on either engine.
//
// Local only: static 127.0.0.1 server, minimal local Nostr relay, host-only
// ICE, offsite blocked. Run from tests/: npm run test:firefox

import { randomBytes, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createChatHarness, enter, send, waitText, until } from './chat-harness.mjs';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[firefox +${elapsed()}s] ${stage}: ${msg}`);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const harness = createChatHarness(log);

const MULTI_SIZE = 64 * 1024 * 3 + 517; // 4 chunks at the app's 64 KiB chunk size
const multiBuf = randomBytes(MULTI_SIZE); // distinct full chunks catch reordering
const zeroBuf = Buffer.alloc(0);

const numberIn = (page, sel) => page.evaluate((s) => {
  const m = (document.querySelector(s)?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
}, sel);

const waitNumber = (page, sel, want, label, timeout = 30000) => until(async () => {
  const n = await numberIn(page, sel);
  return n === want ? n : null;
}, label, timeout);

async function closeRoomDetails(page) {
  const panel = page.locator('#roomDetailsPanel');
  if (!(await panel.isVisible())) return;
  const close = page.locator('#roomDetailsCloseBtn');
  if (await close.isVisible()) await close.click();
  else await page.click('#roomDetailsBtn');
  await panel.waitFor({ state: 'hidden', timeout: 10000 });
}

const bubbleReceipt = (page, text) => page.evaluate((t) => {
  const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
    .find((m) => (m.querySelector('.chat-text')?.textContent || '') === t);
  if (!msg) return null;
  const r = msg.querySelector('.chat-receipt');
  return {
    self: msg.classList.contains('chat-self'),
    state: r ? (r.dataset.state || null) : null,
    glyph: r ? (r.textContent || '') : null,
  };
}, text);

const waitReceipt = (page, text, state, label, timeout = 30000) => until(async () => {
  const b = await bubbleReceipt(page, text);
  return b && b.state === state ? b : null;
}, label, timeout);

async function exchangeText(senderPage, receiverPage, text, label) {
  await send(senderPage, text);
  await waitText(receiverPage, text, `${label}: receiver text`, 30000);
  const delivered = await waitReceipt(senderPage, text, 'delivered', `${label}: delivered tick`, 30000);
  assert(delivered.self === true, `${label}: delivered receipt not on own bubble: ${JSON.stringify(delivered)}`);
  assert(delivered.glyph === '✓✓', `${label}: delivered glyph wrong: ${JSON.stringify(delivered)}`);
  const incoming = await bubbleReceipt(receiverPage, text);
  assert(incoming && incoming.self === false && incoming.state === null && incoming.glyph === null,
    `${label}: incoming receipt unexpected: ${JSON.stringify(incoming)}`);
  log('text', `${label}: delivered tick ✓✓ on sender; receiver has no receipt`);
}

async function downloadAndVerify(page, name, expectedBuf, label, timeout = 45000) {
  const card = page.locator('#chatList .chat-msg').filter({
    has: page.locator('.chat-file-meta', { hasText: name }),
  }).first();
  await card.waitFor({ state: 'attached', timeout });
  await card.locator('[data-chat-dl]').waitFor({ state: 'visible', timeout });
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout }),
    card.locator('[data-chat-dl]').click(),
  ]);
  const suggested = dl.suggestedFilename();
  assert(suggested === name, `${label}: suggested filename ${JSON.stringify(suggested)} != ${JSON.stringify(name)}`);
  const got = await fs.readFile(await dl.path());
  const gotHash = sha256(got);
  const wantHash = sha256(expectedBuf);
  assert(got.length === expectedBuf.length && gotHash === wantHash,
    `${label}: bytes mismatch got ${got.length}/${gotHash}, want ${expectedBuf.length}/${wantHash}`);
  log('download', `${label}: ${name} ${got.length}B SHA-256 ${gotHash} matched`);
}

let a = null, b = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const room = `firefox-${TOK}`;
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;

  a = await harness.createPage(relayUrl); // Chromium
  b = await harness.createPage(relayUrl, { browserName: 'firefox' });
  const uaA = await a.page.evaluate(() => navigator.userAgent);
  const uaB = await b.page.evaluate(() => navigator.userAgent);
  log('launch', `A(Chromium)=${uaA} B(Firefox)=${uaB}`);
  assert(!/Firefox\//i.test(uaA) && /Chrome\//.test(uaA), `A is not Chromium: ${uaA}`);
  assert(/Firefox\//i.test(uaB), `B is not Firefox: ${uaB}`);

  await enter(a.page, url('push'), `Chrome-${TOK}`);
  await enter(b.page, url('view'), `Firefox-${TOK}`);
  await closeRoomDetails(a.page);
  await closeRoomDetails(b.page);
  await waitNumber(a.page, '#peerCountLabel', 1, 'Chromium sees Firefox peer', 30000);
  await waitNumber(b.page, '#peerCountLabel', 1, 'Firefox sees Chromium peer', 30000);
  await waitNumber(a.page, '#fileChannelStatus', 4, 'Chromium file lanes ready', 30000);
  await waitNumber(b.page, '#fileChannelStatus', 4, 'Firefox file lanes ready', 30000);
  log('paired', 'peer=1 and four file lanes ready on both engines');

  // ---- Bidirectional text + delivery ticks ----
  const textFromA = `fx-a-${TOK}`;
  await exchangeText(a.page, b.page, textFromA, 'Chromium->Firefox');
  const textFromB = `fx-b-${TOK}`;
  await exchangeText(b.page, a.page, textFromB, 'Firefox->Chromium');

  // ---- Multi-chunk Chromium -> Firefox with SHA-256 ----
  const multiName = `fx-multi-${TOK}.bin`;
  log('send', `${multiName} ${multiBuf.length}B (${Math.ceil(multiBuf.length / 65536)} chunks) Chromium->Firefox`);
  await a.page.locator('#chatFileInput').setInputFiles({
    name: multiName, mimeType: 'application/octet-stream', buffer: multiBuf,
  });
  await downloadAndVerify(b.page, multiName, multiBuf, 'Chromium->Firefox multi-chunk');

  // ---- Reverse 0-byte Firefox -> Chromium with SHA-256 ----
  const zeroName = `fx-zero-${TOK}.bin`;
  log('send', `${zeroName} 0B Firefox->Chromium`);
  await b.page.locator('#chatFileInput').setInputFiles({
    name: zeroName, mimeType: 'application/octet-stream', buffer: zeroBuf,
  });
  await downloadAndVerify(a.page, zeroName, zeroBuf, 'Firefox->Chromium 0-byte');

  // ---- Firefox reload: local retained history + durable bytes only ----
  log('reload', 'closing Chromium peer A before Firefox reload (rules out peer replay)');
  await a.context.close();
  await b.page.reload({ waitUntil: 'load', timeout: 30000 });
  await b.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(b.page, textFromA, 'Firefox reload restores Chromium text', 30000);
  await waitText(b.page, textFromB, 'Firefox reload restores own text', 30000);
  await downloadAndVerify(b.page, multiName, multiBuf, 'Firefox reload retained multi-chunk');
  log('reload', 'Firefox retained both texts and durable attachment bytes after peer A closed');

  assert(a.pageErrors.length === 0, `Chromium page errors: ${JSON.stringify(a.pageErrors)}`);
  assert(b.pageErrors.length === 0, `Firefox page errors: ${JSON.stringify(b.pageErrors)}`);
  log('result', 'PASS Firefox<->Chromium text/receipts, multi-chunk + zero-byte file SHA-256, peer-free Firefox reload retention, no page errors');
} catch (e) {
  process.exitCode = 1;
  console.error('FAIL', e && (e.stack || e.message || e));
  const snap = async (label, p) => {
    if (!p) return { label, error: 'page unavailable' };
    try {
      return await p.page.evaluate(() => ({
        messages: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((m) => ({
          self: m.classList.contains('chat-self'),
          text: m.querySelector('.chat-text')?.textContent || '',
          receipt: (() => {
            const r = m.querySelector('.chat-receipt');
            return r ? { state: r.dataset.state, text: r.textContent } : null;
          })(),
          file: m.querySelector('.chat-file-meta')?.textContent || null,
          fileStatus: m.querySelector('[data-chat-file-status]')?.textContent || null,
          dlHidden: m.querySelector('[data-chat-dl]')?.classList.contains('hidden') ?? null,
        })),
      }));
    } catch (err) {
      return { label, error: String((err && err.message) || err) };
    }
  };
  console.error('FIREFOX-EVIDENCE ' + JSON.stringify({
    error: String((e && e.message) || e),
    a: await snap('chromium', a),
    b: await snap('firefox', b),
  }));
} finally {
  await harness.teardown();
}
