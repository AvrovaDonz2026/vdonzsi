// tests/multiroom.e2e.mjs — Telegram-style single-tab multi-room regression:
// joined rooms stay CONNECTED in the background of ONE page while the user
// switches the visible room from the left sidebar.
//
//   1. Join room A in the (single) local tab; pair with remote peer A by
//      manual codes; bidirectional chat in A.
//   2. Join room B from the sidebar WITHOUT leaving A; pair with remote
//      peer B; bidirectional chat in B. Peer A never sees a leave and A's
//      native RTCPeerConnection stays `connected` throughout.
//   3. Switch visible A -> B -> A by clicking sidebar rows: no disconnect
//      on either side (both native PCs stay connected, live pill persists
//      for the visible room), chat timelines do not cross.
//   4. While viewing B, remote A sends: the A sidebar row shows unread,
//      the message is NOT rendered in B's timeline; switching to A clears
//      the unread badge, shows the message exactly once, marks it with
//      .chat-unread-divider, and a [data-chat-reply] reply arrives quoted.
//      Sender-side own .chat-receipt ticks: delivered (not read) while A is
//      hidden, read after mark-as-read WITHOUT switching, then for the next
//      message delivered while hidden and read once A is switched to and
//      that message is actually visible in the chat viewport.
//   5. Independent leave: leave B only (per-room control). Peer B sees the
//      leave, B's row REMAINS saved with data-live="false" (rejoin by
//      clicking it), A is unaffected and still exchanges chat both
//      directions; rejoining B works.
//   6. Refresh: the saved room list survives a reload; the outer-URL room
//      auto-rejoins, other saved rooms stay offline until clicked, and
//      entering each room shows only its own restored (IndexedDB) history.
//   7. Push retain: a saved #push room joined in the background stays
//      data-live="true" with its frame PC connected after switching away
//      (shell owns #push too; only OBS #view&clean=1 stays standalone).
//
// LOCKED DESIGN (local-multiroom): iframe-per-room shell. app.js stays the
// singleton room engine; the parent tab is the shell and each joined room
// runs the unmodified engine in its own same-origin iframe (?embed=1 before
// the hash) inside #roomFrameHost. Scope (corrected): #file, #push AND
// #view use the shell; only OBS clean=1 (#view=..&clean=1) is standalone.
// Remote peers here are therefore shell pages too — their room content is
// reached through the same frame seam (`enterShellRoom` returns a Frame).
//   - Sidebar rows: `.conversation-row[data-room-id][data-live]` inside
//     `#conversationList`; visible = inner `.conversation-item` with
//     `aria-current="true"`. Clicking a row joins (if not live) AND
//     switches visible; clicking a live row only switches.
//   - Unread: `.conversation-unread` inside the row; textContent is the
//     count; hidden/absent when 0. Frames post unread to the parent.
//   - Independent leave: `[data-leave-room-id]` inside the live row.
//     Remove-saved is `[data-remove-room-id]` (also leaves if live).
//   - Frames: `iframe[data-room-frame][data-room-id]` in #roomFrameHost,
//     reached via frameLocator. `roomView()` below is the single seam.
//   - Refresh: outer URL room auto-rejoins; saved rows for other rooms
//     come back data-live="false" until clicked (pin asserted in step 6).
//
// Local only: static 127.0.0.1 server, offsite requests blocked, public STUN
// stripped from every native RTCPeerConnection (host-only ICE on loopback).
// Manual signaling only — no tracker/relay is contacted.
// Run from tests/: npm run test:multiroom   (node multiroom.e2e.mjs)
// R05 only: node tests/multiroom.e2e.mjs --r05 (from the repository root).

import { chromium } from 'playwright';
import { startStaticServer } from './static-assets.mjs';
import { randomBytes } from 'node:crypto';

const TOKEN = randomBytes(3).toString('hex');
const ROOM_A = `multiroom-a-${TOKEN}`;
const ROOM_B = `multiroom-b-${TOKEN}`;
const ROOM_C = `multiroom-c-push-${TOKEN}`;
const SAVED_KEY = 'v_donz_si_saved_rooms_v1';
const assert = (condition, message) => { if (!condition) throw new Error(message); };


const browsers = [];
const contexts = [];
const blockedOffsiteRequests = [];
let staticServer = null;

// Same tailoring as manual-handoff.e2e.mjs: real RTCPeerConnection, public
// STUN stripped, every offsite request aborted at routing. Real timers.
async function tailorContext(context, localOrigin) {
  await context.addInitScript(() => {
    const NativePC = window.RTCPeerConnection;
    if (!NativePC) return;
    window.__multiroomHarness = { peerConnections: [] };
    let nextId = 1;
    window.RTCPeerConnection = function (config, ...rest) {
      const servers = (config && Array.isArray(config.iceServers) ? config.iceServers : [])
        .filter((server) => {
          const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
          return !urls.some((url) => /^stuns?:/i.test(String(url || '')));
        });
      const effective = config ? { ...config, iceServers: servers } : config;
      const pc = new NativePC(effective, ...rest);
      window.__multiroomHarness.peerConnections.push({
        id: nextId++, pc,
        iceServerUrls: servers.flatMap((server) =>
          Array.isArray(server?.urls) ? server.urls.map(String) : [String(server?.urls || '')]),
      });
      return pc;
    };
    window.RTCPeerConnection.prototype = NativePC.prototype;
  });
  await context.route('**/*', (route) => {
    let origin = '';
    try { origin = new URL(route.request().url()).origin; } catch {}
    if (origin === localOrigin) return route.continue();
    blockedOffsiteRequests.push(route.request().url());
    return route.abort();
  });
  contexts.push(context);
}

// Locked design: each joined room renders inside its own same-origin
// iframe (`?embed=1` engine instance) in the shell page. Playwright's
// FrameLocator has no evaluate/waitForFunction, so room views resolve to
// the actual Frame object (same surface as Page for our helpers). The
// harness tailoring (STUN strip) is per-context, so it applies inside
// frames too. `roomView` is the single seam.
async function roomView(page, room, label = 'room view') {
  const frameEl = page.locator(`iframe[data-room-frame][data-room-id="${room}"]`);
  await frameEl.waitFor({ state: 'attached', timeout: 30000 })
    .catch(() => { throw new Error(`${label}: no iframe[data-room-frame] for ${room}`); });
  const handle = await frameEl.first().elementHandle();
  const frame = handle ? await handle.contentFrame() : null;
  assert(frame, `${label}: iframe for ${room} has no content frame`);
  return frame;
}

const chatTextsOf = (view) => view.evaluate(() =>
  Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).map((el) => el.textContent || ''));

async function waitForChatText(view, text, label) {
  await view.waitForFunction((needle) =>
    Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'))
      .some((el) => (el.textContent || '') === needle), text, { timeout: 30000 })
    .catch(async (err) => {
      throw new Error(`${label}: never saw "${text}"; chat now=${JSON.stringify(await chatTextsOf(view).catch(() => []))} (${err.message})`);
    });
}

async function assertChatAbsent(view, text, label) {
  const texts = await chatTextsOf(view);
  assert(!texts.includes(text), `${label}: found "${text}" in ${JSON.stringify(texts)}`);
}

async function sendChat(view, text, label) {
  await view.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await view.locator('#chatInput').fill(text);
  await view.locator('#chatSendBtn').click();
  await waitForChatText(view, text, `${label} (own render)`);
}

// Sender-side receipt snapshot for one own (.chat-self) bubble by exact text.
async function ownReceiptOf(view, text) {
  return view.evaluate((needle) => {
    const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((m) => m.classList.contains('chat-self')
        && (m.querySelector('.chat-text')?.textContent || '') === needle);
    if (!msg) return { found: false, self: false, state: null, text: null };
    const receipt = msg.querySelector('.chat-receipt');
    return {
      found: true,
      self: true,
      state: receipt ? (receipt.dataset.state || null) : null,
      text: receipt ? (receipt.textContent || '') : null,
    };
  }, text);
}

async function waitForOwnReceipt(view, text, state, label) {
  await view.waitForFunction(({ needle, want }) => {
    const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((m) => m.classList.contains('chat-self')
        && (m.querySelector('.chat-text')?.textContent || '') === needle);
    if (!msg) return false;
    const receipt = msg.querySelector('.chat-receipt');
    return !!receipt && receipt.dataset.state === want;
  }, { needle: text, want: state }, { timeout: 30000 })
    .catch(async () => {
      const snap = await ownReceiptOf(view, text).catch(() => null);
      throw new Error(`${label}: own receipt for "${text}" never reached "${state}" (now ${JSON.stringify(snap)})`);
    });
  return ownReceiptOf(view, text);
}

async function assertOwnReceiptState(view, text, state, label) {
  const snap = await ownReceiptOf(view, text);
  assert(snap.self, `${label}: no own (.chat-self) bubble for "${text}": ${JSON.stringify(snap)}`);
  assert(snap.state === state,
    `${label}: own receipt state for "${text}" is ${JSON.stringify(snap.state)}, expected "${state}": ${JSON.stringify(snap)}`);
  return snap;
}

