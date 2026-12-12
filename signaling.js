// signaling.js — standalone, fully static signaling runtime for v.donz.si.
// Contract:
//   SIGNAL_ENDPOINTS: { mqtt: string[], nostr: string[] }   (operator-documented public hosts; no availability promise)
//   openSignalSocket(method, {url, topic, onReady, onMessage, onClose}) -> {send(payloadString): boolean, close(): void}
//   createSignalRoom(normalizedRoomId) -> {topic, seal(value): Promise<string>, open(payloadString): Promise<value>}
//   signalQrDataUrl(text) -> Promise<dataURL image/png>
// No default fallback list exists elsewhere in the app; callers import SIGNAL_ENDPOINTS from here.
// All crypto: WebCrypto for AES-GCM/HKDF; vendored @noble/curves secp256k1 schnorr for NIP-01 signing.

let mqttLoad = null;
let nobleLoad = null;
// A rejected dynamic import is NOT cached forever: clear the slot on
// rejection so a later call (a new user action or endpoint attempt) can try
// again, preserving the original error. Best-effort only: a genuine native
// ESM resolution failure may recur, and there is no automatic retry loop here.
const loadMqtt = () => (mqttLoad ??= import('./vendor/mqtt.esm.js').catch((err) => {
  mqttLoad = null;
  throw err;
}));
const loadNoble = () => (nobleLoad ??= Promise.all([
  import('./vendor/noble/curves/secp256k1.js'),
  import('./vendor/noble/hashes/sha2.js'),
  import('./vendor/noble/hashes/utils.js'),
]).catch((err) => {
  nobleLoad = null;
  throw err;
}));

// Public defaults are best-effort. See README.md for how to replace them.
export const SIGNAL_ENDPOINTS = {
  mqtt: [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://broker.connectmq.com:8084/mqtt',
    'wss://test.mosquitto.org:8081',
  ],
  nostr: [
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.primal.net',
    'wss://relay.snort.social',
    'wss://relay.nostr.net',
    'wss://offchain.pub',
    'wss://nostr.mom',
  ],
};

const TOPIC_PREFIX = 'v-donz-si/';
const MAX_EVENT_BODY = 64 * 1024; // NIP-01 max body we forward; larger events are rejected.
const MAX_ENVELOPE = 48 * 1024;   // Actual historical maximum: base64url characters emitted per sealed envelope.
const MIN_ENVELOPE = 38;          // 28 binary bytes (12B IV + 16B GCM tag), base64url without padding.
const MAX_ENVELOPE_BYTES = MAX_ENVELOPE * 3 / 4; // 49152 base64url chars decode to 36864 binary bytes.
const MAX_ENVELOPE_PLAINTEXT_BYTES = MAX_ENVELOPE_BYTES - 12 - 16;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function nowSeconds() { return Math.floor(Date.now() / 1000); }

// Transport paths need only an O(1) type/size gate; the decrypt path opts
// into the single O(n) base64url grammar scan immediately before decoding.
function isSealedEnvelope(value, requireBase64Url = false) {
  if (typeof value !== 'string' || value.length < MIN_ENVELOPE || value.length > MAX_ENVELOPE) return false;
  return !requireBase64Url || (value.length % 4 !== 1 && BASE64URL_RE.test(value));
}

