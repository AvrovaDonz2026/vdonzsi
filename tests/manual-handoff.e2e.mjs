// tests/manual-handoff.e2e.mjs — local Chromium regression for manual signaling.
// The stalled arm proves that publishing an answer alone does not start the
// answerer watchdog; only clicking the existing copy control starts its
// 15-second deadline. Reset and leave must cancel it. The success arm waits
// more than 15 fake seconds after publication, transfers the code through the
// DOM without copying, then proves a real host-only P2P/chat exchange.
//
// Local only: static 127.0.0.1 server, offsite requests blocked, public STUN
// stripped from every native RTCPeerConnection. Run from tests/: npm run test:manual

import { chromium } from 'playwright';
import { startStaticServer } from './static-assets.mjs';
import { randomBytes } from 'node:crypto';
import { crc32, decodeManualCode, encodeManualCode } from '../manual-code.js';

const TOKEN = randomBytes(3).toString('hex');
const assert = (condition, message) => { if (!condition) throw new Error(message); };
// Deterministic one-character corruption: flip body char 8, the first
// (fully significant) base64 character of the quantum that sets envelope
// byte 6 — a stored CRC32 byte. The FINAL base64 character can carry unused
// low bits, so flipping it may decode to identical bytes (a valid foreign
// code, not a corruption) and the app would legitimately repeat the
// wrong-room hint.
const damageCrc = (code) => {
  const prefix = 'VD1:';
  const i = prefix.length + 8;
  assert(code.startsWith(prefix) && code.length > i, 'manual code too short to damage');
  const ch = code[i];
  return code.slice(0, i) + (ch === 'A' ? 'B' : 'A') + code.slice(i + 1);
};
// Build a VD1 envelope around arbitrary payload bytes with a VALID CRC so
// decode must judge the deflate stream itself, not the checksum.
const rawManualCode = (payload) => {
  const bytes = Buffer.from(payload);
  const crc = crc32(new Uint8Array(bytes));
  const full = Buffer.alloc(8 + bytes.length);
  full.set([0x56, 0x44, 0x01, 0x00], 0);
  full[4] = (crc >>> 24) & 0xff;
  full[5] = (crc >>> 16) & 0xff;
  full[6] = (crc >>> 8) & 0xff;
  full[7] = crc & 0xff;
  bytes.copy(full, 8);
  return 'VD1:' + full.toString('base64').replace(/=+$/, '');
};
const codecErrorMessage = async (code) => {
  try { await decodeManualCode(code); return ''; } catch (err) { return err && err.message || String(err); }
};


const browsers = [];
const peers = [];
const blockedOffsiteRequests = [];
const websocketUrls = [];
let staticServer = null;

async function createPeer(baseUrl, localOrigin, role, room, withholdRemoteIce) {
  const context = await browsers[0].newContext({
    permissions: ['camera', 'microphone'],
    viewport: { width: 1280, height: 900 },
  });
  // Test-only native API observation plus host-only fixture isolation. The
  // application still creates and uses the real RTCPeerConnection instances.
  await context.addInitScript((withholdRemoteIce) => {
    const NativePC = window.RTCPeerConnection;
    if (!NativePC) return;
    const harness = window.__manualHarness = { peerConnections: [], gatheringFault: null };
    let nextId = 1;
    window.RTCPeerConnection = function (config, ...rest) {
      const servers = (config && Array.isArray(config.iceServers) ? config.iceServers : [])
        .filter((server) => {
          const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
          return !urls.some((url) => /^stuns?:/i.test(String(url || '')));
        });
      const effective = config ? { ...config, iceServers: servers } : config;
      const pc = new NativePC(effective, ...rest);
      if (withholdRemoteIce) {
        // Apply real remote descriptions but keep the fresh pair in its
        // initial phase without racing a native ctrl open.
        const setRemoteDescription = pc.setRemoteDescription.bind(pc);
        pc.setRemoteDescription = ({ type, sdp }) => setRemoteDescription({
          type, sdp: sdp.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)\r?\n/gm, ''),
        });
      }
      const fault = harness.gatheringFault;
      if (fault) {
        const nativeLocal = Object.getOwnPropertyDescriptor(NativePC.prototype, 'localDescription').get;
        Object.defineProperties(pc, {
          iceGatheringState: { get: () => { fault.observed = true; return 'gathering'; } },
          localDescription: { get: () => {
            const desc = nativeLocal.call(pc);
            if (!desc || fault.mode === 'partial') return desc;
            const sdp = fault.mode === 'active-only'
              ? desc.sdp.replace(/^a=candidate:[^\r\n]*/gm,
                'a=candidate:1 1 tcp 1 192.0.2.1 9 typ host tcptype active')
              : desc.sdp.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)(?:\r?\n|$)/gm, '');
            return { type: desc.type, sdp };
          } },
        });
      }
      harness.peerConnections.push({
        id: nextId++, pc,
        iceServerUrls: servers.flatMap((server) =>
          Array.isArray(server?.urls) ? server.urls.map(String) : [String(server?.urls || '')]),
      });
      return pc;
    };
    window.RTCPeerConnection.prototype = NativePC.prototype;
  }, withholdRemoteIce);
  await context.route('**/*', (route) => {
    const requestUrl = route.request().url();
    let origin = '';
    try { origin = new URL(requestUrl).origin; } catch {}
    if (origin === localOrigin) return route.continue();
    blockedOffsiteRequests.push(requestUrl);
    return route.abort();
  });

  const page = await context.newPage();
  page.on('websocket', (socket) => websocketUrls.push(socket.url()));
  // Timers are virtual; WebRTC itself remains Chromium's native transport.
  await page.clock.install({ time: new Date('2026-01-01T00:00:00.000Z') });
  // Multi-room shell: legacy engine tests drive the embedded engine route
  // directly (?embed=1) so in-room behaviour is exercised unchanged.
  const url = `${baseUrl}?embed=1#${role}=${encodeURIComponent(room)}&signal=manual`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  // Manual rooms auto-open the details drawer; only toggle when it is closed
  // (an unconditional click would close it again).
  if (await page.evaluate(() => document.getElementById('roomDetailsPanel').classList.contains('is-closed'))) {
    await page.click('#roomDetailsBtn');
  }
  await page.locator('#roomDetailsPanel').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('#manualPanel').waitFor({ state: 'visible', timeout: 30000 });
  const peer = { context, page, role, room, closed: false };
  peers.push(peer);
  return peer;
}

