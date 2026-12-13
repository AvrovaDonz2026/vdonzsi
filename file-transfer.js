// file-transfer.js — v.donz.si filePc wire framing + receive geometry + lane backpressure (static ES module, no build step).
//
// Pure, stateless helpers only: the 8-byte little-endian chunk header
// (4B fileSeq + 4B chunkIdx), chunk geometry/validation, peer-supplied
// name/MIME sanitation and the per-lane bufferedAmount drain loop.
//
// The on-wire format is UNCHANGED (4 parallel ordered SCTP lanes, 64 KiB
// payloads, same header layout). No DOM, no RTC lifecycle, no app state:
// callers pass the ArrayBuffer / DataChannel they already own.

export const FILE_CHUNK_SIZE = 64 * 1024; // 64KB chunks
export const FILE_HEADER_SIZE = 8; // 4B fileSeq + 4B chunkIdx
export const FILE_HIGH_WATERMARK = 1024 * 1024; // 1MB backpressure pause per lane
export const FILE_LOW_WATERMARK = 256 * 1024; // 256KB resume threshold per lane
export const FILE_RECEIVE_MAX_SIZE = 512 * 1024 * 1024; // Per-file cap: reject larger incoming files before allocating chunk storage.
export const FILE_NAME_MAX_CODEPOINTS = 255; // Basename cap for incoming file names.

// Exact payload length of one chunk of a file with total byte `size`.
export function expectedChunkLength(size, chunkIdx) {
  if (size === 0) return 0;
  const start = chunkIdx * FILE_CHUNK_SIZE;
  return Math.min(FILE_CHUNK_SIZE, size - start);
}

// Pure numeric part of incoming file-meta validation, shared by the live and
// replayed receive paths: frame seq space, per-file cap, and a chunk count
// that exactly matches the declared size. Room-level record-count / total-byte
// ceilings stay with the room state in app.js.
export function validFileGeometry(seq, size, totalChunks) {
  return Number.isInteger(seq) && seq >= 1 && seq <= 0xffffffff
    && Number.isSafeInteger(size) && size >= 0 && size <= FILE_RECEIVE_MAX_SIZE
    && Number.isSafeInteger(totalChunks) && totalChunks >= 0
    && totalChunks === Math.ceil(size / FILE_CHUNK_SIZE);
}

// Build one wire packet: 8-byte LE header + payload bytes. Returns the
// ArrayBuffer handed to DataChannel.send — byte-identical to the pre-split
// inline assembly.
export function encodeFilePacket(seq, chunkIdx, payload) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const packet = new Uint8Array(FILE_HEADER_SIZE + bytes.byteLength);
  const view = new DataView(packet.buffer);
  view.setUint32(0, seq, true);
  view.setUint32(4, chunkIdx, true);
  packet.set(bytes, FILE_HEADER_SIZE);
  return packet.buffer;
}

// Header-only view of one incoming frame; null for anything that is not an
// ArrayBuffer or is shorter than the header. No payload is copied here.
export function readFileFrameHeader(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < FILE_HEADER_SIZE) return null;
  const view = new DataView(buffer);
  return {
    seq: view.getUint32(0, true),
    chunkIdx: view.getUint32(4, true),
    payloadLength: buffer.byteLength - FILE_HEADER_SIZE,
  };
}

// Bound-check a parsed header against one receive record BEFORE any payload
// work: index in range, payload not over one chunk, and exactly the length
// this chunk must have (the final chunk is short unless size is an exact
// multiple). Returns a zero-copy Uint8Array view over the message's native
// buffer (Blob consumers accept views; each retained chunk keeps just its
// 8-byte header alongside the payload), or null when the frame is invalid.
export function readFileFramePayload(buffer, header, size, totalChunks) {
  if (!header) return null;
  if (!Number.isSafeInteger(header.chunkIdx) || header.chunkIdx < 0 || header.chunkIdx >= totalChunks) return null;
  if (header.payloadLength > FILE_CHUNK_SIZE) return null;
  if (header.payloadLength !== expectedChunkLength(size, header.chunkIdx)) return null;
  return new Uint8Array(buffer, FILE_HEADER_SIZE);
}

// Peer-supplied basename → safe display/download name. Policy unchanged:
// path components dropped, control chars AND bidi overrides/isolates
// stripped, dot-only runs collapsed, capped, trailing dots removed.
export function sanitizeIncomingFileName(raw) {
  if (typeof raw !== 'string') return '';
  const base = raw.split(/[\\/]/).pop() || '';
  // Pure dot runs ('.', '..', '...') are not usable basenames; reject them
  // before trimming below rather than relying on the later empty result.
  // '.env' is not a pure dot run and keeps the existing normalization (env).
  if (!base || /^\.+$/.test(base)) return '';
  // Strip control chars AND bidi overrides/isolates: a spoofed
  // RTL-override name renders misleadingly in the file list.
  // eslint-disable-next-line no-misleading-character-class
  let cleaned = base.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  // A name made only of dots hides its extension; collapse runs.
  cleaned = cleaned.replace(/^\.+/, '').replace(/\.{2,}/g, '.').trim();
  const capped = Array.from(cleaned).slice(0, FILE_NAME_MAX_CODEPOINTS).join('').trim();
  // Re-check after capping: trailing dots from truncation go too.
  return capped.replace(/\.+$/, '').trim();
}

export function sanitizeIncomingMime(raw) {
  if (typeof raw !== 'string') return 'application/octet-stream';
  const mime = raw.trim().toLowerCase().slice(0, 128);
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime) ? mime : 'application/octet-stream';
}

// Resolve true once this lane has drained below the low watermark, false on
// close/cancel/deadline. Same timing and thresholds as the pre-split inline
// loop. A closed or cancelled lane NEVER reports success — not even when its
// bufferedAmount is already under the high watermark — and a real close
// settles the wait immediately instead of waiting for the next poll.
export function waitForBufferDrain(dc, deadline, canceled) {
  const isCanceled = () => {
    try { return !!(canceled && canceled()); } catch { return true; }
  };
  const laneUsable = () => dc.readyState === 'open' && !isCanceled();
  if (!laneUsable()) return Promise.resolve(false);
  if (dc.bufferedAmount <= FILE_HIGH_WATERMARK) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      resolve(ok && laneUsable());
    };
    const onLow = () => finish(true);
    const onClose = () => finish(false);
    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
    const poll = setInterval(() => {
      if (!laneUsable()) finish(false);
      else if (dc.bufferedAmount <= FILE_LOW_WATERMARK) finish(true);
      else if (Date.now() >= deadline) finish(false);
    }, 40);
  });
}
