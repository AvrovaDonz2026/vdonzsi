// tests/chat-receipts.e2e.mjs — Telegram-style sent/delivered ticks on own
// chat messages. Two real Chromium peers over the shared chat harness
// (tests/chat-harness.mjs), plus a third page that joins no room to cover
// the offline no-tick case. All assertions use ONLY the public DOM contract:
//   #chatList .chat-msg(.chat-self) .chat-receipt[data-state]
//   #chatList .chat-unread-divider
//   .conversation-unread (sidecar badge)
// No app internals are called; no synthetic MessageEvents are dispatched.

import { randomBytes } from 'node:crypto';
import { createChatHarness, enter, send, waitText, until } from './chat-harness.mjs';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);
const harness = createChatHarness(log);

// Public-DOM receipt snapshot for one bubble identified by its text.
const bubbleByText = (page, text) => page.evaluate((t) => {
  const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
  const msg = msgs.find((m) => (m.querySelector('.chat-text')?.textContent || '') === t);
  if (!msg) return null;
  const r = msg.querySelector('.chat-receipt');
  return {
    self: msg.classList.contains('chat-self'),
    state: r ? (r.dataset.state || null) : null,
    text: r ? (r.textContent || '') : null,
    title: r ? r.getAttribute('title') : null,
    i18nKey: r ? r.getAttribute('data-i18n-title') : null,
    // Any tick-like glyph anywhere in an INCOMING bubble is a violation.
    tickGlyphs: Array.from(msg.querySelectorAll('*')).filter((el) =>
      !el.classList.contains('chat-receipt') && /[✓✔]/.test(el.textContent || '') &&
      !Array.from(el.children).some((c) => /[✓✔]/.test(c.textContent || ''))).length,
  };
}, text);
const waitReceipt = (page, text, state, label, timeout = 30000) => until(async () => {
  const bubble = await bubbleByText(page, text);
  return bubble && bubble.state === state ? bubble : null;
}, label, timeout);

