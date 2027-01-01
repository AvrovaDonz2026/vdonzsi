import test from 'node:test';
import assert from 'node:assert/strict';
import { SHELL_MSG, isRoomCommand, isRoomReport } from '../shell-protocol.js';

const report = (type, fields = {}) => ({ type, ...fields });
const command = (type, fields = {}) => ({ type, ...fields });

const roomReady = {
  type: SHELL_MSG.READY,
  roomId: 'protocol-room',
  mode: 'file',
  signal: 'auto',
};

test('valid room reports accept the versionless and v1 wire forms', () => {
  assert.equal(isRoomReport(roomReady), true);
  assert.equal(isRoomReport({ ...roomReady, v: 1 }), true);
  assert.equal(isRoomReport(report(SHELL_MSG.UNREAD, { count: 0 })), true);
  assert.equal(isRoomReport(report(SHELL_MSG.UNREAD, { count: 17, v: 1 })), true);
  assert.equal(isRoomReport(report(SHELL_MSG.PREVIEW, { text: 'latest', ts: 1700000000000 })), true);
  // The engine sends this exact frame after deleting/clearing its latest
  // record; an empty text and zero timestamp are not a missing preview.
  assert.equal(isRoomReport(report(SHELL_MSG.PREVIEW, { text: '', ts: 0 })), true);
  assert.equal(isRoomReport(report(SHELL_MSG.DRAFT, { draft: false })), true);
  assert.equal(isRoomReport(report(SHELL_MSG.LEAVE)), true);
  assert.equal(isRoomReport(report(SHELL_MSG.CAPABILITY, { roomId: 'protocol-room', epoch: 7, apply: true })), true);
  assert.equal(isRoomReport(report(SHELL_MSG.APPLY_RESULT, { epoch: 7, requestId: 'apply-1', ok: true, reason: 'applied' })), true);
  assert.equal(isRoomReport(report(SHELL_MSG.APPLY_RESULT, { epoch: 7, requestId: 'apply-1', ok: false, reason: 'switched' })), true);
});

test('valid room commands cover visibility, mobile cover, and read clearing', () => {
  assert.equal(isRoomCommand(command(SHELL_MSG.VISIBLE, { visible: true })), true);
  assert.equal(isRoomCommand(command(SHELL_MSG.VISIBLE, { visible: false, v: 1 })), true);
  assert.equal(isRoomCommand(command(SHELL_MSG.COVERED, { covered: true })), true);
  assert.equal(isRoomCommand(command(SHELL_MSG.COVERED, { covered: false })), true);
  assert.equal(isRoomCommand(command(SHELL_MSG.READ)), true);
  assert.equal(isRoomCommand(command(SHELL_MSG.READ, { v: 1 })), true);
  // LEAVE is the one lifecycle frame valid in both directions: the parent
  // requests a graceful leave and the frame acknowledges it.
  assert.equal(isRoomCommand(command(SHELL_MSG.LEAVE)), true);
  assert.equal(isRoomCommand(command(SHELL_MSG.SESSION, { epoch: 7 })), true);
  assert.equal(isRoomCommand(command(SHELL_MSG.APPLY_NODES, { epoch: 7, requestId: 'apply-1' })), true);
});

test('reports and commands are direction-specific except LEAVE', () => {
  assert.equal(isRoomReport(command(SHELL_MSG.VISIBLE, { visible: true })), false);
  assert.equal(isRoomReport(command(SHELL_MSG.COVERED, { covered: false })), false);
  assert.equal(isRoomReport(command(SHELL_MSG.READ)), false);
  assert.equal(isRoomCommand(roomReady), false);
  assert.equal(isRoomCommand(report(SHELL_MSG.UNREAD, { count: 1 })), false);
  assert.equal(isRoomCommand(report(SHELL_MSG.LEAVE)), true);
});

test('malformed envelopes, arrays, and wrong versions are rejected without coercion', () => {
  const malformed = [
    null,
    [],
    [roomReady],
    { ...roomReady, v: '1' },
    { ...roomReady, v: 0 },
    { ...roomReady, v: true },
    { ...roomReady, type: ['vds-room-ready'] },
    { ...roomReady, roomId: ['protocol-room'] },
    { ...roomReady, mode: new String('file') },
    { ...roomReady, signal: 'AUTO' },
    { type: SHELL_MSG.READY, roomId: 'x', mode: 'file' },
    { type: SHELL_MSG.UNREAD, count: '1' },
    { type: SHELL_MSG.UNREAD, count: true },
    { type: SHELL_MSG.PREVIEW, text: 'x', ts: '1700000000000' },
    { type: SHELL_MSG.DRAFT, draft: 0 },
    { type: SHELL_MSG.VISIBLE, visible: 1 },
    { type: SHELL_MSG.COVERED, covered: null },
    { type: SHELL_MSG.READ, extra: true },
  ];
  for (const value of malformed) {
    assert.equal(isRoomReport(value), false, `accepted malformed report: ${JSON.stringify(value)}`);
    assert.equal(isRoomCommand(value), false, `accepted malformed command: ${JSON.stringify(value)}`);
  }
  assert.equal(isRoomReport({ ...roomReady, extra: true }), false);
  assert.equal(isRoomCommand({ type: SHELL_MSG.VISIBLE, visible: true, extra: true }), false);
  assert.equal(isRoomCommand({ type: SHELL_MSG.VISIBLE, visible: true, v: '1' }), false);
  assert.equal(isRoomCommand({ type: SHELL_MSG.LEAVE, v: 0 }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.CAPABILITY, roomId: 'x', epoch: 1, apply: true, extra: 1 }), false);
  assert.equal(isRoomCommand({ type: SHELL_MSG.APPLY_NODES, epoch: 1, requestId: 'bad id' }), false);
  assert.equal(isRoomCommand({ type: SHELL_MSG.APPLY_NODES, epoch: -1, requestId: 'apply-1' }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.APPLY_RESULT, epoch: 1, requestId: 'apply-1', ok: false, reason: 'oops' }), false);
});

test('required fields and bounded values protect unread and preview state', () => {
  assert.equal(isRoomReport({ type: SHELL_MSG.UNREAD }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.UNREAD, count: -1 }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.UNREAD, count: 1.5 }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.UNREAD, count: Number.NaN }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.UNREAD, count: Number.POSITIVE_INFINITY }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.UNREAD, count: Number.MAX_SAFE_INTEGER + 1 }), false);

  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: '', ts: 1 }), true);
  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: 'x', ts: 0 }), true);
  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: 'x', ts: -1 }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: 'x', ts: 1.25 }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: 'x', ts: Number.NaN }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: 'x'.repeat(82), ts: 1 }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: '😀'.repeat(81), ts: 1 }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.PREVIEW, text: '😀'.repeat(80) + '…', ts: 1 }), true);
});

test('READY validates room identity and route enums', () => {
  assert.equal(isRoomReport({ ...roomReady, roomId: '' }), false);
  assert.equal(isRoomReport({ type: SHELL_MSG.DRAFT, draft: true, text: 'private' }), false);
  assert.equal(isRoomCommand({ type: SHELL_MSG.READ, visible: true }), false);
  assert.equal(isRoomReport({ ...roomReady, mode: 'chat' }), false);
  assert.equal(isRoomReport({ ...roomReady, signal: 'websocket' }), false);
  assert.equal(isRoomReport({ ...roomReady, mode: ['file'] }), false);
  assert.equal(isRoomReport({ ...roomReady, signal: ['auto'] }), false);
});
