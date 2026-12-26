// tests/mesh-recovery.e2e.mjs — Full-Mesh single-edge ctrl death: B closes the
// real A-B ctrl (no reload/internal pokes); the edge must reconnect within 10s,
// keep C's two ctrl instances open, restore Read 1/2 → 2/2 via read-request on
// the new connection, avoid duplicates, and keep all chat-capable. C's normal
// leave must not trigger reconnect.
import { randomBytes } from 'node:crypto';
import { createChatHarness, enter, send, waitText, until, sleep } from './chat-harness.mjs';
import {
  closeRoomDetails,
  bubbleByText, waitReceipt, assertExactReceipt, getLang, labelFor,
} from './receipt-harness.mjs';

const TOK = randomBytes(3).toString('hex'), harness = createChatHarness();
const room = `mesh-recovery-${TOK}`;
const assert = (ok, msg) => { if (!ok) throw new Error(msg); };

// Collect every opened ctrl DataChannel instance (via its first send) and
// tap inbound frames per channel index; no app hooks or state access.
const installCtrlTap = (context, dropRead) => context.addInitScript((drop) => {
  const state = window.__ctrl = { seen: [], requests: [], dropped: null };
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (data) {
    if (this.label !== 'ctrl') return send.call(this, data);
    let idx = state.seen.indexOf(this);
    if (idx < 0) {
      idx = state.seen.length;
      state.seen.push(this);
      this.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'chat-read-request') state.requests.push({ idx, ids: m.ids });
      });
    }
    if (drop && !state.dropped && idx === 0 && typeof data === 'string') {
      const msg = JSON.parse(data);
      if (msg.type === 'chat-read-ack') { state.dropped = msg.id; return; }
    }
    return send.call(this, data);
  };
}, dropRead);

const peers = () => [['A', a.page], ['B', b.page], ['C', c.page]];
const waitPeers = (page, want, label, timeout = 30000) => until(() => page.evaluate((n) => {
  const m = (document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/);
  return !!m && Number(m[0]) === n;
}, want), label, timeout);
const ctrlStates = (page) => page.evaluate(() => window.__ctrl.seen.map((c) => c.readyState));
const waitMesh = (page, label, timeout = 30000) => until(async () => {
  const s = await ctrlStates(page);
  return s.length === 2 && s.every((x) => x === 'open');
}, label, timeout);
const countText = (page, text) => page.evaluate((t) => Array.from(
  document.querySelectorAll('#chatList .chat-msg .chat-text')
).filter((el) => (el.textContent || '') === t).length, text);

let ok = false, a = null, b = null, c = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;
  const [nameA, nameB, nameC] = [`A-${TOK}`, `B-${TOK}`, `C-${TOK}`];
  a = await harness.createPage(relayUrl); b = await harness.createPage(relayUrl); c = await harness.createPage(relayUrl);
  for (const peer of [a, b, c]) await installCtrlTap(peer.context, peer === b);

  await enter(a.page, url('push'), nameA); await enter(b.page, url('view'), nameB);
  await closeRoomDetails(a.page); await closeRoomDetails(b.page);
  await waitPeers(a.page, 1, 'A sees B'); await waitPeers(b.page, 1, 'B sees A');
  for (const [who, page] of [['A', a.page], ['B', b.page]]) {
    await until(async () => { const s = await ctrlStates(page); return s.length === 1 && s[0] === 'open'; }, `${who} first ctrl open`);
  }

  await enter(c.page, url('view'), nameC); await closeRoomDetails(c.page);
  for (const [who, page] of peers()) {
    await waitPeers(page, 2, `${who} sees full mesh`);
    await waitMesh(page, `${who} has two open ctrl channels`);
  }

  const marker = `mesh-marker-${TOK}`, langA = await getLang(a.page);
  await send(a.page, marker);
  const bubble = await until(() => bubbleByText(a.page, marker), 'A marker bubble rendered');
  const markerId = bubble.id;
  assert(markerId, 'A marker bubble missing stable id');
  await waitText(b.page, marker, 'B receives marker'); await waitText(c.page, marker, 'C receives marker');
  await until(() => b.page.evaluate((id) => window.__ctrl.dropped === id, markerId), 'B dropped its read ACK');
  const oneOfTwo = await waitReceipt(a.page, marker, 'read', labelFor(langA, 'read', 1, 2), 'A shows Read 1/2', 15000);
  assertExactReceipt(oneOfTwo, 'read', labelFor(langA, 'read', 1, 2), true, 'A read 1/2');

  // Single-edge failure: close B's actual first A-B ctrl only.
  const t0 = Date.now();
  await b.page.evaluate(() => window.__ctrl.seen[0].close());
  await until(() => b.page.evaluate((id) => window.__ctrl.requests.some(({ idx, ids }) =>
    idx === 2 && ids.includes(id)), markerId), 'A-B repaired and requested missing read', 10000);
  const elapsed = Date.now() - t0;
  for (const [who, page] of peers()) {
    await waitPeers(page, 2, `${who} still sees full mesh`);
    // seen is append-only. A and B replace only channel 0; C replaces neither.
    const states = await ctrlStates(page);
    assert(states.join() === (who === 'C' ? 'open,open' : 'closed,open,open'), `${who}: unexpected channels ${states}`);
  }
  const twoOfTwo = await waitReceipt(a.page, marker, 'read', labelFor(langA, 'read', 2, 2), 'A restores Read 2/2', 10000);
  assertExactReceipt(twoOfTwo, 'read', labelFor(langA, 'read', 2, 2), true, 'A restored read 2/2');
  for (const [who, page] of peers()) assert((await countText(page, marker)) === 1, `${who} has duplicate marker bubble`);

  // All three can chat again across every edge after the recovered handshake.
  const fresh = [`againA-${TOK}`, `againB-${TOK}`, `againC-${TOK}`];
  await send(a.page, fresh[0]); await send(b.page, fresh[1]); await send(c.page, fresh[2]);
  for (const [who, page] of peers()) {
    for (const text of fresh) await waitText(page, text, `${who} receives ${text}`);
  }

  // Normal deliberate leave must not resurrect the departed edge.
  const beforeLeave = await Promise.all([a.page, b.page].map((p) => p.evaluate(() => window.__ctrl.seen.length)));
  await c.page.locator('#leaveRoomBtn').click();
  await waitPeers(a.page, 1, 'A sees C leave'); await waitPeers(b.page, 1, 'B sees C leave');
  await sleep(1500);
  await waitPeers(a.page, 1, 'A keeps C gone'); await waitPeers(b.page, 1, 'B keeps C gone');
  const afterLeave = await Promise.all([a.page, b.page].map((p) => p.evaluate(() => window.__ctrl.seen.length)));
  assert(afterLeave.every((n, i) => n === beforeLeave[i]), `normal leave created ctrl channels: ${beforeLeave} -> ${afterLeave}`);
  for (const peer of [a, b, c]) assert(!peer.pageErrors.length, peer.pageErrors.join('\n'));
  console.log(`PASS single A-B ctrl death recovered in ${elapsed}ms with read 2/2 and C edges intact`);
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
} finally {
  await harness.teardown();
}
process.exit(ok ? 0 : 1);
