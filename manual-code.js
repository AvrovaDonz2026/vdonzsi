// manual-code.js — v.donz.si manual-code codec (static ES module, no build step).
//
// Pure, stateless helpers only: CRC32, base64 bridging, the room fingerprint tag
// and the VD1 envelope encode/decode. No DOM, no UI, no RTC lifecycle.
//
// On-wire format is UNCHANGED (legacy interop):
//   'VD1:' + base64( 'VD' magic | version=1 | flags=0 | CRC32(payload, big-endian) | payload )
//   where payload = deflate-raw(UTF-8 JSON of the envelope object).
// CRC32 detects corruption only; it is not authentication.

const MANUAL_CODE_PREFIX = 'VD1:';
const MANUAL_CODE_MAX_BYTES = 128 * 1024; // Bounded decompressed SDP payload

export function crc32(bytes) {
  let table = crc32._t;
  if (!table) {
    table = crc32._t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

export function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const text = String(b64);
  // Unpadded btoa output is valid atob input for remainders 2 and 3, but a
  // remainder of 1 can never be valid base64. Any atob failure (bad alphabet,
  // mid-string padding, lone quantum) is the same user-facing class as a CRC
  // mismatch: a corrupted code, never a raw DOMException and never "too big".
  if (text.length % 4 === 1) throw new Error('corrupted');
  let bin;
  try {
    bin = atob(text);
  } catch (_) {
    throw new Error('corrupted');
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Room fingerprint: short SHA-1 tag of the normalized room id. Manual codes
// carry it so an old/mistyped code is rejected in a different room.
export async function roomFingerprint(roomId) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode('v-donz-si-v1:' + normalizeRoomToken(roomId)));
  return Array.from(new Uint8Array(buf)).slice(0, 4).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function encodeManualCode(obj) {
  const text = JSON.stringify(obj);
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  let overflow = false;
  let failed = false;
  // Pump the readable while the write is in flight. Awaited sequentially,
  // a full deflate buffer can block write() before the reader ever runs; left
  // detached, write()/close() rejections become unhandled. On the explicit
  // decompressed-size cap, cancel BOTH ends before awaiting the pump.
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MANUAL_CODE_MAX_BYTES) {
          overflow = true;
          // Never await cancel() before aborting: a blocked write() may be
          // what keeps the stream open. Fire both, handle their rejections,
          // and let the owner settle on the explicit size error.
          try { writer.abort().catch(() => {}); } catch (_) {}
          try { reader.cancel().catch(() => {}); } catch (_) {}
          break;
        }
        chunks.push(value);
      }
    } catch (_) {
      failed = true;
    }
  })();
  try {
    await writer.write(new TextEncoder().encode(text));
  } catch (_) {
    failed = true;
  }
  if (!overflow) {
    try { await writer.close(); } catch (_) { failed = true; }
  }
  await pump;
  try { writer.releaseLock(); } catch (_) {}
  try { reader.releaseLock(); } catch (_) {}
  if (overflow || total > MANUAL_CODE_MAX_BYTES) throw new Error('manual-code-too-large');
  if (failed) throw new Error('manual-code-failed');
  const payload = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { payload.set(c, off); off += c.byteLength; }
  const crc = crc32(payload);
  const crcBytes = new Uint8Array([(crc >>> 24) & 0xFF, (crc >>> 16) & 0xFF, (crc >>> 8) & 0xFF, crc & 0xFF]);
  const full = new Uint8Array(4 + crcBytes.length + payload.length);
  full.set([0x56, 0x44, 0x01, 0x00], 0); // 'VD' + version + flags
  full.set(crcBytes, 4);
  full.set(payload, 8);
  return MANUAL_CODE_PREFIX + bytesToBase64(full).replace(/=+$/, '');
}

export async function decodeManualCode(code) {
  const raw = String(code || '').trim();
  if (!raw.startsWith(MANUAL_CODE_PREFIX)) throw new Error('bad-prefix');
  let b64 = raw.slice(MANUAL_CODE_PREFIX.length).replace(/\s+/g, '');
  if (b64.length > Math.ceil((MANUAL_CODE_MAX_BYTES + 8) * 4 / 3) + 4) throw new Error('code-too-large');
  let bytes;
  try { bytes = base64ToBytes(b64); } catch (_) { throw new Error('corrupted'); }
  if (bytes.length < 9 || bytes[0] !== 0x56 || bytes[1] !== 0x44) throw new Error('bad-magic');
  const version = bytes[2];
  if (version !== 1) throw new Error('unsupported-version');
  const crc = (bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7];
  const payload = bytes.subarray(8);
  if (payload.length > MANUAL_CODE_MAX_BYTES) throw new Error('payload-too-large');
  if ((crc32(payload) >>> 0) !== (crc >>> 0)) throw new Error('corrupted');

  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const chunks = [];
  let total = 0;
  const reader = ds.readable.getReader();
  let inflateFailed = false;
  let overflow = false;
  // Read loop runs concurrently with the write so neither side can block the
  // other. On decompressed-byte overflow abort the writer and cancel the
  // reader without awaiting either (an awaited cancel can wait on the very
  // write that is blocked); both rejections are handled.
  const readLoop = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MANUAL_CODE_MAX_BYTES) {
          overflow = true;
          try { writer.abort().catch(() => {}); } catch (_) {}
          try { reader.cancel().catch(() => {}); } catch (_) {}
          break;
        }
        chunks.push(value);
      }
    } catch (_) { inflateFailed = true; }
  })();
  try {
    await writer.write(payload);
  } catch (_) {
    if (!overflow) inflateFailed = true;
  }
  if (!overflow) {
    try { await writer.close(); } catch (_) { if (!overflow) inflateFailed = true; }
  }
  await readLoop;
  try { writer.releaseLock(); } catch (_) {}
  try { reader.releaseLock(); } catch (_) {}
  // A real decompressed-byte cap is the ONLY size error. A CRC-valid
  // deflate stream that simply cannot be inflated is a corrupted code, not
  // an oversized one; keep those classes distinct for the UI hint.
  if (overflow || total > MANUAL_CODE_MAX_BYTES) throw new Error('decompressed-too-large');
  if (inflateFailed) throw new Error('corrupted');
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  let obj;
  try {
    obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(out));
  } catch (_) {
    throw new Error('corrupted');
  }
  if (!obj || obj.v !== 1) throw new Error('bad-envelope');
  return obj;
}

// The canonical room-token normalization (same rules the rest of the app and
// the tests apply). Exported because the room fingerprint is computed over it.
export function normalizeRoomToken(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}
