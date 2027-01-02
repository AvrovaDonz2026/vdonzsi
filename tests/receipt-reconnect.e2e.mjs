// tests/receipt-reconnect.e2e.mjs — reconnect read-receipt recovery: a one-shot
// gate holds B's first real read ACK, newcomer C replays without ACK/leaks, then
// A/B reload the same room (stable UUID + IndexedDB) and A restores Read 1/1.
import { randomBytes } from 'node:crypto';
import { createChatHarness, enter, send, waitText, until, sleep } from './chat-harness.mjs';
import { blockReceiptPair, closeRoomDetails, waitMemberNames, bubbleByText, waitReceipt, assertExactReceipt, openReceiptDetails, closeReceiptDetails, assertDetails, getLang, labelFor } from './receipt-harness.mjs';
const TOK = randomBytes(3).toString('hex'), harness = createChatHarness(), room = `receipt-reconnect-${TOK}`;
const assert = (ok, msg) => { if (!ok) throw new Error(msg); };
const installTap = (context, holdFirstReadAck) => context.addInitScript(({ holdFirst, roomToken }) => {
  if (!location.hash.includes(roomToken)) return;
  const KEY = '__rr_tap_' + roomToken;
  let st = {}; try { st = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch {}
  st.sent ||= []; st.recv ||= []; st.held ||= [];
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch {} };
  st.relaySent ||= []; st.relayRecv ||= [];
  const isChat = (m) => typeof m?.type === 'string' && m.type.startsWith('chat-');
  const owners = new WeakMap();
  const tapCtrl = (dc, pc) => {
    if (!dc || owners.has(dc)) return;
    owners.set(dc, pc);
    dc.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return;
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (isChat(m)) { (pc._remotePeerId ? st.recv : st.relayRecv).push({ raw: ev.data, m }); save(); }
    });
  };
  window.__rr = st;
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (data) {
    if (this.label !== 'ctrl' || typeof data !== 'string') return send.call(this, data);
    let m; try { m = JSON.parse(data); } catch {}
    if (!isChat(m)) return send.call(this, data);
    // Middle legs forward other peers' traffic. Audit those bytes too, but
    // never hold their ACKs or replay an already replayed request at C.
    if (!owners.get(this)._remotePeerId) {
      st.relaySent.push({ raw: data, m }); save();
      return send.call(this, data);
    }
    if (holdFirst && !st.holdUsed && m.type === 'chat-read-ack') { st.holdUsed = true; st.held.push({ raw: data, m }); save(); return; }
    st.sent.push({ raw: data, m }); save();
    // Replay the real recovery request to exercise a peer retrying the same
    // lookup. Record the app's original send separately from the wire replay.
    if (m.type === 'chat-read-request') send.call(this, data);
    return send.call(this, data);
  };
  const proto = RTCPeerConnection.prototype, create = proto.createDataChannel, add = proto.addEventListener;
  proto.createDataChannel = function (label, opts) { const dc = create.call(this, label, opts); if (label === 'ctrl') tapCtrl(dc, this); return dc; };
  const pcs = new Set();
  proto.addEventListener = function (type, fn, opts) {
    if (type === 'datachannel' && !pcs.has(this)) {
      pcs.add(this);
      add.call(this, type, (ev) => ev.channel?.label === 'ctrl' && tapCtrl(ev.channel, this));
    }
    return add.call(this, type, fn, opts);
  };
  // Peer count includes provisional sessions. Keep the last ICE counts even
  // after the 15 s connection watchdog closes a failed PC. Never log SDP.
  window.__rrHandshake = () => ({
    sent: st.sent.filter(({ m }) => m.type === 'chat-hello' && m.readSync === 1).length,
    received: st.recv.filter(({ m }) => m.type === 'chat-hello' && m.readSync === 1).length,
    transports: Array.from(pcs, (pc) => ({
      role: pc.localDescription?.type, ice: pc.iceConnectionState, gathering: pc.iceGatheringState,
      local: pc.localDescription?.sdp.match(/^a=candidate:/gm)?.length ?? 0,
      remote: pc.remoteDescription?.sdp.match(/^a=candidate:/gm)?.length ?? 0,
    })),
  });
}, { holdFirst: holdFirstReadAck, roomToken: room });

const rr = (page) => page.evaluate(() => window.__rr || null);
const waitPeers = (page, want, label, timeout = 30000) => until(() => page.evaluate((n) => Number((document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/)?.[0]) === n, want), label, timeout);
const countText = (page, text) => page.evaluate((t) => Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).filter((el) => el.textContent === t).length, text);
const uuidOf = (page) => page.evaluate(() => localStorage.getItem('v_donz_si_identity_uuid_v1') || '');
const storageBarrier = (page) => page.evaluate(() => new Promise((done) => {
  const open = indexedDB.open('v_donz_si_chat_v3'); open.onerror = () => done();
  open.onsuccess = () => { const db = open.result, req = db.objectStoreNames.contains('msgs') && db.transaction('msgs', 'readonly').objectStore('msgs').getAllKeys(); if (!req) { db.close(); return done(); } req.onsuccess = req.onerror = () => { db.close(); done(); }; };
}));
const expectReceipt = async (page, text, state, lang, n, label) => {
  const expected = labelFor(lang, state, n, 1), bubble = await waitReceipt(page, text, state, expected, label, state === 'read' ? 30000 : 15000);
  assertExactReceipt(bubble, state, expected, state === 'read', label); return bubble;
};

