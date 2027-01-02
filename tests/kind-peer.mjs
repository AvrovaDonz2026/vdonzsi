// Executed inside the runner container by kind-webrtc.e2e.mjs. stdout is JSON RPC.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';
import { openRoomDetails, send, startRelay, startStaticServer, waitText } from '/lab/site/tests/chat-harness.mjs';

let browser, context, page, staticServer, site, relay, relayUrl;
let sockets, pageErrors, downloadEvents, cameraStep;
const bridges = [];

async function forward(listenHost, targetHost, targetPort) {
  const connections = new Set();
  const server = createServer((client) => {
    const target = connect(targetPort, targetHost);
    for (const [a, b] of [[client, target], [target, client]]) {
      connections.add(a);
      a.on('error', () => a.destroy());
      a.on('close', () => { connections.delete(a); b.destroy(); });
      a.pipe(b);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, listenHost, resolve);
  });
  bridges.push({ server, connections });
  return server.address().port;
}

// Keep the native connections and transport. Isolate public ICE servers and
// report only candidate endpoints, lane counts, and frame/packet counters.
function observe() {
  const pcs = globalThis.kindConnections = [];
  const capture = globalThis.kindCapture = [];
  const media = navigator.mediaDevices;
  const { getUserMedia } = media;
  media.getUserMedia = async function (...args) {
    try {
      const stream = await getUserMedia.apply(this, args);
      capture.push(stream.getTracks().map((track) => track.kind));
      return stream;
    } catch (error) {
      capture.push(error.name);
      throw error;
    }
  };
  const hostOnly = (cfg) => ({ ...cfg, iceServers: [] });
  const NativePC = globalThis.RTCPeerConnection;
  const { setConfiguration } = NativePC.prototype;
  NativePC.prototype.setConfiguration = function (cfg) {
    return setConfiguration.call(this, hostOnly(cfg));
  };
  globalThis.RTCPeerConnection = new Proxy(NativePC, {
    construct(target, [cfg], newTarget) {
      const pc = Reflect.construct(target, [hostOnly(cfg)], newTarget);
      pcs.push(pc);
      return pc;
    },
  });

  const { send } = RTCDataChannel.prototype;
  RTCDataChannel.prototype.send = function (data) {
    const result = send.call(this, data);
    const file = globalThis.kindTransfer;
    if (file && /^file-\d+$/.test(this.label) && typeof data !== 'string') {
      const now = Date.now();
      file.first ??= now;
      file.last = now;
      file.packets++;
    }
    return result;
  };
}

async function snapshot() {
  const native = await page.evaluate(async () => {
    const videos = [...document.querySelectorAll('#videoGrid .video-tile:not(#tile_local) video')];
    const remote = new Map(videos.flatMap((video) => (video.srcObject?.getVideoTracks() || []).map((track) => [track.id, video])));
    const state = {};
    const paths = (await Promise.all(kindConnections.map(async (pc, id) => {
      state[pc.connectionState] = (state[pc.connectionState] || 0) + 1;
      if (pc.connectionState !== 'connected') return [];
      const stats = await pc.getStats();
      const channels = [...stats.values()].filter((r) => r.type === 'data-channel' && r.state === 'open');
      const candidate = (r) => r && { ip: r.address || r.ip, port: r.port, protocol: r.protocol, type: r.candidateType };
      return [...stats.values()].filter((r) => r.type === 'transport').map((transport, index) => {
        const pair = stats.get(transport.selectedCandidatePairId);
        const video = [...stats.values()].filter((r) => r.type === 'inbound-rtp' && r.kind === 'video' && r.transportId === transport.id).map((r) => {
          const el = remote.get(r.trackIdentifier);
          const playback = el?.getVideoPlaybackQuality();
          return { decoded: r.framesDecoded || 0, presented: (playback?.totalVideoFrames || 0) - (playback?.droppedVideoFrames || 0),
            width: el?.videoWidth || 0, height: el?.videoHeight || 0, playing: !!el && !el.paused };
        });
        return {
          id: `${id}:${index}`, bridged: !!pc._bridgeVia, dtls: transport.dtlsState, ice: pair?.state,
          local: candidate(stats.get(pair?.localCandidateId)), remote: candidate(stats.get(pair?.remoteCandidateId)),
          labels: channels.map((r) => r.label), video,
          fileSent: channels.filter((r) => /^file-\d+$/.test(r.label)).reduce((n, r) => n + (r.bytesSent || 0), 0),
          fileReceived: channels.filter((r) => /^file-\d+$/.test(r.label)).reduce((n, r) => n + (r.bytesReceived || 0), 0),
        };
      });
    }))).flat();
    const file = globalThis.kindTransfer;
    const rows = [...document.querySelectorAll('.transfer-item')].map((row) => ({
      name: row.querySelector('.transfer-name')?.title, state: row.dataset.transferState,
      downloadable: !!row.querySelector('[data-dl]'),
    }));
    return { state, paths, remoteVideos: videos.length, capture: kindCapture, rows,
      transfer: file ? { first: file.first, last: file.last, packets: file.packets, waiting: file.waiting } : null };
  });
  return { ...native, sockets, pageErrors, downloadEvents, cameraStep };
}

function downloadButton(name) {
  const label = page.locator('.transfer-name').and(page.getByTitle(name, { exact: true }));
  return page.locator('.transfer-item').filter({ has: label }).locator('[data-dl]');
}