async function createPair(baseUrl, localOrigin, room, withholdRemoteIce = false) {
  const offerer = await createPeer(baseUrl, localOrigin, 'push', room, withholdRemoteIce);
  const answerer = await createPeer(baseUrl, localOrigin, 'view', room, withholdRemoteIce);
  return { offerer, answerer };
}

async function waitForOffer(peer) {
  await peer.page.locator('#manualGenOfferBtn').click();
  await peer.page.waitForFunction(() =>
    !!document.querySelector('#manualOfferCode')?.value.trim(), undefined, { timeout: 30000 });
  return peer.page.locator('#manualOfferCode').inputValue();
}

async function publishAnswer(pair) {
  const offer = await waitForOffer(pair.offerer);
  await pair.answerer.page.locator('#manualOfferCode').fill(offer);
  await pair.answerer.page.locator('#manualApplyOfferBtn').click();
  await pair.answerer.page.waitForFunction(() =>
    !!document.querySelector('#manualAnswerCode')?.value.trim(), undefined, { timeout: 30000 });
  const answer = await pair.answerer.page.locator('#manualAnswerCode').inputValue();
  const id = await pair.answerer.page.evaluate(() =>
    window.__manualHarness?.peerConnections.at(-1)?.id ?? null);
  assert(id !== null, 'answerer did not create an observable native RTCPeerConnection');
  return { answer, answererPcId: id };
}

async function nativePcState(peer, id) {
  return peer.page.evaluate((wantedId) => {
    const record = window.__manualHarness?.peerConnections.find((item) => item.id === wantedId);
    if (!record) return null;
    return {
      id: record.id,
      signalingState: record.pc.signalingState,
      connectionState: record.pc.connectionState,
      iceConnectionState: record.pc.iceConnectionState,
    };
  }, id);
}

const pcIsAlive = (state) => !!state && state.signalingState !== 'closed' && state.connectionState !== 'closed';

async function dispatchPcState(page, id, property, value) {
  await page.evaluate(({ id, property, value }) => {
    const { pc } = window.__manualHarness.peerConnections.find((item) => item.id === id);
    const original = Object.getOwnPropertyDescriptor(pc, property);
    Object.defineProperty(pc, property, { configurable: true, get: () => value });
    try {
      if (pc[property] !== value) throw new Error(`Could not override ${property}`);
      pc.dispatchEvent(new Event(`${property.toLowerCase()}change`));
    } finally {
      if (original) Object.defineProperty(pc, property, original);
      else delete pc[property]; // Reveal the original native prototype getter.
    }
  }, { id, property, value });
}

async function assertNetworkIsolation() {
  for (const peer of peers) {
    if (peer.closed) continue;
    const urls = await peer.page.evaluate(() =>
      (window.__manualHarness?.peerConnections || []).flatMap((record) => record.iceServerUrls));
    assert(urls.every((url) => !/^stuns?:/i.test(url)),
      `${peer.role} passed a public STUN server to Chromium: ${urls.join(', ')}`);
  }
  const publicSockets = websocketUrls.filter((url) => {
    try { return new URL(url).hostname !== '127.0.0.1'; } catch { return true; }
  });
  assert(publicSockets.length === 0, `public signaling WebSocket observed: ${publicSockets.join(', ')}`);
  // All non-local HTTP(S) requests are aborted by the fixture route above;
  // this list is diagnostic evidence that they never reach a third party.
  console.log(`[fixture] blocked offsite requests: ${blockedOffsiteRequests.length}; WebSockets: ${websocketUrls.length}`);
}