function encodeBase64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodeBase64Url(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- openSignalSocket ----------

// method: 'mqtt' | 'nostr'
// opts: {url, topic, onReady(), onMessage(payloadString), onClose()}
// Returns synchronously: {send(payloadString): boolean, close(): void}
export function openSignalSocket(method, { url, topic, onReady, onMessage, onClose } = {}) {
  if (method === 'mqtt') return openMqtt({ url, topic, onReady, onMessage, onClose });
  if (method === 'nostr') return openNostr({ url, topic, onReady, onMessage, onClose });
  throw new Error(`unknown signaling method: ${method}`);
}

function safeCall(cb, ...args) {
  try { if (typeof cb === 'function') return cb(...args); } catch (e) { /* app-level callback error must not kill the socket */ }
}

function openMqtt({ url, topic, onReady, onMessage, onClose }) {
  let client = null;
  let closed = false;
  let closeFired = false;
  let ready = false;
  const fireClose = () => {
    if (!closeFired && !closed) { closeFired = true; safeCall(onClose); }
  };
  const start = async () => {
    let mqtt;
    try { mqtt = await loadMqtt(); } catch { fireClose(); return; }
    if (closed) return;
    try {
      client = mqtt.connect(url, {
        clientId: 'vdonzsi-' + encodeBase64Url(crypto.getRandomValues(new Uint8Array(6))),
        clean: true,                    // no retained session state on the broker
        protocolVersion: 4,             // MQTT 3.1.1
        reconnectPeriod: 0,             // no built-in reconnect; caller controls retries
        connectTimeout: 10000,
        keepalive: 30,
        // CSP (`worker-src 'none'`) intentionally blocks Worker construction.
        // The vendored keepalive defaults to 'auto', which picks worker-timers
        // (a Blob Worker) in a browser: under this CSP that Worker never runs,
        // so PINGREQ is never sent and a broker drops the connection after
        // 1.5×keepalive. Window timers keep the transport contract and CSP.
        timerVariant: 'native',
      });
    } catch { fireClose(); return; }
    client.on('connect', () => {
      if (closed) { client.end(true); return; }
      // Ready only after exactly ONE granted subscription for the requested
      // topic with a successful QoS. The current vendored client passes
      // `granted` as the subscription array ({topic, qos} entries) and
      // reports a declined (0x80) grant as `err`; older APIs passed numeric
      // reason codes, accepted here only for 0..2.
      client.subscribe(topic, { qos: 0 }, (err, granted) => {
        if (closed) { client.end(true); return; }
        const grant = Array.isArray(granted) && granted.length === 1 ? granted[0] : undefined;
        const grantOk = grant && typeof grant === 'object'
          ? grant.topic === topic && Number.isInteger(grant.qos) && grant.qos >= 0 && grant.qos <= 2
          : Number.isInteger(grant) && grant >= 0 && grant <= 2;
        if (err || !grantOk) { client.end(true); fireClose(); return; }
        ready = true;
        safeCall(onReady);
      });
    });
    client.on('message', (receivedTopic, payload) => {
      if (closed || receivedTopic !== topic) return;
      // MQTT delivers the base64url text as UTF-8 bytes. Reject other topics
      // and out-of-bound payloads before decoding or allocating a string.
      const length = payload && payload.byteLength;
      if (!Number.isSafeInteger(length) || length < MIN_ENVELOPE || length > MAX_ENVELOPE) return;
      let text;
      try { text = utf8Decoder.decode(payload); } catch { return; }
      if (isSealedEnvelope(text)) safeCall(onMessage, text);
    });
    client.on('close', fireClose);
    client.on('error', () => fireClose());
  };
  start();
  return {
    send(payloadString) {
      if (closed || !client || !client.connected || !ready) return false;
      try { client.publish(topic, payloadString, { qos: 0, retain: false }); return true; }
      catch { return false; }
    },
    close() { closed = true; ready = false; try { client?.end(true); } catch {} },
  };
}

// ---------- Nostr (NIP-01 ephemeral) ----------

const NOSTR_EPHEMERAL_KIND_BASE = 20000; // kind 20000-29999 per NIP-01 ephemeral range
const NOSTR_TOPIC_TAG = 't';

function bytesToHex(bytes) {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}
function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const value = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(value)) return null;
    out[i] = value;
  }
  return out;
}
function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function nostrKeyPair(mod) {
  const priv = mod.randomBytes(32);
  const pub = mod.schnorr.getPublicKey(priv);
  return { priv, pub };
}

function nostrEventId(mod, ev) {
  const serialized = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
  return mod.sha256(utf8Encoder.encode(serialized));
}

