// tests/chat-receipts.e2e.mjs — Telegram-style sent/delivered/read receipts on
// own chat messages. Three real Chromium peers share a room over the local
// Nostr chat harness (tests/chat-harness.mjs): A sends live text, B and C are
// two real readers. A fourth page joins later as a replay newcomer, then is
// reused for the offline (0 peers) no-tick case.
//
// Public DOM contract under test:
//   #chatList .chat-msg(.chat-self) button.chat-receipt[data-state=sent|delivered|read]
//     data-state=sent|delivered|read, disabled until read, aria-haspopup=dialog,
//     visible localized label + tick(s), read count at read (e.g. Read 1/2).
//   #chatReceiptDetails native <dialog> with visible <li> readers (display name
//     + short UUID), closed by Escape.
//   #chatList .chat-unread-divider / .conversation-unread sidecar badge.
// Wire contract: chat-delivery-ack {type,v:1,id} unchanged; chat-read-ack
// {type,v:1,id} (no display names); those control frames create no unread
// state, and sender receipt data is never replayed to newcomers.
// No app internals are called; held ACKs are real ctrl frames released manually
// through a transport gate, not synthetic MessageEvents.

import { randomBytes } from 'node:crypto';
import { createChatHarness, enter, send, waitText, until, sleep } from './chat-harness.mjs';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);
const harness = createChatHarness(log);

import {
  blockReceiptPair, installWireTap, wireFrames, waitHeldAcks, gateState, releaseGate, replayReadAck,
  closeRoomDetails, waitMemberNames, bubbleByText, waitReceipt, assertExactReceipt,
  openReceiptDetails, closeReceiptDetails, assertDetails, getLang, langKey, labelFor,
} from './receipt-harness.mjs';

const waitPeers = (page, want, label, timeout = 30000) => until(() => page.evaluate((n) => {
  const m = (document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/);
  return !!m && Number(m[0]) === n;
}, want), label, timeout);

const countText = (page, text) => page.evaluate((t) => Array.from(
  document.querySelectorAll('#chatList .chat-msg .chat-text')
).filter((el) => (el.textContent || '') === t).length, text);

const unreadSnapshot = (page) => page.evaluate(() => ({
  badge: document.querySelectorAll('.conversation-unread').length,
  divider: document.querySelectorAll('#chatList .chat-unread-divider').length,
}));
async function assertNoUnread(page, ctx) {
  const snap = await unreadSnapshot(page);
  assert(snap.badge === 0 && snap.divider === 0, `${ctx}: unread UI created: ${JSON.stringify(snap)}`);
}