async function closePair(pair) {
  for (const peer of [pair?.offerer, pair?.answerer]) {
    if (!peer) continue;
    await peer.context.close().catch(() => {});
    peer.closed = true;
  }
}

async function assertPublishedAnswerSurvives(pair, answer, pcId) {
  const page = pair.answerer.page;
  await page.clock.fastForward(15001);
  assert(await page.locator('#manualAnswerCode').inputValue() === answer,
    'answer field changed while waiting');
  const state = await nativePcState(pair.answerer, pcId);
  assert(pcIsAlive(state), `answerer native PC died without an active deadline: ${JSON.stringify(state)}`);
  assert(!(await page.locator('#p2pErrorOverlay').isVisible()),
    'answerer showed a timeout without an active deadline');
}

async function prepareStalledPair(baseUrl, localOrigin, room) {
  const pair = await createPair(baseUrl, localOrigin, room);
  const published = await publishAnswer(pair);
  assert(pcIsAlive(await nativePcState(pair.answerer, published.answererPcId)),
    'answerer native PC was not alive after publishing its answer');
  return { ...pair, ...published };
}

async function offererDeferredFailure(baseUrl, localOrigin) {
  const pair = await createPair(baseUrl, localOrigin, `manual-offerer-failure-${TOKEN}`, true);
  try {
    const { answer, answererPcId } = await publishAnswer(pair);
    const { page } = pair.offerer;
    const offererPcId = await page.evaluate(() => window.__manualHarness.peerConnections.at(-1).id);
    assert(pcIsAlive(await nativePcState(pair.answerer, answererPcId)),
      'fresh answerer closed before the offerer could apply the answer');
    await page.locator('#manualAnswerCode').fill(answer);
    await page.locator('#manualApplyAnswerBtn').click();
    // The invite field is cleared after remote description succeeds and
    // the offerer has armed its watchdog.
    await page.waitForFunction((id) => {
      const { pc } = window.__manualHarness.peerConnections.find((item) => item.id === id);
      return pc.remoteDescription?.type === 'answer' && document.querySelector('#manualOfferCode').value === '';
    }, offererPcId);
    const before = await nativePcState(pair.offerer, offererPcId);
    assert(pcIsAlive(before) && before.connectionState !== 'connected',
      `offerer not in initial phase after applying the answer: ${JSON.stringify(before)}`);
    await dispatchPcState(page, offererPcId, 'connectionState', 'failed');
    await page.clock.fastForward(15001);
    assert(pcIsAlive(await nativePcState(pair.offerer, offererPcId)),
      'offerer was torn down after deferring initial connection failure');
    assert(!(await page.locator('#p2pErrorOverlay').isVisible()),
      'offerer reported a timeout after deferring initial connection failure');
    await dispatchPcState(page, offererPcId, 'connectionState', 'closed');
    const after = await nativePcState(pair.offerer, offererPcId);
    assert(after?.signalingState === 'closed' && after.connectionState === 'closed',
      `offerer deferred terminal connection close: ${JSON.stringify(after)}`);
  } finally {
    await closePair(pair);
  }
}

async function ctrlCloseHandoff(baseUrl, localOrigin) {
  const pair = await prepareStalledPair(baseUrl, localOrigin, `manual-ctrl-close-${TOKEN}`);
  try {
    const { page } = pair.answerer;
    const closeUnopenedChannel = () => page.evaluate((id) => {
      const { pc } = window.__manualHarness.peerConnections.find((item) => item.id === id);
      const channel = pc.createDataChannel('ctrl');
      if (channel.readyState !== 'connecting') throw new Error('Expected an unopened ctrl');
      pc.dispatchEvent(new RTCDataChannelEvent('datachannel', { channel }));
      channel.dispatchEvent(new Event('close'));
      channel.onclose = null; // No second event from physically closing the test channel.
      channel.close();
    }, pair.answererPcId);
    await closeUnopenedChannel();
    assert(pcIsAlive(await nativePcState(pair.answerer, pair.answererPcId)),
      'unopened ctrl close tore down the answerer before copy');
    assert(!(await page.locator('#p2pErrorOverlay').isVisible()),
      'unopened ctrl close reported failure before copy');
    await page.locator('#manualCopyAnswerBtn').click();
    await closeUnopenedChannel();
    assert(!pcIsAlive(await nativePcState(pair.answerer, pair.answererPcId)),
      'armed answerer ignored an unopened ctrl close');
    assert(await page.locator('#p2pErrorOverlay').isVisible(),
      'armed answerer did not report the ctrl close');
  } finally {
    await closePair(pair);
  }
}

