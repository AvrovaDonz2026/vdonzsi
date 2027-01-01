// Same-origin postMessage data only. Callers must also verify origin, source
// and the registered frame: a payload is not authority over a room.
import { ROOM_MODES, SIGNAL_METHODS } from './room-links.js';

export const SHELL_MSG = Object.freeze({
  READY: 'vds-room-ready',
  UNREAD: 'vds-room-unread',
  PREVIEW: 'vds-room-preview',
  DRAFT: 'vds-room-draft',
  LEAVE: 'vds-room-leave',
  VISIBLE: 'vds-room-visible',
  READ: 'vds-room-read',
  COVERED: 'vds-room-covered',
  SESSION: 'vds-room-session',
  APPLY_NODES: 'vds-signal-apply',
  CAPABILITY: 'vds-room-capability',
  APPLY_RESULT: 'vds-signal-apply-result',
});

// Closed shapes: in particular, DRAFT must never carry draft contents.
const flag = value => typeof value === 'boolean';
const counter = value => Number.isSafeInteger(value) && value >= 0;
const token = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,96}$/.test(value);
const applyReason = value => ['applied', 'unsupported', 'stale', 'busy', 'failed', 'switched'].includes(value);
function preview(text) {
  // truncateText adds a trailing ellipsis only when over 80 code points.
  if (typeof text !== 'string' || text.length > 161) return false;
  let length = 0;
  for (const _ of text) if (++length > 81) return false;
  return length <= 80 || text.endsWith('…');
}
const reports = {
  [SHELL_MSG.READY]: {
    roomId: id => typeof id === 'string' && id.length > 0,
    mode: value => ROOM_MODES.includes(value),
    signal: value => SIGNAL_METHODS.includes(value),
  },
  [SHELL_MSG.UNREAD]: { count: counter },
  [SHELL_MSG.PREVIEW]: { text: preview, ts: counter },
  [SHELL_MSG.DRAFT]: { draft: flag },
  [SHELL_MSG.LEAVE]: {},
  [SHELL_MSG.CAPABILITY]: { roomId: id => typeof id === 'string' && id.length > 0, epoch: counter, apply: flag },
  [SHELL_MSG.APPLY_RESULT]: { epoch: counter, requestId: token, ok: flag, reason: applyReason },
};
const commands = {
  [SHELL_MSG.VISIBLE]: { visible: flag },
  [SHELL_MSG.COVERED]: { covered: flag },
  [SHELL_MSG.READ]: {},
  [SHELL_MSG.LEAVE]: {},
  [SHELL_MSG.SESSION]: { epoch: counter },
  [SHELL_MSG.APPLY_NODES]: { epoch: counter, requestId: token },
};
function matches(data, types) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, 'type')
    || typeof data.type !== 'string' || !Object.hasOwn(types, data.type)) return false;
  const versioned = Object.hasOwn(data, 'v');
  if (versioned && data.v !== 1) return false;
  const fields = types[data.type];
  let count = versioned ? 2 : 1;
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(data, key) || !fields[key](data[key])) return false;
    count++;
  }
  return Object.keys(data).length === count;
}
export function isRoomReport(data) { return matches(data, reports); }
export function isRoomCommand(data) { return matches(data, commands); }
