// Local deployment regression. Use the documented HTTP header on the real app,
// not a meta tag or a mocked shell. Run: cd tests && node deployment-headers.e2e.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startStaticServer } from './static-assets.mjs';

const docs = await Promise.all(['../README.md', '../ARCHITECTURE.md'].map(async path => {
  const text = await readFile(new URL(path, import.meta.url), 'utf8');
  const match = text.match(/```http\r?\nContent-Security-Policy: ([^\r\n]+)\r?\n```/);
  assert.ok(match, `${path}: missing deployable HTTP CSP example`);
  return match[1];
}));
assert.equal(docs[0], docs[1], 'both deployment guides must recommend the same policy');

const servers = [];
let browser;
async function serve(options) {
  const fixture = await startStaticServer(options);
  servers.push(fixture.server);
  return `http://127.0.0.1:${fixture.port}/`;
}

async function watchRoomReports(context) {
  await context.addInitScript(() => {
    // No peers are paired in this test, and no public STUN is needed.
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePC {
      constructor(config, ...rest) {
        super({ ...config, iceServers: [] }, ...rest);
      }
    };
    // Observe real child reports without changing application state or messages.
    if (window.parent !== window) return;
    window.__deploymentReady = [];
    window.addEventListener('message', event => {
      if (event.origin !== location.origin || event.data?.type !== 'vds-room-ready') return;
      const registered = [...document.querySelectorAll('iframe[data-room-frame]')]
        .some(frame => frame.contentWindow === event.source);
      if (registered) window.__deploymentReady.push(event.data);
    });
  });
}

async function expectBlocked(page, url, targetOrigin, selector) {
  const refusal = page.waitForEvent('console', {
    predicate: message => /frame-ancestors/.test(message.text()),
    timeout: 5000,
  });
  await Promise.all([page.goto(url, { waitUntil: 'domcontentloaded' }), refusal]);
  assert.equal(await page.locator(selector).count(), 1, 'embedding parent must actually create its iframe');
  assert.equal(page.frames().some(frame => frame.parentFrame() && frame.url().startsWith(targetOrigin)), false,
    'CSP must prevent the embedded application document from committing');
  assert.deepEqual(await page.evaluate(() => window.__deploymentReady), [], 'blocked room must not report READY');
}

try {
  const selfOrigin = await serve({ headers: { 'Content-Security-Policy': docs[0] } });
  const noneOrigin = await serve({ headers: { 'Content-Security-Policy': "frame-ancestors 'none'" } });
  const foreignOrigin = await serve({ routes: {
    '/foreign.html': (_req, res, url) => {
      const target = url.searchParams.get('target').replaceAll('&', '&amp;').replaceAll('"', '&quot;');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>Foreign parent</title><iframe src="${target}"></iframe>`);
    },
  } });
  browser = await chromium.launch({
    ...(process.env.VDS_CHROME_PATH ? { executablePath: process.env.VDS_CHROME_PATH } : { channel: 'chromium' }),
    headless: true, args: ['--no-sandbox'],
  });
  const context = await browser.newContext();
  const allowedOrigins = new Set([selfOrigin, noneOrigin, foreignOrigin].map(url => new URL(url).origin));
  await context.route(url => !allowedOrigins.has(url.origin), route => route.abort());
  await watchRoomReports(context);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => console.error(`PAGE ERROR: ${error.message}`));

  for (const mode of ['push', 'view', 'file']) {
    const room = `deployment-headers-${mode}`;
    const response = await page.goto(`${selfOrigin}#${mode}=${room}&signal=manual`, { waitUntil: 'domcontentloaded' });
    assert.equal(response.headers()['content-security-policy'], docs[0]);
    await page.waitForFunction(({ room, mode }) => window.__deploymentReady.some(report =>
      report.roomId === room && report.mode === mode && report.signal === 'manual'), { room, mode });
    const frameElement = page.locator('iframe[data-room-frame]');
    assert.equal(await frameElement.count(), 1);
    const frameUrl = new URL(await frameElement.getAttribute('src'), selfOrigin);
    assert.equal(frameUrl.origin, new URL(selfOrigin).origin);
    assert.equal(frameUrl.searchParams.get('embed'), '1');
    const engine = page.frames().find(frame => frame.parentFrame() && frame.url() === frameUrl.href);
    assert.ok(engine, `${mode}: same-origin engine must be loaded`);
    await engine.locator('#chatInput').waitFor({ state: 'visible' });
    console.log(`PASS documented header: ordinary ${mode} room reports READY`);
    // A real navigation, rather than a hash-only change, isolates each entry.
    await page.goto('about:blank');
  }

  await page.goto(`${selfOrigin}#view=deployment-headers-obs&clean=1&signal=manual`, { waitUntil: 'domcontentloaded' });
  await page.locator('#exitCleanBtn').waitFor({ state: 'visible' });
  assert.equal(await page.locator('iframe[data-room-frame]').count(), 0, 'OBS must remain standalone');
  assert.match(await page.locator('#obsUrlInput').inputValue(), /view=deployment-headers-obs/);
  console.log('PASS documented header: standalone OBS starts');

  await expectBlocked(page, `${noneOrigin}#file=deployment-headers-denied&signal=manual`,
    noneOrigin, 'iframe[data-room-frame]');
  console.log('PASS restrictive control: none blocks the ordinary same-origin room');

  for (const target of [
    `${selfOrigin}#file=deployment-headers-foreign&signal=manual`,
    `${selfOrigin}?embed=1#file=deployment-headers-foreign-engine&signal=manual`,
  ]) {
    await expectBlocked(page, `${foreignOrigin}foreign.html?target=${encodeURIComponent(target)}`,
      selfOrigin, 'iframe');
  }
  console.log('PASS documented header: foreign parent cannot embed shell or engine');
} finally {
  if (browser) await browser.close();
  await Promise.all(servers.map(server => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
}