let ok = false, a = null, b = null, c = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const url = (mode, extra = '') => `${baseUrl}?embed=1&rr=${TOK}${extra}#${mode}=${encodeURIComponent(room)}&signal=nostr`;
  const [nameA, nameB, nameC] = [`A-${TOK}`, `B-${TOK}`, `C-${TOK}`];
  a = await harness.createPage(relayUrl); b = await harness.createPage(relayUrl); c = await harness.createPage(relayUrl);
  await installTap(a.context, false); await installTap(b.context, true); await installTap(c.context, false);
  await enter(a.page, url('push'), nameA); await enter(b.page, url('view'), nameB);
  await closeRoomDetails(a.page); await closeRoomDetails(b.page);
  await waitPeers(a.page, 1, 'A sees B'); await waitPeers(b.page, 1, 'B sees A');
  // A bound peer can still have a connecting ctrl channel. A marker sent
  // then is offline history, not live traffic eligible for a delivery ACK.
  try {
    await Promise.all([a, b].map(({ page }) => page.waitForFunction(() =>
      window.__rr.recv.some(({ m }) => m.type === 'chat-hello' && m.readSync === 1),
    null, { timeout: 15000 })));
  } catch (error) {
    const states = await Promise.all([a, b].map(({ page }) =>
      page.evaluate(() => window.__rrHandshake()).catch(() => null)));
    console.error('READ-SYNC-HANDSHAKE', JSON.stringify({ A: states[0], B: states[1] }));
    throw error;
  }

  const langA = await getLang(a.page), uuidA = await uuidOf(a.page), uuidB = await uuidOf(b.page);
  assert(uuidA.length >= 8 && uuidB.length >= 8, `identity UUIDs missing: ${uuidA} ${uuidB}`);
  const shortA = uuidA.slice(0, 8), shortB = uuidB.slice(0, 8), marker = `receipt-reconnect-${TOK}`;
  await send(a.page, marker);
  const markerId = (await expectReceipt(a.page, marker, 'delivered', langA, 0, 'A delivered')).id;
  await waitText(b.page, marker, 'B receives live marker');
  await until(async () => (await rr(b.page))?.held?.some(({ m }) => m.type === 'chat-read-ack' && m.id === markerId), 'B holds first real read ACK');
  await expectReceipt(a.page, marker, 'delivered', langA, 0, 'A delivered only');
  assert(!(await rr(a.page)).recv.some(({ m }) => m.type === 'chat-read-ack' && m.id === markerId), 'held read ACK reached A');

  await enter(c.page, url('view'), nameC); await closeRoomDetails(c.page);
  await waitPeers(c.page, 2, 'C sees A and B'); await waitMemberNames(a.page, [nameB, nameC], 'A resolves B and C names');
  await waitText(c.page, marker, 'C receives replayed marker', 60000); await sleep(500);
  const uuidC = await uuidOf(c.page), shortC = uuidC.slice(0, 8), cInit = await rr(c.page);
  assert(uuidC.length >= 8, 'C identity UUID missing');
  const histC = cInit.recv.filter(({ m }) => m.type === 'chat-history' && m.batch?.some((r) => r?.id === markerId));
  assert(histC.length > 0, 'C never received marker via history replay');
  const replayRec = histC.flatMap(({ m }) => m.batch).find((r) => r?.id === markerId), replayRaw = JSON.stringify(replayRec);
  const bannedReplay = ['readReceipt', 'pendingReaders', 'readerId', 'readers', 'recipientCount', 'delivery'];
  assert(!bannedReplay.some((k) => k in replayRec) && !replayRaw.includes(nameB) && !replayRaw.toLowerCase().includes(shortB.toLowerCase()), `replay leaked receipt/reader: ${replayRaw}`);
  assert(!cInit.sent.some(({ m }) => (m.type === 'chat-read-ack' || m.type === 'chat-delivery-ack') && m.id === markerId), 'C sent ACK for replay');
  const cBubble = await bubbleByText(c.page, marker);
  assert(cBubble && !cBubble.self && cBubble.receipt === null && cBubble.tickGlyphs === 0, `C replay bubble has receipt: ${JSON.stringify(cBubble)}`);
  await expectReceipt(a.page, marker, 'delivered', langA, 0, 'A still delivered after C joins');

  // Durable writes first, leave for about:blank, then reconnect to the same room.
  await sleep(700); await Promise.all([storageBarrier(a.page), storageBarrier(b.page)]);
  await Promise.all([a.page.goto('about:blank'), b.page.goto('about:blank')]);
  await waitPeers(c.page, 0, 'C sees both original peers offline');
  const bridge = process.argv.includes('--bridge');
  if (bridge) await blockReceiptPair(a, b, [uuidA, uuidB]);
  await enter(a.page, url('push'), nameA); await closeRoomDetails(a.page);
  await waitPeers(a.page, 1, 'A reconnects with only C');
  const langA2 = await getLang(a.page);
  await expectReceipt(a.page, marker, 'delivered', langA2, 0, 'A restores delivered before B returns');
  await sleep(400);
  const soloA = await rr(a.page), soloC = await rr(c.page);
  assert(!soloA.sent.some(({ m }) => m.type === 'chat-read-request') && !soloC.recv.some(({ m }) => m.type === 'chat-read-request'), 'read-request touched unrelated newcomer C');

  await enter(b.page, url('view'), nameB); await closeRoomDetails(b.page);
  await waitPeers(a.page, 2, 'A sees B back'); await waitPeers(b.page, 2, 'B sees A after reconnect');
  await waitMemberNames(a.page, [nameB, nameC], 'A resolves B after reconnect');
  await expectReceipt(a.page, marker, 'read', langA2, 1, 'A restores read 1/1 after reconnect');
  for (const [who, page] of [['A', a.page], ['B', b.page], ['C', c.page]]) assert((await countText(page, marker)) === 1, `duplicate marker on ${who}`);
  const details = await openReceiptDetails(a.page, marker);
  assertDetails(details, [{ name: nameB, short: shortB }], [{ name: nameC, short: shortC }], 'A restored read 1/1 details');
  await closeReceiptDetails(a.page);
  for (const [who, page] of [['B', b.page], ['C', c.page]]) { const inc = await bubbleByText(page, marker); assert(inc && !inc.self && inc.receipt === null && inc.tickGlyphs === 0, `${who} incoming marker gained a receipt`); }
  const f = { A: await rr(a.page), B: await rr(b.page), C: await rr(c.page) };
  const aReqs = f.A.sent.filter(({ m }) => m.type === 'chat-read-request'), req = aReqs[0]?.m;
  assert(aReqs.length === 1 && req && Object.keys(req).sort().join(',') === 'ids,type,v' && req.v === 1 && JSON.stringify(req.ids) === JSON.stringify([markerId]), `read-request wrong: ${JSON.stringify(aReqs.map((x) => x.m))}`);
  assert(f.B.recv.filter(({ m }) => m.type === 'chat-read-request' && m.ids?.includes(markerId)).length === 2 && !f.C.recv.some(({ m }) => m.type === 'chat-read-request'), 'request and replay must reach only B');
  assert(f.B.held.length === 1 && f.B.held[0].m.id === markerId, 'first read ACK was not held exactly once');
  assert(f.B.sent.filter(({ m }) => m.type === 'chat-read-ack' && m.id === markerId).length === 1 && f.A.recv.some(({ m }) => m.type === 'chat-read-ack' && m.id === markerId), 'expected exactly one reconnect read ACK despite repeated request');
  assert(!f.C.sent.some(({ m }) => (m.type === 'chat-read-ack' || m.type === 'chat-delivery-ack') && m.id === markerId), 'C sent ACK for replay');
  if (bridge) {
    const ack = f.B.sent.find(({ m }) => m.type === 'chat-read-ack' && m.id === markerId);
    for (const phase of ['relayRecv', 'relaySent']) {
      const frames = f.C[phase];
      assert(frames.filter(({ raw }) => raw === aReqs[0].raw).length === 2 &&
        frames.filter(({ raw }) => raw === ack.raw).length === 1, `C.${phase}: expected two unchanged requests and one ACK`);
    }
    console.log('PASS C relayed two requests and one ACK unchanged; no endpoint replay at C');
  }

  const forbidden = new Set(['readReceipt', 'pendingReaders', 'readerId', 'readers', 'recipientCount', 'readBy', 'readAt', 'delivery', 'receipt']);
  const scan = (v, where) => { if (Array.isArray(v)) return v.forEach((x) => scan(x, where)); if (v && typeof v === 'object') for (const [k, val] of Object.entries(v)) { assert(!forbidden.has(k), `${where}: leaked local receipt field ${k}`); scan(val, where); } };
  const names = [nameA, nameB, nameC], shorts = [shortA, shortB, shortC];
  for (const [who, state] of Object.entries(f)) for (const phase of ['sent', 'recv', 'relaySent', 'relayRecv']) for (const { raw, m } of state[phase]) {
    scan(m, `${who}.${phase}`);
    if (m.type === 'chat-read-request' || m.type === 'chat-read-ack') assert(!names.some((n) => raw.includes(n)) && !shorts.some((s) => raw.toLowerCase().includes(s.toLowerCase())), `${who}.${phase}: ${m.type} leaked identity: ${raw}`);
  }
  for (const peer of [a, b, c]) assert(!peer.pageErrors.length, peer.pageErrors.join('\n'));
  console.log('PASS dropped read ACK recovered after both peers reload; unrelated peer excluded');
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
} finally {
  await harness.teardown();
}
process.exit(ok ? 0 : 1);