function assertWirePrivacy(framesByPage, ctx) {
  const names = [ctx.nameA, ctx.nameB, ctx.nameC];
  const shorts = [ctx.shortA, ctx.shortB, ctx.shortC];
  let markerHistorySeen = false;
  let markerBackHistorySeen = false;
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
        if (m.text === ctx.marker) {
          for (const n of [ctx.nameB, ctx.nameC]) assert(!raw.includes(n), `${who}: marker payload leaked reader name ${JSON.stringify(n)}: ${raw}`);
          for (const s of [ctx.shortB, ctx.shortC]) assert(!raw.toLowerCase().includes(s.toLowerCase()),
            `${who}: marker payload leaked reader short UUID ${JSON.stringify(s)}: ${raw}`);
        }
        if (m.text === ctx.markerBack) {
          for (const n of [ctx.nameA, ctx.nameC]) assert(!raw.includes(n), `${who}: reverse payload leaked reader name ${JSON.stringify(n)}: ${raw}`);
          for (const s of [ctx.shortA, ctx.shortC]) assert(!raw.toLowerCase().includes(s.toLowerCase()),
            `${who}: reverse payload leaked reader short UUID ${JSON.stringify(s)}: ${raw}`);
        }
      } else if (m.type.startsWith('chat-sync')) {
        for (const n of names) assert(!raw.includes(n), `${who}: ${m.type} carried display name ${JSON.stringify(n)}: ${raw}`);
        for (const s of shorts) assert(!raw.toLowerCase().includes(s.toLowerCase()),
          `${who}: ${m.type} carried short UUID ${JSON.stringify(s)}: ${raw}`);
      } else if (m.type === 'chat-history' && Array.isArray(m.batch)) {
        for (const rec of m.batch) {
          if (!rec || typeof rec !== 'object') continue;
          const isMarker = rec.id === ctx.markerId || rec.text === ctx.marker;
          const isBack = rec.id === ctx.markerBackId || rec.text === ctx.markerBack;
          if (!isMarker && !isBack) continue;
          if (isMarker) markerHistorySeen = true; else markerBackHistorySeen = true;
          for (const k of ['readers', 'recipientCount', 'readBy', 'readAt', 'delivery', 'readReceipt', 'pendingReaders', 'readerId', 'mine', 'read']) {
            assert(!(k in rec), `${who}: replayed record leaked receipt field ${k}: ${JSON.stringify(rec)}`);
          }
          const recRaw = JSON.stringify(rec);
          const blockedNames = isMarker ? [ctx.nameB, ctx.nameC] : [ctx.nameA, ctx.nameC];
          const blockedShorts = isMarker ? [ctx.shortB, ctx.shortC] : [ctx.shortA, ctx.shortC];
          for (const n of blockedNames) assert(!recRaw.includes(n), `${who}: replayed record leaked reader name ${JSON.stringify(n)}: ${recRaw}`);
          for (const s of blockedShorts) assert(!recRaw.toLowerCase().includes(s.toLowerCase()),
            `${who}: replayed record leaked reader short UUID ${JSON.stringify(s)}: ${recRaw}`);
        }
      }
    }
  }
  assert(markerHistorySeen, 'newcomer history replay did not contain the original marker record');
  assert(markerBackHistorySeen, 'newcomer history replay did not contain the reverse marker record');
}

