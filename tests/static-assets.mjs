import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Shared static application paths for the loopback browser fixtures.
const assets = new Set([
  '/index.html', '/styles.css', '/app.js', '/i18n.js', '/signaling.js',
  '/manual-code.js', '/file-transfer.js', '/peer-bridge.js',
  '/room-links.js', '/ctrl-protocol.js', '/shell-protocol.js',
]);
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon',
};

export function isAppAsset(path) {
  return assets.has(path) || path.startsWith('/vendor/');
}

// Each call owns a fresh loopback port and returns the native server for the
// caller's existing teardown. Routes use exact pathnames and native req/res;
// headers may be an object or a function of (url, req), including for routes.
export function startStaticServer({ routes = {}, headers = {} } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const responseHeaders = typeof headers === 'function' ? headers(url, req) : headers;
      for (const [name, value] of Object.entries(responseHeaders)) res.setHeader(name, value);
      if (Object.hasOwn(routes, url.pathname)) return await routes[url.pathname](req, res, url);
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      if (!isAppAsset(rel)) { res.writeHead(404); return res.end(); }
      const file = path.resolve(REPO_ROOT, '.' + rel);
      if (!file.startsWith(REPO_ROOT)) { res.writeHead(403); return res.end(); }
      const body = await fs.readFile(file);
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve({ server, port: server.address().port });
    });
  });
}