const methods = {
  async start(isBrowser, podIp) {
    if (!isBrowser) {
      relay = await startRelay();
      return { port: await forward(podIp, '127.0.0.1', relay.port) };
    }
    process.env.ALSA_CONFIG_PATH = '/lab/alsa/alsa.conf';
    const fixture = await startStaticServer();
    staticServer = fixture.server;
    site = `http://127.0.0.1:${fixture.port}`;
    browser = await chromium.launch({
      executablePath: '/lab/chrome/chrome-headless-shell',
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-gpu',
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        '--disable-features=WebRtcHideLocalIpsWithMdns'],
    });
    return { chromium: browser.version() };
  },
  async open(role, room, target) {
    await context?.close();
    if (target && !relayUrl) relayUrl = `ws://127.0.0.1:${await forward('127.0.0.1', target.ip, target.port)}/`;
    sockets = { relay: 0, blocked: 0 };
    pageErrors = downloadEvents = 0;
    cameraStep = null;
    context = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block',
      permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'], viewport: { width: 1280, height: 900 } });
    context.setDefaultTimeout(25000);
    await context.route('**/*', (route) => new URL(route.request().url()).origin === site ? route.continue() : route.abort());
    await context.routeWebSocket('**/*', (route) => {
      if (target && route.url() === relayUrl) { sockets.relay++; route.connectToServer(); }
      else { sockets.blocked++; return route.close(); }
    });
    await context.addInitScript(observe);
    if (target) await context.addInitScript((url) => {
      localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify([url]));
    }, relayUrl);
    page = await context.newPage();
    page.on('pageerror', () => { pageErrors++; });
    page.on('download', () => { downloadEvents++; });
    const query = new URLSearchParams({ [role]: room, signal: target ? 'nostr' : 'manual' });
    await page.goto(`${site}/?embed=1#${query}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#chatInput').waitFor({ state: 'visible' });
  },
  async manual(action, code) {
    await openRoomDetails(page);
    const click = (id) => page.locator(`#manual${id}Btn`).click();
    async function copy(type) {
      const field = `#manual${type}Code`;
      await page.waitForFunction((selector) => !!document.querySelector(selector)?.value, field);
      const value = await page.locator(field).inputValue();
      await click(`Copy${type}`);
      await page.waitForFunction(async (expected) => await navigator.clipboard.readText() === expected, value);
      return value;
    }
    if (action === 'offer') {
      await click('GenOffer');
      return copy('Offer');
    }
    if (action === 'answer') {
      await page.locator('#manualOfferCode').fill(code);
      await click('ApplyOffer');
      return copy('Answer');
    }
    await page.locator('#manualAnswerCode').fill(code);
    await click('ApplyAnswer');
  },
  async sendText(text) { await send(page, text); },
  async receiveText(text) { await waitText(page, text, 'bidirectional manual chat', 20000); },
  async camera() {
    cameraStep = 'media panel';
    const panel = page.locator('#roomMediaPanel');
    if (!(await panel.isVisible())) await page.locator('#roomMediaBtn').click();
    cameraStep = 'capture settings';
    await page.locator('#selResolution').selectOption('1280x720');
    await page.locator('#selFps').selectOption('30');
    cameraStep = 'camera button';
    await page.locator('#btnStartCam').click();
    cameraStep = 'local preview';
    await page.locator('#videoGrid #tile_local video').waitFor({ state: 'visible' });
    await page.locator('#videoStage').scrollIntoViewIfNeeded();
    cameraStep = 'started';
  },
  async upload(name, size, hold) {
    if (hold) await page.evaluate(() => {
      const gate = Promise.withResolvers();
      const state = globalThis.kindTransfer = { release: gate.resolve, waiting: false, packets: 0 };
      // Gate only later reads of this input File. Both first packets must be
      // accepted by native send() before the controller releases the reads.
      document.querySelector('#fileInput').addEventListener('change', (event) => {
        const file = event.target.files[0];
        const slice = file.slice.bind(file);
        file.slice = (start, end) => {
          const blob = slice(start, end);
          if (start > 0) {
            const read = blob.arrayBuffer.bind(blob);
            blob.arrayBuffer = async () => { state.waiting = true; await gate.promise; return read(); };
          }
          return blob;
        };
      }, { capture: true, once: true });
    });
    await openRoomDetails(page);
    const bytes = randomBytes(size);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await page.locator('#fileInput').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
    return { name, size, sha256 };
  },
  async firstPacket() {
    const handle = await page.waitForFunction(() => kindTransfer.waiting && kindTransfer.packets > 0);
    await handle.dispose();
  },
  async release() { await page.evaluate(() => { kindTransfer.release(); }); },
  async ready(name) { await downloadButton(name).waitFor({ state: 'attached', timeout: 60000 }); },
  async download(name) {
    await openRoomDetails(page);
    const [download] = await Promise.all([page.waitForEvent('download'), downloadButton(name).click()]);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of await download.createReadStream()) {
      size += chunk.length;
      hash.update(chunk);
    }
    await download.delete();
    return { name: download.suggestedFilename(), size, sha256: hash.digest('hex') };
  },
  snapshot,
};

const input = createInterface({ input: process.stdin });
try {
  for await (const line of input) {
    const { id, op, args } = JSON.parse(line);
    if (op === 'stop') break;
    try {
      const value = await methods[op](...args);
      process.stdout.write(JSON.stringify({ id, value }) + '\n');
    } catch (error) {
      // Playwright error text can include the room URL or pasted invite code.
      process.stdout.write(JSON.stringify({ id, error: error.name === 'TimeoutError' ? 'timeout' : 'operation failed' }) + '\n');
    }
  }
} finally {
  input.close();
  process.stdin.destroy();
  try { await browser?.close(); } finally {
    for (const { server, connections } of bridges) {
      for (const socket of connections) socket.destroy();
      server.close();
    }
    for (const client of relay?.wss.clients ?? []) client.terminate();
    relay?.wss.close();
    staticServer?.close();
  }
}