function nostrSign(mod, priv, ev) {
  const id = mod.sha256(utf8Encoder.encode(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])));
  return { ...ev, id: bytesToHex(id), sig: bytesToHex(mod.schnorr.sign(id, priv)) };
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

// Cheap, bounded eligibility shared by the transport prefilter and the
// verifier: exact ephemeral kind/topic, an O(1) envelope gate, a finite clock
// skew window and bounded tag geometry/text. None of this hashes or verifies.
const NOSTR_MAX_CLOCK_SKEW = 120; // seconds, symmetric
const NOSTR_MAX_TAG_RECORDS = 16;
const NOSTR_MAX_TAG_FIELDS = 8;
const NOSTR_MAX_TAG_TEXT = 1024; // total tag characters per event
const NOSTR_VERIFIED_ID_MAX = 1024; // positive-only replay cache bound
const NOSTR_VERIFY_BUDGET = 64; // signature verifications
const NOSTR_VERIFY_WINDOW_MS = 10000; // ...per socket per rolling window

function nostrEventEligible(ev, expectedTopic) {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.kind !== NOSTR_EPHEMERAL_KIND_BASE || !isSealedEnvelope(ev.content)) return false;
  if (!Array.isArray(ev.tags) || ev.tags.length > NOSTR_MAX_TAG_RECORDS || typeof expectedTopic !== 'string') return false;
  if (typeof ev.created_at !== 'number' || !Number.isFinite(ev.created_at)) return false;
  if (Math.abs(ev.created_at - nowSeconds()) > NOSTR_MAX_CLOCK_SKEW) return false;
  let topicSeen = false;
  let tagChars = 0;
  for (const tag of ev.tags) {
    if (!Array.isArray(tag) || !tag.length || tag.length > NOSTR_MAX_TAG_FIELDS) return false;
    for (const field of tag) {
      if (typeof field !== 'string') return false;
      tagChars += field.length;
      if (tagChars > NOSTR_MAX_TAG_TEXT) return false;
    }
    if (tag[0] === NOSTR_TOPIC_TAG && tag[1] === expectedTopic) topicSeen = true;
  }
  return topicSeen;
}

function verifyNostrEvent(mod, ev, expectedTopic) {
  try {
    // All fail-fast gates (kind/topic/time/tags/envelope) run before the
    // event-id hash; only a fully eligible event pays Schnorr verification.
    if (!nostrEventEligible(ev, expectedTopic)) return null;
    // Require canonical, lowercase, fixed-width hex before any crypto work.
    if (typeof ev.id !== 'string' || !HEX64.test(ev.id) ||
      typeof ev.pubkey !== 'string' || !HEX64.test(ev.pubkey) ||
      typeof ev.sig !== 'string' || !HEX128.test(ev.sig)) return null;
    const id = hexToBytes(ev.id);
    const pubBytes = hexToBytes(ev.pubkey);
    const sig = hexToBytes(ev.sig);
    const idCheck = nostrEventId(mod, { pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content });
    if (!idCheck || !bytesEqual(idCheck, id)) return null;
    return { topic: expectedTopic, id, sig, pubBytes, content: ev.content };
  } catch { return null; }
}

