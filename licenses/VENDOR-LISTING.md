# Vendored static assets (fully static, no network fonts/CDN)

| Path | Package | Version | Upstream |
|---|---|---|---|
| `vendor/mqtt.esm.js` | mqtt (browser ESM bundle) | 5.17.0 | https://www.npmjs.com/package/mqtt · https://github.com/mqttjs/MQTT.js |
| `vendor/noble/` | @noble/hashes + @noble/curves (ESM, trimmed to sha2/utils/hmac/crypto + secp256k1 schnorr chain) | hashes 1.8.0 · curves 1.9.7 | https://www.npmjs.com/package/@noble/hashes · https://www.npmjs.com/package/@noble/curves |
| `vendor/qrcode-generator/qrcode.js` | qrcode-generator (Kazuhiko Arase) | 1.5.2 | https://www.npmjs.com/package/qrcode-generator · http://www.d-project.com/ |
> Note: `vendor/qrcode-generator/qrcode.js` — only the trailing UMD/CommonJS wrapper was
> replaced with a native `export default qrcode;` so the vendor file works as an ES module
> in browsers. Implementation and copyright/MIT license header unchanged.

License texts: see `licenses/` — mqtt-LICENSE.md (MIT, MQTT.js contributors), noble-hashes-LICENSE (MIT), noble-curves-LICENSE (MIT), qrcode-generator-LICENSE.txt (MIT, Copyright (c) 2009 Kazuhiko Arase).

All assets load only from this static host. `signaling.js` lazy-imports each transport on first use; module import itself fetches no vendor asset.