async function resetCancellation(baseUrl, localOrigin) {
  const pair = await createPair(baseUrl, localOrigin, `manual-reset-${TOKEN}`);
  const { answererPcId } = await publishAnswer(pair);
  const page = pair.answerer.page;
  await page.locator('#manualCopyAnswerBtn').click();
  await page.clock.fastForward(5000);
  await page.locator('#manualResetBtn').click();
  await page.waitForFunction((id) => {
    const pc = window.__manualHarness?.peerConnections.find((record) => record.id === id)?.pc;
    return pc?.signalingState === 'closed';
  }, answererPcId, { timeout: 10000 });
  await page.clock.fastForward(10001);
  assert(!(await page.locator('#p2pErrorOverlay').isVisible()),
    'stale answer timeout became visible after reset');
  const diag = await page.locator('#p2pErrorDiag').innerText();
  assert(!diag.includes('15s'), `stale timeout diagnostic survived reset: ${diag}`);
  await closePair(pair);
}

async function leaveCancellation(baseUrl, localOrigin) {
  const pair = await createPair(baseUrl, localOrigin, `manual-leave-${TOKEN}`);
  const { answererPcId } = await publishAnswer(pair);
  const page = pair.answerer.page;
  await page.locator('#manualCopyAnswerBtn').click();
  await page.clock.fastForward(5000);
  await page.locator('#leaveRoomBtn').click();
  await page.waitForFunction((id) => {
    const pc = window.__manualHarness?.peerConnections.find((record) => record.id === id)?.pc;
    return pc?.signalingState === 'closed' &&
      document.querySelector('#leaveRoomBtn')?.classList.contains('hidden');
  }, answererPcId, { timeout: 10000 });
  await page.clock.fastForward(10001);
  assert(!(await page.locator('#p2pErrorOverlay').isVisible()),
    'stale answer timeout became visible after leaving the room');
  const diag = await page.locator('#p2pErrorDiag').innerText();
  assert(!diag.includes('15s'), `stale timeout diagnostic survived leave: ${diag}`);
  await closePair(pair);
}