async function waitForMessageVisibleInViewport(view, text, label) {
  await view.waitForFunction((needle) => {
    if (document.visibilityState !== 'visible') return false;
    const fe = window.frameElement;
    if (fe) {
      if (fe.getAttribute('aria-hidden') === 'true') return false;
      const fs = getComputedStyle(fe);
      if (fs.display === 'none' || fs.visibility === 'hidden') return false;
      const fr = fe.getBoundingClientRect();
      if (fr.width <= 0 || fr.height <= 0) return false;
    }
    const list = document.getElementById('chatList');
    if (!list) return false;
    const msg = Array.from(list.querySelectorAll('.chat-msg'))
      .find((m) => (m.querySelector('.chat-text')?.textContent || '') === needle);
    if (!msg) return false;
    const r = msg.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const top = Math.max(lr.top, 0);
    const bottom = Math.min(lr.bottom, vh);
    const left = Math.max(lr.left, 0);
    const right = Math.min(lr.right, vw);
    if (bottom <= top || right <= left) return false;
    return r.bottom > top && r.top < bottom && r.right > left && r.left < right;
  }, text, { timeout: 30000 }).catch(async () => {
    const snap = await view.evaluate((needle) => {
      const list = document.getElementById('chatList');
      const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
        .find((m) => (m.querySelector('.chat-text')?.textContent || '') === needle);
      if (!msg) return { found: false, list: !!list };
      const r = msg.getBoundingClientRect();
      const lr = list ? list.getBoundingClientRect() : null;
      return {
        found: true,
        rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
        list: lr && { top: lr.top, bottom: lr.bottom, left: lr.left, right: lr.right },
        viewport: { w: window.innerWidth, h: window.innerHeight },
      };
    }, text).catch(() => null);
    throw new Error(`${label}: message "${text}" never became actually visible in the chat viewport (${JSON.stringify(snap)})`);
  });
}

async function waitForQuoteContaining(view, needle, label) {
  await view.waitForFunction((n) =>
    Array.from(document.querySelectorAll('#chatList .chat-msg .chat-quote'))
      .some((el) => (el.textContent || '').includes(n)), needle, { timeout: 30000 })
    .catch(() => { throw new Error(`${label}: peer reply quote containing "${needle}" never arrived`); });
}

async function assertUnreadDividerBefore(view, text, label) {
  const placed = await view.evaluate((needle) => {
    const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
    const shallow = (el) => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom });
    for (const d of document.querySelectorAll('#chatList .chat-unread-divider')) {
      const db = shallow(d);
      if (db.bottom <= 0) continue;
      // First unread message after the divider must be `text`, divider on/above it.
      const after = msgs.find((m) => shallow(m).top >= db.bottom - 1
        && (m.querySelector('.chat-text')?.textContent || '') === needle);
      if (after) return true;
    }
    return false;
  }, text);
  assert(placed, `${label}: .chat-unread-divider not placed before first unread "${text}"`);
}

async function waitForLive(view, label) {
  await view.waitForFunction(() =>
    document.querySelector('#globalStatusPill')?.classList.contains('live'), undefined, { timeout: 30000 })
    .catch(async () => {
      const status = await view.evaluate(() => document.getElementById('globalStatusText')?.textContent || '').catch(() => '?');
      throw new Error(`${label}: never went live (status="${status}")`);
    });
}

// Native-PC connection state inside one room's frame (each frame owns its
// harness registry; a live frame holds exactly its room's PCs).
async function pcStates(view) {
  return view.evaluate(() => (window.__multiroomHarness?.peerConnections || []).map((r) => ({
    id: r.id, connectionState: r.pc.connectionState, signalingState: r.pc.signalingState,
  })));
}

async function assertPcConnected(view, label) {
  const states = await pcStates(view);
  assert(states.length > 0 && states.every((s) => s.connectionState === 'connected' || s.connectionState === 'connecting'),
    `${label}: native PC(s) not connected: ${JSON.stringify(states)}`);
  const connected = states.filter((s) => s.connectionState === 'connected').length;
  assert(connected >= 1, `${label}: no connected native PC in ${JSON.stringify(states)}`);
}

// --- Sidebar helpers (the contract seam; see header) ---
const rowOf = (page, room) => page.locator(`.conversation-row[data-room-id="${room}"]`);

async function waitForRow(page, room, label) {
  await rowOf(page, room).waitFor({ state: 'visible', timeout: 30000 })
    .catch(async () => {
      const rows = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.conversation-row')).map((el) => el.getAttribute('data-room-id')));
      throw new Error(`${label}: no visible sidebar row for ${room}; rows=${JSON.stringify(rows)}`);
    });
}

async function waitForVisibleRoom(page, room, label) {
  await page.waitForFunction((wanted) => {
    const row = document.querySelector(`.conversation-row[data-room-id="${wanted}"] .conversation-item`);
    return !!row && row.getAttribute('aria-current') === 'true';
  }, room, { timeout: 30000 }).catch(async () => {
    const state = await page.evaluate(() => ({
      hash: decodeURIComponent(window.location.hash),
      currents: Array.from(document.querySelectorAll('.conversation-item[aria-current="true"]'))
        .map((el) => el.getAttribute('data-room-id')),
      identity: document.getElementById('roomIdentityValue')?.textContent || '',
      status: document.getElementById('globalStatusText')?.textContent || '',
    })).catch(() => ({}));
    throw new Error(`${label}: ${room} never became the visible room: ${JSON.stringify(state)}`);
  });
}

async function unreadOf(page, room) {
  return rowOf(page, room).evaluate((row) => {
    const badge = row.querySelector('.conversation-unread');
    if (!badge) return 0;
    const style = getComputedStyle(badge);
    if (style.display === 'none' || style.visibility === 'hidden') return 0;
    const n = Number.parseInt(badge.textContent || '', 10);
    return Number.isFinite(n) ? n : 0;
  }).catch(() => 0);
}

async function waitForUnread(page, room, atLeast, label) {
  await page.waitForFunction(({ wanted, min }) => {
    const row = document.querySelector(`.conversation-row[data-room-id="${wanted}"]`);
    const badge = row?.querySelector('.conversation-unread');
    if (!badge) return false;
    const style = getComputedStyle(badge);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const n = Number.parseInt(badge.textContent || '', 10);
    return Number.isFinite(n) && n >= min;
  }, { wanted: room, min: atLeast }, { timeout: 30000 })
    .catch(async () => {
      throw new Error(`${label}: unread for ${room} never reached >=${atLeast} (now ${await unreadOf(page, room)})`);
    });
}

async function switchVisible(page, room, label) {
  await waitForRow(page, room, label);
  await rowOf(page, room).locator('.conversation-item').click();
  await waitForVisibleRoom(page, room, label);
}