function openNostr({ url, topic, onReady, onMessage, onClose }) {
  let ws = null;
  let closed = false;
  let closeFired = false;
  let mod = null;
  let keyPair = null;
  let subId = null;
  let ready = false;
  let pubHex = null; // our own pubkey: relay echoes of our events are dropped cheaply
  const verifiedIds = new Map(); // positively verified event ids only (bounded; no negative cache)
  let verifyWindowStart = 0;
  let verifyWindowUsed = 0;
  const fireClose = () => { if (!closeFired && !closed) { closeFired = true; try { ws?.close(); } catch {} safeCall(onClose); } };
  try { ws = new WebSocket(url); } catch { fireClose(); return { send: () => false, close() {} }; }
  ws.onopen = async () => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    try {
      const [curves, hashes, utils] = await loadNoble();
      mod = { schnorr: curves.schnorr, sha256: hashes.sha256, randomBytes: utils.randomBytes };
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      keyPair = nostrKeyPair(mod);
      pubHex = bytesToHex(keyPair.pub);
    } catch { fireClose(); return; }
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    subId = 'v-' + bytesToHex(mod.randomBytes(6));
    // NIP-01: REQ only. EOSE confirms the subscription is usable before any hello traffic.
    ws.send(JSON.stringify(['REQ', subId, { kinds: [NOSTR_EPHEMERAL_KIND_BASE], ['#t']: [topic], limit: 0 }]));
  };
  ws.onmessage = (msg) => {
    if (closed || !mod || !msg || typeof msg.data !== 'string' || msg.data.length > MAX_EVENT_BODY) return;
    let arr;
    try { arr = JSON.parse(msg.data); } catch { return; }
    if (!Array.isArray(arr)) return;
    if (arr[0] === 'EOSE' && arr[1] === subId && !ready) { ready = true; safeCall(onReady); return; }
    if (arr[0] === 'EVENT' && arr[1] === subId) {
      const ev = arr[2];
      // Cheap eligibility BEFORE hashing or Schnorr: drop our own relay echo,
      // malformed/oversized tags and stale/future events at O(1)/O(tags) cost.
      if (!ev || typeof ev !== 'object' || ev.pubkey === pubHex) return;
      if (!nostrEventEligible(ev, topic)) return;
      // A positively verified event is delivered once; a duplicate id costs
      // no second verification. Only successful verifications enter the cache
      // (a failed event can never poison it).
      if (typeof ev.id === 'string' && verifiedIds.has(ev.id)) return;
      const now = Date.now();
      if (now < verifyWindowStart || now - verifyWindowStart >= NOSTR_VERIFY_WINDOW_MS) {
        verifyWindowStart = now;
        verifyWindowUsed = 0;
      }
      // Small per-socket verification budget: a flood beyond this window is
      // dropped rather than verified. Legitimate handshake/chat fanout is far
      // below the budget; the app's own publish cadence is unchanged.
      if (verifyWindowUsed >= NOSTR_VERIFY_BUDGET) return;
      verifyWindowUsed++;
      const parsed = verifyNostrEvent(mod, ev, topic);
      if (!parsed || !mod.schnorr.verify(parsed.sig, parsed.id, parsed.pubBytes)) return;
      if (typeof ev.id === 'string') {
        verifiedIds.delete(ev.id);
        if (verifiedIds.size >= NOSTR_VERIFIED_ID_MAX) verifiedIds.delete(verifiedIds.keys().next().value);
        verifiedIds.set(ev.id, now);
      }
      safeCall(onMessage, parsed.content);
    }
    if (arr[0] === 'CLOSED' && arr[1] === subId) {
      // Relay closed OUR subscription specifically — not usable; treat as failure (once).
      fireClose();
    }
    // OK and NOTICE carry no reliable delivery semantics here; neither disconnects.
  };
  ws.onerror = () => fireClose();
  ws.onclose = () => fireClose();
  return {
    send(payloadString) {
      if (closed || !ws || ws.readyState !== WebSocket.OPEN || !ready || !mod || !keyPair) return false;
      const content = String(payloadString ?? '');
      if (!content.length || content.length > MAX_EVENT_BODY) return false; // never truncate
      const ev = {
        pubkey: bytesToHex(keyPair.pub),
        created_at: nowSeconds(),
        kind: NOSTR_EPHEMERAL_KIND_BASE,
        tags: [[NOSTR_TOPIC_TAG, topic]],
        content,
      };
      const signed = nostrSign(mod, keyPair.priv, ev);
      try { ws.send(JSON.stringify(['EVENT', signed])); return true; } catch { return false; }
    },
    close() { closed = true; try { ws?.close(); } catch {} },
  };
}

// ---------- createSignalRoom ----------

