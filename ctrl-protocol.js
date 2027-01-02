// Ordered WebRTC ctrl channel, v1. Only transport-independent checks belong
// here. The receiving session still owns identity, capabilities and ordering.
export const CTRL_VERSION = 1;
export const MAX_SIGNAL_FRAME_CHARS = 256 * 1024;
export const MAX_SDP_CHARS = 128 * 1024;
export const MAX_CANDIDATE_CHARS = 2048;
export const CHAT_TEXT_MAX_CODEPOINTS = 2000;
export const CHAT_NAME_MAX_CODEPOINTS = 24;
export const CHAT_SYNC_BATCH_MAX_RECORDS = 50;
export const CHAT_RETENTION_MAX_RECORDS = 200;
export const BRIDGE_MAX_DIRECT = 64;
export const BRIDGE_PROTOCOL = 'bp1';
export const FILE_ACCEPT_SUP = 'fa1';
export const FILE_CHANNEL_COUNT = 4;
export const PEER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TRACKER_PEER_RE = /^-VD0100-[A-HJ-NP-Za-km-z2-9]{12}$/;

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const token = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max;
const positive = n => Number.isSafeInteger(n) && n > 0;
const counter = n => Number.isSafeInteger(n) && n >= 0;
const voiceState = s => s === 'off' || s === 'live' || s === 'muted';
const resolutions = new Set(['auto', '3840x2160', '2560x1440', '1920x1080', '1280x720', '854x480']);
const bitrates = new Set([null, 1000, 2000, 4000, 10000, 20000, 35000, 50000]);
const results = new Set(['applied', 'pending', 'unsupported', 'rejected', 'partial']);

function boundedText(value, max) {
  if (typeof value !== 'string' || value.length > max * 2) return false;
  if (value.length <= max) return true;
  let length = 0;
  for (const _ of value) if (++length > max) return false;
  return true;
}

export function isPeerUuid(id) {
  return typeof id === 'string' && PEER_UUID_RE.test(id);
}
export function validPeerId(id) {
  return isPeerUuid(id) || (typeof id === 'string' && TRACKER_PEER_RE.test(id));
}
export function validSdp(sdp) {
  return token(sdp, MAX_SDP_CHARS);
}
export function validIceCandidate(c, allowEnd = false) {
  return record(c) && typeof c.candidate === 'string' && (allowEnd || c.candidate.length > 0)
    && c.candidate.length <= MAX_CANDIDATE_CHARS
    && (c.sdpMid == null || (typeof c.sdpMid === 'string' && c.sdpMid.length <= 64))
    && (c.sdpMLineIndex == null || (Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 65535))
    && (c.usernameFragment == null || (typeof c.usernameFragment === 'string' && c.usernameFragment.length <= 256));
}

const control = () => true;
const sdp = m => validSdp(m.sdp);
const voice = m => sdp(m) && token(m.attemptId, 128);
const file = m => positive(m.seq) && m.seq <= 0xffffffff;
const receipt = m => m.v === CTRL_VERSION && token(m.id, 80);
const edit = m => receipt(m) && validPeerId(m.from) && positive(m.ts) && boundedText(m.text, CHAT_TEXT_MAX_CODEPOINTS);
const sync = m => typeof m.rid === 'string' && m.rid.length === 32;
const request = m => m.v === CTRL_VERSION && sync(m)
  && (m.known === undefined || Array.isArray(m.known))
  && (m.knownAids === undefined || Array.isArray(m.knownAids))
  && (m.wantAids === undefined || Array.isArray(m.wantAids));