// Enter a room on a SHELL page and return its room Frame (the engine
// instance). Works for the local tab and for remote shell pages alike:
// goto the route, click the room's sidebar row if the shell has not
// already joined the outer-URL room, then resolve the frame + its
// manual panel inside the frame.
async function enterShellRoom(page, baseUrl, role, room, label) {
  await page.goto(`${baseUrl}#${role}=${encodeURIComponent(room)}&signal=manual`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const frameEl = page.locator(`iframe[data-room-frame][data-room-id="${room}"]`);
  const alreadyJoined = await frameEl.count().catch(() => 0);
  if (!alreadyJoined) {
    await waitForRow(page, room, label);
    await rowOf(page, room).locator('.conversation-item').click();
    await waitForVisibleRoom(page, room, label);
  }
  const frame = await roomView(page, room, label);
  await frame.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  if (await frame.evaluate(() => document.getElementById('roomDetailsPanel').classList.contains('is-closed'))) {
    await frame.locator('#roomDetailsBtn').click();
  }
  await frame.locator('#manualPanel').waitFor({ state: 'visible', timeout: 30000 });
  return frame;
}

const pairDiagnostics = (view) => view.evaluate(() => {
  const candidateCounts = (description) => {
    const lines = description?.sdp.match(/^a=candidate:[^\r\n]*/gm) || [];
    return {
      total: lines.length,
      udp: lines.filter((line) => /^a=candidate:\S+\s+1\s+udp\s/i.test(line)).length,
      tcpActive: lines.filter((line) => /\btcptype active\b/i.test(line)).length,
    };
  };
  const hintKind = (id) => {
    const hint = document.getElementById(id);
    const text = hint?.textContent;
    if (!text) return 'empty';
    if (/no usable ICE candidates|没有可用的 ICE 候选/i.test(text)) return 'no-candidate';
    if (/partial candidates|部分候选/i.test(text)) return 'partial';
    // Native parse errors can quote SDP. Log categories, not hint contents.
    return hint.style.color === 'var(--danger)' ? 'error' : 'ready';
  };
  return {
    hasOffer: !!document.querySelector('#manualOfferCode')?.value,
    hasAnswer: !!document.querySelector('#manualAnswerCode')?.value,
    offerHint: hintKind('manualOfferHint'),
    answerHint: hintKind('manualAnswerHint'),
    status: document.getElementById('globalStatusText')?.textContent,
    pcs: (window.__multiroomHarness?.peerConnections || []).map(({ id, pc }) => ({
      id, gathering: pc.iceGatheringState, ice: pc.iceConnectionState, signaling: pc.signalingState,
      local: candidateCounts(pc.localDescription), remote: candidateCounts(pc.remoteDescription),
    })),
  };
}).catch(() => ({}));

// Manual pairing between two room views (Frames). offerView generates,
// answerView applies the offer + publishes the answer, offerView applies
// it. Both must go live.
async function pairManual(offerView, answerView, label) {
  try {
    await offerView.locator('#manualGenOfferBtn').click();
    await offerView.waitForFunction(() => !!document.querySelector('#manualOfferCode')?.value.trim(), undefined, { timeout: 30000 });
    const offer = await offerView.locator('#manualOfferCode').inputValue();
    // Wait for this invite's answer, not any leftover value from a prior pair.
    const previousAnswer = await answerView.locator('#manualAnswerCode').inputValue();
    await answerView.locator('#manualOfferCode').fill(offer);
    await answerView.locator('#manualApplyOfferBtn').click();
    await answerView.waitForFunction((previous) => {
      const now = document.querySelector('#manualAnswerCode')?.value.trim();
      return !!now && now !== previous;
    }, previousAnswer, { timeout: 30000 });
    const answer = await answerView.locator('#manualAnswerCode').inputValue();
    await offerView.locator('#manualAnswerCode').fill(answer);
    await offerView.locator('#manualApplyAnswerBtn').click();
    await Promise.all([waitForLive(offerView, `${label} local`), waitForLive(answerView, `${label} remote`)]);
  } catch (err) {
    const [local, remote] = await Promise.all([pairDiagnostics(offerView), pairDiagnostics(answerView)]);
    throw new Error(`${label}: ${err.message} | local=${JSON.stringify(local)} remote=${JSON.stringify(remote)}`);
  }
  console.log(`[pair] ${label} live`);
}

async function joinRoomFromSidebar(page, room, label) {
  // Locked contract: one sidebar click joins in the background AND makes
  // the room visible (frame made visible immediately); on an already-live
  // row the same click only switches. Neither path leaves other rooms.
  await waitForRow(page, room, label);
  await rowOf(page, room).locator('.conversation-item').click();
  await waitForVisibleRoom(page, room, label);
  await page.waitForFunction((wanted) => {
    const frame = document.querySelector(`iframe[data-room-frame][data-room-id="${CSS.escape(wanted)}"]`);
    return !!frame;
  }, room, { timeout: 30000 }).catch(async () => {
    throw new Error(`${label}: no iframe[data-room-frame] appeared for ${room} after joining`);
  });
}

async function waitForLiveFlag(page, room, live, label) {
  await page.waitForFunction(({ wanted, wantLive }) => {
    const row = document.querySelector(`.conversation-row[data-room-id="${CSS.escape(wanted)}"]`);
    return !!row && row.getAttribute('data-live') === (wantLive ? 'true' : 'false');
  }, { wanted: room, wantLive: live }, { timeout: 30000 }).catch(async () => {
    const got = await page.evaluate((wanted) =>
      document.querySelector(`.conversation-row[data-room-id="${wanted}"]`)?.getAttribute('data-live') ?? null, room)
      .catch(() => 'unavailable');
    throw new Error(`${label}: row for ${room} data-live=${got}, expected ${live}`);
  });
}

async function assertNetworkIsolation(pagesAndFrames) {
  for (const target of pagesAndFrames) {
    // Frames: read the registry inside each live room frame; the shell
    // page itself creates no RTCPeerConnections.
    const urls = await target.evaluate(() =>
      (window.__multiroomHarness?.peerConnections || []).flatMap((record) => record.iceServerUrls || []));
    assert(urls.every((url) => !/^stuns?:/i.test(url)),
      `public STUN reached Chromium: ${urls.join(', ')}`);
  }
  assert(blockedOffsiteRequests.every((u) => { try { return new URL(u).hostname === '127.0.0.1'; } catch { return false; } }),
    `offsite request escaped routing: ${blockedOffsiteRequests.join(', ')}`);
  console.log(`[fixture] offsite requests aborted by routing: ${blockedOffsiteRequests.length}`);
}

async function dumpDiagnostics(pages) {
  for (const [label, page] of pages) {
    try {
      const info = await page.evaluate(() => ({
        hash: decodeURIComponent(window.location.hash),
        status: document.getElementById('globalStatusText')?.textContent || '',
        identity: document.getElementById('roomIdentityValue')?.textContent || '',
        rows: Array.from(document.querySelectorAll('.conversation-row')).map((el) => ({
          room: el.getAttribute('data-room-id'),
          live: el.getAttribute('data-live'),
          current: el.querySelector('.conversation-item')?.getAttribute('aria-current'),
          unread: el.querySelector('.conversation-unread')?.textContent?.trim() || '',
        })),
        frames: Array.from(document.querySelectorAll('iframe[data-room-frame]')).map((el) => el.getAttribute('data-room-id')),
        chat: Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).map((el) => el.textContent || ''),
      }));
      console.log(`[diag] ${label}: ${JSON.stringify(info)}`);
    } catch (err) { console.log(`[diag] ${label}: unavailable (${err.message})`); }
  }
}

const MSG = {
  aLocal: `mroom-A-from-local-${TOKEN}`,
  aRemote: `mroom-A-from-remote-${TOKEN}`,
  aBgWhileViewingB: `mroom-A-bg-while-viewing-B-${TOKEN}`,
  aReply: `mroom-A-reply-to-bg-${TOKEN}`,
  aAfterLeaveB: `mroom-A-after-leave-B-${TOKEN}`,
  bLocal: `mroom-B-from-local-${TOKEN}`,
  bRemote: `mroom-B-from-remote-${TOKEN}`,
  bAfterRejoin: `mroom-B-after-rejoin-${TOKEN}`,
  cLocal: `mroom-Cpush-from-local-${TOKEN}`,
  cRemote: `mroom-Cpush-from-remote-${TOKEN}`,
  cBgWhileInA: `mroom-Cpush-bg-while-viewing-A-${TOKEN}`,
};

