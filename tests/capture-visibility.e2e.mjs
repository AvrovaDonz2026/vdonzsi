// R02: native Chromium camera/mic tracks with permission-result delivery gated
// at the real same-origin shell visibility boundary. No app state/test hooks.
// Run: node tests/capture-visibility.e2e.mjs [--case=substring]
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { startStaticServer } from './static-assets.mjs';

const kinds = ['camera', 'screen', 'voice'];
const filter = process.argv.find((arg) => arg.startsWith('--case='))?.slice(7) || '';
const { server, port } = await startStaticServer();
const base = `http://127.0.0.1:${port}/`;
let browser;
const results = [];

async function roomFrame(page, id) {
  const element = await page.locator(`iframe[data-room-frame][data-room-id="${id}"]`).elementHandle();
  const frame = await element?.contentFrame();
  assert.ok(frame, `missing frame for ${id}`);
  await frame.waitForFunction(() => document.querySelector('#chatUrlInput')?.value.includes('signal=manual'));
  return frame;
}

async function switchRoom(page, id) {
  await page.locator(`.conversation-row[data-room-id="${id}"] .conversation-item`).click();
  await page.waitForFunction((id) => document.querySelector(`iframe[data-room-id="${id}"]`)?.getAttribute('aria-hidden') === 'false', id);
}

async function start(frame, kind) {
  if (kind === 'voice') {
    const details = frame.locator('#chatActionsDetails');
    if (!await details.evaluate((el) => el.open)) await details.locator('summary').click();
  } else if (!await frame.locator('#roomMediaPanel').isVisible()) {
    await frame.locator('#roomMediaBtn').click();
  }
  await frame.locator({ camera: '#btnStartCam', screen: '#btnStartScreen', voice: '#btnVoiceJoin' }[kind]).click();
}