// A v1 extension may add fields, not reinterpret an existing field. Keep
// legacy frames without v readable; never infer v1 for versioned chat data.
const frames = {
  'dc-ping': control,
  'dc-pong': control,
  'peer-leave': control,
  'display-name-request': control,
  'display-name': m => typeof m.name === 'string' && (m.rev === undefined || counter(m.rev)),
  'display-name-ack': m => counter(m.rev),
  'device-info-request': control,
  'device-info': m => record(m.device),
  'device-info-ack': control,
  'media-state': m => typeof m.active === 'boolean',
  'renegotiate-offer': sdp,
  'renegotiate-answer': sdp,
  'direct-probe': m => m.v === CTRL_VERSION && (m.phase === 'offer' || m.phase === 'answer')
    && token(m.attemptId, 32) && validSdp(m.sdp) && validSdp(m.fileSdp),
  'viewer-quality-request': m => positive(m.requestId) && resolutions.has(m.resolution) && bitrates.has(m.bitrateKbps),
  'viewer-quality-result': m => positive(m.requestId) && results.has(m.status),
  'voice-state': m => voiceState(m.state),
  'voice-offer': voice,
  'voice-answer': voice,
  'voice-stop': control,
  'file-pc-offer': sdp,
  'file-pc-answer': sdp,
  'file-pc-reinit': control,
  'file-pc-ice': m => validIceCandidate(m.candidate, true),
  // Even malformed metadata with a usable seq must reach the receiver so
  // fa1 can issue file-reject instead of leaving the sender to time out.
  'file-meta': file,
  'file-accept': file,
  'file-reject': file,
  'file-done': file,
  'file-done-ack': file,
  'file-abort': file,
  'chat-hello': m => (m.voice === undefined || typeof m.voice === 'boolean')
    && (m.voiceState === undefined || voiceState(m.voiceState))
    && (m.resumed === undefined || typeof m.resumed === 'boolean'),
  'chat-message': m => edit(m) && m.kind === 'text' && boundedText(m.name, CHAT_NAME_MAX_CODEPOINTS),
  'chat-edit': edit,
  'chat-typing': m => m.v === CTRL_VERSION && validPeerId(m.from) && typeof m.on === 'boolean',
  'chat-reaction': m => receipt(m) && validPeerId(m.from) && token(m.emoji, 32) && (m.op === 'add' || m.op === 'remove'),
  'chat-delivery-ack': receipt,
  'chat-read-ack': receipt,
  'chat-read-request': m => m.v === CTRL_VERSION && Array.isArray(m.ids) && m.ids.length > 0
    && m.ids.length <= CHAT_RETENTION_MAX_RECORDS && m.ids.every(id => token(id, 80)),
  'chat-sync-request': request,
  'chat-sync-pull': request,
  'chat-sync-offer': m => sync(m) && counter(m.count),
  'chat-sync-cancel': sync,
  'chat-sync-cancel-ack': sync,
  'chat-history': m => sync(m) && Array.isArray(m.batch) && m.batch.length <= CHAT_SYNC_BATCH_MAX_RECORDS
    && (m.done === undefined || typeof m.done === 'boolean'),
};

// Route management is legal on a direct channel only. 'from' on an invite
// names the initiating endpoint, not the intermediary delivering the invite.
const route = m => typeof m.routeId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(m.routeId);
const bridgeFrames = {
  'bridge-cap': m => (m.sup === BRIDGE_PROTOCOL || (Array.isArray(m.sup) && m.sup.includes(BRIDGE_PROTOCOL)))
    && Array.isArray(m.neighbors) && m.neighbors.length <= BRIDGE_MAX_DIRECT,
  'bridge-route-request': m => route(m) && isPeerUuid(m.target),
  'bridge-route-invite': m => route(m) && isPeerUuid(m.from),
  'bridge-route-accepted': route,
  'bridge-route-ready': m => route(m) && (m.target === undefined || isPeerUuid(m.target)),
  'bridge-route-reject': route,
  'bridge-route-terminate': route,
  'bridge-route-signal': m => route(m) && (m.sdp === undefined ? validIceCandidate(m.candidate)
    : m.candidate === undefined && record(m.sdp) && (m.sdp.type === 'offer' || m.sdp.type === 'answer') && sdp(m.sdp)),
};
export const CTRL_TYPES = Object.freeze([...Object.keys(frames), ...Object.keys(bridgeFrames)]);

function accepts(m, direct) {
  if (!record(m) || typeof m.type !== 'string' || (m.v !== undefined && m.v !== CTRL_VERSION)) return false;
  if (Object.hasOwn(frames, m.type)) return (m.sdp === undefined || validSdp(m.sdp)) && frames[m.type](m);
  return direct === true && Object.hasOwn(bridgeFrames, m.type) && (m.from === undefined || isPeerUuid(m.from))
    && (m.via === undefined || isPeerUuid(m.via)) && (m.reason === undefined || typeof m.reason === 'string')
    && bridgeFrames[m.type](m);
}

// Incoming untrusted data is dropped, not coerced or echoed. Outgoing
// programmer errors throw before DataChannel.send, like JSON.stringify.
export function decodeCtrlFrame(text, options) {
  if (typeof text !== 'string' || text.length > MAX_SIGNAL_FRAME_CHARS) return null;
  let frame;
  try { frame = JSON.parse(text); } catch { return null; }
  return accepts(frame, options?.direct) ? frame : null;
}
export function encodeCtrlFrame(frame, options) {
  if (!accepts(frame, options?.direct)) throw new TypeError('Invalid ctrl frame');
  const text = JSON.stringify(frame);
  if (text.length > MAX_SIGNAL_FRAME_CHARS) throw new RangeError('Oversized ctrl frame');
  return text;
}
