import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCtrlFrame, encodeCtrlFrame } from '../ctrl-protocol.js';
import { encodeFilePacket, readFileFrameHeader, readFileFramePayload, validFileGeometry } from '../file-transfer.js';

const from = '00000001-1111-4111-8111-111111111111';
const direct = { direct: true };
const message = { type: 'chat-message', v: 1, id: 'c_1', from, kind: 'text', name: '', text: '你好', ts: 1 };
const parse = (m, options) => decodeCtrlFrame(JSON.stringify(m), options);

test('legacy v1 presence and minimal ACKs interoperate without upgrading unknown versions', () => {
  assert.deepEqual(decodeCtrlFrame('{"type":"chat-hello"}'), { type: 'chat-hello' });
  assert.equal(encodeCtrlFrame({ type: 'chat-read-ack', v: 1, id: 'c_1' }), '{"type":"chat-read-ack","v":1,"id":"c_1"}');
  for (const v of ['1', 0, 2, null, false]) {
    assert.equal(parse({ type: 'peer-leave', v }), null);
    assert.equal(parse({ ...message, v }), null);
  }
  assert.equal(parse({ ...message, v: undefined }), null);
  assert.equal(parse({ type: 'chat-read-ack', id: 'c_1' }), null);
  assert.equal(parse({ type: 'chat-sync-request', rid: 'r'.repeat(32) }), null);
  assert.equal(parse({ type: 'chat-history', rid: 'r'.repeat(32), batch: [], done: true }).done, true);
  assert.equal(parse({ ...message, future: 'extra' }).text, '你好');
});

test('invalid frames cannot mutate presence, mute, quality or receipt state', () => {
  for (const text of [null, new Uint8Array(4), '{', '[]', 'null', 'true', '"x"', '{"type":"constructor"}', '{"type":"__proto__"}']) {
    assert.equal(decodeCtrlFrame(text), null);
  }
  for (const m of [
    { type: 'media-state', active: 'false' }, { type: 'voice-state', state: 'unknown' },
    { type: 'voice-answer', sdp: 'v=0' }, { type: 'display-name', name: 7 },
    { type: 'viewer-quality-request', requestId: 1, resolution: 'auto', bitrateKbps: -1 },
    { type: 'chat-read-request', v: 1, ids: ['c_1', null] },
    { type: 'chat-read-request', v: 1, ids: Array(201).fill('c_1') },
    { type: 'chat-history', rid: 'r'.repeat(32), batch: Array(51).fill({}) },
    { type: 'file-accept', seq: 0 }, { type: 'file-done-ack', seq: 2 ** 32 },
    { type: 'file-pc-ice', candidate: { candidate: 'a', sdpMLineIndex: -1 } },
  ]) {
    assert.equal(parse(m), null);
    assert.throws(() => encodeCtrlFrame(m), TypeError);
  }
});

test('control frame, SDP and Unicode message limits use distinct units', () => {
  const prefix = '{"type":"dc-ping"}';
  assert.equal(decodeCtrlFrame(prefix.padEnd(262144)).type, 'dc-ping');
  assert.equal(decodeCtrlFrame(prefix.padEnd(262145)), null);
  assert.throws(() => encodeCtrlFrame({ type: 'dc-ping', extra: 'x'.repeat(262144) }), RangeError);
  const offer = { type: 'file-pc-offer', sup: 'fa1', sdp: 's'.repeat(131072) };
  assert.equal(parse(offer).sup, 'fa1');
  assert.equal(parse({ ...offer, sdp: offer.sdp + 's' }), null);
  const text = '\u{20000}'.repeat(2000);
  assert.equal(parse({ ...message, text }).text, text);
  assert.equal(parse({ ...message, text: text + 'x' }), null);
});

test('direct recovery requires a versioned exchange for both native transports', () => {
  const offer = { type: 'direct-probe', v: 1, phase: 'offer', attemptId: 'p1', sdp: 'main', fileSdp: 'lanes' };
  for (const phase of ['offer', 'answer']) {
    const frame = { ...offer, phase };
    assert.deepEqual(decodeCtrlFrame(encodeCtrlFrame(frame)), frame);
  }
  for (const invalid of [{ v: undefined }, { phase: 'commit' }, { attemptId: '' },
    { attemptId: 'x'.repeat(33) }, { sdp: '' }, { fileSdp: null }, { fileSdp: 's'.repeat(131073) }]) {
    assert.equal(parse({ ...offer, ...invalid }), null);
  }
});

test('one-hop management is direct-only, with nested SDP or ICE, never both', () => {
  const signal = { type: 'bridge-route-signal', routeId: 'br_test123', v: 1, from };
  const sdp = { type: 'answer', sdp: 'v=0\r\n' };
  const candidate = { candidate: 'candidate:1', sdpMid: '0' };
  for (const m of [{ ...signal, sdp }, { ...signal, candidate }, { type: 'bridge-cap', sup: 'bp1', neighbors: [] }]) {
    assert.equal(parse(m), null);
    assert.throws(() => encodeCtrlFrame(m), TypeError);
    assert.deepEqual(decodeCtrlFrame(encodeCtrlFrame(m, direct), direct), m);
  }
  assert.equal(parse({ ...signal, sdp, candidate }, direct), null);
  assert.equal(parse({ ...signal, sdp: 'v=0' }, direct), null);
  assert.equal(parse({ ...signal, sdp, routeId: '../test/route' }, direct), null);
  assert.equal(parse({ type: 'file-pc-answer', sdp }, direct), null);
  assert.equal(parse({ ...signal, candidate: { candidate: 'x'.repeat(2049) } }, direct), null);
});

test('fa1 still receives rejectable metadata; binary header remains little-endian', () => {
  const m = parse({ type: 'file-meta', seq: 7, totalChunks: 0, size: 12, name: 'a' });
  assert.equal(validFileGeometry(m.seq, m.size, m.totalChunks), false);
  assert.equal(encodeCtrlFrame({ type: 'file-reject', seq: m.seq }), '{"type":"file-reject","seq":7}');
  const packet = encodeFilePacket(0x12345678, 1, new Uint8Array([0x61]));
  assert.deepEqual([...new Uint8Array(packet)], [0x78, 0x56, 0x34, 0x12, 1, 0, 0, 0, 0x61]);
  const header = readFileFrameHeader(packet);
  assert.equal(readFileFramePayload(packet, header, 65538, 2), null);
  assert.equal(readFileFramePayload(packet, header, 65537, 2)[0], 0x61);
});