// R05: route changes are transactions, not saved-list-only metadata edits.
// A real connected second room must survive every outcome. The local Nostr
// endpoint is intercepted at the WebSocket boundary (no public services).
async function runR05(local, remote, baseUrl) {
  const room = `r05-config-${TOKEN}`;
  const other = `r05-connected-${TOKEN}`;
  const endpoint = 'ws://127.0.0.1:22905/r05-nostr';
  const subscriptions = [];
  const unexpectedSockets = [];
  await local.context().routeWebSocket(/.*/, (socket) => {
    if (socket.url() !== endpoint) {
      unexpectedSockets.push(socket.url());
      socket.close();
      return;
    }
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message[0] === 'REQ') {
        subscriptions.push(message[1]);
        socket.send(JSON.stringify(['EOSE', message[1]]));
      }
    });
  });
  await local.context().addInitScript(() => {
    window.__r05Document = crypto.randomUUID();
    window.__r05Sockets = [];
    const NativeWS = window.WebSocket;
    window.WebSocket = class extends NativeWS {
      constructor(...args) {
        super(...args);
        window.__r05Sockets.push(this);
      }
    };
  });
  await local.goto(baseUrl);
  await local.evaluate(([key, target, connected, relay]) => {
    localStorage.setItem(key, JSON.stringify([
      { roomId: target, mode: 'file', signal: 'manual', ts: 1 },
      { roomId: connected, mode: 'file', signal: 'manual', ts: 2 },
    ]));
    localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify([relay]));
  }, [SAVED_KEY, room, other, endpoint]);
  const otherView = await enterShellRoom(local, baseUrl, 'file', other, 'R05 other room');
  const remoteView = await enterShellRoom(remote, baseUrl, 'view', other, 'R05 remote');
  await pairManual(otherView, remoteView, 'R05 unaffected room');
  // The file transport negotiates after the main chat PC becomes live.
  // Snapshot identities only once both transports are actually usable.
  await Promise.all([otherView, remoteView].map((view) => view.waitForFunction(() =>
    Number(document.getElementById('fileChannelStatus')?.textContent.match(/\d+/)?.[0]) > 0)));
  const otherDocument = await otherView.evaluate(() => window.__r05Document);
  const otherPCs = await pcStates(otherView);
  let ping = 0;
  const assertOther = async (label) => {
    assert(await otherView.evaluate(() => window.__r05Document) === otherDocument, `${label}: other iframe reloaded`);
    const now = await pcStates(otherView);
    assert(JSON.stringify(now.map((pc) => pc.id)) === JSON.stringify(otherPCs.map((pc) => pc.id)), `${label}: other connections rebuilt: ${JSON.stringify(now)}`);
    await assertPcConnected(otherView, `${label}: local connection`);
    await assertPcConnected(remoteView, `${label}: remote connection`);
    const text = `r05-still-connected-${TOKEN}-${++ping}`;
    await sendChat(remoteView, text, label);
    await waitForChatText(otherView, text, label);
  };
  await joinRoomFromSidebar(local, room, 'R05 initial file room');
  await waitForLiveFlag(local, room, true, 'R05 initial ready');
  const documentOf = async () => (await roomView(local, room)).evaluate(() => window.__r05Document);
  const savedOf = () => local.evaluate(([key, id]) => JSON.parse(localStorage.getItem(key)).find((r) => r.roomId === id), [SAVED_KEY, room]);
  const assertConfig = async (mode, signal, label) => {
    const view = await roomView(local, room, label);
    await view.waitForFunction(() => !!document.getElementById('chatUrlInput')?.value);
    if (signal !== 'manual') {
      await view.waitForFunction((relay) => window.__r05Sockets.some((socket) => socket.url === relay && socket.readyState === WebSocket.OPEN), endpoint);
    }
    const snapshot = await view.evaluate(() => ({
      hash: location.hash,
      links: ['chatUrlInput', 'viewUrlInput', 'meetingUrlInput', 'obsUrlInput'].map((id) => document.getElementById(id).value),
      meeting: !document.getElementById('meetingLinkWrap').classList.contains('hidden'),
      media: !document.getElementById('roomMediaPanel').classList.contains('hidden'),
      manual: !document.getElementById('manualPanel').classList.contains('hidden'),
      chatEnabled: !document.getElementById('chatInput').disabled,
      cameraEnabled: !document.getElementById('btnStartCam').disabled,
      sockets: window.__r05Sockets.map((socket) => ({ url: socket.url, state: socket.readyState })),
    }));
    const inner = new URLSearchParams(snapshot.hash.slice(1));
    const outer = new URLSearchParams(new URL(local.url()).hash.slice(1));
    for (const [name, params] of [['iframe', inner], ['outer', outer]]) {
      assert(params.get(mode) === room && params.get('signal') === signal, `${label}: ${name} configuration mismatch`);
    }
    for (const [i, role] of ['file', 'view', 'push', 'view'].entries()) {
      const params = new URLSearchParams(new URL(snapshot.links[i]).hash.slice(1));
      assert(params.get(role) === room && params.get('signal') === signal, `${label}: share link mismatch: ${snapshot.links[i]}`);
    }
    const saved = await savedOf();
    assert(saved.mode === mode && saved.signal === signal, `${label}: saved preference mismatch`);
    assert(snapshot.meeting && snapshot.media === (mode === 'push'), `${label}: wrong meeting/media controls`);
    assert(snapshot.manual === (signal === 'manual') && snapshot.chatEnabled && snapshot.cameraEnabled, `${label}: wrong usable controls`);
    if (signal === 'manual') assert(snapshot.sockets.length === 0, `${label}: manual engine opened signaling sockets`);
    else assert(snapshot.sockets.length > 0 && snapshot.sockets.every((socket) => socket.url === endpoint), `${label}: wrong signaling endpoint`);
    await assertOther(label);
  };
  const startFromHome = async (signal) => {
    await local.locator('#brandHomeBtn').click();
    await local.locator('#roomInput').fill(room);
    await local.locator('#signalSelect').selectOption(signal);
    await local.locator('#enterRoomBtn').click();
  };
  await assertConfig('file', 'manual', 'R05 initial');
  const initialDocument = await documentOf();
  await startFromHome('manual');
  await waitForVisibleRoom(local, room, 'R05 identical file config');
  assert(await documentOf() === initialDocument, 'R05 identical config rebuilt iframe');
  await assertConfig('file', 'manual', 'R05 identical file config');

  // Dismissing a mode-change confirmation leaves URL, preference, controls,
  // draft and the original actual engine intact.
  const initialSaved = JSON.stringify(await savedOf());
  await (await roomView(local, room)).locator('#chatInput').fill('keep this draft');
  const cancelled = local.waitForEvent('dialog').then((dialog) => dialog.dismiss());
  await local.evaluate((id) => { location.hash = `push=${id}&signal=manual`; }, room);
  await cancelled;
  assert(await documentOf() === initialDocument, 'R05 cancel rebuilt iframe');
  assert(JSON.stringify(await savedOf()) === initialSaved, 'R05 cancel changed saved preference');
  assert(await (await roomView(local, room)).locator('#chatInput').inputValue() === 'keep this draft', 'R05 cancel lost draft');
  await assertConfig('file', 'manual', 'R05 cancelled mode change');

  // Hold the new module before READY: no premature preference/address
  // commit, and the original room must remain usable until promotion.
  let heldRoute;
  let notifyHeld;
  const requestHeld = new Promise((resolve) => { notifyHeld = resolve; });
  let action = 'hold';
  await local.route('**/app.js', async (route) => {
    if (route.request().frame().parentFrame() && action === 'hold') {
      action = '';
      heldRoute = route;
      notifyHeld();
    } else if (route.request().frame().parentFrame() && action === 'fail') {
      action = '';
      await route.abort();
    } else await route.continue();
  });
  const invitation = await (await roomView(local, room)).locator('#meetingUrlInput').inputValue();
  await local.locator('#brandHomeBtn').click();
  const acceptedMode = local.waitForEvent('dialog').then((dialog) => dialog.accept());
  await local.goto(invitation);
  await acceptedMode;
  await requestHeld;
  assert(await documentOf() === initialDocument, 'R05 replaced original before READY');
  assert(new URL(local.url()).hash === '', 'R05 adopted pending mode address');
  assert(JSON.stringify(await savedOf()) === initialSaved, 'R05 saved pending mode before READY');
  await assertOther('R05 mode startup pending');
  await heldRoute.continue();
  await local.waitForFunction((id) => location.hash === `#push=${id}&signal=manual`, room);
  const pushDocument = await documentOf();
  assert(pushDocument !== initialDocument, 'R05 file→push kept old engine');
  await assertConfig('push', 'manual', 'R05 file→push');

  // Control only the parent's existing readiness deadline. Fire it after
  // observing the actual failed request, never via a sleep or padded timer.
  const holdReadyDeadline = () => local.evaluate(() => {
    const native = window.setTimeout;
    window.setTimeout = function (callback, delay, ...args) {
      if (delay === 20000) {
        window.setTimeout = native;
        const timer = native(callback, delay, ...args);
        window.__r05ReadyDeadline = () => {
          clearTimeout(timer);
          callback(...args);
          delete window.__r05ReadyDeadline;
        };
        return timer;
      }
      return native(callback, delay, ...args);
    };
  });
  const expireReadyDeadline = () => local.evaluate(() => {
    if (typeof window.__r05ReadyDeadline !== 'function') throw new Error('R05 readiness deadline was not armed');
    window.__r05ReadyDeadline();
  });

  // A frame whose app.js never loads must preserve the original engine too.
  action = 'fail';
  await holdReadyDeadline();
  const beforeFailure = JSON.stringify(await savedOf());
  const appFailed = local.waitForEvent('requestfailed', {
    predicate: (request) => new URL(request.url()).pathname === '/app.js',
  });
  const acceptedSignal = local.waitForEvent('dialog').then((dialog) => dialog.accept());
  await local.evaluate((id) => { location.hash = `push=${id}&signal=nostr`; }, room);
  await acceptedSignal;
  await appFailed;
  await expireReadyDeadline();
  await local.waitForFunction(() => !document.querySelector('[data-room-pending]'));
  assert(action === '', 'R05 failure fixture never intercepted replacement module');
  assert(await documentOf() === pushDocument, 'R05 failure discarded original engine');
  assert(JSON.stringify(await savedOf()) === beforeFailure, 'R05 failure changed saved preference');
  await assertConfig('push', 'manual', 'R05 failed signal change');

  // app.js runs normally, but its manual→nostr initializer cannot load the
  // local signaling module. Hold that exact request first: neither READY nor
  // route/preference promotion may escape while the import is unresolved.
  let heldSignalRoute;
  let signalHeld;
  const signalRequested = new Promise((resolve) => { signalHeld = resolve; });
  await local.route('**/signaling.js', (route) => {
    heldSignalRoute = route;
    signalHeld();
  });
  await holdReadyDeadline();
  const oldView = await roomView(local, room);
  await oldView.locator('#chatInput').fill('keep draft after signaling module failure');
  const acceptedModule = local.waitForEvent('dialog').then((dialog) => dialog.accept());
  await local.evaluate((id) => { location.hash = `push=${id}&signal=nostr`; }, room);
  await acceptedModule;
  await signalRequested;
  assert(await local.locator('[data-room-pending]').count() === 1, 'R05 signaling initializer was already promoted');
  assert(await documentOf() === pushDocument, 'R05 unresolved signaling import discarded original iframe');
  assert(new URL(local.url()).hash === `#push=${room}&signal=manual`, 'R05 unresolved signaling import changed outer route');
  assert(JSON.stringify(await savedOf()) === beforeFailure, 'R05 unresolved signaling import changed preference');
  await waitForLiveFlag(local, room, true, 'R05 original stays live during import');
  await waitForVisibleRoom(local, room, 'R05 original stays visible during import');
  await assertOther('R05 signaling startup pending');
  const signalFailed = local.waitForEvent('requestfailed', {
    predicate: (request) => new URL(request.url()).pathname === '/signaling.js',
  });
  const moduleError = local.waitForEvent('pageerror', {
    predicate: (error) => error.message.includes('signaling-module-load-failed'),
  });
  await heldSignalRoute.abort();
  await Promise.all([signalFailed, moduleError]);
  await expireReadyDeadline();
  await local.waitForFunction(() => !document.querySelector('[data-room-pending]'));
  assert(await documentOf() === pushDocument, 'R05 aborted signaling import discarded original iframe');
  assert(await oldView.locator('#chatInput').inputValue() === 'keep draft after signaling module failure', 'R05 aborted signaling import lost original draft');
  assert(JSON.stringify(await savedOf()) === beforeFailure, 'R05 aborted signaling import changed preference');
  await assertConfig('push', 'manual', 'R05 aborted signaling module');
  await local.unroute('**/signaling.js');

  const acceptedNostr = local.waitForEvent('dialog').then((dialog) => dialog.accept());
  await startFromHome('nostr');
  await acceptedNostr;
  await local.waitForFunction((id) => location.hash === `#push=${id}&signal=nostr`, room);
  const nostrDocument = await documentOf();
  assert(nostrDocument !== pushDocument, 'R05 manual→nostr kept old engine');
  await assertConfig('push', 'nostr', 'R05 manual→nostr');
  assert(subscriptions.length > 0 && unexpectedSockets.length === 0, `R05 endpoint mismatch: ${unexpectedSockets}`);
  const socketsBefore = await (await roomView(local, room)).evaluate(() => window.__r05Sockets.length);
  await startFromHome('nostr');
  await waitForVisibleRoom(local, room, 'R05 identical Nostr config');
  assert(await documentOf() === nostrDocument, 'R05 identical Nostr config rebuilt iframe');
  assert(await (await roomView(local, room)).evaluate(() => window.__r05Sockets.length) === socketsBefore, 'R05 identical Nostr config reopened signaling');
  await assertConfig('push', 'nostr', 'R05 identical Nostr config');
  console.log('[R05] PASS file→push, manual→nostr, identical configs, app.js failure, held/aborted signaling.js import, cancellation; connected room untouched');
}

