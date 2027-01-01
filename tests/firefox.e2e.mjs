// tests/firefox.e2e.mjs — focused real Firefox <-> Chromium interoperability
// gate over the shared local-Nostr chat harness (no mocks, no Chromium
// fallback, no skip): Chromium peer A, Firefox peer B.
//
// Covers:
//   1. Bidirectional live text receipts: delivery + read ACKs held manually at
//      the receiver's ctrl send boundary for sent -> delivered -> read, with
//      delivered alone NOT read; visible localized button.chat-receipt labels
//      (tick + label + read count), disabled until read, clickable details
//      dialog listing reader display names + short UUIDs (Escape closes),
//      duplicate read ACK is a no-op, incoming bubbles have no receipt, and
//      ACK/chat payloads never carry reader display names.
//   2. Real multi-chunk attachment Chromium -> Firefox downloaded and SHA-256
//      verified; reverse 0-byte attachment Firefox -> Chromium downloaded and
//      SHA-256 verified; attachment bubbles carry no receipt/tick.
//   3. Close Chromium peer first, then reload Firefox: retained texts, local
//      read receipt state, and received attachment bytes must come from local
//      storage (no peer replay), with re-download SHA-256 matching.
//   4. No page errors on either engine.
//
// Local only: static 127.0.0.1 server, minimal local Nostr relay, host-only
// ICE, offsite blocked. Run from tests/: npm run test:firefox

import { randomBytes, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createChatHarness, enter, send, waitText, until, sleep } from './chat-harness.mjs';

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

import {
  installWireTap, wireFrames, waitHeldAcks, gateState, releaseGate, replayReadAck,
  closeRoomDetails, waitMemberNames, bubbleByText, waitReceipt, assertExactReceipt,
  openReceiptDetails, closeReceiptDetails, assertDetails, getLang, labelFor,
} from './receipt-harness.mjs';

