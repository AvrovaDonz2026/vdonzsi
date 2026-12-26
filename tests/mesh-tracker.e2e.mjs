// tests/mesh-tracker.e2e.mjs — Tracker-mode fast re-announce after a single
// established ctrl dies (no reload, no app-state pokes). Local WebTorrent
// tracker mock records real announce frames; verifies a prompt offer announce
// well before the 25s periodic tick, live message recovery, and that room
// switching / manual leaving cancels the pending repair (no old-room recovery
// announce from the departing peer).
import { createHash, randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createChatHarness, enter, send, waitText, until, sleep } from './chat-harness.mjs';
import { closeRoomDetails } from './receipt-harness.mjs';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const log = (stage, msg) => console.log(`[${stage} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const assert = (c, m) => { if (!c) throw new Error(m); };
const harness = createChatHarness(log);

// Minimal WebTorrent tracker relay: forwards offers to other peers in the same
// info_hash and answers to their addressed peer, recording every genuine frame.
async function startTrackerMock() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const rooms = new Map(); // hash -> Map(peer_id -> ws)
  const frames = [];
  let seq = 0;
  wss.on('connection', (ws) => {
    const wsId = ++seq;
    let hash = null, pid = null;
    ws.on('message', (data) => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || msg.action !== 'announce' || !msg.info_hash || !msg.peer_id) return;
      hash = String(msg.info_hash); pid = String(msg.peer_id);
      if (!rooms.has(hash)) rooms.set(hash, new Map());
      const room = rooms.get(hash);
      room.set(pid, ws);
      const offers = Array.isArray(msg.offers)
        ? msg.offers.filter((o) => o && o.offer_id && o.offer)
        : [];
      frames.push({
        at: Date.now(), wsId, hash, peerId: pid,
        offerIds: offers.map((o) => String(o.offer_id)),
        answer: !!msg.answer, to: msg.to_peer_id || null,
      });
      const fwd = (target, payload) => {
        const tws = room.get(String(target));
        if (tws && tws.readyState === 1) { try { tws.send(JSON.stringify(payload)); } catch {} }
      };
      for (const o of offers) {
        for (const [other, pws] of room) {
          if (other === pid || pws.readyState !== 1) continue;
          fwd(other, { action: 'announce', info_hash: hash, peer_id: pid, offer_id: o.offer_id, offer: o.offer });
        }
      }
      if (msg.to_peer_id && msg.offer_id && msg.answer) {
        fwd(msg.to_peer_id, {
          action: 'announce', info_hash: hash, peer_id: pid,
          to_peer_id: String(msg.to_peer_id), offer_id: msg.offer_id, answer: msg.answer,
        });
      }
    });
    ws.on('close', () => {
      if (!hash) return;
      const room = rooms.get(hash);
      if (room && room.get(pid) === ws) room.delete(pid);
    });
  });
  await new Promise((r) => wss.on('listening', () => r()));
  return {
    port: wss.address().port,
    frames,
    rooms,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((r) => wss.close(() => r()));
    },
  };
}

// Read-only capture of real ctrl DataChannels (by their first outbound frame).
const installCtrlTap = (context) => context.addInitScript(() => {
  const st = window.__trackerCtrl = { seen: [] };
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (data) {
    if (this.label === 'ctrl' && !st.seen.includes(this)) st.seen.push(this);
    return send.call(this, data);
  };
});

const ctrlStates = (page) => page.evaluate(() => window.__trackerCtrl.seen.map((c) => c.readyState));
const waitPeers = (page, want, label, timeout = 30000) => until(() => page.evaluate((n) => {
  const m = (document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/);
  return !!m && Number(m[0]) === n;
}, want), label, timeout);
const waitNewCtrl = (page, before, label) => until(async () => {
  const s = await ctrlStates(page);
  return s.length > before && s.slice(before).some((x) => x === 'open');
}, label, 15000);
// Poll quickly so the failure handler's scheduled repair is armed before we
// switch/leave, but well before its 600-1000ms timer fires.
const waitPeerDrop = (page, label) => page.waitForFunction(() => {
  const m = (document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/);
  return !!m && Number(m[0]) === 0;
}, null, { polling: 20, timeout: 2000 }).then(() => log('drop', label));
const closeActiveCtrl = (page) => page.evaluate(() => {
  const c = window.__trackerCtrl.seen.filter((x) => x.readyState === 'open').at(-1);
  if (!c) throw new Error('no open ctrl to close');
  c.close();
});

let ok = false, a = null, b = null, tracker = null;
try {
  tracker = await startTrackerMock();
  const { baseUrl } = await harness.setup();
  // App announces SHA-1("v-donz-si-v1:" + normalized room token) as a binary string.
  const norm = (r) => r.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const hashOf = (r) => createHash('sha1').update('v-donz-si-v1:' + norm(r), 'utf8').digest('binary');
  const room1 = `mesh-tracker-${TOK}`, room2 = `mesh-tracker-next-${TOK}`;
  const url = (mode, room) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=tracker`;
  const injectTracker = (page) => page.addInitScript((u) => {
    try { localStorage.setItem('v_donz_si_trackers_v2', JSON.stringify([u])); } catch {}
  }, `ws://127.0.0.1:${tracker.port}`);
  const [nameA, nameB] = [`A-${TOK}`, `B-${TOK}`];
  a = await harness.createPage(''); b = await harness.createPage('');
  for (const peer of [a, b]) { await injectTracker(peer.page); await installCtrlTap(peer.context); }

  const startedAt = Date.now();
  await enter(a.page, url('push', room1), nameA);
  await until(() => tracker.frames.some((f) => f.hash === hashOf(room1)), 'A first Tracker announce', 20000);
  const peerA = tracker.frames.find((f) => f.hash === hashOf(room1)).peerId;
  await enter(b.page, url('view', room1), nameB);
  await closeRoomDetails(a.page); await closeRoomDetails(b.page);
  await waitPeers(a.page, 1, 'A sees B'); await waitPeers(b.page, 1, 'B sees A');
  const seed = `mesh-tracker-seed-${TOK}`;
  await send(a.page, seed); await waitText(b.page, seed, 'B receives seed over Tracker');
  await until(() => tracker.frames.some((f) => f.hash === hashOf(room1) && f.peerId !== peerA),
    'B Tracker announce', 15000);
  const peerB = tracker.frames.find((f) => f.hash === hashOf(room1) && f.peerId !== peerA).peerId;
  assert(peerA !== peerB, 'A and B must have distinct tracker peer_ids');
  const statesA0 = await ctrlStates(a.page), statesB0 = await ctrlStates(b.page);
  const beforeA = statesA0.length, beforeB = statesB0.length;
  assert(beforeA >= 1 && beforeB >= 1, `missing initial ctrl channels: A=${beforeA} B=${beforeB}`);
  assert(statesA0.includes('open') && statesB0.includes('open'), 'initial ctrl channel is not open');

  // Non-deliberate edge death: close B's real ctrl, keeping both tracker sockets.
  const marked = tracker.frames.length;
  const disconnectedAt = Date.now();
  await b.page.evaluate(() => window.__trackerCtrl.seen.at(-1).close());
  const repair = await until(() => {
    const f = tracker.frames.slice(marked).find((x) => x.hash === hashOf(room1) && x.offerIds.length > 0);
    return f || null;
  }, 'fast Tracker re-announce after ctrl death', 10000);
  const delay = repair.at - disconnectedAt;
  assert(delay < 10000, `recovery announce took ${delay}ms (expected fast repair, not 25s tick)`);
  assert(repair.at - startedAt < 25000, `recovery announce at +${repair.at - startedAt}ms hit the 25s periodic tick`);
  log('announce', `fast Tracker offer announce after ${delay}ms from ${repair.peerId === peerB ? 'B' : 'A'}`);

  await waitNewCtrl(a.page, beforeA, 'A opens replacement ctrl');
  await waitNewCtrl(b.page, beforeB, 'B opens replacement ctrl');
  await waitPeers(a.page, 1, 'A restored peer after Tracker repair');
  await waitPeers(b.page, 1, 'B restored peer after Tracker repair');
  const liveA = `after-repair-A-${TOK}`, liveB = `after-repair-B-${TOK}`;
  await send(a.page, liveA); await waitText(b.page, liveA, 'B receives A after repair');
  await send(b.page, liveB); await waitText(a.page, liveB, 'A receives B after repair');
  log('recovery', 'bidirectional chat restored without restarting the room');

  // Room switch: arm a failure, then switch B away before the repair timer fires.
  await closeActiveCtrl(b.page);
  await waitPeerDrop(b.page, 'B handled ctrl failure before room switch');
  const switchAt = Date.now();
  await b.page.evaluate((h) => { window.location.hash = h; }, `#push=${encodeURIComponent(room2)}&signal=tracker`);
  await until(() => tracker.frames.some((f) => f.hash === hashOf(room2) && f.peerId === peerB),
    'B announces in the new Tracker room', 15000);
  await sleep(2600); // past the 600-1000ms fast repair window
  const staleSwitch = tracker.frames.filter((f) => f.at >= switchAt && f.hash === hashOf(room1) && f.peerId === peerB);
  assert(staleSwitch.length === 0, `room switch kept broadcasting old-room recovery: ${JSON.stringify(staleSwitch)}`);
  assert(!tracker.rooms.get(hashOf(room1))?.has(peerB), 'old Tracker room still lists switched peer');
  log('switch', 'no old-room recovery announce after switching rooms');

  // Manual leave: bring A into B's new room, break the only edge, then leave.
  await a.page.evaluate((h) => { window.location.hash = h; }, `#push=${encodeURIComponent(room2)}&signal=tracker`);
  await waitPeers(a.page, 1, 'A sees B in new room'); await waitPeers(b.page, 1, 'B sees A in new room');
  const bridge = `new-room-${TOK}`;
  await send(a.page, bridge); await waitText(b.page, bridge, 'B receives message in new room');
  await closeActiveCtrl(b.page);
  await waitPeerDrop(b.page, 'B handled ctrl failure before manual leave');
  const leaveAt = Date.now();
  await b.page.locator('#leaveRoomBtn').click();
  await until(() => b.page.evaluate(() => !document.querySelector('#landingView').classList.contains('hidden') &&
    document.querySelector('#studioView').classList.contains('hidden')),
    'B returns home after manual leave', 10000);
  await sleep(2600);
  const staleLeave = tracker.frames.filter((f) => f.at >= leaveAt && f.hash === hashOf(room2) && f.peerId === peerB);
  assert(staleLeave.length === 0, `manual leave kept broadcasting recovery: ${JSON.stringify(staleLeave)}`);
  assert(!tracker.rooms.get(hashOf(room2))?.has(peerB), 'left room still lists departed peer in Tracker');
  for (const peer of [a, b]) assert(!peer.pageErrors.length, peer.pageErrors.join('\n'));
  log('leave', 'no recovery announce after manual leave');
  console.log(`PASS Tracker fast re-announce in ${delay}ms, live chat restored, switch/leave isolated`);
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
} finally {
  await harness.teardown();
  if (tracker) await tracker.close();
}
process.exit(ok ? 0 : 1);