async function manualIceAvailability(baseUrl, localOrigin) {
  const pair = await createPair(baseUrl, localOrigin, `manual-ice-${TOKEN}`);
  const offerer = pair.offerer.page;
  const answerer = pair.answerer.page;
  const holdGathering = (page, mode) => page.evaluate((mode) => {
    window.__manualHarness.gatheringFault = mode && { mode, observed: false };
  }, mode);
  const reachDeadline = async (page) => {
    // Wait for app gathering to begin AND native candidates to exist before
    // racing the virtual deadline. Only the application's snapshot is faulted.
    const id = await (await page.waitForFunction(() => {
      const { peerConnections, gatheringFault } = window.__manualHarness;
      const { id, pc } = peerConnections.at(-1) || {};
      if (!pc || !gatheringFault?.observed) return false;
      const native = Object.getOwnPropertyDescriptor(RTCPeerConnection.prototype, 'localDescription').get.call(pc);
      return /^a=candidate:\S+ 1 udp /im.test(native?.sdp || '') ? id : false;
    })).jsonValue();
    await page.clock.fastForward(12001);
    return id;
  };
  const assertNoCode = async (page, kind) => {
    const result = await (await page.waitForFunction((kind) => {
      const code = document.getElementById(`manual${kind}Code`).value;
      const hint = document.getElementById(`manual${kind}Hint`).textContent;
      return code || hint ? { hasCode: !!code, hint } : false;
    }, kind)).jsonValue();
    assert(!result.hasCode && /no usable ICE candidates|没有可用的 ICE 候选/i.test(result.hint),
      `${kind}: expected a candidate error and no code (${JSON.stringify(result)})`);
    assert(!(await page.locator(`#manual${kind}Qr`).isVisible()), `${kind}: showed QR for a failed gather`);
  };
  const withoutCandidates = (obj, kind) => encodeManualCode({ ...obj, [kind]: {
    ...obj[kind], sdp: obj[kind].sdp.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)(?:\r?\n|$)/gm, ''),
  } });
  const applyOffer = async (code) => {
    await answerer.locator('#manualOfferCode').fill(code);
    await answerer.locator('#manualApplyOfferBtn').click();
  };
  const applyAnswer = async (code) => {
    await offerer.locator('#manualAnswerCode').fill(code);
    await offerer.locator('#manualApplyAnswerBtn').click();
  };
  try {
    await holdGathering(offerer, 'empty');
    await offerer.locator('#manualGenOfferBtn').click();
    const failedOfferId = await reachDeadline(offerer);
    await assertNoCode(offerer, 'Offer');
    assert(!pcIsAlive(await nativePcState(pair.offerer, failedOfferId)), 'candidate-free invite leaked its native PC');

    await holdGathering(offerer, null);
    const offer = await waitForOffer(pair.offerer);
    const emptyOffer = await withoutCandidates(await decodeManualCode(offer), 'offer');
    await applyOffer(emptyOffer);
    await assertNoCode(answerer, 'Answer');
    assert(await answerer.evaluate(() => window.__manualHarness.peerConnections.length) === 0,
      'received candidate-free invite opened a native PC');

    await holdGathering(answerer, 'active-only');
    await applyOffer(offer);
    const failedAnswerId = await reachDeadline(answerer);
    await assertNoCode(answerer, 'Answer');
    assert(!pcIsAlive(await nativePcState(pair.answerer, failedAnswerId)), 'candidate-free answer leaked its native PC');

    // The failed answer did not consume this invite. A partial snapshot with
    // native host candidates can still connect, even after a delayed handoff.
    await holdGathering(answerer, 'partial');
    await applyOffer(offer);
    const answerId = await reachDeadline(answerer);
    await answerer.waitForFunction(() => /partial candidates|部分候选/i.test(document.getElementById('manualAnswerHint').textContent));
    const answer = await answerer.locator('#manualAnswerCode').inputValue();
    const decoded = await decodeManualCode(answer);
    assert(/^a=candidate:\S+ 1 udp /im.test(decoded.answer.sdp), 'partial answer omitted the native UDP candidates');
    await assertPublishedAnswerSurvives(pair, answer, answerId);

    const pendingOfferId = await offerer.evaluate(() => window.__manualHarness.peerConnections.at(-1).id);
    await applyAnswer(await withoutCandidates(decoded, 'answer'));
    await offerer.waitForFunction(() => /no usable ICE candidates|没有可用的 ICE 候选/i.test(document.getElementById('manualOfferHint').textContent));
    assert((await nativePcState(pair.offerer, pendingOfferId))?.signalingState === 'have-local-offer',
      'received candidate-free answer consumed the native pending invite');
    assert(await offerer.locator('#manualOfferCode').inputValue() === offer,
      'received candidate-free answer cleared the invite code');
    await applyAnswer(answer);
    for (const page of [offerer, answerer]) {
      await page.waitForFunction(() => document.getElementById('globalStatusPill').classList.contains('live'));
    }
    await offerer.locator('#chatInput').fill('late partial handoff');
    await offerer.locator('#chatSendBtn').click();
    await answerer.locator('#chatList .chat-text').getByText('late partial handoff', { exact: true }).waitFor();

    // Delay the next room fingerprint without changing its result. The old
    // apply click must not restore a mismatch error after Reset clears it.
    await offerer.evaluate(() => {
      const subtle = crypto.subtle;
      const digest = subtle.digest;
      const gate = Promise.withResolvers();
      const fault = window.__manualHarness.fingerprintFault = { ready: false, release: gate.resolve };
      subtle.digest = async function (algorithm, input) {
        if (algorithm !== 'SHA-1') return digest.call(this, algorithm, input);
        subtle.digest = digest;
        const result = await digest.call(this, algorithm, input);
        fault.ready = true;
        await gate.promise;
        return result;
      };
    });
    await applyAnswer(answer);
    await offerer.waitForFunction(() => window.__manualHarness.fingerprintFault.ready);
    await offerer.locator('#manualResetBtn').click();
    await offerer.evaluate(async () => {
      window.__manualHarness.fingerprintFault.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert(!(await offerer.locator('#manualOfferHint').textContent()).trim(), 'reset exchange displayed a stale answer error');
    assert((await nativePcState(pair.offerer, pendingOfferId))?.connectionState === 'connected',
      'reset disrupted the established partial-ICE session');
    await assertNetworkIsolation();
    console.log('[ice] PASS unusable snapshots, retries, late partial handoff, and stale reset');
  } finally {
    await closePair(pair);
  }
}

let ok = false;
let browser = null;
let pairForFailure = null;
try {
  const stat = await startStaticServer();
  staticServer = stat.server;
  const baseUrl = `http://127.0.0.1:${stat.port}/`;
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

  await manualIceAvailability(baseUrl, localOrigin);
  if (!process.argv.includes('--ice-only')) {
  // Stalled exchange: answer has been published for >15 virtual seconds before
  // the existing copy click. The same native PC must remain live until then.
  pairForFailure = await prepareStalledPair(baseUrl, localOrigin, `manual-stall-${TOKEN}`);
  const stalledPage = pairForFailure.answerer.page;
  await dispatchPcState(stalledPage, pairForFailure.answererPcId, 'iceConnectionState', 'failed');
  await assertPublishedAnswerSurvives(pairForFailure, pairForFailure.answer, pairForFailure.answererPcId);
  const answerField = stalledPage.locator('#manualAnswerCode');
  const copy = stalledPage.locator('#manualCopyAnswerBtn');
  // Hold modern clipboard writes until after the timeout, then deny both
  // APIs so no clipboard operation depends on the environment.
  await stalledPage.evaluate(() => {
    let reject;
    const pending = new Promise((_, rejectPromise) => { reject = rejectPromise; });
    const state = window.__manualHarness.clipboard = {
      writes: 0, fallbacks: 0,
      reject: () => reject(new DOMException('Clipboard denied', 'NotAllowedError')),
    };
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: () => { state.writes++; return pending; },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => { state.fallbacks++; throw new DOMException('Clipboard denied', 'NotAllowedError'); },
    });
  });
  const editedAnswer = `${pairForFailure.answer}x`;
  await answerField.fill(editedAnswer);
  await copy.click();
  await assertPublishedAnswerSurvives(pairForFailure, editedAnswer, pairForFailure.answererPcId);
  await answerField.fill(pairForFailure.answer);
  for (const [property, value] of [['iceConnectionState', 'failed'], ['connectionState', 'disconnected']]) {
    await copy.click();
    await dispatchPcState(stalledPage, pairForFailure.answererPcId, property, value);
    await assertPublishedAnswerSurvives(pairForFailure, pairForFailure.answer, pairForFailure.answererPcId);
  }
  await copy.click();
  const startedAt = await stalledPage.evaluate(() => Date.now());
  await stalledPage.clock.fastForward(12001);
  const elapsedFromCopy = await stalledPage.evaluate((start) => Date.now() - start, startedAt);
  assert(elapsedFromCopy > 12000 && elapsedFromCopy < 15000,
    `copy watchdog check was outside the requested window: ${elapsedFromCopy}ms`);
  assert(pcIsAlive(await nativePcState(pairForFailure.answerer, pairForFailure.answererPcId)),
    'answerer native PC was torn down before 15 seconds from copy');
  assert(!(await stalledPage.locator('#p2pErrorOverlay').isVisible()),
    'answerer failure became visible before 15 seconds from copy');
  await copy.click(); // Re-copy must not extend the original deadline.
  await stalledPage.clock.fastForward(2999);
  await stalledPage.waitForFunction(() => {
    const overlay = document.querySelector('#p2pErrorOverlay');
    const diag = document.querySelector('#p2pErrorDiag')?.textContent || '';
    return overlay && !overlay.classList.contains('hidden') && diag.includes('15s');
  }, undefined, { timeout: 10000 });
  await stalledPage.waitForFunction((id) => {
    const pc = window.__manualHarness?.peerConnections.find((record) => record.id === id)?.pc;
    return pc?.signalingState === 'closed' && pc?.connectionState === 'closed';
  }, pairForFailure.answererPcId, { timeout: 10000 });
  const failedState = await nativePcState(pairForFailure.answerer, pairForFailure.answererPcId);
  assert(failedState?.signalingState === 'closed' && failedState?.connectionState === 'closed',
    `answerer native PC was not torn down at timeout: ${JSON.stringify(failedState)}`);
  const clipboardPending = await stalledPage.evaluate(() => {
    const { writes, fallbacks } = window.__manualHarness.clipboard;
    return writes > 0 && fallbacks === 0;
  });
  assert(clipboardPending, 'handoff did not time out while the clipboard was pending');
  await stalledPage.evaluate(() => window.__manualHarness.clipboard.reject());
  await stalledPage.waitForFunction(() => {
    const { writes, fallbacks } = window.__manualHarness.clipboard;
    return fallbacks === writes;
  });
  await closePair(pairForFailure);
  pairForFailure = null;

  await offererDeferredFailure(baseUrl, localOrigin);
  await ctrlCloseHandoff(baseUrl, localOrigin);
  await resetCancellation(baseUrl, localOrigin);
  await leaveCancellation(baseUrl, localOrigin);

  // Ordinary handoff-copy errors: a valid code from ANOTHER room must be
  // rejected by the room fingerprint, and a one-character corruption of a
  // stored CRC byte must be rejected by the envelope parse. Neither may create
  // a native PC. (A trailing base64 character can encode only unused padding
  // bits, so flipping it is not necessarily a corruption.)
  {
    const roomA = `manual-reject-a-${TOKEN}`;
    const roomB = `manual-reject-b-${TOKEN}`;
    const a = await createPeer(baseUrl, localOrigin, 'push', roomA);
    const foreign = await waitForOffer(a);
    // The code carries the REAL munged browser SDP. Bitrate fmtp hints must
    // exist for supported primary video codecs and never for RTX/RED/ULPFEC.
    const offerEnvelope = await decodeManualCode(foreign);
    const offerSdpLines = offerEnvelope.offer.sdp.split(/\r?\n/);
    const videoAt = offerSdpLines.findIndex((line) => line.startsWith('m=video'));
    assert(videoAt >= 0, 'manual offer SDP has no video section');
    assert(offerSdpLines.some((line) => line.startsWith('b=AS:50000')),
      'manual offer SDP missing the negotiated video b=AS ceiling');
    assert(offerSdpLines.some((line) => line.startsWith('b=TIAS:50000000')),
      'manual offer SDP missing the negotiated video b=TIAS ceiling');
    let offerInVideo = false;
    const offerCodecs = new Map();
    for (const line of offerSdpLines) {
      if (line.startsWith('m=')) offerInVideo = line.startsWith('m=video');
      if (!offerInVideo) continue;
      const rtpmap = /^a=rtpmap:(\d+)\s+([^/\s]+)\//i.exec(line);
      if (rtpmap) offerCodecs.set(rtpmap[1], rtpmap[2].toLowerCase());
      const fmtp = /^a=fmtp:(\d+)/.exec(line);
      if (!fmtp) continue;
      const codec = offerCodecs.get(fmtp[1]) || '';
      if (codec === 'rtx' || codec === 'red' || codec === 'ulpfec') {
        assert(!line.includes('x-google-max-bitrate'),
          `bitrate hint leaked into ${codec} fmtp: ${line}`);
      }
      if (codec === 'vp8' || codec === 'vp9' || codec === 'h264' || codec === 'av1') {
        assert(line.includes('x-google-max-bitrate'),
          `primary ${codec} fmtp missing the bitrate ceiling: ${line}`);
      }
    }
    // Codec error classes: CRC-valid malformed deflate is CORRUPTED, not
    // oversized; base64 remainders/alphabet failures are corrupted too.
    assert(await codecErrorMessage(rawManualCode([0x07, 0x00, 0x00, 0x00])) === 'corrupted',
      'CRC-valid malformed deflate was not classified as corrupted');
    assert(await codecErrorMessage('VD1:' + 'A'.repeat(5)) === 'corrupted',
      'base64 length mod 4 === 1 did not classify as corrupted');
    assert(await codecErrorMessage('VD1:!!!!') === 'corrupted',
      'invalid base64 alphabet did not classify as corrupted');
    let overflowError = '';
    try {
      await Promise.race([
        encodeManualCode({ v: 1, pad: randomBytes(200 * 1024).toString('hex') }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('encode-timeout')), 15000)),
      ]);
    } catch (err) { overflowError = err && err.message || String(err); }
    assert(overflowError === 'manual-code-too-large',
      `encoder overflow pump did not settle as manual-code-too-large: ${overflowError || 'resolved'}`);
    const b = await createPeer(baseUrl, localOrigin, 'view', roomB);
    const before = await b.page.evaluate(() => window.__manualHarness?.peerConnections.length ?? 0);
    await b.page.locator('#manualOfferCode').fill(foreign);
    await b.page.locator('#manualApplyOfferBtn').click();
    await b.page.waitForFunction(() =>
      document.querySelector('#manualAnswerHint')?.textContent?.trim(), undefined, { timeout: 15000 });
    const wrongRoom = (await b.page.locator('#manualAnswerHint').textContent() || '').trim();
    assert(/另一个房间|another room/i.test(wrongRoom), `wrong-room code not rejected: ${wrongRoom}`);
    const afterForeign = await b.page.evaluate(() => window.__manualHarness?.peerConnections.length ?? 0);
    assert(afterForeign === before, 'wrong-room code created a native RTCPeerConnection');
    const damaged = damageCrc(foreign);
    assert(damaged !== foreign, 'damaged code is identical to the original');
    let damagedCodecError = '';
    try { await decodeManualCode(damaged); } catch (err) { damagedCodecError = err && err.message || String(err); }
    assert(damagedCodecError === 'corrupted',
      `damaged code did not fail the envelope CRC (${damagedCodecError || 'decoded successfully'})`);
    await b.page.locator('#manualOfferCode').fill(damaged);
    await b.page.locator('#manualApplyOfferBtn').click();
    await b.page.waitForFunction((previous) => {
      const hint = document.querySelector('#manualAnswerHint')?.textContent?.trim();
      return hint && hint !== previous && /损坏|corrupted/i.test(hint) ? true : null;
    }, wrongRoom, { timeout: 15000 });
    const afterDamaged = await b.page.evaluate(() => window.__manualHarness?.peerConnections.length ?? 0);
    assert(afterDamaged === before, 'damaged code created a native RTCPeerConnection');
    await closePair({ offerer: a, answerer: b });
  }

  // Successful control: no copy click. Keep the published answer visible for
  // >15 virtual seconds, pass it through the two DOM textareas, and require a
  // real connected native PC plus bidirectional app-level chat delivery.
  const success = await createPair(baseUrl, localOrigin, `manual-success-${TOKEN}`);
  // Fresh camera-enabled answerer: its media must arrive on the offerer
  // across the answer setRemoteDescription → bind gap (the track listener is
  // installed only at bind).
  await success.answerer.page.evaluate(() => document.getElementById('btnStartCam').click());
  await success.answerer.page.waitForFunction(() => {
    const video = document.querySelector('#tile_local video');
    return !!(video && video.readyState >= 2 && video.videoWidth > 0);
  }, undefined, { timeout: 30000 });
  const { answer, answererPcId } = await publishAnswer(success);
  await assertPublishedAnswerSurvives(success, answer, answererPcId);
  const offererPcId = await success.offerer.page.evaluate(() =>
    window.__manualHarness?.peerConnections.at(-1)?.id ?? null);
  assert(offererPcId !== null, 'offerer did not create an observable native RTCPeerConnection');
  // Rejected-answer arm FIRST: a correctly encoded envelope carrying an
  // answer SDP that the app's string gate accepts but the browser rejects
  // must not consume/close the pending invite. The real answer must still
  // complete the handshake afterwards.
  {
    const decoded = await decodeManualCode(answer);
    const candidate = decoded.answer.sdp.match(/^a=candidate:\S+ 1 udp [^\r\n]*/im)?.[0];
    assert(candidate, 'valid answer had no real UDP candidate');
    const invalid = await encodeManualCode({ ...decoded, answer: { ...decoded.answer, sdp: `not-a-valid-sdp\r\n${candidate}\r\n` } });
    await success.offerer.page.locator('#manualAnswerCode').fill(invalid);
    await success.offerer.page.locator('#manualApplyAnswerBtn').click();
    await success.offerer.page.waitForFunction(() =>
      /^(?:Parse failed:|解析失败：)/.test(document.querySelector('#manualOfferHint')?.textContent || ''),
    undefined, { timeout: 15000 });
    const afterReject = await success.offerer.page.evaluate((id) => {
      const pc = window.__manualHarness?.peerConnections.find((record) => record.id === id)?.pc;
      const count = (document.getElementById('peerCountLabel')?.textContent || '').match(/\d+/);
      return {
        code: document.querySelector('#manualOfferCode')?.value || '',
        signaling: pc?.signalingState || null,
        connection: pc?.connectionState || null,
        peers: count ? Number(count[0]) : -1,
      };
    }, offererPcId);
    assert(afterReject.code.trim().length > 0,
      'rejected answer consumed the pending invite code');
    assert(afterReject.signaling === 'have-local-offer',
      `rejected answer changed the pending PC state: ${JSON.stringify(afterReject)}`);
    assert(afterReject.connection !== 'closed' && afterReject.connection !== 'failed',
      `rejected answer closed the pending invite PC: ${JSON.stringify(afterReject)}`);
    assert(afterReject.peers === 0,
      `rejected answer bound a peer session: ${JSON.stringify(afterReject)}`);
    assert(!(await success.offerer.page.locator('#globalStatusPill').evaluate((el) => el.classList.contains('live'))),
      'rejected answer reported a live connection');
  }
  await success.offerer.page.locator('#manualAnswerCode').fill(answer);
  await success.offerer.page.locator('#manualApplyAnswerBtn').click();
  for (const peer of [success.offerer, success.answerer]) {
    await peer.page.waitForFunction(() =>
      document.querySelector('#globalStatusPill')?.classList.contains('live'), undefined,
    { timeout: 30000 });
  }
  await success.offerer.page.waitForFunction((id) => {
    const pc = window.__manualHarness?.peerConnections.find((record) => record.id === id)?.pc;
    return pc?.connectionState === 'connected';
  }, offererPcId, { timeout: 30000 });
  await success.answerer.page.waitForFunction((id) => {
    const pc = window.__manualHarness?.peerConnections.find((record) => record.id === id)?.pc;
    return pc?.connectionState === 'connected';
  }, answererPcId, { timeout: 30000 });
  // The offerer must render the answerer's camera and keep decoding frames.
  await success.offerer.page.locator('#videoGrid .video-tile:not(#tile_local) video').first()
    .waitFor({ state: 'visible', timeout: 30000 });
  await success.offerer.page.evaluate(() => {
    const video = document.querySelector('#videoGrid .video-tile:not(#tile_local) video');
    if (video) { video.muted = true; video.play().catch(() => {}); }
  });
  await success.offerer.page.waitForFunction(() => {
    const video = document.querySelector('#videoGrid .video-tile:not(#tile_local) video');
    return !!(video && video.readyState >= 2 && video.videoWidth > 0);
  }, undefined, { timeout: 30000 });
  const frameT1 = await success.offerer.page.evaluate(() =>
    document.querySelector('#videoGrid .video-tile:not(#tile_local) video')?.currentTime ?? -1);
  await success.offerer.page.waitForTimeout(900);
  const frameT2 = await success.offerer.page.evaluate(() =>
    document.querySelector('#videoGrid .video-tile:not(#tile_local) video')?.currentTime ?? -1);
  assert(frameT2 > frameT1,
    `offerer remote video frames did not advance across the answer bind: ${frameT1} -> ${frameT2}`);
  for (const [sender, receiver] of [[success.offerer, success.answerer], [success.answerer, success.offerer]]) {
    const message = `manual-ctrl-${sender.role}-${TOKEN}`;
    await sender.page.locator('#chatInput').fill(message);
    await sender.page.locator('#chatSendBtn').click();
    await receiver.page.waitForFunction((text) =>
      Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'))
        .some((el) => (el.textContent || '') === text), message, { timeout: 30000 });
  }
  await assertNetworkIsolation();
  await closePair(success);
  console.log('[result] PASS manual handoff watchdog, transport edges, clipboard fallback, reset/leave, and host-only chat');
  }
  ok = true;
} catch (error) {
  console.error('FAIL manual handoff:', error && (error.stack || error.message || error));
  process.exitCode = 1;
} finally {
  if (pairForFailure) await closePair(pairForFailure);
  for (const peer of peers) {
    if (!peer.closed) await peer.context.close().catch(() => {});
  }
  for (const instance of browsers) await instance.close().catch(() => {});
  if (staticServer) await new Promise((resolve) => staticServer.close(() => resolve()));
}
process.exit(ok ? 0 : 1);