const numberIn = (page, sel) => page.evaluate((s) => {
  const m = (document.querySelector(s)?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
}, sel);

const waitNumber = (page, sel, want, label, timeout = 30000) => until(async () => {
  const n = await numberIn(page, sel);
  return n === want ? n : null;
}, label, timeout);

function assertWirePrivacy(framesByPage, ctx) {
  const names = [ctx.nameA, ctx.nameB];
  const shorts = [ctx.shortA, ctx.shortB];
  for (const [who, frames] of Object.entries(framesByPage)) {
    for (const { raw, m } of frames) {
      if (!m || typeof m !== 'object' || typeof m.type !== 'string') continue;
      if (m.type === 'chat-delivery-ack' || m.type === 'chat-read-ack') {
        const keys = Object.keys(m).sort().join(',');
        assert(keys === 'id,type,v', `${who}: ${m.type} payload shape changed: ${JSON.stringify(m)}`);
        assert(m.v === 1 && typeof m.id === 'string' && m.id.length > 0,
          `${who}: ${m.type} bad v/id: ${JSON.stringify(m)}`);
        for (const n of names) assert(!raw.includes(n), `${who}: ${m.type} carried display name ${JSON.stringify(n)}: ${raw}`);
        for (const s of shorts) assert(!raw.toLowerCase().includes(s.toLowerCase()),
          `${who}: ${m.type} carried short UUID ${JSON.stringify(s)}: ${raw}`);
      } else if (m.type === 'chat-message') {
        for (const k of ['readers', 'recipientCount', 'readBy', 'readAt', 'delivery', 'receipt']) {
          assert(!(k in m), `${who}: chat-message injected receipt field ${k}: ${raw}`);
        }
        if (m.text === ctx.textFromA) {
          assert(!raw.includes(ctx.nameB), `${who}: A->B message leaked reader name ${JSON.stringify(ctx.nameB)}: ${raw}`);
          assert(!raw.toLowerCase().includes(ctx.shortB.toLowerCase()),
            `${who}: A->B message leaked reader short UUID ${JSON.stringify(ctx.shortB)}: ${raw}`);
        }
        if (m.text === ctx.textFromB) {
          assert(!raw.includes(ctx.nameA), `${who}: B->A message leaked reader name ${JSON.stringify(ctx.nameA)}: ${raw}`);
          assert(!raw.toLowerCase().includes(ctx.shortA.toLowerCase()),
            `${who}: B->A message leaked reader short UUID ${JSON.stringify(ctx.shortA)}: ${raw}`);
        }
      } else if (m.type.startsWith('chat-sync')) {
        for (const n of names) assert(!raw.includes(n), `${who}: ${m.type} carried display name ${JSON.stringify(n)}: ${raw}`);
        for (const s of shorts) assert(!raw.toLowerCase().includes(s.toLowerCase()),
          `${who}: ${m.type} carried short UUID ${JSON.stringify(s)}: ${raw}`);
      }
    }
  }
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

const waitFileNoReceipt = (page, name, selfExpected, label, timeout = 30000) => until(async () => {
  const b = await page.evaluate((n) => {
    const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((m) => (m.querySelector('.chat-file-meta')?.textContent || '').includes(n));
    if (!msg) return null;
    const r = msg.querySelector('.chat-receipt');
    return {
      self: msg.classList.contains('chat-self'),
      receipt: r ? { state: r.dataset.state, text: r.textContent } : null,
      tickGlyphs: Array.from(msg.querySelectorAll('*')).filter((el) =>
        !el.closest('.chat-receipt') && !el.querySelector('.chat-receipt') &&
        /[✓✔]/.test(el.textContent || '')).length,
    };
  }, name);
  return b && b.self === selfExpected && b.receipt === null && b.tickGlyphs === 0 ? b : null;
}, label, timeout);

let ok = false;
let a = null, b = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const room = `firefox-${TOK}`;
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;
  const nameA = `Chrome-${TOK}`, nameB = `Firefox-${TOK}`;
  const textFromA = `fx-a-${TOK}`, textFromB = `fx-b-${TOK}`;

  a = await harness.createPage(relayUrl); // Chromium
  b = await harness.createPage(relayUrl, { browserName: 'firefox' });
  await installWireTap(a.context, { hold: true, roomToken: room });
  await installWireTap(b.context, { hold: true, roomToken: room });
  // Model a late local-history load: release Firefox's real readSync hellos
  // only after it has already read the first live text. Keep other traffic live.
  await b.context.addInitScript(() => {
    const send = RTCDataChannel.prototype.send;
    const held = [];
    let waiting = true;
    RTCDataChannel.prototype.send = function (data) {
      if (waiting && this.label === 'ctrl' && typeof data === 'string') {
        const m = JSON.parse(data);
        if (m.type === 'chat-hello' && m.readSync === 1) {
          held.push(() => send.call(this, data));
          return;
        }
      }
      return send.call(this, data);
    };
    window.__releaseReadSync = () => {
      if (!held.length) return false;
      waiting = false;
      for (const release of held.splice(0)) release();
      return true;
    };
  });
  const uaA = await a.page.evaluate(() => navigator.userAgent);
  const uaB = await b.page.evaluate(() => navigator.userAgent);
  log('launch', `A(Chromium)=${uaA} B(Firefox)=${uaB}`);
  assert(!/Firefox\//i.test(uaA) && /Chrome\//.test(uaA), `A is not Chromium: ${uaA}`);
  assert(/Firefox\//i.test(uaB), `B is not Firefox: ${uaB}`);

  await enter(a.page, url('push'), nameA);
  await enter(b.page, url('view'), nameB);
  await closeRoomDetails(a.page);
  await closeRoomDetails(b.page);
  await waitNumber(a.page, '#peerCountLabel', 1, 'Chromium sees Firefox peer', 30000);
  await waitNumber(b.page, '#peerCountLabel', 1, 'Firefox sees Chromium peer', 30000);
  await waitNumber(a.page, '#fileChannelStatus', 4, 'Chromium file lanes ready', 30000);
  await waitNumber(b.page, '#fileChannelStatus', 4, 'Firefox file lanes ready', 30000);
  await waitMemberNames(a.page, [nameB], 'Chromium resolves Firefox display name');
  await waitMemberNames(b.page, [nameA], 'Firefox resolves Chromium display name');
  log('paired', 'peer=1 and four file lanes ready on both engines');

  const uuidOf = (page) => page.evaluate(() => {
    try { return localStorage.getItem('v_donz_si_identity_uuid_v1') || ''; } catch { return ''; }
  });
  const uuidA = await uuidOf(a.page), uuidB = await uuidOf(b.page);
  assert(uuidA.length >= 8 && uuidB.length >= 8, `identity UUIDs missing: ${JSON.stringify({ uuidA, uuidB })}`);
  const shortA = uuidA.slice(0, 8), shortB = uuidB.slice(0, 8);
  const langA = await getLang(a.page), langB = await getLang(b.page);
  log('identity', `short UUIDs A=${shortA} B=${shortB} langs=${langA}/${langB}`);

  // ---- Bidirectional text + held delivery/read ACKs ----
  // Chromium A -> Firefox B: both ACK types are held at Firefox B.
  await send(a.page, textFromA);
  const aSent = await waitReceipt(a.page, textFromA, 'sent',
    labelFor(langA, 'sent'), 'A->B Chromium sent receipt', 15000);
  assertExactReceipt(aSent, 'sent', labelFor(langA, 'sent'), false, 'A->B sent');
  const aBubble = aSent;
  const textFromAId = aBubble.id;
  assert(textFromAId && textFromAId.length > 0, 'A->B bubble has no stable chat id');
  await waitText(b.page, textFromA, 'Firefox receives A text', 30000);
  const heldB = await waitHeldAcks(b.page, textFromAId, 'Firefox B holds A->B delivery + read ACK');
  assert(heldB.delivery.length === 1 && heldB.read.length === 1,
    `Firefox should hold exactly one delivery and one read ACK: ${JSON.stringify([...heldB.delivery, ...heldB.read].map((x) => x.type))}`);

  await b.page.waitForFunction(() => window.__releaseReadSync());
  await releaseGate(b.page, textFromAId, ['chat-delivery-ack'], 'Firefox B delivery ACK');
  const aDelivered = await waitReceipt(a.page, textFromA, 'delivered',
    labelFor(langA, 'delivered'), 'A->B delivered alone (not read)', 15000);
  assertExactReceipt(aDelivered, 'delivered', labelFor(langA, 'delivered'), false, 'A->B delivered');
  const bGateAfterDelivery = await gateState(b.page, textFromAId);
  assert(bGateAfterDelivery.find((x) => x.type === 'chat-read-ack')?.released === false,
    'Firefox read ACK was released with delivery ACK');
  log('delivered', `A->B delivered "${aDelivered.receipt.text}" while Firefox read ACK still held`);

  await releaseGate(b.page, textFromAId, ['chat-read-ack'], 'Firefox B read ACK');
  const aRead = await waitReceipt(a.page, textFromA, 'read',
    labelFor(langA, 'read', 1, 1), 'A->B read 1/1 after Firefox read ACK', 15000);
  assertExactReceipt(aRead, 'read', labelFor(langA, 'read', 1, 1), true, 'A->B read');
  let details = await openReceiptDetails(a.page, textFromA, 'A->B Chromium');
  assertDetails(details, [{ name: nameB, short: shortB }], [], 'A->B details');
  await closeReceiptDetails(a.page, 'A->B');
  log('read', `A->B read "${aRead.receipt.text}"; Chromium details lists Firefox ${shortB} by display name`);

  // Duplicate read ACK from Firefox B is a no-op.
  await replayReadAck(b.page, textFromAId, 'duplicate Firefox read ACK');
  await sleep(800);
  const aAfterDup = await bubbleByText(a.page, textFromA);
  assertExactReceipt(aAfterDup, 'read', labelFor(langA, 'read', 1, 1), true, 'A->B after duplicate read ACK');
  details = await openReceiptDetails(a.page, textFromA, 'A->B after duplicate');
  assertDetails(details, [{ name: nameB, short: shortB }], [], 'A->B details after duplicate');
  await closeReceiptDetails(a.page, 'A->B after duplicate');

  const incomingB = await bubbleByText(b.page, textFromA);
  assert(incomingB && incomingB.self === false && incomingB.receipt === null && incomingB.tickGlyphs === 0,
    `Firefox incoming A->B bubble must have no receipt: ${JSON.stringify(incomingB)}`);

  // Firefox B -> Chromium A: both ACK types are held at Chromium A.
  await send(b.page, textFromB);
  const bSent = await waitReceipt(b.page, textFromB, 'sent',
    labelFor(langB, 'sent'), 'B->A Firefox sent receipt', 15000);
  assertExactReceipt(bSent, 'sent', labelFor(langB, 'sent'), false, 'B->A sent');
  const textFromBId = bSent.id;
  assert(textFromBId && textFromBId.length > 0, 'B->A bubble has no stable chat id');
  await waitText(a.page, textFromB, 'Chromium receives B text', 30000);
  const heldA = await waitHeldAcks(a.page, textFromBId, 'Chromium A holds B->A delivery + read ACK');
  assert(heldA.delivery.length === 1 && heldA.read.length === 1,
    `Chromium should hold exactly one delivery and one read ACK: ${JSON.stringify([...heldA.delivery, ...heldA.read].map((x) => x.type))}`);

  await releaseGate(a.page, textFromBId, ['chat-delivery-ack'], 'Chromium A delivery ACK');
  const bDelivered = await waitReceipt(b.page, textFromB, 'delivered',
    labelFor(langB, 'delivered'), 'B->A delivered alone (not read)', 15000);
  assertExactReceipt(bDelivered, 'delivered', labelFor(langB, 'delivered'), false, 'B->A delivered');
  await releaseGate(a.page, textFromBId, ['chat-read-ack'], 'Chromium A read ACK');
  const bRead = await waitReceipt(b.page, textFromB, 'read',
    labelFor(langB, 'read', 1, 1), 'B->A read 1/1 after Chromium read ACK', 15000);
  assertExactReceipt(bRead, 'read', labelFor(langB, 'read', 1, 1), true, 'B->A read');
  details = await openReceiptDetails(b.page, textFromB, 'B->A Firefox');
  assertDetails(details, [{ name: nameA, short: shortA }], [], 'B->A Firefox details');
  await closeReceiptDetails(b.page, 'B->A Firefox');
  const incomingA = await bubbleByText(a.page, textFromB);
  assert(incomingA && incomingA.self === false && incomingA.receipt === null && incomingA.tickGlyphs === 0,
    `Chromium incoming B->A bubble must have no receipt: ${JSON.stringify(incomingA)}`);
  log('read', `B->A read "${bRead.receipt.text}"; Firefox details lists Chromium ${shortA} by display name`);

  // Privacy: ACK shapes unchanged/read-only (type,v,id), no display names
  // injected into ACKs or normal chat payloads.
  const frames = { A: await wireFrames(a.page), B: await wireFrames(b.page) };
  // Both directions have completed a round trip on the ordered ctrl channel.
  assert(!frames.A.some(({ m }) => m.type === 'chat-read-request' && m.ids.includes(textFromAId)),
    'late readSync requested a live message from the same channel');
  assert(frames.B.filter(({ m }) => m.type === 'chat-read-ack' && m.id === textFromAId).length === 1,
    'late readSync duplicated the live read ACK');
  assertWirePrivacy(frames, {
    nameA, nameB, shortA, shortB, textFromA, textFromB,
  });
  log('privacy', 'delivery/read ACK frames are exactly {type,v:1,id}; chat payloads leak no reader names');

  // ---- Multi-chunk Chromium -> Firefox with SHA-256 + no file receipt ----
  const multiName = `fx-multi-${TOK}.bin`;
  log('send', `${multiName} ${multiBuf.length}B (${Math.ceil(multiBuf.length / 65536)} chunks) Chromium->Firefox`);
  await a.page.locator('#chatFileInput').setInputFiles({
    name: multiName, mimeType: 'application/octet-stream', buffer: multiBuf,
  });
  await downloadAndVerify(b.page, multiName, multiBuf, 'Chromium->Firefox multi-chunk');
  await waitFileNoReceipt(a.page, multiName, true, 'Chromium own multi-chunk file has no receipt');
  await waitFileNoReceipt(b.page, multiName, false, 'Firefox incoming multi-chunk file has no receipt');

  // ---- Reverse 0-byte Firefox -> Chromium with SHA-256 + no file receipt ----
  const zeroName = `fx-zero-${TOK}.bin`;
  log('send', `${zeroName} 0B Firefox->Chromium`);
  await b.page.locator('#chatFileInput').setInputFiles({
    name: zeroName, mimeType: 'application/octet-stream', buffer: zeroBuf,
  });
  await downloadAndVerify(a.page, zeroName, zeroBuf, 'Firefox->Chromium 0-byte');
  await waitFileNoReceipt(b.page, zeroName, true, 'Firefox own 0-byte file has no receipt');
  await waitFileNoReceipt(a.page, zeroName, false, 'Chromium incoming 0-byte file has no receipt');

  // ---- Firefox reload: local retained history + durable bytes only ----
  log('reload', 'closing Chromium peer A before Firefox reload (rules out peer replay)');
  await a.context.close();
  await b.page.reload({ waitUntil: 'load', timeout: 30000 });
  await b.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitText(b.page, textFromA, 'Firefox reload restores Chromium text', 30000);
  await waitText(b.page, textFromB, 'Firefox reload restores own text', 30000);
  const langReload = await getLang(b.page);
  const reloadedOwn = await waitReceipt(b.page, textFromB, 'read',
    labelFor(langReload, 'read', 1, 1), 'Firefox own read receipt survives reload', 30000);
  assertExactReceipt(reloadedOwn, 'read', labelFor(langReload, 'read', 1, 1), true, 'Firefox after reload');
  const reloadedIncoming = await bubbleByText(b.page, textFromA);
  assert(reloadedIncoming && reloadedIncoming.self === false && reloadedIncoming.receipt === null && reloadedIncoming.tickGlyphs === 0,
    `Firefox reloaded incoming bubble must have no receipt: ${JSON.stringify(reloadedIncoming)}`);
  details = await openReceiptDetails(b.page, textFromB, 'Firefox after reload');
  assertDetails(details, [{ name: nameA, short: shortA }], [], 'Firefox reloaded own receipt details');
  await closeReceiptDetails(b.page, 'Firefox after reload');
  await downloadAndVerify(b.page, multiName, multiBuf, 'Firefox reload retained multi-chunk');
  await waitFileNoReceipt(b.page, multiName, false, 'Firefox reload retained file has no receipt');
  log('reload', `Firefox retained both texts, own read receipt "${reloadedOwn.receipt.text}" + reader ${shortA}, and durable attachment bytes after peer A closed`);

  assert(a.pageErrors.length === 0, `Chromium page errors: ${JSON.stringify(a.pageErrors)}`);
  assert(b.pageErrors.length === 0, `Firefox page errors: ${JSON.stringify(b.pageErrors)}`);
  log('result', 'PASS Firefox<->Chromium visible read receipts (held delivery+read, delivered≠read, duplicate safe, details, reload), multi-chunk + zero-byte file SHA-256/no receipt, peer-free Firefox reload, no page errors');
  ok = true;
} catch (e) {
  process.exitCode = 1;
  console.error('FAIL', e && (e.stack || e.message || e));
  const snap = async (label, p) => {
    if (!p) return { label, error: 'page unavailable' };
    try {
      return await p.page.evaluate(() => {
        const d = document.querySelector('#chatReceiptDetails');
        return {
          messages: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((m) => ({
            self: m.classList.contains('chat-self'),
            text: m.querySelector('.chat-text')?.textContent || '',
            receipt: (() => {
              const r = m.querySelector('.chat-receipt');
              return r ? { state: r.dataset.state, text: r.textContent, disabled: 'disabled' in r ? r.disabled : null } : null;
            })(),
            file: m.querySelector('.chat-file-meta')?.textContent || null,
            fileStatus: m.querySelector('[data-chat-file-status]')?.textContent || null,
            dlHidden: m.querySelector('[data-chat-dl]')?.classList.contains('hidden') ?? null,
          })),
          details: d ? { open: d.tagName === 'DIALOG' ? d.open : true, items: Array.from(d.querySelectorAll('li')).map((li) => li.innerText) } : null,
          gate: (window.__receiptGate || []).map((x) => ({ type: x.type, id: x.id, released: x.released, err: x.error })),
        };
      });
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
process.exit(ok ? 0 : 1);