let ok = false;
let browser = null;
let staticServerRef = null;
const diagPages = [];
try {
  const started = await startStaticServer();
  staticServer = started.server;
  staticServerRef = started.server;
  const baseUrl = `http://127.0.0.1:${started.port}/`;
  const localOrigin = new URL(baseUrl).origin;

  const launchOpts = {
    headless: !process.env.VDS_HEADED,
    args: [
      '--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream',
      '--allow-loopback-in-peer-connection',
      '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--window-size=1280,900',
    ],
    ignoreDefaultArgs: ['--use-fake-ui-for-media-stream'],
  };
  if (process.env.VDS_CHROME_PATH) launchOpts.executablePath = process.env.VDS_CHROME_PATH;
  else launchOpts.channel = 'chromium';
  browser = await chromium.launch(launchOpts);
  browsers.push(browser);

  const ctxOpts = { permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 900 } };
  const tailoredContext = async () => {
    const context = await browser.newContext(ctxOpts);
    await tailorContext(context, localOrigin);
    return context;
  };
  // R05 intentionally leaves a live background frame and a Nostr fixture.
  // Close both contexts before starting A–C; navigation alone preserves
  // hidden room frames, context-level routes, and init scripts.
  const r05LocalCtx = await tailoredContext();
  const r05RemoteCtx = await tailoredContext();
  const r05Local = await r05LocalCtx.newPage();
  const r05Remote = await r05RemoteCtx.newPage();
  diagPages.push(['R05 local', r05Local], ['R05 remote', r05Remote]);
  await runR05(r05Local, r05Remote, baseUrl);
  await Promise.all([r05LocalCtx.close(), r05RemoteCtx.close()]);
  diagPages.length = 0;

  if (!process.argv.includes('--r05')) {
  // ONE local page/context (the single tab under test); remotes independent.
  const [localCtx, remoteACtx, remoteBCtx, remoteCCtx] = await Promise.all(
    Array.from({ length: 4 }, tailoredContext));
  const [local, remoteA, remoteB, remoteC] = await Promise.all(
    [localCtx, remoteACtx, remoteBCtx, remoteCCtx].map((ctx) => ctx.newPage()));
  diagPages.push(['local', local], ['remoteA-shell', remoteA], ['remoteB-shell', remoteB], ['remoteC-shell', remoteC]);
  assert(localCtx.pages().length === 1, 'local tab must be a single page');
  // Seed the saved list so all three rooms are sidebar-addressable:
  // A/B are #file conversation rooms, C is a #push meeting room (step 7).
  await local.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await local.evaluate(([key, a, b, c]) => {
    localStorage.setItem(key, JSON.stringify([
      { roomId: a, mode: 'file', signal: 'manual', ts: 1 },
      { roomId: b, mode: 'file', signal: 'manual', ts: 2 },
      { roomId: c, mode: 'push', signal: 'manual', ts: 3 },
    ]));
  }, [SAVED_KEY, ROOM_A, ROOM_B, ROOM_C]);
  await local.reload({ waitUntil: 'domcontentloaded' });

  // --- 1. Join A via the shell file route, pair with remote A ---
  // Every page here (local + remotes) is a shell; room content lives in
  // the per-room frame returned by enterShellRoom.
  const viewA1 = await enterShellRoom(local, baseUrl, 'file', ROOM_A, 'local join A');
  const remoteAView = await enterShellRoom(remoteA, baseUrl, 'view', ROOM_A, 'remote join A');
  await waitForLiveFlag(local, ROOM_A, true, 'A live after outer-URL join');
  await pairManual(viewA1, remoteAView, 'room A');
  await sendChat(viewA1, MSG.aLocal, 'A local->remote');
  await waitForChatText(remoteAView, MSG.aLocal, 'A local->remote received');
  await local.click('#signalConfigBtn');
  await local.locator('#signalConfigDialog[open]').waitFor({ state: 'visible' });
  await sendChat(remoteAView, MSG.aRemote, 'A remote->local');
  await waitForChatText(viewA1, MSG.aRemote, 'A remote->local received');
  await waitForOwnReceipt(remoteAView, MSG.aRemote, 'delivered', 'parent modal covers chat');
  await viewA1.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await assertOwnReceiptState(remoteAView, MSG.aRemote, 'delivered', 'still covered after paint');
  await local.click('#signalConfigCloseBtn');
  await waitForOwnReceipt(remoteAView, MSG.aRemote, 'read', 'parent modal closed');
  console.log('[chat] room A bidirectional');

  // --- 2. Join B from the sidebar without leaving A ---
  await joinRoomFromSidebar(local, ROOM_B, 'join B');
  await waitForLiveFlag(local, ROOM_A, true, 'A stays live after B join');
  await waitForLiveFlag(local, ROOM_B, true, 'B live after join');
  const viewB = await roomView(local, ROOM_B, 'frame B');
  const remoteBView = await enterShellRoom(remoteB, baseUrl, 'view', ROOM_B, 'remote join B');
  await pairManual(viewB, remoteBView, 'room B');
  await sendChat(viewB, MSG.bLocal, 'B local->remote');
  await waitForChatText(remoteBView, MSG.bLocal, 'B local->remote received');
  await sendChat(remoteBView, MSG.bRemote, 'B remote->local');
  await waitForChatText(viewB, MSG.bRemote, 'B remote->local received');
  console.log('[chat] room B bidirectional while A joined');
  // One shared browser ID, including frames that were already online and
  // unnamed before the first save. Do not switch to A to trigger a refresh.
  if (!(await viewB.locator('#roomDetailsPanel').isVisible())) await viewB.click('#roomDetailsBtn');
  const sharedName = 'first-id-' + TOKEN;
  await viewB.fill('#displayNameInput', sharedName);
  await viewB.press('#displayNameInput', 'Enter');
  await viewA1.waitForFunction((name) => document.querySelector('#displayNameInput').value === name, sharedName);
  await Promise.all([remoteAView, remoteBView].map((view) => view.waitForFunction((name) =>
    document.querySelector('.room-member[data-connection="direct"] .room-member-name')?.textContent === name &&
    document.querySelector('#chatList .chat-msg:not(.chat-self) .chat-name')?.textContent === name, sharedName)));
  await viewB.click('#roomDetailsCloseBtn');
  console.log('[identity] first ID reached both existing rooms and their remote timelines');
  await assertPcConnected(await roomView(local, ROOM_A, 'frame A'), 'after joining B, frame A');
  await assertPcConnected(viewB, 'after joining B, frame B');
  await assertPcConnected(remoteAView, 'after joining B, remote A frame untouched');
  // A must not have been left: its peer still sees our session live. A fresh
  // message delivered after switching back (step 3/4) is the end-to-end
  // proof; here assert A's history is still one switch away, unpolluted.
  await assertChatAbsent(viewB, MSG.aLocal, 'B view');
  await assertChatAbsent(viewB, MSG.aRemote, 'B view');

  // --- 3. Switch visible B -> A -> B: no disconnect either side ---
  await switchVisible(local, ROOM_A, 'switch B->A');
  await waitForLive(await roomView(local, ROOM_A, 'frame A'), 'A after switch');
  await assertChatAbsent(await roomView(local, ROOM_A, 'frame A'), MSG.bLocal, 'A view');
  await assertChatAbsent(await roomView(local, ROOM_A, 'frame A'), MSG.bRemote, 'A view');
  await waitForChatText(await roomView(local, ROOM_A, 'frame A'), MSG.aRemote, 'A history intact after switch');
  await switchVisible(local, ROOM_B, 'switch A->B');
  await waitForLive(await roomView(local, ROOM_B, 'frame B'), 'B after switch back');
  await assertPcConnected(await roomView(local, ROOM_A, 'frame A'), 'after switch round-trip, frame A');
  await assertPcConnected(await roomView(local, ROOM_B, 'frame B'), 'after switch round-trip, frame B');
  await assertPcConnected(remoteAView, 'after switch round-trip, remote A frame');
  await assertPcConnected(remoteBView, 'after switch round-trip, remote B frame');
  console.log('[switch] round-trip with no disconnect on either room');

  // --- 4. Background receive in A while viewing B -> unread, then clear ---
  // Distinct marker: the ORIGINAL MSG.aBgWhileViewingB is sent later (4b) so
  // the divider/reply assertions below use it exactly.
  const beforeMarker = 'before-read-' + TOKEN;
  await sendChat(remoteAView, beforeMarker, 'A remote->local (background)');
  // Discriminator (added after first failure): the message must land in
  // hidden frame A even before any badge is judged.
  await waitForChatText(await roomView(local, ROOM_A, 'frame A (hidden)'), beforeMarker, 'A background delivery into hidden frame');
  await waitForUnread(local, ROOM_A, 1, 'background unread on A row');
  await assertChatAbsent(viewB, beforeMarker, 'B view while A receives in background');
  console.log(`[unread] A row unread=${await unreadOf(local, ROOM_A)} while viewing B; B timeline clean`);
  // Sender's own tick: the hidden room ACKed delivery, so it advances to
  // delivered — and must stay delivered (not read) while local is on B.
  await waitForOwnReceipt(remoteAView, beforeMarker, 'delivered', 'sender receipt delivered while recipient in other room');
  await assertOwnReceiptState(remoteAView, beforeMarker, 'delivered', 'sender receipt delivered (not read) while recipient in other room');
  // Sidebar filter (real peer unread): the Unread tab counts unread ROOMS
  // (here exactly A) and narrowing to it shows only A; reading A clears
  // both the row badge and the tab (asserted after the switch below).
  const unreadTab = local.locator('[data-room-filter="unread"]');
  await unreadTab.waitFor({ state: 'visible', timeout: 30000 });
  await local.waitForFunction((room) => {
    const tab = document.querySelector('[data-room-filter="unread"]');
    const count = tab?.querySelector('[data-filter-count="unread"]');
    return !!tab && tab.getAttribute('aria-pressed') === 'false' && !!count
      && !count.classList.contains('hidden') && count.textContent.trim() === '1'
      && (tab.getAttribute('aria-label') || '').length > 0;
  }, ROOM_A, { timeout: 30000 }).catch(async () => {
    const state = await local.evaluate(() => ({
      count: document.querySelector('[data-filter-count="unread"]')?.textContent.trim() || '',
      pressed: document.querySelector('[data-room-filter="unread"]')?.getAttribute('aria-pressed') || '',
    })).catch(() => ({}));
    throw new Error(`unread filter tab did not show count 1 for background A: ${JSON.stringify(state)}`);
  });
  await unreadTab.click();
  await local.waitForFunction((rooms) => {
    const ids = Array.from(document.querySelectorAll('#conversationList .conversation-row'))
      .map((el) => el.getAttribute('data-room-id'));
    return ids.length === 1 && ids[0] === rooms[0]
      && document.querySelector('[data-room-filter="unread"]')?.getAttribute('aria-pressed') === 'true';
  }, [ROOM_A], { timeout: 30000 }).catch(async () => {
    const ids = await local.evaluate(() =>
      Array.from(document.querySelectorAll('#conversationList .conversation-row')).map((el) => el.getAttribute('data-room-id'))).catch(() => []);
    throw new Error(`unread filter did not narrow to A only: rows=${JSON.stringify(ids)}`);
  });
  console.log('[unread-filter] tab count=1 and filter narrows to A only while viewing B');

  // --- 4b. Mute/mark-read/unmute on the background room, staying on the
  // Unread filter. Muted unread REMAINS listed; only mark read removes it.
  // A distinct marker seeds the case so the original message can be sent
  // afterwards for the existing divider tests. ---
  const openRowMenu = async (room) => {
    await rowOf(local, room).locator('.conversation-item').click({ button: 'right' });
    await local.locator('#conversationContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  };
  const unreadBadgeExact = (room, want) => local.waitForFunction(({ r, w }) => {
    const badge = document.querySelector(`.conversation-row[data-room-id="${r}"] .conversation-unread`);
    return !!badge && badge.textContent.trim() === String(w);
  }, { r: room, w: want }, { timeout: 30000 });
  await openRowMenu(ROOM_A);
  await local.locator('#conversationContextMenu [data-conversation-action="mute"]').click();
  // Muted unread still listed, dot instead of a count.
  await local.waitForFunction((room) => {
    const row = document.querySelector(`.conversation-row[data-room-id="${room}"]`);
    return row?.getAttribute('data-muted') === 'true'
      && !!row.querySelector('.conversation-muted-dot')
      && !row.querySelector('.conversation-unread')
      && document.querySelector('[data-room-filter="unread"]')?.getAttribute('aria-pressed') === 'true';
  }, ROOM_A, { timeout: 30000 }).catch(() => { throw new Error('muted unread room did not keep its row with a dot under the Unread filter'); });
  console.log('[mute] muted unread stays listed with a dot, no count');
  // Still on B with A hidden: no read tick may appear before the explicit
  // mark-as-read action.
  await assertOwnReceiptState(remoteAView, beforeMarker, 'delivered', 'sender receipt stays delivered (not read) before mark-as-read');
  // Mark read without opening A: the row disappears; B stays visible and A's
  // frame stays hidden.
  await openRowMenu(ROOM_A);
  await local.locator('#conversationContextMenu [data-conversation-action="read"]').click();
  await local.waitForFunction((room) => !document.querySelector(`.conversation-row[data-room-id="${room}"]`),
    ROOM_A, { timeout: 30000 }).catch(() => { throw new Error('mark read did not remove A from the Unread filter'); });
  // A's frame stays hidden and B stays the visible room.
  await local.waitForFunction(([aRoom, bRoom]) => {
    const a = document.querySelector(`iframe[data-room-frame][data-room-id="${aRoom}"]`);
    const b = document.querySelector(`iframe[data-room-frame][data-room-id="${bRoom}"]`);
    return a?.getAttribute('aria-hidden') === 'true' && b?.getAttribute('aria-hidden') !== 'true';
  }, [ROOM_A, ROOM_B], { timeout: 30000 }).catch(() => { throw new Error('frame visibility changed after mark read (A must stay hidden, B visible)'); });
  console.log('[read] mark read without opening removes the row from Unread');
  // Mark-as-read is an explicit read action even though the room was never
  // switched to visible: the sender's own tick advances delivered -> read.
  await waitForOwnReceipt(remoteAView, beforeMarker, 'read', 'sender receipt read after mark-as-read WITHOUT switch');
  console.log('[read-receipt] mark-as-read without switch advanced sender receipt to read');
  // Original message now arrives, for the existing divider/reply checks.
  await sendChat(remoteAView, MSG.aBgWhileViewingB, 'A remote background original');
  await waitForOwnReceipt(remoteAView, MSG.aBgWhileViewingB, 'delivered', 'next sender receipt delivered while A remains hidden');
  // While muted only the DOT exists (waitForUnread reads .conversation-unread).
  await local.waitForFunction((room) => {
    const row = document.querySelector(`.conversation-row[data-room-id="${room}"]`);
    return !!row?.querySelector('.conversation-muted-dot') && !row.querySelector('.conversation-unread');
  }, ROOM_A, { timeout: 30000 }).catch(() => { throw new Error('muted unread did not restart as a dot'); });
  // Unmute: the count is restored (still listed).
  await openRowMenu(ROOM_A);
  await local.locator('#conversationContextMenu [data-conversation-action="mute"]').click();
  await local.waitForFunction((room) => {
    const row = document.querySelector(`.conversation-row[data-room-id="${room}"]`);
    const badge = row?.querySelector('.conversation-unread');
    return row?.getAttribute('data-muted') === 'false' && !!badge && !row.querySelector('.conversation-muted-dot');
  }, ROOM_A, { timeout: 30000 }).catch(() => { throw new Error('unmute did not restore the unread count'); });
  // Exact numeric badge only exists once unmuted.
  await unreadBadgeExact(ROOM_A, 1).catch(() => { throw new Error('unread count is not exactly 1 after unmute'); });
  console.log('[unmute] count restored after unmute');
  // The next message was delivered in the hidden room but NOT read: local is
  // still on B (A hidden) right before opening A.
  await assertOwnReceiptState(remoteAView, MSG.aBgWhileViewingB, 'delivered', 'next sender receipt stays delivered (not read) while A hidden');
  // Open A via its (only) filtered row. Do NOT use switchVisible here: once
  // A is read its unread clears and the row DISAPPEARS under the still-
  // active Unread filter, so waitForVisibleRoom (which expects A's row
  // with aria-current) can never pass. Click the row, then wait for the
  // VISIBLE frame + cleared count + row gone; reset to All, and only then
  // is waitForVisibleRoom meaningful again.
  await rowOf(local, ROOM_A).locator('.conversation-item').click();
  await local.waitForFunction((room) => {
    const frame = document.querySelector(`iframe[data-room-frame][data-room-id="${room}"]`);
    const count = document.querySelector('[data-filter-count="unread"]');
    const rowGone = !document.querySelector(`.conversation-row[data-room-id="${room}"]`);
    return !!frame && frame.classList.contains('is-visible')
      && !!count && (count.classList.contains('hidden') || !(count.textContent.trim() > '0'))
      && rowGone;
  }, ROOM_A, { timeout: 30000 }).catch(async () => {
    const state = await local.evaluate((room) => ({
      visibleFrame: document.querySelector(`iframe[data-room-frame][data-room-id="${room}"].is-visible`) !== null,
      count: document.querySelector('[data-filter-count="unread"]')?.textContent.trim() || '',
      rowPresent: !!document.querySelector(`.conversation-row[data-room-id="${room}"]`),
      hash: decodeURIComponent(window.location.hash),
    }), ROOM_A).catch(() => ({}));
    throw new Error(`opening A under Unread filter did not clear count+row: ${JSON.stringify(state)}`);
  });
  await local.locator('[data-room-filter="all"]').click();
  await waitForVisibleRoom(local, ROOM_A, 'A visible after All reset');
  console.log('[unread-filter] opened A under filter: frame visible, count cleared, row gone; All reset');
  {
    const viewA4 = await roomView(local, ROOM_A, 'frame A');
    await viewA4.waitForSelector('.chat-unread-divider', { timeout: 30000 });
    await assertUnreadDividerBefore(viewA4, MSG.aBgWhileViewingB, 'unread divider on return');
    console.log('[unread-divider] divider before first unread on return');
    // Room switched and the actual message is in view: now the sender's own
    // tick for that delivered-while-hidden message advances to read.
    await waitForMessageVisibleInViewport(viewA4, MSG.aBgWhileViewingB, 'A background message actually visible after switch');
    await waitForOwnReceipt(remoteAView, MSG.aBgWhileViewingB, 'read', 'sender receipt read after switch with message visible');
    console.log('[read-receipt] switch + visible message advanced next sender receipt to read');
    // Reply via the per-bubble button to the background message; peer gets it quoted.
    await viewA4.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
    await sendChat(remoteAView, MSG.aBgWhileViewingB + '-peerping', 'A peer ping for reply');
    await waitForChatText(viewA4, MSG.aBgWhileViewingB + '-peerping', 'peer ping in A');
    await viewA4.locator('#chatList .chat-msg').filter({ hasText: MSG.aBgWhileViewingB + '-peerping' }).locator('[data-chat-reply]').click();
    await viewA4.locator('#chatReplyBar').waitFor({ state: 'visible', timeout: 30000 });
    await viewA4.locator('#chatInput').fill(MSG.aReply);
    await viewA4.locator('#chatSendBtn').click();
    await waitForChatText(viewA4, MSG.aReply, 'A reply own render');
    await waitForChatText(remoteAView, MSG.aReply, 'A reply received by peer');
    await waitForQuoteContaining(remoteAView, MSG.aBgWhileViewingB + '-peerping', 'peer reply quote');
    console.log('[reply] peer received quoted reply via [data-chat-reply]');
  }
  await waitForChatText(await roomView(local, ROOM_A, 'frame A'), MSG.aBgWhileViewingB, 'A background message shown on switch');
  const aTexts = await chatTextsOf(await roomView(local, ROOM_A, 'frame A'));
  assert(aTexts.filter((t) => t === MSG.aBgWhileViewingB).length === 1,
    `background message rendered != 1 time: ${JSON.stringify(aTexts)}`);
  await local.waitForFunction((room) => {
    const badge = document.querySelector(`.conversation-row[data-room-id="${room}"] .conversation-unread`);
    if (!badge) return true;
    const style = getComputedStyle(badge);
    return style.display === 'none' || style.visibility === 'hidden' || !(Number.parseInt(badge.textContent || '', 10) > 0);
  }, ROOM_A, { timeout: 30000 }).catch(async () => {
    throw new Error(`unread for A did not clear after switching to it (now ${await unreadOf(local, ROOM_A)})`);
  });
  console.log('[unread] cleared on switch; background message shown exactly once');

  // --- 5. Independent leave of B; A survives; B rejoinable ---
  await switchVisible(local, ROOM_B, 'switch to B before leaving it');
  const leaveB = local.locator(`[data-leave-room-id="${ROOM_B}"]`);
  await leaveB.waitFor({ state: 'visible', timeout: 30000 });
  await leaveB.click();
  // Leave keeps the saved row with data-live="false" (rejoin by clicking);
  // the live frame for B must be gone. Remove-saved is a different control.
  await waitForLiveFlag(local, ROOM_B, false, 'B row offline after independent leave');
  await local.waitForFunction((room) =>
    !document.querySelector(`iframe[data-room-frame][data-room-id="${CSS.escape(room)}"]`), ROOM_B, { timeout: 30000 })
    .catch(async () => { throw new Error('B iframe still present after independent leave'); });
  // Peer B observes the leave: session removed (peer count 0, native PC
  // closed). NOTE: the global pill class is NOT asserted — cleanupPeer
  // never resets it when the last peer leaves (reported prod bug); the
  // session/tile removal below is the real leave observable.
  await remoteBView.waitForFunction(() => {
    const text = (document.getElementById('peerCountLabel')?.textContent || '').trim();
    const m = text.match(/(\d+)\s*$/);
    return m !== null && Number.parseInt(m[1], 10) === 0;
  }, undefined, { timeout: 30000 })
    .catch(async () => {
      const info = await remoteBView.evaluate(() => ({
        peers: document.getElementById('peerCountLabel')?.textContent || '',
        status: document.getElementById('globalStatusText')?.textContent || '',
        tiles: document.querySelectorAll('#videoGrid .video-tile:not(#tile_local)').length,
      }));
      throw new Error(`peer B frame still holds the session after local leave: ${JSON.stringify(info)}`);
    });
  const bPcs = await pcStates(remoteBView);
  assert(bPcs.every((s) => s.connectionState === 'closed' || s.signalingState === 'closed'),
    `peer B native PC(s) not closed after local leave: ${JSON.stringify(bPcs)}`);
  console.log('[leave] peer B session removed (peerCount 0, PC closed)');
  // A untouched: still visible-switchable and bidirectional.
  await switchVisible(local, ROOM_A, 'switch to A after leaving B');
  await sendChat(remoteAView, MSG.aAfterLeaveB, 'A remote->local after B leave');
  await waitForChatText(await roomView(local, ROOM_A, 'frame A'), MSG.aAfterLeaveB, 'A remote->local after B leave received');
  await sendChat(await roomView(local, ROOM_A, 'frame A'), MSG.aAfterLeaveB + '-ack', 'A local->remote after B leave');
  await waitForChatText(remoteAView, MSG.aAfterLeaveB + '-ack', 'A local->remote after B leave received');
  console.log('[leave] B left independently; A bidirectional afterwards');

  const remoteBView2 = await enterShellRoom(remoteB, baseUrl, 'view', ROOM_B, 'remote rejoin B');
  await joinRoomFromSidebar(local, ROOM_B, 'rejoin B');
  await waitForLiveFlag(local, ROOM_B, true, 'B live after rejoin');
  await pairManual(await roomView(local, ROOM_B, 'frame B'), remoteBView2, 'room B rejoin');
  await sendChat(await roomView(local, ROOM_B, 'frame B'), MSG.bAfterRejoin, 'B local->remote after rejoin');
  await waitForChatText(remoteBView2, MSG.bAfterRejoin, 'B after rejoin received');
  console.log('[leave] B rejoined and paired again');

  // --- 7. Push retain: #push room C stays live in background ---
  // (Corrected scope: shell owns #push too; only OBS clean=1 is standalone.)
  await switchVisible(local, ROOM_A, 'switch to A before joining push C');
  await joinRoomFromSidebar(local, ROOM_C, 'join push C');
  await waitForLiveFlag(local, ROOM_C, true, 'push C live after join');
  await waitForLiveFlag(local, ROOM_A, true, 'A stays live after push C join');
  const viewC = await roomView(local, ROOM_C, 'frame C');
  const remoteCView = await enterShellRoom(remoteC, baseUrl, 'view', ROOM_C, 'remote join push C');
  await pairManual(viewC, remoteCView, 'push C');
  await sendChat(viewC, MSG.cLocal, 'C local->remote');
  await waitForChatText(remoteCView, MSG.cLocal, 'C local->remote received');
  await sendChat(remoteCView, MSG.cRemote, 'C remote->local');
  await waitForChatText(viewC, MSG.cRemote, 'C remote->local received');
  // Switch away: C must stay live+connected in background.
  await switchVisible(local, ROOM_A, 'switch away from push C to A');
  await waitForLiveFlag(local, ROOM_C, true, 'push C stays live after switching away');
  await assertPcConnected(viewC, 'push C frame after switching away');
  await assertPcConnected(remoteCView, 'remote C frame after switching away');
  // Background receive in C while viewing A: unread on C row, no leak into A.
  await sendChat(remoteCView, MSG.cBgWhileInA, 'C remote->local (background push)');
  await waitForUnread(local, ROOM_C, 1, 'background unread on push C row');
  await assertChatAbsent(await roomView(local, ROOM_A, 'frame A'), MSG.cBgWhileInA, 'A view while push C receives');
  await assertChatAbsent(await roomView(local, ROOM_A, 'frame A'), MSG.cLocal, 'A view (push C history)');
  await switchVisible(local, ROOM_C, 'switch back to push C');
  await waitForChatText(viewC, MSG.cBgWhileInA, 'push C background message shown on switch');
  console.log('[push-retain] push room stayed live+connected in background, unread delivered, no leak into A');

  // --- 6. Refresh: saved list survives; histories stay room-isolated ---
  await local.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await local.waitForFunction(() =>
    document.querySelectorAll('#savedRoomList .saved-room').length >= 2, undefined, { timeout: 30000 })
    .catch(async () => {
      const saved = await local.evaluate((k) => localStorage.getItem(k), SAVED_KEY).catch(() => 'unavailable');
      throw new Error(`saved room list did not survive refresh: ${saved}`);
    });
  for (const room of [ROOM_A, ROOM_B, ROOM_C]) await waitForRow(local, room, 'post-refresh sidebar');
  // Locked refresh semantics: the outer-URL room (C, last visible route)
  // auto-rejoins live; A/B stay saved-but-offline until clicked. ASSUMPTION
  // (flagged to production): shell rewrites outer hash to the visible room
  // on join/switch, so C is the outer room here. If prod keeps the first
  // room in the URL instead, flip these pins to that room.
  await waitForLiveFlag(local, ROOM_C, true, 'outer-URL room (last visible) auto-rejoins after refresh');
  await waitForLiveFlag(local, ROOM_A, false, 'A offline (not auto-rejoined) after refresh');
  await waitForLiveFlag(local, ROOM_B, false, 'B offline (not auto-rejoined) after refresh');
  // Enter A (saved row click joins + switches) and check its restored
  // history has A messages only; then B likewise.
  await joinRoomFromSidebar(local, ROOM_A, 'post-refresh enter A');
  await local.waitForTimeout(1500); // IDB decrypt/load settle
  const restoredA = await chatTextsOf(await roomView(local, ROOM_A, 'frame A'));
  for (const own of [MSG.aLocal, MSG.aRemote]) {
    assert(restoredA.includes(own), `A history after refresh missing "${own}": ${JSON.stringify(restoredA)}`);
  }
  for (const foreign of [MSG.bLocal, MSG.bRemote, MSG.bAfterRejoin, MSG.cLocal, MSG.cRemote, MSG.cBgWhileInA]) {
    assert(!restoredA.includes(foreign), `cross-room history leak into A after refresh: "${foreign}" in ${JSON.stringify(restoredA)}`);
  }
  await joinRoomFromSidebar(local, ROOM_B, 'post-refresh enter B');
  await local.waitForTimeout(1500);
  const restoredB = await chatTextsOf(await roomView(local, ROOM_B, 'frame B'));
  for (const own of [MSG.bLocal, MSG.bRemote]) {
    assert(restoredB.includes(own), `B history after refresh missing "${own}": ${JSON.stringify(restoredB)}`);
  }
  for (const foreign of [MSG.aLocal, MSG.aRemote, MSG.aBgWhileViewingB, MSG.aAfterLeaveB, MSG.cLocal, MSG.cRemote, MSG.cBgWhileInA]) {
    assert(!restoredB.includes(foreign), `cross-room history leak into B after refresh: "${foreign}" in ${JSON.stringify(restoredB)}`);
  }
  console.log(`[refresh] saved list intact; A history=${JSON.stringify(restoredA)} B history=${JSON.stringify(restoredB)}`);

  // D01: a same-origin tab may delete A's saved preference while this tab
  // keeps A's iframe running.  Selection and the outer hash must use the
  // runtime frame snapshot, not the now-stale saved list.
  await switchVisible(local, ROOM_B, 'D01 start on B');
  const d01Identity = await local.evaluate((room) => {
    const frame = document.querySelector(`iframe[data-room-frame][data-room-id="${room}"]`);
    if (!frame) return '';
    frame.dataset.d01Identity = 'runtime-a';
    return frame.dataset.d01Identity;
  }, ROOM_A);
  assert(d01Identity, 'D01 could not capture A frame identity');
  const d01Other = await localCtx.newPage();
  await d01Other.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await d01Other.locator(`.saved-room[data-room-id="${ROOM_A}"] .saved-room-remove`).click();
  await d01Other.waitForFunction((room) => !document.querySelector(`.saved-room[data-room-id="${room}"]`), ROOM_A);
  await local.waitForFunction((room) => !!document.querySelector(`.conversation-row[data-room-id="${room}"]`), ROOM_A);
  await switchVisible(local, ROOM_A, 'D01 B to A');
  await switchVisible(local, ROOM_B, 'D01 A to B');
  await switchVisible(local, ROOM_A, 'D01 B back to A');
  const d01After = await local.evaluate((room) => ({
    hash: decodeURIComponent(window.location.hash),
    identity: document.querySelector(`iframe[data-room-frame][data-room-id="${room}"]`)?.dataset.d01Identity || '',
  }), ROOM_A);
  assert(d01After.hash.includes(`#file=${ROOM_A}`) && d01After.hash.includes('signal=manual'),
    `D01 runtime hash lost after cross-tab deletion: ${d01After.hash}`);
  assert(d01After.identity === d01Identity, 'D01 switching replaced the active A iframe');
  await local.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await waitForLiveFlag(local, ROOM_A, true, 'D01 A remains the outer route after refresh');
  assert(decodeURIComponent(await local.evaluate(() => window.location.hash)).includes(`#file=${ROOM_A}`),
    'D01 refresh did not restore A from the runtime hash');
  await d01Other.close();
  // Refresh intentionally auto-joins only the outer A route; restore the
  // other retained frames before the suite's final isolation sweep.
  await joinRoomFromSidebar(local, ROOM_B, 'D01 restore B after refresh');
  await joinRoomFromSidebar(local, ROOM_C, 'D01 restore C after refresh');

  assert(localCtx.pages().length === 1, `local tab spawned extra pages: ${localCtx.pages().length}`);
  await assertNetworkIsolation([
    await roomView(local, ROOM_A, 'frame A'), await roomView(local, ROOM_B, 'frame B'), await roomView(local, ROOM_C, 'frame C'),
    remoteAView, remoteBView2, remoteCView,
  ]);

  console.log('[result] PASS multiroom: single-tab A+B(+push C) concurrent, switch no-disconnect, bg unread, independent leave, refresh isolation');
  }
  ok = true;
} catch (error) {
  console.error('FAIL multiroom:', error && (error.stack || error.message || error));
  await dumpDiagnostics(diagPages).catch(() => {});
  process.exitCode = 1;
} finally {
  for (const ctx of contexts) { try { await ctx.close(); } catch {} }
  for (const instance of browsers) { try { await instance.close(); } catch {} }
  if (staticServerRef) await new Promise((resolve) => staticServerRef.close(() => resolve()));
}
process.exit(ok ? 0 : 1);