const HKDF_INFO_TOPIC = new TextEncoder().encode('v-donz-si/signal-topic/v1');
const HKDF_INFO_KEY = new TextEncoder().encode('v-donz-si/signal-key/v1');

async function deriveRoomMaterial(normalizedRoomId) {
  const ikm = await crypto.subtle.digest('SHA-256', utf8Encoder.encode('v-donz-si/room/' + normalizedRoomId));
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const topicBits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: HKDF_INFO_TOPIC }, key, 128);
  const keyBits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: HKDF_INFO_KEY }, key, 128);
  return { topicSuffix: new Uint8Array(topicBits), roomKey: keyBits };
}

export async function createSignalRoom(normalizedRoomId) {
  if (typeof normalizedRoomId !== 'string' || !normalizedRoomId.length) throw new Error('normalizedRoomId required');
  const { topicSuffix, roomKey } = await deriveRoomMaterial(normalizedRoomId);
  const topic = TOPIC_PREFIX + [...topicSuffix].map(b => b.toString(16).padStart(2, '0')).join('');
  const aesKey = await crypto.subtle.importKey('raw', roomKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    topic,
    async seal(value) {
      // 48 KiB is the ENCODED (base64url) budget: 49152 * 3/4 = 36864 binary
      // bytes, minus 12B IV + 16B GCM tag = 36836-byte plaintext cap. Bound
      // the JSON plaintext bytes BEFORE WebCrypto so an oversized value
      // throws before encrypt work instead of failing the final length check.
      const serialized = JSON.stringify(value);
      if (serialized.length > MAX_ENVELOPE_PLAINTEXT_BYTES) throw new Error('sealed payload exceeds envelope bound');
      const plaintext = utf8Encoder.encode(serialized);
      if (plaintext.byteLength > MAX_ENVELOPE_PLAINTEXT_BYTES) throw new Error('sealed payload exceeds envelope bound');
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext));
      const envelope = new Uint8Array(nonce.length + ct.length);
      envelope.set(nonce); envelope.set(ct, nonce.length);
      const out = encodeBase64Url(envelope);
      if (out.length > MAX_ENVELOPE) throw new Error('sealed payload exceeds envelope bound');
      return out;
    },
    async open(payloadString) {
      // Bounded authenticated payloads only: strict base64url grammar + size
      // bound BEFORE decode (single O(n) scan via the shared gate).
      if (!isSealedEnvelope(payloadString, true)) throw new Error('envelope bound or grammar invalid');
      const env = decodeBase64Url(payloadString);
      if (env.length <= 12 + 16 || env.length > MAX_ENVELOPE_BYTES) throw new Error('envelope bound exceeded'); // 12B nonce + 16B GCM tag minimum
      const nonce = env.slice(0, 12);
      const ct = env.slice(12);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aesKey, ct);
      return JSON.parse(utf8Decoder.decode(pt));
    },
  };
}

// ---------- signalQrDataUrl ----------

export async function signalQrDataUrl(text) {
  if (typeof text !== 'string' || !text.length) throw new Error('QR payload required');
  const qrcode = (await import('./vendor/qrcode-generator/qrcode.js')).default;
  // L (maximum byte capacity, 2953 at v40) so a full loopback SDP offer/answer (~2346 ASCII
  // chars, past the v40-M 2331 limit) still fits digitally. Exact pre-import length guard:
  // reject >2953 UTF-8 bytes before paying the vendor import; make() still guards overflow.
  const byteLen = new TextEncoder().encode(text).length;
  if (byteLen > 2953) throw new Error('QR payload too long');
  const qr = qrcode(0, 'L');
  qr.addData(text);
  try { qr.make(); } catch { throw new Error('QR payload too long'); }
  const count = qr.getModuleCount();
  const scale = 4, margin = 4;
  const size = (count + margin * 2) * scale;
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000';
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) {
    if (qr.isDark(r, c)) ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
  }
  return canvas.toDataURL('image/png');
}