let ok = false;
let a = null, b = null, c = null, d = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const room = `receipts-${TOK}`;
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;
  const nameA = `A-${TOK}`, nameB = `B-${TOK}`, nameC = `C-${TOK}`;

  a = await harness.createPage(relayUrl);
  b = await harness.createPage(relayUrl);
  c = await harness.createPage(relayUrl);
  // Hold ACKs on EVERY peer: B/C for A's message, then A/C for B's reverse
  // message. A never receives live text until the reverse leg, so its gate is
  // idle during the first leg.
  await installWireTap(a.context, { hold: true, roomToken: room });
  await installWireTap(b.context, { hold: true, roomToken: room });
  await installWireTap(c.context, { hold: true, roomToken: room });
  const bridge = process.argv.includes('--bridge');
  if (bridge) await blockReceiptPair(b, c);
  log('launch', 'three Chromium peers up');

  await enter(a.page, url('push'), nameA);
  await enter(b.page, url('view'), nameB);
  await enter(c.page, url('view'), nameC);
  // Setting a display name auto-opens room details; read tracking requires
  // the message to be actually visible in the active chat, so close it.
  await closeRoomDetails(a.page);
  await closeRoomDetails(b.page);
  await closeRoomDetails(c.page);
  await waitPeers(a.page, 2, 'A sees two readers');
  await waitPeers(b.page, 2, 'B sees A and C');
  await waitPeers(c.page, 2, 'C sees A and B');
  await waitMemberNames(a.page, [nameB, nameC], 'A resolves both reader display names');

  const uuidOf = (page) => page.evaluate(() => {
    try { return localStorage.getItem('v_donz_si_identity_uuid_v1') || ''; } catch { return ''; }
  });
  const uuidA = await uuidOf(a.page), uuidB = await uuidOf(b.page), uuidC = await uuidOf(c.page);
  assert(uuidA.length >= 8 && uuidB.length >= 8 && uuidC.length >= 8,
    `identity UUIDs missing: ${JSON.stringify({ uuidA, uuidB, uuidC })}`);
  const shortA = uuidA.slice(0, 8), shortB = uuidB.slice(0, 8), shortC = uuidC.slice(0, 8);
  const langA0 = await getLang(a.page), langB = await getLang(b.page);
  log('identity', `short UUIDs A=${shortA} B=${shortB} C=${shortC} lang=${langA0}`);

  const marker = `receipt-${TOK}`;
  await send(a.page, marker);
  const markerBubble = await waitReceipt(a.page, marker, 'sent',
    labelFor(langA0, 'sent'), 'A shows localized sent receipt', 15000);
  assertExactReceipt(markerBubble, 'sent', labelFor(langA0, 'sent'), false, 'A sent');
  const markerId = markerBubble.id;
  assert(markerId && markerId.length > 0, `A sent bubble has no stable chat id: ${JSON.stringify(markerBubble)}`);
  log('sent', `A shows button.chat-receipt[data-state=sent] "${markerBubble.receipt.text}" (disabled)`);
  await assertNoUnread(a.page, 'A before ACK release');

  // Both real readers receive LIVE text and queue delivery + read ACKs; both
  // frames are held before they can reach A.
  await waitText(b.page, marker, 'B receives A message');
  await waitText(c.page, marker, 'C receives A message');
  const heldB = await waitHeldAcks(b.page, markerId, 'B holds delivery + read ACK');
  const heldC = await waitHeldAcks(c.page, markerId, 'C holds delivery + read ACK');
  assert(heldB.delivery.length === 1 && heldB.read.length === 1,
    `B should hold exactly one delivery and one read ACK: ${JSON.stringify([...heldB.delivery, ...heldB.read].map((x) => x.type))}`);
  assert(heldC.delivery.length === 1 && heldC.read.length === 1,
    `C should hold exactly one delivery and one read ACK: ${JSON.stringify([...heldC.delivery, ...heldC.read].map((x) => x.type))}`);
  await assertNoUnread(a.page, 'A after ACK queued');
  await assertNoUnread(b.page, 'B after ACK queued');
  await assertNoUnread(c.page, 'C after ACK queued');

  // Delivery ACKs alone (2 recipients) advance to delivered, never read.
  await releaseGate(b.page, markerId, ['chat-delivery-ack'], 'B delivery ACK');
  await releaseGate(c.page, markerId, ['chat-delivery-ack'], 'C delivery ACK');
  const delivered = await waitReceipt(a.page, marker, 'delivered',
    labelFor(langA0, 'delivered'), 'A advances to localized delivered after both delivery ACKs', 15000);
  assertExactReceipt(delivered, 'delivered', labelFor(langA0, 'delivered'), false, 'A delivered');
  assert(await a.page.locator('#chatReceiptDetails').isHidden(), 'receipt details opened before any read ACK');
  for (const [who, page] of [['B', b.page], ['C', c.page]]) {
    const gate = await gateState(page, markerId);
    assert(gate.find((x) => x.type === 'chat-read-ack')?.released === false,
      `${who} read ACK was released with delivery ACK`);
  }
  log('delivered', `A shows "${delivered.receipt.text}" with both read ACKs still held (delivered alone is not read)`);

  // First reader: read 1/2, clickable button opens details with only B.
  await releaseGate(b.page, markerId, ['chat-read-ack'], 'B read ACK');
  const readOne = await waitReceipt(a.page, marker, 'read',
    labelFor(langA0, 'read', 1, 2), 'A advances to read 1/2 after B read ACK', 15000);
  assertExactReceipt(readOne, 'read', labelFor(langA0, 'read', 1, 2), true, 'A read 1/2');
  const gateCAfterB = await gateState(c.page, markerId);
  assert(gateCAfterB.find((x) => x.type === 'chat-read-ack')?.released === false,
    'C read ACK escaped before its reader was released');
  let details = await openReceiptDetails(a.page, marker, 'A');
  assertDetails(details, [{ name: nameB, short: shortB }], [{ name: nameC, short: shortC }],
    'A read 1/2 details');
  log('read1', `A shows "${readOne.receipt.text}"; details lists ${nameB} + ${shortB} only`);
  await closeReceiptDetails(a.page, 'A read 1/2');

  // Duplicate read ACK from B is a no-op (same 1/2, no duplicate reader row).
  await replayReadAck(b.page, markerId, 'duplicate B read ACK');
  await sleep(800);
  const afterDup = await bubbleByText(a.page, marker);
  assertExactReceipt(afterDup, 'read', labelFor(langA0, 'read', 1, 2), true, 'A after duplicate B read ACK');
  assert((await countText(a.page, marker)) === 1, `duplicate read ACK changed bubble count for ${marker}`);
  details = await openReceiptDetails(a.page, marker, 'A');
  assertDetails(details, [{ name: nameB, short: shortB }], [{ name: nameC, short: shortC }],
    'A details after duplicate B read ACK');
  await closeReceiptDetails(a.page, 'A after duplicate');
  log('duplicate', 'replayed B chat-read-ack stayed read 1/2 with a single B row');

  // Second reader: read 2/2 and both names/short UUIDs visible in details.
  await releaseGate(c.page, markerId, ['chat-read-ack'], 'C read ACK');
  const readTwo = await waitReceipt(a.page, marker, 'read',
    labelFor(langA0, 'read', 2, 2), 'A advances to read 2/2 after C read ACK', 15000);
  assertExactReceipt(readTwo, 'read', labelFor(langA0, 'read', 2, 2), true, 'A read 2/2');
  details = await openReceiptDetails(a.page, marker, 'A');
  assertDetails(details,
    [{ name: nameB, short: shortB }, { name: nameC, short: shortC }], [],
    'A read 2/2 details');
  log('read2', `A shows "${readTwo.receipt.text}"; details lists both readers with short UUIDs`);
  await closeReceiptDetails(a.page, 'A read 2/2');
  await assertNoUnread(a.page, 'A after read ACKs');
  await assertNoUnread(b.page, 'B after read ACKs');
  await assertNoUnread(c.page, 'C after read ACKs');

  // Incoming bubbles on both readers carry NO receipt/tick of any kind.
  for (const [who, page] of [['B', b.page], ['C', c.page]]) {
    const incoming = await bubbleByText(page, marker);
    assert(incoming && incoming.self === false, `${who} incoming bubble missing: ${JSON.stringify(incoming)}`);
    assert(incoming.receipt === null && incoming.tickGlyphs === 0,
      `${who} incoming bubble must have no receipt: ${JSON.stringify(incoming)}`);
  }

  // Reverse direction: B sends; A and C are held delivery+read so delivered
  // alone is again separate from read for the Firefox/Chromium path parity.
  // The technical peer count includes provisional PCs. C can receive history
  // later without ever owing a live ACK if B sends before B–C ctrl opens.
  await Promise.all([
    waitMemberNames(b.page, [nameA, nameC], 'B has live ctrl to A and C'),
    waitMemberNames(c.page, [nameB], 'C has live ctrl to B'),
  ]);
  if (bridge) {
    for (const [page, id] of [[b.page, uuidC], [c.page, uuidB]]) {
      const row = page.locator(`#roomMemberList [data-peer-id="${id}"][data-bridge-via="${uuidA}"]`);
      assert(await row.count() === 1, 'reverse live message must use A as bridge');
    }
    log('bridge', 'B and C both connected via A before reverse send');
  }
  const markerBack = `receipt-back-${TOK}`;
  await send(b.page, markerBack);
  const backBubble = await waitReceipt(b.page, markerBack, 'sent',
    labelFor(langB, 'sent'), 'B shows localized sent receipt', 15000);
  assertExactReceipt(backBubble, 'sent', labelFor(langB, 'sent'), false, 'B reverse sent');
  const markerBackId = backBubble.id;
  assert(markerBackId && markerBackId.length > 0, 'B reverse bubble has no stable chat id');
  await waitText(a.page, markerBack, 'A receives B reverse message');
  await waitText(c.page, markerBack, 'C receives B reverse message');
  const heldBackA = await waitHeldAcks(a.page, markerBackId, 'A holds reverse delivery + read ACK');
  const heldBackC = await waitHeldAcks(c.page, markerBackId, 'C holds reverse delivery + read ACK');
  assert(heldBackA.delivery.length === 1 && heldBackA.read.length === 1,
    `A reverse ACK counts wrong: ${JSON.stringify([...heldBackA.delivery, ...heldBackA.read].map((x) => x.type))}`);
  assert(heldBackC.delivery.length === 1 && heldBackC.read.length === 1,
    `C reverse ACK counts wrong: ${JSON.stringify([...heldBackC.delivery, ...heldBackC.read].map((x) => x.type))}`);

  await releaseGate(a.page, markerBackId, ['chat-delivery-ack'], 'A reverse delivery ACK');
  await releaseGate(c.page, markerBackId, ['chat-delivery-ack'], 'C reverse delivery ACK');
  const backDelivered = await waitReceipt(b.page, markerBack, 'delivered',
    labelFor(langB, 'delivered'), 'B reverse advances to delivered only', 15000);
  assertExactReceipt(backDelivered, 'delivered', labelFor(langB, 'delivered'), false, 'B reverse delivered');
  await releaseGate(a.page, markerBackId, ['chat-read-ack'], 'A reverse read ACK');
  const backReadOne = await waitReceipt(b.page, markerBack, 'read',
    labelFor(langB, 'read', 1, 2), 'B reverse advances to read 1/2', 15000);
  assertExactReceipt(backReadOne, 'read', labelFor(langB, 'read', 1, 2), true, 'B reverse read 1/2');
  await releaseGate(c.page, markerBackId, ['chat-read-ack'], 'C reverse read ACK');
  const backReadTwo = await waitReceipt(b.page, markerBack, 'read',
    labelFor(langB, 'read', 2, 2), 'B reverse advances to read 2/2', 15000);
  assertExactReceipt(backReadTwo, 'read', labelFor(langB, 'read', 2, 2), true, 'B reverse read 2/2');
  for (const [who, page] of [['A', a.page], ['C', c.page]]) {
    const incomingBack = await bubbleByText(page, markerBack);
    assert(incomingBack && incomingBack.self === false, `${who} reverse incoming bubble missing`);
    assert(incomingBack.receipt === null && incomingBack.tickGlyphs === 0,
      `${who} reverse incoming bubble must have no receipt: ${JSON.stringify(incomingBack)}`);
  }
  log('reverse', `B reverse reaches "${backReadTwo.receipt.text}"; A/C incoming bubbles tick-less`);

  // Privacy/replay: a newcomer joins AFTER the room has read receipts. Replay
  // payloads and every other chat payload must carry no reader display names
  // or sender receipt fields; newcomer receives no receipt and sends no ACK.
  d = await harness.createPage(relayUrl);
  await installWireTap(d.context, { hold: false, roomToken: room });
  await enter(d.page, url('view'));
  await waitText(d.page, marker, 'newcomer D receives replayed marker', 60000);
  await waitText(d.page, markerBack, 'newcomer D receives replayed reverse marker', 60000);
  for (const text of [marker, markerBack]) {
    const bub = await bubbleByText(d.page, text);
    assert(bub && bub.self === false && bub.receipt === null && bub.tickGlyphs === 0,
      `newcomer replay must have no receipt for ${text}: ${JSON.stringify(bub)}`);
  }
  const allReceiptsD = await d.page.evaluate(() => document.querySelectorAll('#chatList .chat-receipt').length);
  assert(allReceiptsD === 0, `newcomer DOM contains ${allReceiptsD} receipt(s) for replayed messages`);
  const frames = {
    A: await wireFrames(a.page),
    B: await wireFrames(b.page),
    C: await wireFrames(c.page),
    D: await wireFrames(d.page),
  };
  assertWirePrivacy(frames, {
    nameA, nameB, nameC, shortA, shortB, shortC, marker, markerBack, markerId, markerBackId,
  });
  const dAcks = frames.D.map((x) => x.m).filter((m) => m && (m.type === 'chat-delivery-ack' || m.type === 'chat-read-ack') &&
    (m.id === markerId || m.id === markerBackId));
  assert(dAcks.length === 0, `newcomer sent ACK(s) for replayed history: ${JSON.stringify(dAcks)}`);
  log('privacy', 'ACK shapes exact (type,v,id); replayed/chat payloads leak no reader names or receipt fields');

  // Offline: reuse D in a manual room with 0 peers. Own text must have NO tick.
  await d.page.goto('about:blank');
  await enter(d.page, `${baseUrl}?embed=1#push=${encodeURIComponent(`receipts-offline-${TOK}`)}&signal=manual`);
  const markerOffline = `receipt-offline-${TOK}`;
  await send(d.page, markerOffline);
  await waitText(d.page, markerOffline, 'D own offline message rendered');
  const offline = await bubbleByText(d.page, markerOffline);
  assert(offline && offline.self === true, `offline bubble missing: ${JSON.stringify(offline)}`);
  assert(offline.receipt === null && offline.tickGlyphs === 0,
    `offline own message must have NO receipt: ${JSON.stringify(offline)}`);
  log('offline', 'offline 0-peer own message has no receipt');

  // Localized labels: switch A to the other language; the visible receipt text
  // must follow (not just a tooltip or internal attribute), and survive reload.
  const switchedLang = langKey(langA0) === 'en' ? 'zh-CN' : 'en';
  await a.page.selectOption('#languageSelect', switchedLang);
  const readTwoSwitched = await waitReceipt(a.page, marker, 'read',
    labelFor(switchedLang, 'read', 2, 2), `A receipt localized in ${switchedLang}`, 15000);
  assertExactReceipt(readTwoSwitched, 'read', labelFor(switchedLang, 'read', 2, 2), true,
    `A read 2/2 (${switchedLang})`);
  log('i18n', `A visible receipt switches to "${readTwoSwitched.receipt.text}"`);

  // Reload persistence: read state, reader count, and the reader names/short
  // UUIDs in details survive from local storage.
  await a.page.reload({ waitUntil: 'load' });
  await a.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  const langRunner = await getLang(a.page);
  const afterReload = await waitReceipt(a.page, marker, 'read',
    labelFor(langRunner, 'read', 2, 2), 'A read 2/2 survives reload', 30000);
  assertExactReceipt(afterReload, 'read', labelFor(langRunner, 'read', 2, 2), true, 'A after reload');
  assert((await countText(a.page, marker)) === 1, `marker bubble duplicated after reload: ${marker}`);
  details = await openReceiptDetails(a.page, marker, 'A after reload');
  assertDetails(details,
    [{ name: nameB, short: shortB }, { name: nameC, short: shortC }], [],
    'A reloaded read 2/2 details');
  await closeReceiptDetails(a.page, 'A after reload');
  log('reload', `A restores "${afterReload.receipt.text}" with both stored readers after reload`);

  log('result', 'PASS sent→delivered→read with 2 readers, delivered≠read, duplicate safe, Escape details, reload persistence, localized labels, reverse direction, replay privacy, offline no tick');
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
  process.exitCode = 1;
  try {
    const snap = async (label, p) => {
      if (!p || !p.page) return { label, error: 'page unavailable' };
      try {
        return await p.page.evaluate(() => {
          const d = document.querySelector('#chatReceiptDetails');
          return {
            messages: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((m) => ({
              id: m.getAttribute('data-chat-id'),
              self: m.classList.contains('chat-self'),
              text: m.querySelector('.chat-text')?.textContent || '',
              receipt: (() => {
                const r = m.querySelector('.chat-receipt');
                return r ? {
                  tag: r.tagName.toLowerCase(), state: r.dataset.state, text: r.textContent,
                  disabled: 'disabled' in r ? r.disabled : null, ariaHaspopup: r.getAttribute('aria-haspopup'),
                } : null;
              })(),
            })),
            details: d ? { open: d.tagName === 'DIALOG' ? d.open : true, items: Array.from(d.querySelectorAll('li')).map((li) => li.innerText) } : null,
            badges: document.querySelectorAll('.conversation-unread').length,
            dividers: document.querySelectorAll('#chatList .chat-unread-divider').length,
            gate: (window.__receiptGate || []).map((x) => ({ type: x.type, id: x.id, released: x.released, err: x.error })),
          };
        });
      } catch (err) { return { label, error: String((err && err.message) || err) }; }
    };
    console.error('RECEIPT-EVIDENCE ' + JSON.stringify({
      error: String((e && e.message) || e),
      a: await snap('A', a), b: await snap('B', b), c: await snap('C', c), d: await snap('D', d),
    }));
  } catch (diagErr) { console.error('RECEIPT-EVIDENCE-ERROR ' + String((diagErr && diagErr.message) || diagErr)); }
} finally {
  await harness.teardown();
}
process.exit(ok ? 0 : 1);
