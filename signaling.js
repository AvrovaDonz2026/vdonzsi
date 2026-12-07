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
const loadMqtt = () => (mqttLoad ??= import('./vendor/mqtt.esm.js'));
const loadNoble = () => (nobleLoad ??= Promise.all([
  import('./vendor/noble/curves/secp256k1.js'),
  import('./vendor/noble/hashes/sha2.js'),
  import('./vendor/noble/hashes/utils.js'),
]));

// Operator-documented public nodes (see README for provenance). Small explicit list;
// availability is never guaranteed and callers must treat each entry as best-effort.
// Every entry below was probe-checked for WSS protocol forwarding before inclusion.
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
const MAX_ENVELOPE = 48 * 1024;   // sealed AES-GCM envelope base64url bound before signaling.

function nowSeconds() { return Math.floor(Date.now() / 1000); }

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
      });
    } catch { fireClose(); return; }
    client.on('connect', () => {
      if (closed) { client.end(true); return; }
      // Ready only after a successful SUBACK (granted QoS != 0x80) for the requested topic.
      client.subscribe(topic, { qos: 0 }, (err, granted) => {
        if (closed) { client.end(true); return; }
        const ok = !err && Array.isArray(granted) && granted.length === 1 && granted[0] !== 0x80;
        if (!ok) { client.end(true); fireClose(); return; }
        ready = true;
        safeCall(onReady);
      });
    });
    client.on('message', (_t, payload) => {
      if (closed) return;
      safeCall(onMessage, new TextDecoder().decode(payload));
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

function isEphemeralKind(kind) { return Number.isInteger(kind) && kind >= 20000 && kind < 30000; }

const bytesToHex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const hexToBytes = h => { if (typeof h !== 'string' || h.length % 2) return null; const out = new Uint8Array(h.length / 2); for (let i = 0; i < out.length; i++) { const v = parseInt(h.slice(i * 2, i * 2 + 2), 16); if (Number.isNaN(v)) return null; out[i] = v; } return out; };

function nostrKeyPair(mod) {
  const priv = mod.randomBytes(32);
  const pub = mod.schnorr.getPublicKey(priv);
  return { priv, pub };
}

function nostrEventId(mod, ev) {
  const serialized = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
  return mod.sha256(new TextEncoder().encode(serialized));
}

function nostrSign(mod, priv, ev) {
  const id = mod.sha256(new TextEncoder().encode(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])));
  return { ...ev, id: bytesToHex(id), sig: bytesToHex(mod.schnorr.sign(id, priv)) };
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

function verifyNostrEvent(mod, ev) {
  try {
    if (!ev || typeof ev !== 'object') return null;
    const kind = ev.kind;
    if (!isEphemeralKind(kind)) return null;
    if (typeof ev.content !== 'string' || ev.content.length > MAX_EVENT_BODY) return null;
    if (!Array.isArray(ev.tags)) return null;
    if (typeof ev.created_at !== 'number' || !Number.isFinite(ev.created_at)) return null;
    const topicTag = ev.tags.find(t => Array.isArray(t) && t[0] === NOSTR_TOPIC_TAG && typeof t[1] === 'string');
    if (!topicTag) return null;
    // Strictly lowercase hex, fixed sizes, before any crypto work.
    if (!HEX64.test(ev.id) || !HEX64.test(ev.pubkey) || !HEX128.test(ev.sig)) return null;
    const idCheck = nostrEventId(mod, { pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content });
    if (!idCheck || bytesToHex(idCheck) !== ev.id) return null;
    const id = hexToBytes(ev.id);
    const pubBytes = hexToBytes(ev.pubkey);
    const sig = hexToBytes(ev.sig);
    return { topic: topicTag[1], id, sig, pubBytes, content: ev.content };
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
  const fireClose = () => { if (!closeFired && !closed) { closeFired = true; try { ws?.close(); } catch {} safeCall(onClose); } };
  try { ws = new WebSocket(url); } catch { fireClose(); return { send: () => false, close() {} }; }
  ws.onopen = async () => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    try {
      const [curves, hashes, utils] = await loadNoble();
      mod = { schnorr: curves.schnorr, sha256: hashes.sha256, randomBytes: utils.randomBytes };
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      keyPair = nostrKeyPair(mod);
    } catch { fireClose(); return; }
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    subId = 'v-' + bytesToHex(mod.randomBytes(6));
    // NIP-01: REQ only. EOSE confirms the subscription is usable before any hello traffic.
    ws.send(JSON.stringify(['REQ', subId, { kinds: [NOSTR_EPHEMERAL_KIND_BASE], ['#t']: [topic], limit: 0 }]));
  };
  ws.onmessage = (msg) => {
    if (closed || !mod) return;
    let arr;
    try { arr = JSON.parse(msg.data); } catch { return; }
    if (!Array.isArray(arr)) return;
    const [type, ...rest] = arr;
    if (type === 'EOSE' && rest[0] === subId && !ready) { ready = true; safeCall(onReady); return; }
    if (type === 'EVENT' && rest[0] === subId) {
      const ev = rest[1];
      const parsed = verifyNostrEvent(mod, ev);
      if (!parsed) return;
      if (parsed.topic !== topic) return;
      if (!mod.schnorr.verify(parsed.sig, parsed.id, parsed.pubBytes)) return;
      safeCall(onMessage, parsed.content);
    }
    if (type === 'CLOSED' && rest[0] === subId) {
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
  const enc = new TextEncoder();
  const ikm = await crypto.subtle.digest('SHA-256', enc.encode('v-donz-si/room/' + normalizedRoomId));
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
  let listener = null;
  return {
    topic,
    async seal(value) {
      const plaintext = new TextEncoder().encode(JSON.stringify(value));
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext));
      const envelope = new Uint8Array(nonce.length + ct.length);
      envelope.set(nonce); envelope.set(ct, nonce.length);
      const out = encodeBase64Url(envelope);
      if (out.length > MAX_ENVELOPE) throw new Error('sealed payload exceeds envelope bound');
      return out;
    },
    async open(payloadString) {
      if (typeof payloadString !== 'string' || !payloadString.length) throw new Error('empty payload');
      // Bounded authenticated payloads only: strict base64url grammar + size bound BEFORE decode.
      if (payloadString.length > Math.ceil((MAX_ENVELOPE + 11) * 4 / 3)) throw new Error('envelope bound exceeded');
      if (!/^[A-Za-z0-9_-]+$/.test(payloadString)) throw new Error('envelope grammar invalid');
      const env = decodeBase64Url(payloadString);
      if (env.length <= 12 + 16 || env.length > MAX_ENVELOPE) throw new Error('envelope bound exceeded'); // 12B nonce + 16B GCM tag minimum
      const nonce = env.slice(0, 12);
      const ct = env.slice(12);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aesKey, ct);
      return JSON.parse(new TextDecoder().decode(pt));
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
