// tests/firefox-media.e2e.mjs — focused real Firefox <-> Chromium push-meeting
// media + native screen-sharing gate over the shared local Nostr harness.
//
//   1. Chromium A and Firefox B enter the same #push room, start fake
//      cameras/mics, and prove bidirectional decoded remote video frames plus
//      inbound audio RTP growth.
//   2. Firefox B shares the actual X11 desktop via native getDisplayMedia
//      (headed Firefox under Xvfb; no picker via media.navigator prefs).
//      Chromium A must decode advancing frames and see the desktop target
//      change magenta -> yellow; B then returns to camera and both video and
//      inbound audio RTP grow again.
//   3. Chromium A shares a native browser tab (auto-selected by title) to
//      Firefox; B must see the tab target change cyan -> yellow; A returns to
//      camera and media continues.
//   4. No page errors on either engine.
//
// Run from tests/: npm run test:firefox-media
// (the npm script runs node under isolated Xvfb and sets VDS_ISOLATED_XVFB=1;
// it also needs `xmessage` from x11-utils for the colored desktop target).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createChatHarness, enter, until } from './chat-harness.mjs';

if (process.env.VDS_ISOLATED_XVFB !== '1' || !process.env.DISPLAY) {
  console.error('FAIL firefox-media must run via npm run test:firefox-media (isolated Xvfb with VDS_ISOLATED_XVFB=1)');
  process.exit(1);
}
// Never let the headed browser attach to a developer Wayland desktop.
delete process.env.WAYLAND_DISPLAY;
delete process.env.WAYLAND_SOCKET;
process.env.XDG_SESSION_TYPE = 'x11';
process.env.MOZ_ENABLE_WAYLAND = '0';
process.env.GDK_BACKEND = 'x11';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[firefox-media +${elapsed()}s] ${stage}: ${msg}`);
const harness = createChatHarness(log);

const TAB_TITLE = `VDS_FF_TAB_${TOK}`;
const FIREFOX_MEDIA_PREFS = {
  'media.navigator.permission.disabled': true,
  'media.navigator.streams.fake': true,
  'media.getusermedia.screensharing.enabled': true,
  'media.getusermedia.browser.enabled': true,
  'media.getdisplaymedia.enabled': true,
  'media.autoplay.default': 0,
  'media.autoplay.blocking_policy': 0,
};

function installMediaInstrument() {
  // Collect native RTCPeerConnections for read-only media RTP/frame stats.
  const OrigPC = window.RTCPeerConnection;
  window.__mediaPcs = [];
  if (!OrigPC) throw new Error('RTCPeerConnection unavailable');
  window.RTCPeerConnection = function (cfg, ...rest) {
    const pc = new OrigPC(cfg, ...rest);
    window.__mediaPcs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = OrigPC.prototype;
}

async function showRoomMedia(page) {
  await page.waitForSelector('#roomMediaBtn', { state: 'visible', timeout: 30000 });
  const panel = page.locator('#roomMediaPanel');
  if (!(await panel.isVisible())) {
    await page.click('#roomMediaBtn');
    await panel.waitFor({ state: 'visible', timeout: 20000 });
  }
  await page.waitForSelector('#btnStartCam', { state: 'visible', timeout: 30000 });
}

const numberIn = (page, sel) => page.evaluate((s) => {
  const m = (document.querySelector(s)?.textContent || '').match(/\d+/);
  return m ? Number(m[0]) : -1;
}, sel);

const localSource = (page) => page.evaluate(() => {
  const v = document.querySelector('#tile_local video');
  const stream = v && v.srcObject;
  const tr = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
  if (!tr) return null;
  const s = tr.getSettings ? tr.getSettings() : {};
  return {
    label: String(tr.label || ''),
    width: s.width || 0,
    height: s.height || 0,
    frameRate: s.frameRate || 0,
    displaySurface: s.displaySurface || '',
    audioTracks: stream.getAudioTracks ? stream.getAudioTracks().length : 0,
    ready: tr.readyState || '',
  };
});

async function waitLocalSource(page, label, pred, timeout = 20000) {
  let last = null;
  await until(async () => {
    last = await localSource(page);
    return last && pred(last) ? last : null;
  }, label, timeout);
  return last;
}

async function mediaView(page, markers = false) {
  return page.evaluate(async (wantMarkers) => {
    const tiles = Array.from(document.querySelectorAll('#videoGrid .video-tile:not(#tile_local)'));
    const v = tiles[0]?.querySelector('video') || null;
    const out = {
      remoteCount: tiles.length,
      video: v ? {
        ready: v.readyState, w: v.videoWidth, h: v.videoHeight,
        paused: !!v.paused, currentTime: v.currentTime || 0,
      } : null,
      markers: { magenta: 0, yellow: 0, cyan: 0 },
      inbound: { audioPackets: 0, audioBytes: 0, videoPackets: 0, videoBytes: 0, videoFramesDecoded: 0 },
      outbound: { audioPackets: 0, audioBytes: 0, videoPackets: 0, videoBytes: 0, videoFramesEncoded: 0 },
    };
    if (wantMarkers && v && v.readyState >= 2 && v.videoWidth && v.videoHeight) {
      const c = document.createElement('canvas');
      c.width = 160; c.height = 90;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(v, 0, 0, 160, 90);
      const d = ctx.getImageData(0, 0, 160, 90).data;
      let m = 0, y = 0, cy = 0;
      const n = d.length / 16;
      for (let i = 0; i < d.length; i += 16) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (r > 180 && g < 120 && b > 180) m++;
        if (r > 180 && g > 180 && b < 120) y++;
        if (r < 120 && g > 180 && b > 180) cy++;
      }
      out.markers = { magenta: +(m / n).toFixed(3), yellow: +(y / n).toFixed(3), cyan: +(cy / n).toFixed(3) };
    }
    for (const pc of (window.__mediaPcs || [])) {
      if (!pc || pc.connectionState === 'closed') continue;
      const hasVideo = pc.getTransceivers().some((tr) =>
        (tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'video') ||
        (tr.sender && tr.sender.track && tr.sender.track.kind === 'video'));
      if (!hasVideo) continue;
      const rep = await pc.getStats();
      rep.forEach((r) => {
        const kind = r.kind || r.mediaType;
        if (r.type === 'inbound-rtp') {
          if (kind === 'audio') {
            out.inbound.audioPackets += r.packetsReceived || 0;
            out.inbound.audioBytes += r.bytesReceived || 0;
          } else if (kind === 'video') {
            out.inbound.videoPackets += r.packetsReceived || 0;
            out.inbound.videoBytes += r.bytesReceived || 0;
            out.inbound.videoFramesDecoded += r.framesDecoded || 0;
          }
        } else if (r.type === 'outbound-rtp') {
          if (kind === 'audio') {
            out.outbound.audioPackets += r.packetsSent || 0;
            out.outbound.audioBytes += r.bytesSent || 0;
          } else if (kind === 'video') {
            out.outbound.videoPackets += r.packetsSent || 0;
            out.outbound.videoBytes += r.bytesSent || 0;
            out.outbound.videoFramesEncoded += r.framesEncoded || 0;
          }
        }
      });
    }
    return out;
  }, markers);
}

async function waitRemoteReady(page, label, timeout = 30000) {
  let last = null;
  await until(async () => {
    last = await mediaView(page, true);
    const v = last.video;
    return last.remoteCount === 1 && v && v.ready >= 2 && v.w > 0 && v.h > 0 && !v.paused ? last : null;
  }, label, timeout);
  return last;
}

async function waitMediaAdvance(page, label, timeout = 20000) {
  const base = await mediaView(page, false);
  let last = base;
  await until(async () => {
    last = await mediaView(page, false);
    const v = last.video;
    if (!v || v.ready < 2 || !v.w || !v.h || v.paused) return null;
    const df = last.inbound.videoFramesDecoded - base.inbound.videoFramesDecoded;
    const ap = last.inbound.audioPackets - base.inbound.audioPackets;
    const ab = last.inbound.audioBytes - base.inbound.audioBytes;
    const ct = v.currentTime - base.video.currentTime;
    return df >= 4 && ap > 0 && ab > 0 && ct > 0.05 ? last : null;
  }, label, timeout);
  return { base, last };
}

async function waitMarkers(page, label, pred, timeout = 25000) {
  let last = null;
  await until(async () => {
    last = await mediaView(page, true);
    const v = last.video;
    return last.remoteCount === 1 && v && v.ready >= 2 && v.w > 0 && v.h > 0 && !v.paused && pred(last.markers) ? last : null;
  }, label, timeout);
  return last;
}

async function waitFramesFrom(page, label, base, min = 4, timeout = 15000) {
  let last = base;
  await until(async () => {
    last = await mediaView(page, true);
    const v = last.video;
    if (!v || v.ready < 2 || v.paused) return null;
    if (last.inbound.videoFramesDecoded - base.inbound.videoFramesDecoded < min) return null;
    if (v.currentTime - base.video.currentTime <= 0.05) return null;
    return last;
  }, label, timeout);
  return last;
}

const CAMERA_LOW = (m) => m.magenta < 0.15 && m.yellow < 0.15 && m.cyan < 0.15;
const TARGET_CYAN = (m) => m.cyan > 0.30 && m.magenta < 0.10 && m.yellow < 0.10;
const TARGET_MAGENTA = (m) => m.magenta > 0.30 && m.yellow < 0.10 && m.cyan < 0.10;
const TARGET_YELLOW = (m) => m.yellow > 0.30 && m.magenta < 0.10 && m.cyan < 0.10;

async function openColoredTarget(color, name) {
  return await new Promise((resolve, reject) => {
    const proc = spawn('xmessage', [
      '-geometry', '1800x1000+20+20', '-bg', color, '-fg', color, `desktop target ${name}`,
    ], { env: process.env, stdio: 'ignore' });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(proc);
    }, 400);
    proc.once('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`xmessage unavailable (x11-utils required for desktop target): ${err.message}`));
    });
    proc.once('exit', () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`xmessage target ${name} exited before mapping`));
    });
  });
}

async function closeColoredTarget(proc) {
  if (!proc) return;
  proc.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve();
    }, 1200);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

let a = null, b = null, targetPage = null, targetProc = null;

async function waitBothMediaAdvance(label) {
  const [chromium, firefox] = await Promise.all([
    waitMediaAdvance(a.page, `${label}: Chromium video+audio`),
    waitMediaAdvance(b.page, `${label}: Firefox video+audio`),
  ]);
  const summarize = (r) => ({
    decodedFrames: r.last.inbound.videoFramesDecoded - r.base.inbound.videoFramesDecoded,
    audioPackets: r.last.inbound.audioPackets - r.base.inbound.audioPackets,
    audioBytes: r.last.inbound.audioBytes - r.base.inbound.audioBytes,
  });
  const out = { chromium, firefox, deltas: { chromium: summarize(chromium), firefox: summarize(firefox) } };
  log('media', `${label}: chromium=${JSON.stringify(out.deltas.chromium)} firefox=${JSON.stringify(out.deltas.firefox)}`);
  return out;
}

try {
  const { relayUrl, baseUrl } = await harness.setup();
  const room = `ffmedia-${TOK}`;
  const url = `${baseUrl}?embed=1#push=${encodeURIComponent(room)}&signal=nostr`;

  a = await harness.createPage(relayUrl, {
    browserName: 'chromium',
    headless: true,
    chromiumArgs: [
      `--auto-select-tab-capture-source-by-title=${TAB_TITLE}`,
      `--auto-select-desktop-capture-source-by-title=${TAB_TITLE}`,
    ],
  });
  b = await harness.createPage(relayUrl, {
    browserName: 'firefox',
    headless: false,
    firefoxUserPrefs: FIREFOX_MEDIA_PREFS,
  });
  targetPage = await a.context.newPage();
  const targetUrl = `${baseUrl}__ff_target`;
  const targetHtml = `<!doctype html><title>${TAB_TITLE}</title><style>html,body{margin:0;width:100%;height:100%;background:#00ffff;overflow:hidden}#bg{position:absolute;inset:0;background:#00ffff}#patch{position:absolute;width:120px;height:90px;background:#ffffff;left:0;top:45%}</style><div id="bg"></div><div id="patch"></div><script>let x = 0; const p = document.getElementById('patch'); function step() { x = (x + 12) % Math.max(1, innerWidth - 120); p.style.left = x + 'px'; requestAnimationFrame(step); } requestAnimationFrame(step);</script>`;
  await targetPage.route(targetUrl, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: targetHtml }));
  await targetPage.goto(targetUrl, { waitUntil: 'load' });
  assert((await targetPage.title()) === TAB_TITLE, 'Chromium tab-capture target title mismatch');
  await a.page.bringToFront();
  await a.context.addInitScript(installMediaInstrument);
  await b.context.addInitScript(installMediaInstrument);

  await enter(a.page, url);
  await enter(b.page, url);
  await Promise.all([showRoomMedia(a.page), showRoomMedia(b.page)]);
  await a.page.selectOption('#selResolution', '1280x720');
  await a.page.selectOption('#selFps', '30');
  await b.page.selectOption('#selResolution', '1280x720');
  await b.page.selectOption('#selFps', '30');

  await until(async () => (await numberIn(a.page, '#peerCountLabel')) === 1, 'Chromium sees Firefox peer', 30000);
  await until(async () => (await numberIn(b.page, '#peerCountLabel')) === 1, 'Firefox sees Chromium peer', 30000);
  log('paired', 'Chromium + Firefox push peers online');

  await Promise.all([a.page.click('#btnStartCam'), b.page.click('#btnStartCam')]);
  await waitRemoteReady(a.page, 'Chromium remote camera tile ready');
  await waitRemoteReady(b.page, 'Firefox remote camera tile ready');
  const chromiumCamLocal = await waitLocalSource(a.page, 'Chromium fake camera live', (s) => s.ready === 'live' && s.width > 0 && s.height > 0);
  const firefoxCamLocal = await waitLocalSource(b.page, 'Firefox fake camera live', (s) => s.ready === 'live' && s.width > 0 && s.height > 0);
  assert(firefoxCamLocal.label !== 'Primary Monitor', `Firefox camera unexpectedly reports screen label: ${JSON.stringify(firefoxCamLocal)}`);
  log('camera-source', `Chromium=${chromiumCamLocal.label} ${chromiumCamLocal.width}x${chromiumCamLocal.height}; Firefox=${firefoxCamLocal.label} ${firefoxCamLocal.width}x${firefoxCamLocal.height}`);

  await waitBothMediaAdvance('cameras before switching');

  // ---- Firefox native desktop share -> Chromium ----
  targetProc = await openColoredTarget('#ff00ff', 'magenta');
  await b.page.click('#btnStartScreen');
  const ffScreen = await waitLocalSource(b.page, 'Firefox native desktop capture active', (s) =>
    s.ready === 'live' && s.label !== firefoxCamLocal.label && !/default video device/i.test(s.label) && s.width >= 1024 && s.height >= 720);
  assert(/monitor|screen|display/i.test(ffScreen.label), `Firefox screen source is not native monitor capture: ${JSON.stringify(ffScreen)}`);
  log('firefox-screen', `native capture label=${JSON.stringify(ffScreen.label)} ${ffScreen.width}x${ffScreen.height}@${ffScreen.frameRate} displaySurface=${JSON.stringify(ffScreen.displaySurface)}`);

  const magentaView = await waitMarkers(a.page, 'Chromium sees Firefox desktop magenta target', TARGET_MAGENTA, 25000);
  const magentaAdv = await waitFramesFrom(a.page, 'Chromium desktop-share frames advance (magenta)', magentaView);
  await closeColoredTarget(targetProc);
  targetProc = await openColoredTarget('#ffff00', 'yellow');
  const yellowView = await waitMarkers(a.page, 'Chromium sees Firefox desktop yellow target', TARGET_YELLOW, 25000);
  const yellowAdv = await waitFramesFrom(a.page, 'Chromium desktop-share frames advance (yellow)', yellowView);
  log('firefox-screen-target', `magenta markers=${JSON.stringify(magentaView.markers)} -> yellow markers=${JSON.stringify(yellowView.markers)}; frame deltas=${magentaAdv.inbound.videoFramesDecoded - magentaView.inbound.videoFramesDecoded}/${yellowAdv.inbound.videoFramesDecoded - yellowView.inbound.videoFramesDecoded}`);

  await closeColoredTarget(targetProc);
  targetProc = null;
  await b.page.click('#btnStartCam');
  const ffCamBack = await waitLocalSource(b.page, 'Firefox camera source restored after screen', (s) =>
    s.ready === 'live' && s.label !== ffScreen.label && !/monitor/i.test(s.label) && s.width > 0 && s.height > 0);
  const camBackView = await waitMarkers(a.page, 'Chromium sees Firefox camera restored', CAMERA_LOW, 20000);
  await waitFramesFrom(a.page, 'Chromium camera-return frames advance', camBackView);
  await waitBothMediaAdvance('cameras after Firefox screen return');
  log('firefox-camera-return', `source=${ffCamBack.label} ${ffCamBack.width}x${ffCamBack.height}; markers=${JSON.stringify(camBackView.markers)}`);

  // ---- Chromium native tab share -> Firefox ----
  await a.page.click('#btnStartScreen');
  const chromeScreen = await waitLocalSource(a.page, 'Chromium native tab capture active', (s) =>
    s.ready === 'live' && (s.displaySurface === 'browser' || /web-contents-media-stream/i.test(s.label)) && s.width > 0 && s.height > 0);
  await targetPage.bringToFront();
  log('chromium-tab', `native tab label=${JSON.stringify(chromeScreen.label)} ${chromeScreen.width}x${chromeScreen.height} displaySurface=${JSON.stringify(chromeScreen.displaySurface)}`);

  const cyanView = await waitMarkers(b.page, 'Firefox sees Chromium native tab cyan target', TARGET_CYAN, 25000);
  await waitFramesFrom(b.page, 'Firefox tab-share frames advance (cyan)', cyanView);
  await targetPage.evaluate(() => {
    const bg = '#ffff00';
    document.documentElement.style.background = bg;
    document.body.style.background = bg;
    const el = document.getElementById('bg');
    if (el) el.style.background = bg;
  });
  const yellowTab = await waitMarkers(b.page, 'Firefox sees Chromium native tab yellow target', TARGET_YELLOW, 25000);
  await waitFramesFrom(b.page, 'Firefox tab-share frames advance (yellow)', yellowTab);
  log('chromium-tab-target', `cyan markers=${JSON.stringify(cyanView.markers)} -> yellow markers=${JSON.stringify(yellowTab.markers)}`);

  await a.page.bringToFront();
  await a.page.click('#btnStartCam');
  const chromeCamBack = await waitLocalSource(a.page, 'Chromium camera source restored after tab', (s) =>
    s.ready === 'live' && s.displaySurface !== 'browser' && !/web-contents-media-stream/i.test(s.label) && s.width > 0 && s.height > 0);
  const ffCamAfterTab = await waitMarkers(b.page, 'Firefox sees Chromium camera restored', CAMERA_LOW, 20000);
  await waitFramesFrom(b.page, 'Firefox camera-return frames advance after Chromium tab', ffCamAfterTab);
  await waitBothMediaAdvance('cameras after Chromium tab return');
  log('chromium-camera-return', `source=${chromeCamBack.label} ${chromeCamBack.width}x${chromeCamBack.height}; markers=${JSON.stringify(ffCamAfterTab.markers)}`);

  assert(a.pageErrors.length === 0, `Chromium page errors: ${JSON.stringify(a.pageErrors)}`);
  assert(b.pageErrors.length === 0, `Firefox page errors: ${JSON.stringify(b.pageErrors)}`);
  log('result', 'PASS Firefox<->Chromium push media, bidirectional video+inbound audio RTP, Firefox native desktop display magenta->yellow->camera, Chromium native tab->Firefox, no page errors');
} catch (e) {
  process.exitCode = 1;
  console.error('FAIL', e && (e.stack || e.message || e));
  const snap = async (label, p) => {
    if (!p) return { label, error: 'page unavailable' };
    try {
      return { label, local: await localSource(p.page), view: await mediaView(p.page, true) };
    } catch (err) {
      return { label, error: String((err && err.message) || err) };
    }
  };
  console.error('FIREFOX-MEDIA-EVIDENCE ' + JSON.stringify({
    error: String((e && e.message) || e),
    chromium: await snap('chromium', a),
    firefox: await snap('firefox', b),
  }));
} finally {
  await closeColoredTarget(targetProc);
  await harness.teardown();
}
