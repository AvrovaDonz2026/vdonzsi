// tests/offline-read.e2e.mjs — read receipts retried after the sender
// reconnects. A parks B at the top, sends live text (A shows Delivered), drops
// off the network, B reads it while A is gone, then A rejoins the same room
// and must end at exactly one Read 1/1. A second pass keeps B parked above a
// fresh message across reconnect: no read ACK may be fabricated. Real UI +
// wire tap only; app state and ACKs are never touched.

import { randomBytes } from 'node:crypto';
import { createChatHarness, enter, send, waitText, until, sleep } from './chat-harness.mjs';
import {
  installWireTap, wireFrames, closeRoomDetails, bubbleByText, waitReceipt, assertExactReceipt,
  openReceiptDetails, closeReceiptDetails, getLang, labelFor,
} from './receipt-harness.mjs';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const log = (stage, msg) => console.log(`[${stage} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const assert = (c, m) => { if (!c) throw new Error(m); };
const harness = createChatHarness(log);

const waitPeers = (page, want, label, timeout = 30000) => until(() => page.evaluate((n) =>
  Number((document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/)?.[0]) === n, want), label, timeout);
const countText = (page, text) => page.evaluate((t) => Array.from(
  document.querySelectorAll('#chatList .chat-msg .chat-text')
).filter((el) => (el.textContent || '') === t).length, text);

// Same geometry/hit-test the app's read tracker uses: the text node must lie
// inside the scroll viewport and be what elementFromPoint hits.
const seesText = (page, text) => page.evaluate((t) => {
  const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
    .find((m) => m.querySelector('.chat-text')?.textContent === t);
  const list = document.querySelector('#chatList');
  if (!msg || !list) return false;
  const node = msg.querySelector('.chat-text');
  const lr = list.getBoundingClientRect(), r = node.getBoundingClientRect();
  const top = Math.max(lr.top, r.top), bottom = Math.min(lr.bottom, r.bottom);
  if (bottom - top < Math.min(r.height, lr.height) / 2) return false;
  return node.contains(document.elementFromPoint(r.left + r.width / 2, (top + bottom) / 2));
}, text);

async function parkAtTop(page, label) {
  await page.evaluate(() => { document.getElementById('chatList').scrollTop = 0; });
  await until(() => page.evaluate(() => document.getElementById('chatList').scrollTop === 0 &&
    !document.getElementById('chatJumpLatestBtn').classList.contains('hidden')), label);
}
async function reopen(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
}
const waitRequest = (page, id, label) => until(async () => {
  const f = (await wireFrames(page)).find(({ m }) => m?.type === 'chat-read-request' && m.v === 1 &&
    Array.isArray(m.ids) && m.ids.includes(id));
  return f && f.m;
}, label);

let ok = false, a = null, b = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const room = `offline-read-${TOK}`;
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;
  const nameA = `A-${TOK}`, nameB = `B-${TOK}`;
  a = await harness.createPage(relayUrl);
  b = await harness.createPage(relayUrl);
  await installWireTap(a.context, { hold: false, roomToken: room });
  await installWireTap(b.context, { hold: false, roomToken: room });
  await enter(a.page, url('push'), nameA);
  await enter(b.page, url('view'), nameB);
  await closeRoomDetails(a.page);
  await closeRoomDetails(b.page);
  await waitPeers(a.page, 1, 'A sees B');
  await waitPeers(b.page, 1, 'B sees A');
  await until(() => a.page.evaluate((n) => document.querySelector('#roomMemberList').textContent.includes(n), nameB),
    'A resolves B display name');

  // Seed B's timeline so a new message lands well below the parked viewport.
  let lastSeed = '';
  for (let i = 0; i < 30; i++) {
    lastSeed = `seed-${String(i).padStart(2, '0')}-${TOK}`;
    await send(b.page, lastSeed);
  }
  await waitText(a.page, lastSeed, 'A receives all seed messages');

  const target = `offline-read-${TOK}`;
  const langA0 = await getLang(a.page);
  await parkAtTop(b.page, 'B parked at the top of the timeline');
  await send(a.page, target);
  const sent1 = await waitReceipt(a.page, target, 'delivered', labelFor(langA0, 'delivered'),
    'A shows delivered while B is parked above', 15000);
  assertExactReceipt(sent1, 'delivered', labelFor(langA0, 'delivered'), false, 'A first delivered');
  const id1 = sent1.id;
  await waitText(b.page, target, 'B receives target DOM while parked');
  assert(!(await seesText(b.page, target)), 'B must not see the parked target before disconnect');
  await sleep(500);
  assert((await bubbleByText(a.page, target))?.receipt?.state === 'delivered',
    'A must still be unread (delivered) before the disconnect');
  log('sent', `A shows delivered for ${id1}; B parked at top`);

  await a.page.goto('about:blank');
  await waitPeers(b.page, 0, 'B sees sender offline');
  await b.page.locator('#chatJumpLatestBtn').click();
  await until(() => seesText(b.page, target), 'B actually sees the message while A is offline');
  await sleep(900); // let the read-observer/persist frame settle with no sender session
  await reopen(a.page, url('push'));
  await waitPeers(a.page, 1, 'A rejoins and sees B again');
  const req1 = await waitRequest(a.page, id1, 'A requests pending read state after reconnect');
  assert(req1 && req1.v === 1, `bad chat-read-request: ${JSON.stringify(req1)}`);
  const langA = await getLang(a.page);
  const expectedRead = labelFor(langA, 'read', 1, 1);
  const read1 = await waitReceipt(a.page, target, 'read', expectedRead, 'A shows Read 1/1 after reconnect', 30000);
  assertExactReceipt(read1, 'read', expectedRead, true, 'A reconnected read');
  assert(read1.id === id1, `durable message id changed across reconnect: ${read1.id} != ${id1}`);
  assert((await countText(a.page, target)) === 1, 'offline-read message duplicated after reconnect');
  const rows = await openReceiptDetails(a.page, target);
  assert(rows.length === 1 && rows[0].includes(nameB), `expected exactly B in read details: ${JSON.stringify(rows)}`);
  await closeReceiptDetails(a.page);
  log('reconnected', `A restored "${expectedRead}" with one B reader row and no duplicate bubble`);

  // Second pass: B stays parked above a fresh message for the whole reconnect.
  const target2 = `still-covered-${TOK}`;
  await parkAtTop(b.page, 'B parked at top again');
  await send(a.page, target2);
  const sent2 = await waitReceipt(a.page, target2, 'delivered', labelFor(langA, 'delivered'),
    'A shows target2 delivered', 15000);
  const id2 = sent2.id;
  await waitText(b.page, target2, 'B receives target2 DOM while parked');
  assert(!(await seesText(b.page, target2)), 'B must not see target2 before disconnect');
  await sleep(500); // allow the debounced delivery update to reach IndexedDB
  await a.page.goto('about:blank');
  await waitPeers(b.page, 0, 'B sees sender offline before covered reconnect');
  const topBefore = await b.page.evaluate(() => document.getElementById('chatList').scrollTop);
  await reopen(a.page, url('push'));
  await waitPeers(a.page, 1, 'A rejoins while B stays covered');
  const req2 = await waitRequest(a.page, id2, 'A requests target2 status after covered reconnect');
  assert(!req2.ids.includes(id1), `request re-asked an already-read message: ${JSON.stringify(req2.ids)}`);
  await waitReceipt(a.page, target2, 'delivered', labelFor(langA, 'delivered'),
    'A target2 remains delivered while B stays covered', 30000);
  await sleep(1400);
  const fakeAcks = (await wireFrames(b.page)).filter(({ m }) => m?.type === 'chat-read-ack' && m.id === id2);
  assert(fakeAcks.length === 0, `B sent read-ACK for a message it never saw: ${JSON.stringify(fakeAcks.map((f) => f.raw))}`);
  assert(!(await seesText(b.page, target2)), 'B moved into view during covered reconnect');
  assert((await b.page.evaluate(() => document.getElementById('chatList').scrollTop)) === topBefore,
    'B scroll position changed during covered reconnect');
  const still2 = await bubbleByText(a.page, target2);
  assert(still2?.receipt?.state === 'delivered' && still2.receipt.text === labelFor(langA, 'delivered'),
    `A must still show delivered for covered target2: ${JSON.stringify(still2?.receipt)}`);
  log('covered', 'reconnect with B still parked: request sent, no read-ACK, A stays Delivered');
  for (const peer of [a, b]) assert(!peer.pageErrors.length, peer.pageErrors.join('\n'));
  log('result', 'PASS offline read retried after reconnect (single Read 1/1); covered reconnect emits no read');
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
  process.exitCode = 1;
  const snap = (p) => p?.page?.evaluate(() => ({
    peers: document.querySelector('#peerCountLabel')?.textContent?.trim(),
    scrollTop: document.getElementById('chatList')?.scrollTop,
    messages: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((m) => {
      const r = m.querySelector('.chat-receipt');
      return { id: m.dataset.chatId, text: m.querySelector('.chat-text')?.textContent,
        receipt: r && [r.dataset.state, r.innerText, r.disabled] };
    }),
  })).catch((err) => String(err.message || err));
  console.error('EVIDENCE ' + JSON.stringify({ a: await snap(a), b: await snap(b) }));
} finally {
  await harness.teardown();
}
process.exit(ok ? 0 : 1);
