import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { startStaticServer } from './static-assets.mjs';

const close = (server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
const origin = ({ port }) => `http://127.0.0.1:${port}`;

// HTTP-level coverage: no browser or shared, long-lived fixture is needed.
test('public assets retain their bytes, MIME types and missing-path responses', async () => {
  const { server, port } = await startStaticServer();
  try {
    const resources = [
      ['/', 'index.html', 'text/html'],
      ['/index.html?embed=1', 'index.html', 'text/html'],
      ['/styles.css', 'styles.css', 'text/css'],
      ...[
        'app.js', 'i18n.js', 'signaling.js', 'manual-code.js', 'file-transfer.js',
        'peer-bridge.js', 'room-links.js', 'ctrl-protocol.js', 'shell-protocol.js',
        'vendor/noble/curves/secp256k1.js',
      ].map((file) => ['/' + file, file, 'text/javascript']),
    ];
    for (const [pathname, file, mime] of resources) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
      assert.equal(response.status, 200, pathname);
      assert.equal(response.headers.get('content-type'), mime, pathname);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL('../' + file, import.meta.url)), pathname);
    }
    for (const pathname of ['/missing', '/tests/storage.e2e.mjs', '/vendor/missing.js', '/toString', '/__seed.html', '/__target/magenta']) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
      assert.equal(response.status, 404, pathname);
      assert.equal(await response.text(), '', pathname);
    }
  } finally {
    await close(server);
  }
});

test('parallel fixtures isolate routes, response headers, ports and native close', async () => {
  const fixtures = await Promise.all([
    startStaticServer(),
    startStaticServer({
      headers: { 'x-fixture': 'special', 'content-security-policy': "frame-ancestors 'self'" },
      routes: {
        '/__seed.html': (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<!DOCTYPE html><title>seed</title>');
        },
        '/__target/magenta': async (_req, res, url) => {
          res.writeHead(200, { 'content-type': 'text/html', 'x-fixture': 'target' });
          res.end(`<title>magenta</title>${url.searchParams.get('marker')}`);
        },
      },
    }),
    startStaticServer({
      headers: (url, req) => ({ 'x-fixture': url.pathname === '/' ? req.method : 'asset' }),
    }),
  ]);
  try {
    assert.equal(new Set(fixtures.map(({ port }) => port)).size, fixtures.length);
    for (const { server } of fixtures) assert.equal(server.address().address, '127.0.0.1');
    let response = await fetch(origin(fixtures[1]) + '/__seed.html');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html');
    assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'self'");
    assert.equal(response.headers.get('x-fixture'), 'special');
    assert.equal(await response.text(), '<!DOCTYPE html><title>seed</title>');
    response = await fetch(origin(fixtures[1]) + '/__target/magenta?marker=moving');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-fixture'), 'target');
    assert.equal(await response.text(), '<title>magenta</title>moving');
    for (const pathname of ['/', '/app.js', '/missing']) {
      response = await fetch(origin(fixtures[1]) + pathname);
      assert.equal(response.headers.get('x-fixture'), 'special');
      await response.arrayBuffer();
    }
    response = await fetch(origin(fixtures[0]) + '/__seed.html');
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('x-fixture'), null);
    await response.arrayBuffer();
    response = await fetch(origin(fixtures[2]) + '/');
    assert.equal(response.headers.get('x-fixture'), 'GET');
    await response.arrayBuffer();
    response = await fetch(origin(fixtures[2]) + '/app.js');
    assert.equal(response.headers.get('x-fixture'), 'asset');
    await response.arrayBuffer();
    await close(fixtures[1].server);
    assert.equal(fixtures[1].server.listening, false);
    response = await fetch(origin(fixtures[0]) + '/');
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    response = await fetch(origin(fixtures[2]) + '/');
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  } finally {
    await Promise.all(fixtures.filter(({ server }) => server.listening).map(({ server }) => close(server)));
  }
});
