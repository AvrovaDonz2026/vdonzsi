// Shared static application paths for the loopback browser fixtures.
const assets = new Set([
  '/index.html', '/styles.css', '/app.js', '/i18n.js', '/signaling.js',
  '/manual-code.js', '/file-transfer.js', '/peer-bridge.js',
  '/room-links.js', '/ctrl-protocol.js', '/shell-protocol.js',
]);
export function isAppAsset(path) {
  return assets.has(path) || path.startsWith('/vendor/');
}