async function fixture(kind, count = 1) {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 900 } });
  context.setDefaultTimeout(10000);
  await context.route('**/*', (route) => route.request().url().startsWith(base) ? route.continue() : route.abort());
  await context.routeWebSocket(/.*/, (socket) => socket.close());
  await context.addInitScript(() => {
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePC {
      constructor(config) { super({ ...config, iceServers: [] }); }
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`${base}#push=capture-a&signal=manual`, { waitUntil: 'domcontentloaded' });
    await page.locator('iframe[data-room-id="capture-a"].is-visible').waitFor();
    const frame = await roomFrame(page, 'capture-a');
    // Boot B before the tested transition, so switching is synchronous and
    // independent of module loading/READY (which these tests do not alter).
    await page.evaluate(() => { location.hash = '#push=capture-b&signal=manual'; });
    await page.locator('iframe[data-room-id="capture-b"].is-visible').waitFor();
    await roomFrame(page, 'capture-b');
    await switchRoom(page, 'capture-a');
    await frame.evaluate(({ kind, count }) => {
      window.__captureTest = { pending: [], steps: [], count: 0 };
      const test = window.__captureTest;
      const nativeGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      test.prepare = async () => {
        test.streams = await Promise.all(Array.from({ length: count }, () => nativeGum(
          kind === 'voice' ? { audio: true } : { video: true, audio: kind === 'camera' },
        )));
      };
      Object.defineProperty(navigator.mediaDevices, kind === 'screen' ? 'getDisplayMedia' : 'getUserMedia', {
        configurable: true,
        value: () => new Promise((resolve, reject) => {
          const stream = test.streams[test.count++];
          test.pending.push({ resolve, reject, stream });
        }),
      });
      test.snapshot = (index = 0) => ({
        tracks: test.pending[index].stream.getTracks().map((track) => ({ kind: track.kind, state: track.readyState })),
        adopted: kind === 'voice' ? document.querySelector('#voiceStatus').dataset.wanted === 'true'
          : document.querySelector('#tile_local video')?.srcObject === test.pending[index].stream,
        state: document.querySelector('#voiceStatus').dataset.state,
        joinDisabled: document.querySelector('#btnVoiceJoin').disabled,
        count: test.count,
      });
      test.finish = (index = 0, outcome = 'success') => {
        test.steps.push('release');
        const request = test.pending[index];
        if (outcome === 'success') request.resolve(request.stream);
        else request.reject(new DOMException('denied', 'NotAllowedError'));
        // The app awaited precisely this promise, so its continuation runs
        // before this microtask: record adoption before any message task.
        return new Promise((resolve) => queueMicrotask(() => {
          test.steps.push('settled');
          const snapshot = test.snapshot(index);
          test.settled = snapshot;
          resolve(snapshot);
        }));
      };
      window.addEventListener('message', (event) => {
        if (event.source !== parent || event.data?.type !== 'vds-room-visible') return;
        test.steps.push(event.data.visible ? 'showMessage' : 'hideMessage');
      });
    }, { kind, count });
    await frame.evaluate(() => window.__captureTest.prepare());
    return { context, page, frame, errors };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function afterVisibilityMessages(page, frame) {
  // Parent-source postMessage is an ordered barrier, not a settling delay.
  await frame.evaluate(() => {
    window.__captureDelivered = new Promise((resolve) => {
      const listener = (event) => {
        if (event.source !== parent || event.data !== 'capture-test-barrier') return;
        window.removeEventListener('message', listener);
        resolve();
      };
      window.addEventListener('message', listener);
    });
  });
  await page.evaluate(() => document.querySelector('iframe[data-room-id="capture-a"]').contentWindow.postMessage('capture-test-barrier', location.origin));
  await frame.evaluate(() => window.__captureDelivered);
}

function assertStopped(snapshot) {
  assert.ok(snapshot.tracks.length > 0);
  assert.ok(snapshot.tracks.every((track) => track.state === 'ended'), JSON.stringify(snapshot));
  assert.equal(snapshot.adopted, false, JSON.stringify(snapshot));
}

async function run(label, kind, execute, count = 1) {
  if (!label.includes(filter)) return;
  const { context, page, frame, errors } = await fixture(kind, count);
  try {
    await afterVisibilityMessages(page, frame);
    const evidence = await execute(page, frame);
    assert.deepEqual(errors, [], 'uncaught browser errors');
    results.push({ label, verdict: 'PASS', ...evidence });
    console.log(JSON.stringify(results.at(-1)));
  } catch (error) {
    results.push({ label, verdict: 'FAIL', error: error.stack });
    console.error(JSON.stringify(results.at(-1)));
    process.exitCode = 1;
  } finally { await context.close(); }
}

try {
  browser = await chromium.launch({
    channel: process.env.VDS_CHROME_PATH ? undefined : 'chromium',
    ...(process.env.VDS_CHROME_PATH ? { executablePath: process.env.VDS_CHROME_PATH } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  for (const kind of kinds) {
    for (const timing of ['before-message', 'after-message', 'hidden-visible-cycle']) {
      await run(`${kind}/${timing}`, kind, async (page, frame) => {
        await start(frame, kind);
        assert.equal(await frame.evaluate(() => window.__captureTest.count), 1);
        await frame.evaluate((timing) => {
          const test = window.__captureTest;
          test.steps = [];
          if (timing === 'after-message') return;
          const observer = new MutationObserver((records) => {
            if (!records.some((record) => record.oldValue === 'false')) return;
            observer.disconnect();
            test.steps.push(timing === 'hidden-visible-cycle' ? 'parentHiddenVisible' : 'parentHidden');
            test.finish();
          });
          observer.observe(window.frameElement, { attributes: true, attributeOldValue: true, attributeFilter: ['aria-hidden'] });
        }, timing);
        if (timing === 'hidden-visible-cycle') {
          // Both real shell switches happen in one JS task. The result is
          // released by MutationObserver while A is visible again but before
          // either queued visibility message: visibility alone is not enough.
          await page.evaluate(() => {
            document.querySelector('.conversation-row[data-room-id="capture-b"] .conversation-item').click();
            document.querySelector('.conversation-row[data-room-id="capture-a"] .conversation-item').click();
          });
        } else {
          await switchRoom(page, 'capture-b');
        }
        await afterVisibilityMessages(page, frame);
        if (timing === 'after-message') await frame.evaluate(() => window.__captureTest.finish());
        const evidence = await frame.evaluate(() => ({
          snapshot: window.__captureTest.settled,
          steps: window.__captureTest.steps,
          visible: window.frameElement.getAttribute('aria-hidden') === 'false',
        }));
        assertStopped(evidence.snapshot);
        if (timing === 'after-message') assert.ok(evidence.steps.indexOf('hideMessage') < evidence.steps.indexOf('release'), JSON.stringify(evidence));
        else assert.ok(evidence.steps.indexOf('settled') < evidence.steps.indexOf('hideMessage'), JSON.stringify(evidence));
        assert.equal(evidence.visible, timing === 'hidden-visible-cycle');
        // Once all notifications arrive it must still be unadopted/stopped.
        assertStopped(await frame.evaluate(() => window.__captureTest.snapshot()));
        return evidence;
      });
    }
  }
  for (const outcome of ['success', 'failure']) {
    await run(`voice/overlap-stale-${outcome}`, 'voice', async (page, frame) => {
      await start(frame, 'voice');
      await switchRoom(page, 'capture-b');
      await afterVisibilityMessages(page, frame);
      await switchRoom(page, 'capture-a');
      await afterVisibilityMessages(page, frame);
      await start(frame, 'voice');
      const before = await frame.evaluate(() => window.__captureTest.snapshot(1));
      assert.equal(before.state, 'requesting');
      assert.equal(before.joinDisabled, true);
      const stale = await frame.evaluate((outcome) => window.__captureTest.finish(0, outcome), outcome);
      assert.equal(stale.state, 'requesting', JSON.stringify(stale));
      assert.equal(stale.joinDisabled, true, JSON.stringify(stale));
      assert.equal(stale.adopted, false);
      if (outcome === 'success') assertStopped(stale);
      // A stale callback must not re-enable Join and allow a third request.
      await frame.evaluate(() => document.querySelector('#btnVoiceJoin').click());
      assert.equal(await frame.evaluate(() => window.__captureTest.count), 2);
      const current = await frame.evaluate(() => window.__captureTest.finish(1));
      assert.equal(current.adopted, true);
      assert.equal(current.state, 'waiting');
      assert.ok(current.tracks.every((track) => track.state === 'live'));
      return { before, stale, current };
    }, 2);
  }
  for (const kind of kinds) {
    await run(`${kind}/established-stream`, kind, async (page, frame) => {
      await start(frame, kind);
      const accepted = await frame.evaluate(() => window.__captureTest.finish());
      assert.equal(accepted.adopted, true);
      assert.ok(accepted.tracks.every((track) => track.state === 'live'));
      await switchRoom(page, 'capture-b');
      await afterVisibilityMessages(page, frame);
      const hidden = await frame.evaluate(() => window.__captureTest.snapshot());
      assert.equal(hidden.adopted, true);
      assert.ok(hidden.tracks.every((track) => track.state === 'live'));
      await switchRoom(page, 'capture-a');
      await afterVisibilityMessages(page, frame);
      const returned = await frame.evaluate(() => window.__captureTest.snapshot());
      assert.equal(returned.adopted, true);
      assert.ok(returned.tracks.every((track) => track.state === 'live'));
      assert.equal(returned.count, 1);
      return { accepted, hidden, returned };
    });
  }
  assert.ok(results.length > 0, `no cases match ${JSON.stringify(filter)}`);
  console.log(`R02 ${results.filter((result) => result.verdict === 'PASS').length}/${results.length} passed`);
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
