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
  const bin = atob(b64);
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
  writer.write(new TextEncoder().encode(text));
  writer.close();
  const chunks = [];
  const reader = cs.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MANUAL_CODE_MAX_BYTES) throw new Error('manual-code-too-large');
    chunks.push(value);
  }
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
  const bytes = base64ToBytes(b64);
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
  // Awaited read loop (no detached pump/timer race): on decompressed-
  // byte overflow cancel the reader and abort the writer immediately,
  // then await drain so the specific error below is deterministic.
  const readLoop = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MANUAL_CODE_MAX_BYTES) {
          overflow = true;
          try { await reader.cancel(); } catch (_) {}
          try { await writer.abort(); } catch (_) {}
          break;
        }
        chunks.push(value);
      }
    } catch (_) { inflateFailed = true; }
  })();
  try {
    await writer.write(payload);
    await writer.close();
  } catch (_) {
    if (!overflow) inflateFailed = true;
    try { await reader.cancel(); } catch (_) {}
  }
  await readLoop;
  try { reader.releaseLock(); } catch (_) {}
  if (overflow || total > MANUAL_CODE_MAX_BYTES) throw new Error('decompressed-too-large');
  if (inflateFailed) throw new Error('decompressed-too-large');
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  const obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(out));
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