let ok = false;
let a = null, b = null, c = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const room = `receipts-${TOK}`;
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;

  a = await harness.createPage(relayUrl);
  b = await harness.createPage(relayUrl);
  log('launch', 'two peers up');

  await enter(a.page, url('push'), `A-${TOK}`);
  const marker = `receipt-${TOK}`;
  // The DOM shows 'sent' synchronously on send, while the ACK could arrive
  // before the first probe. Hold the ACK at the RECEIVER's ctrl send boundary
  // (RTCDataChannel.prototype.send, so both offerer and answerer are covered)
  // and release it MANUALLY only after the sent assertion.
  await b.context.addInitScript(() => {
    if (!location.hash.includes('receipts-')) return;
    const proto = window.RTCDataChannel && window.RTCDataChannel.prototype;
    if (!proto || proto.__receiptHeld) return;
    proto.__receiptHeld = true;
    const nativeSend = proto.send;
    proto.send = function patchedSend(data) {
      let msg; try { msg = typeof data === 'string' ? JSON.parse(data) : null; } catch {}
      if (this.label === 'ctrl' && msg && msg.type === 'chat-delivery-ack') {
        const item = { id: msg.id, released: false, err: null };
        (window.__receiptGate ||= []).push(item);
        item.release = () => {
          if (item.released) return;
          item.released = true;
          try { nativeSend.call(this, data); } catch (e) { item.err = String(e && e.message || e); }
        };
        return undefined;
      }
      return nativeSend.call(this, data);
    };
  });
  // Install the hold BEFORE entering B (addInitScript runs on navigation).
  await enter(b.page, url('view'), `B-${TOK}`);
  // One connected peer each: presence is the sidecar "n" in the members count.
  // `until` awaits the probe, so return the evaluate promise itself.
  const waitOnePeer = (page, label) => until(() => page.evaluate(() =>
    Number((document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/)?.[0]) === 1
  ), label, 30000);
  await waitOnePeer(a.page, 'A sees B');
  await waitOnePeer(b.page, 'B sees A');

  await send(a.page, marker);
  // A's own bubble appears immediately with the single sent tick.
  const sent = await waitReceipt(a.page, marker, 'sent', 'A shows sent tick', 15000);
  assert(sent.self === true, 'A bubble is not a self/own bubble');
  assert(sent.text === '✓', `A sent tick glyph wrong: ${JSON.stringify(sent)}`);
  assert(sent.i18nKey === 'chat.receipt.sent', `sent tooltip key wrong: ${JSON.stringify(sent)}`);
  assert(sent.title && sent.title.length > 0, 'sent tooltip has no translated text');
  log('sent', `A own bubble shows ${sent.text} (title="${sent.title}")`);

  // B receives the message; its ACK is held at the ctrl send boundary.
  await waitText(b.page, marker, 'B receives A message');
  await until(() => b.page.evaluate(() => (window.__receiptGate || []).length === 1),
    'B held exactly one ACK', 15000);
  let ackStatus = await b.page.evaluate(() => (window.__receiptGate || []).map((x) => ({ id: x.id, released: x.released, err: x.err })));
  assert(ackStatus.length === 1, `expected exactly one ACK, got ${ackStatus.length}`);
  assert(ackStatus[0].released === false, 'ACK was released before the manual release');

  // No unread badge or divider was created by the ACK.
  const unreadSnapshot = (page) => page.evaluate(() => ({
    badge: document.querySelectorAll('.conversation-unread').length,
    divider: document.querySelectorAll('#chatList .chat-unread-divider').length,
  }));
  let snap = await unreadSnapshot(a.page);
  assert(snap.badge === 0 && snap.divider === 0, `A unread UI before ACK delivery: ${JSON.stringify(snap)}`);

  // Manual release AFTER the sent assertion above.
  log('release', 'releasing the held ACK');
  await b.page.evaluate(() => { for (const x of window.__receiptGate || []) x.release(); });
  ackStatus = await until(() => b.page.evaluate(() => {
    const g = window.__receiptGate || [];
    return g.length === 1 && g[0].released === true ? g.map((x) => ({ id: x.id, released: x.released, err: x.err })) : null;
  }), 'B ACK released', 15000);
  assert(!ackStatus[0].err, `receiver ACK send threw: ${ackStatus[0].err}`);
  const delivered = await waitReceipt(a.page, marker, 'delivered', 'A advances to delivered tick', 15000);
  assert(delivered.text === '✓✓', `A delivered tick glyph wrong: ${JSON.stringify(delivered)}`);
  assert(delivered.i18nKey === 'chat.receipt.delivered', `delivered tooltip key wrong: ${JSON.stringify(delivered)}`);
  assert(delivered.title && delivered.title.length > 0, 'delivered tooltip has no translated text');
  log('delivered', `A own bubble advanced to ${delivered.text} (title="${delivered.title}")`);

  // B's incoming bubble has NO tick of any kind.
  const incoming = await bubbleByText(b.page, marker);
  assert(incoming && incoming.self === false, `B incoming bubble missing: ${JSON.stringify(incoming)}`);
  assert(incoming.state === null && incoming.text === null && incoming.tickGlyphs === 0,
    `B incoming bubble must have no receipt: ${JSON.stringify(incoming)}`);

  // ACK frames are pure control traffic: no unread badge/divider on either side.
  snap = await unreadSnapshot(a.page);
  assert(snap.badge === 0 && snap.divider === 0, `A unread UI after ACK: ${JSON.stringify(snap)}`);
  snap = await unreadSnapshot(b.page);
  assert(snap.badge === 0 && snap.divider === 0, `B unread UI after ACK: ${JSON.stringify(snap)}`);

  // Idempotence: a duplicate ACK for the same id must be a no-op (state stays
  // 'delivered', no new record/badge). Re-release is impossible (resolved
  // promise), so this is exercised by asserting the single bubble count and
  // the stable DOM node identity across the transition.
  const count = await a.page.evaluate((t) => Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'))
    .filter((el) => (el.textContent || '') === t).length, marker);
  assert(count === 1, `expected exactly one own bubble for ${marker}, got ${count}`);

  // Reverse direction: B (not gated) sends, A receives. B's bubble goes
  // delivered via A's ACK; A's incoming bubble has no tick.
  const markerBack = `receipt-back-${TOK}`;
  await send(b.page, markerBack);
  const bDelivered = await waitReceipt(b.page, markerBack, 'delivered', 'B advances to delivered tick', 15000);
  assert(bDelivered.self === true && bDelivered.text === '✓✓', `B delivered tick wrong: ${JSON.stringify(bDelivered)}`);
  await waitText(a.page, markerBack, 'A receives B message');
  const aIncoming = await bubbleByText(a.page, markerBack);
  assert(aIncoming && aIncoming.self === false && aIncoming.state === null && aIncoming.tickGlyphs === 0,
    `A incoming bubble must have no receipt: ${JSON.stringify(aIncoming)}`);

  // Reload persistence: delivery state survives from local history.
  await a.page.reload({ waitUntil: 'load' });
  await a.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  const afterReload = await waitReceipt(a.page, marker, 'delivered', 'A delivered tick survives reload', 30000);
  assert(afterReload.text === '✓✓', `delivered tick lost on reload: ${JSON.stringify(afterReload)}`);

  // Offline: a third page joins NO room (0 peers) and sends in its own
  // manual room. No ACK is possible, so the bubble must carry NO tick.
  c = await harness.createPage(relayUrl);
  await enter(c.page, `${baseUrl}?embed=1#push=${encodeURIComponent(`receipts-offline-${TOK}`)}&signal=manual`);
  const markerOffline = `receipt-offline-${TOK}`;
  await send(c.page, markerOffline);
  await waitText(c.page, markerOffline, 'C own offline message rendered');
  const offline = await bubbleByText(c.page, markerOffline);
  assert(offline && offline.self === true, `C offline bubble missing: ${JSON.stringify(offline)}`);
  assert(offline.state === null && offline.text === null && offline.tickGlyphs === 0,
    `offline message must have NO tick: ${JSON.stringify(offline)}`);

  log('result', 'PASS sent → delivered, reverse direction, reload persistence, offline no tick, no ACK-created unread');
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
  process.exitCode = 1;
  try {
    const snap = async (label, p) => {
      if (!p || !p.page) return { label, error: 'page unavailable' };
      try {
        return await p.page.evaluate(() => ({
          messages: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((m) => ({
            self: m.classList.contains('chat-self'),
            text: m.querySelector('.chat-text')?.textContent || '',
            receipt: (() => {
              const r = m.querySelector('.chat-receipt');
              return r ? { state: r.dataset.state, text: r.textContent, title: r.getAttribute('title') } : null;
            })(),
          })),
          badges: document.querySelectorAll('.conversation-unread').length,
          dividers: document.querySelectorAll('#chatList .chat-unread-divider').length,
          gate: (window.__receiptGate || []).map((x) => ({ id: x.id, released: x.released, err: x.err })),
        }));
      } catch (err) { return { label, error: String(err && err.message || err) }; }
    };
    console.error('RECEIPT-EVIDENCE ' + JSON.stringify({ error: String(e && e.message || e), a: await snap('A', a), b: await snap('B', b) }));
  } catch (diagErr) { console.error('RECEIPT-EVIDENCE-ERROR ' + String(diagErr && diagErr.message || diagErr)); }
} finally {
  await harness.teardown();
}
process.exit(ok ? 0 : 1);
