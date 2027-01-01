// room-links.js — pure room-route and share-link helpers.
//
// Hash routes are intentionally kept compatible with app.js:
//   #file=<room>&signal=<method>
//   #push=<room>&signal=<method>
//   #view=<room>&clean=1&signal=<method>
// URL encoding uses encodeURIComponent on output and URLSearchParams on input,
// matching the legacy browser implementation (including '+' decoding).

import { normalizeRoomToken } from './manual-code.js';

export const ROOM_MODES = Object.freeze(['file', 'push', 'view']);
export const SIGNAL_METHODS = Object.freeze(['tracker', 'mqtt', 'nostr', 'manual', 'auto']);

function validSignal(value) {
  return SIGNAL_METHODS.includes(value) ? value : '';
}

/**
 * Parse a room hash without creating a room key.
 *
 * The route precedence is deliberately push, view, file: this is the same
 * precedence used by the legacy parser when malformed/mixed hashes are seen.
 * Empty room values stay empty so the caller can decide whether to generate a
 * key (or reject the route).
 */
export function parseRoomHash(hash = '') {
  const raw = String(hash ?? '').replace(/^#/, '');
  if (!raw) return { mode: 'home', roomId: '', clean: false, signal: '' };

  const params = new URLSearchParams(raw);
  const signal = validSignal(params.get('signal'));
  if (params.has('push')) {
    return {
      mode: 'push',
      roomId: normalizeRoomToken(params.get('push')),
      clean: false,
      signal,
    };
  }
  if (params.has('view')) {
    return {
      mode: 'view',
      roomId: normalizeRoomToken(params.get('view')),
      clean: params.get('clean') === '1',
      signal,
    };
  }
  if (params.has('file')) {
    return {
      mode: 'file',
      roomId: normalizeRoomToken(params.get('file')),
      clean: false,
      signal,
    };
  }
  return { mode: 'home', roomId: '', clean: false, signal };
}

/** Format one canonical room route, including its leading '#'. */
export function formatRoomHash({ mode, roomId, clean = false, signal = '' } = {}) {
  if (!ROOM_MODES.includes(mode)) return '#';

  const parts = [`${mode}=${encodeURIComponent(normalizeRoomToken(roomId))}`];
  // clean=1 only has route meaning for the view endpoint; app.js ignores it
  // for push/file and the formatter keeps that legacy behavior canonical.
  if (mode === 'view' && clean === true) parts.push('clean=1');
  const normalizedSignal = validSignal(signal);
  if (normalizedSignal) parts.push(`signal=${encodeURIComponent(normalizedSignal)}`);
  return `#${parts.join('&')}`;
}

function cleanBaseUrl(baseUrl) {
  // URL is deliberately used here, as app.js did, so origin/path/query
  // handling remains browser-compatible. A share URL never inherits a hash or
  // the shell-only embed query parameter.
  const url = new URL(String(baseUrl));
  url.hash = '';
  url.searchParams.delete('embed');
  return url.href;
}

/**
 * Build the four user-facing links for a room.
 *
 * Tracker remains the legacy default and is therefore omitted from shares;
 * non-tracker methods (including auto and manual) are explicit. `baseUrl` may
 * itself contain a hash (or ?embed=1 from a shell frame); both are removed.
 */
export function buildShareUrls(baseUrl, { roomId, signal = '' } = {}) {
  const base = cleanBaseUrl(baseUrl);
  const route = (mode, clean = false) => base + formatRoomHash({
    mode, roomId, clean, signal: signal === 'tracker' ? '' : signal,
  });
  return {
    chat: route('file'),
    push: route('push'),
    view: route('view'),
    obs: route('view', true),
  };
}
