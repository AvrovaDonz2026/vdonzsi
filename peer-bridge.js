// peer-bridge.js — one-hop RTC relay ("bridge") for peers whose direct RTC
// path failed but which share at least one online, directly connected member.
//
// SECURITY / PRIVACY CONTRACT (also surfaced by the app's privacy note):
//   This module never replaces or fakes WebRTC. Every media/file leg is a real
//   RTCPeerConnection created through the injected createPeerConnection().
//   Encryption is HOP-BY-HOP only: each endpoint's DTLS/SCTP runs to the
//   bridge browser, and the bridge terminates those RTC sessions, decrypts the
//   application frames/tracks/file chunks there, and re-encrypts them on the
//   other leg. The bridge can therefore read chat, control, file bytes, voice
//   and video passing through it. This is NOT end-to-end encryption between
//   the two bridged endpoint browsers. Both endpoints and the bridge remain
//   trusted room members; no custom cryptography or third-party service is
//   introduced.
//
//   Routing is one hop only (no multi-hop relay and no direct->bridge upgrade).
//   Default is always direct; only after the app reports no direct session and
//   a common directly-connected bridge is discovered for at least 4 seconds
//   does the lexicographically smaller endpoint initiate a route. Bridge
//   control frames use the existing direct ctrl channel (`bridge-*` JSON
//   frames) and never depend on public signaling.

import {
  BRIDGE_PROTOCOL as PROTO, CTRL_VERSION as PROTO_V, BRIDGE_MAX_DIRECT as MAX_DIRECT,
  FILE_CHANNEL_COUNT, MAX_SIGNAL_FRAME_CHARS, decodeCtrlFrame, encodeCtrlFrame,
  isPeerUuid, validSdp, validIceCandidate,
} from './ctrl-protocol.js';
import { FILE_CHUNK_SIZE, FILE_HEADER_SIZE, FILE_HIGH_WATERMARK, FILE_LOW_WATERMARK } from './file-transfer.js';

const MAX_ROUTES = 8;
const MAX_QUEUE_FRAMES = 64;
const MAX_CTRL_QUEUE_BYTES = 2 * 1024 * 1024;
const MAX_FILE_FRAME_BYTES = FILE_CHUNK_SIZE + FILE_HEADER_SIZE;
const MAX_FILE_QUEUE_FRAMES = 64;           // per direction/lane
const MAX_FILE_QUEUE_BYTES = 8 * 1024 * 1024; // per file generation (all lanes)
const MAX_FILE_HOLD_BYTES = 2 * 1024 * 1024;
const CTRL_HIGH_WATERMARK = 512 * 1024;
const CTRL_LOW_WATERMARK = 128 * 1024;
const ICE_QUEUE_MAX = 64;
const BRIDGE_WAIT_MS = 4000;
const FAILOVER_DELAY_MS = 350;
const RETRY_COOLDOWN_MS = 500;
const REQUEST_TIMEOUT_MS = 7000;
const INVITE_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 9000;
const FILE_READY_TIMEOUT_MS = 4000;
const FILE_REBUILD_SETTLE_MS = 120;
const VOICE_ICE_TIMEOUT_MS = 2800;
const MAX_PER_CANDIDATE_ATTEMPTS = 2;
const MAX_TOTAL_ATTEMPTS = 8;
// A route that remains connected for this window is a new recovery epoch, not
// another consecutive construction failure. The total-attempt cap still bounds
// the lifetime work done for one discovery observation.
const STABLE_ROUTE_WINDOW_MS = 4000;
const CAP_REFRESH_MS = 5000;
const MAX_DISCOVERY = 128;

function noop() {}

export class PeerBridge {
  constructor(opts) {
    const o = opts || {};
    this.localId = typeof o.localId === 'string' ? o.localId : '';
    this.createPeerConnection = typeof o.createPeerConnection === 'function'
      ? o.createPeerConnection
      : () => new RTCPeerConnection();
    this.sendFn = typeof o.send === 'function' ? o.send : () => false;
    this.onPeerFn = typeof o.onPeer === 'function' ? o.onPeer : noop;
    this.onCloseFn = typeof o.onClose === 'function' ? o.onClose : noop;
    this.onReadyFn = typeof o.onReady === 'function' ? o.onReady : noop;
    this.hasDirectFn = typeof o.hasDirect === 'function' ? o.hasDirect : () => false;

    this.closed = false;
    this.directOpen = new Set();
    this.caps = new Map();       // directPeerId -> { neighbors:Set<string> }
    this.support = new Set();    // directPeerIds that proved bridge protocol support
    this.routes = new Map();     // routeId -> endpoint or bridge route
    this.discovery = new Map();  // remotePeerId -> observation/attempt state
    this._capSeq = 0;
    this._capSignature = '';
    this._capTimer = null;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  // Called whenever the set of direct peers whose ctrl channel is OPEN changes.
  // Sends the full real direct set to every direct peer and re-evaluates bridge
  // discovery. A peer that is directly connected (or reported by hasDirect) is
  // never bridged.
  updatePeers(directOpenPeerIdsArray) {
    if (this.closed) return;
    const next = new Set();
    if (Array.isArray(directOpenPeerIdsArray)) {
      const valid = [];
      for (const raw of directOpenPeerIdsArray) {
        if (!isPeerUuid(raw) || raw === this.localId || valid.includes(raw)) continue;
        valid.push(raw);
        if (valid.length >= MAX_DIRECT) break;
      }
      valid.forEach((id) => next.add(id));
    }
    const prev = this.directOpen;
    const added = [];
    const removed = [];
    next.forEach((id) => { if (!prev.has(id)) added.push(id); });
    prev.forEach((id) => { if (!next.has(id)) removed.push(id); });
    this.directOpen = next;

    // Direct neighbours are no longer bridge candidates; a removed target that
    // had been directly connected gets a fresh 4s direct-first grace window.
    for (const id of removed) this._dropDiscovery(id);
    // Cap/support maps stay bounded to the CURRENT direct set: a cap that
    // arrived just before updatePeers (bootstrap) survives, orphaned caps do not.
    for (const id of Array.from(this.caps.keys())) if (!this.directOpen.has(id)) this.caps.delete(id);
    for (const id of Array.from(this.support)) if (!this.directOpen.has(id)) this.support.delete(id);
    for (const id of added) {
      this._dropDiscovery(id); // target became direct: cancel any pending bridge attempt
    }

    // Tear routes that depended on a removed direct peer. Snapshot first:
    // onClose/updatePeers callbacks may run synchronously and mutate routes.
    for (const route of Array.from(this.routes.values())) {
      if (route.closed || this.routes.get(route.routeId) !== route) continue;
      if (route.kind === 'endpoint') {
        if (removed.includes(route.via)) {
          this._failEndpointRoute(route, 'direct-gone', {
            notifyVia: false, callOnClose: true, rediscover: true
          });
        } else if (added.includes(route.remoteId)) {
          const retire = () => this._failEndpointRoute(route, 'direct-up', {
            notifyVia: true, callOnClose: false, rediscover: false
          });
          // In a live upgrade the low endpoint acknowledges first. Keep its
          // old leg until the high endpoint receives that ACK and retires the
          // route via the relay. Bound cleanup even if that notice is lost.
          if (route.state === 'active' && route.initiator) {
            this._setTimer(route.timers, retire, CONNECT_TIMEOUT_MS);
          } else retire();
        }
      } else if (route.kind === 'bridge') {
        if (removed.includes(route.lowId) || removed.includes(route.highId)) {
          this._terminateBridgeRoute(route, 'endpoint-gone');
        }
      }
    }

    this._broadcastCap();
    this._updateCapTimer();
    this._evaluateDiscovery();
  }

  // Called by Main for every decodeCtrlFrame-validated frame on a DIRECT
  // ctrl channel. Returns true iff the frame is a bridge-* frame (handled here
  // or safely ignored); false means the app should process it normally.
  handle(fromDirectPeerId, msgObject) {
    if (!msgObject || typeof msgObject !== 'object' || typeof msgObject.type !== 'string'
      || msgObject.type.slice(0, 7) !== 'bridge-') return false;
    if (this.closed) return true;
    try {
      if (!isPeerUuid(fromDirectPeerId)) return true;
      const isCap = msgObject.type === 'bridge-cap';
      if (!isCap && !this.directOpen.has(fromDirectPeerId)) return true;
      this._dispatchOuter(fromDirectPeerId, msgObject);
    } catch (_) {}
    return true;
  }

  // Destroys every route/timer/channel/PC. Sets closed first so synchronous
  // cleanup callbacks (onClose -> cleanupPeer -> updatePeers) are no-ops, while
  // best-effort route-terminate frames can still be sent through the injected
  // send() before the direct set is cleared. Deliberately does not invoke
  // onClose callbacks (the caller owns room/session cleanup and identity
  // guards); no callback from an old epoch can fire after close().
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this._capTimer) { clearInterval(this._capTimer); this._capTimer = null; }
    const direct = new Set(this.directOpen);
    const routes = Array.from(this.routes.values());
    // Best-effort shutdown notice while direct ctrl metadata is still present.
    for (const route of routes) {
      try {
        const frame = { type: 'bridge-route-terminate', v: PROTO_V, from: this.localId, routeId: route.routeId, reason: 'shutdown' };
        if (route.kind === 'endpoint') {
          if (direct.has(route.via)) this._rawSend(route.via, frame);
        } else if (route.kind === 'bridge') {
          if (direct.has(route.lowId)) this._rawSend(route.lowId, frame);
          if (direct.has(route.highId)) this._rawSend(route.highId, frame);
        }
      } catch (_) {}
    }
    for (const obs of this.discovery.values()) this._clearObsTimer(obs);
    this.discovery.clear();
    for (const route of routes) this._closeRouteSilently(route);
    this.routes.clear();
    this.caps.clear();
    this.support.clear();
    this.directOpen.clear();
  }

  // ---------------------------------------------------------------------------
  // Validation / small helpers
  // ---------------------------------------------------------------------------

  _randomRouteId() {
    const b = new Uint8Array(10);
    crypto.getRandomValues(b);
    let s = '';
    for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return 'br_' + s;
  }

  // Normalizes a wire candidate (candidate string <= 2 KiB, bounded fields).
  _normalizeCandidate(c) {
    if (!validIceCandidate(c)) return null;
    const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = c;
    return { candidate, sdpMid, sdpMLineIndex, usernameFragment };
  }

  _candidateFromEvent(evCandidate) {
    if (!evCandidate) return null;
    let json = null;
    try { json = typeof evCandidate.toJSON === 'function' ? evCandidate.toJSON() : evCandidate; } catch (_) { return null; }
    return this._normalizeCandidate(json);
  }

  _isDirect(peerId) {
    if (this.directOpen.has(peerId)) return true;
    try { return !!this.hasDirectFn(peerId); } catch (_) { return false; }
  }

  _rawSend(peerId, frame) {
    if (!isPeerUuid(peerId) || !frame) return false;
    try { return this.sendFn(peerId, frame) === true; } catch (_) { return false; }
  }

  _sendOuter(peerId, frame) {
    if (this.closed || !this.directOpen.has(peerId)) return false;
    return this._rawSend(peerId, frame);
  }

  // Timer registry helpers. Every timer in the module belongs to a Set that
  // close()/route teardown clears; cancellable waits resolve false on cancel.
  _setTimer(set, fn, ms, onCancel) {
    const entry = { id: null, cancelled: false, set, onCancel: onCancel || null };
    entry.id = setTimeout(() => {
      if (entry.cancelled) return;
      entry.cancelled = true;
      try { set.delete(entry); } catch (_) {}
      try { fn(); } catch (_) {}
    }, Math.max(0, ms));
    set.add(entry);
    return entry;
  }

  _cancelTimer(entry) {
    if (!entry || entry.cancelled) return;
    entry.cancelled = true;
    clearTimeout(entry.id);
    try { entry.set.delete(entry); } catch (_) {}
    if (entry.onCancel) { try { entry.onCancel(); } catch (_) {} }
  }

  _clearTimerSet(set) {
    if (!set) return;
    for (const entry of Array.from(set)) this._cancelTimer(entry);
    set.clear();
  }

  _waitTimer(set, ms) {
    return new Promise((resolve) => {
      this._setTimer(set, () => resolve(true), ms, () => resolve(false));
    });
  }

  _waitIceGather(pc, set, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      let timerEntry = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { pc.removeEventListener('icegatheringstatechange', onState); } catch (_) {}
        if (timerEntry) { const e = timerEntry; timerEntry = null; this._cancelTimer(e); }
        resolve(ok);
      };
      const onState = () => {
        try { if (pc.iceGatheringState === 'complete') finish(true); } catch (_) {}
      };
      try {
        if (pc.iceGatheringState === 'complete') { resolve(true); return; }
        pc.addEventListener('icegatheringstatechange', onState);
      } catch (_) { resolve(false); return; }
      timerEntry = this._setTimer(set, () => { timerEntry = null; finish(false); }, timeoutMs, () => finish(false));
    });
  }

  // ---------------------------------------------------------------------------
  // Neighbour capability exchange + bridge discovery
  // ---------------------------------------------------------------------------

  _updateCapTimer() {
    if (this.closed) return;
    if (this.directOpen.size > 0 && !this._capTimer) {
      this._capTimer = setInterval(() => {
        if (this.closed) return;
        this._broadcastCap();
      }, CAP_REFRESH_MS);
    } else if (this.directOpen.size === 0 && this._capTimer) {
      clearInterval(this._capTimer);
      this._capTimer = null;
    }
  }

  _capBody() {
    const neighbors = Array.from(this.directOpen).filter((id) => isPeerUuid(id) && id !== this.localId).sort();
    const sig = neighbors.join('\n');
    if (sig !== this._capSignature) {
      this._capSignature = sig;
      this._capSeq++;
    }
    return { neighbors, seq: this._capSeq };
  }

  _sendCapTo(peerId, replyTo) {
    if (this.closed || !this.directOpen.has(peerId)) return;
    const body = this._capBody();
    const frame = {
      type: 'bridge-cap', v: PROTO_V, sup: PROTO, from: this.localId,
      neighbors: body.neighbors, seq: body.seq
    };
    if (replyTo !== undefined) frame.reply = replyTo;
    this._sendOuter(peerId, frame);
  }

  _broadcastCap() {
    if (this.closed || this.directOpen.size === 0) return;
    const body = this._capBody();
    const frame = {
      type: 'bridge-cap', v: PROTO_V, sup: PROTO, from: this.localId,
      neighbors: body.neighbors, seq: body.seq
    };
    for (const peerId of this.directOpen) this._sendOuter(peerId, frame);
  }

  _handleCap(from, msg) {
    if (!msg || msg.from !== undefined && msg.from !== from) return;
    if (!this.directOpen.has(from) && !this.caps.has(from) && this.caps.size >= MAX_DIRECT * 2) return;
    const neighbors = new Set();
    for (const raw of msg.neighbors) {
      if (raw === this.localId || raw === from || !isPeerUuid(raw)) continue;
      neighbors.add(raw);
      if (neighbors.size > MAX_DIRECT) return;
    }
    this.caps.set(from, { neighbors });
    this.support.add(from);
    // Request-response recovery: an initial hello broadcast that arrived before
    // this module instance existed was ignored by the other side. Every fresh
    // (non-reply) cap gets our current cap back once; replies never re-reply.
    if (msg.reply === undefined) this._sendCapTo(from, Number.isFinite(msg.seq) ? msg.seq : 0);
    this._evaluateDiscovery();
  }

  _computeCandidates(remoteId) {
    const out = [];
    for (const bridgeId of Array.from(this.directOpen).sort()) {
      if (bridgeId === remoteId || !this.support.has(bridgeId)) continue;
      const cap = this.caps.get(bridgeId);
      if (cap && cap.neighbors.has(remoteId)) out.push(bridgeId);
    }
    return out;
  }

  _computeDiscoveryTargets() {
    // Only current cap advertisements and live endpoint routes may keep an
    // observation alive; historical keys never accumulate across churn.
    const targets = new Set();
    for (const bridgeId of this.directOpen) {
      if (!this.support.has(bridgeId)) continue;
      const cap = this.caps.get(bridgeId);
      if (!cap) continue;
      for (const neighbour of cap.neighbors) {
        if (neighbour !== this.localId && isPeerUuid(neighbour)) targets.add(neighbour);
      }
    }
    for (const route of this.routes.values()) {
      if (!route.closed && route.kind === 'endpoint' && isPeerUuid(route.remoteId)) {
        targets.add(route.remoteId);
      }
    }
    return targets;
  }

  _routeForRemote(remoteId) {
    for (const route of this.routes.values()) {
      if (!route.closed && route.kind === 'endpoint' && route.remoteId === remoteId) return route;
    }
    return null;
  }

  _clearObsTimer(obs) {
    if (obs && obs.timer) {
      clearTimeout(obs.timer);
      obs.timer = null;
    }
  }

  _dropDiscovery(remoteId) {
    const obs = this.discovery.get(remoteId);
    if (obs) this._clearObsTimer(obs);
    this.discovery.delete(remoteId);
  }

  _scheduleObs(remoteId, obs) {
    if (this.closed || !obs || obs.timer || obs.dormant) return;
    if (obs.nextAt == null) return;
    const delay = Math.max(0, obs.nextAt - Date.now());
    obs.timer = setTimeout(() => {
      obs.timer = null;
      if (this.closed || this.discovery.get(remoteId) !== obs) return;
      this._attemptBridge(remoteId);
    }, delay);
  }

  _evaluateDiscovery() {
    if (this.closed) return;
    const targets = this._computeDiscoveryTargets();
    const now = Date.now();
    for (const target of targets) {
      if (target === this.localId || !isPeerUuid(target)) continue;
      let obs = this.discovery.get(target);
      if (this._isDirect(target)) {
        if (obs) this._dropDiscovery(target);
        continue;
      }
      // Only the lexicographically smaller endpoint initiates; the larger one
      // waits for an invite relayed by a common bridge.
      if (!(this.localId < target)) {
        if (obs) this._dropDiscovery(target);
        continue;
      }
      const candidates = this._computeCandidates(target);
      const sig = candidates.join('|');
      if (candidates.length === 0) {
        if (this._routeForRemote(target)) {
          if (obs) {
            this._clearObsTimer(obs);
            obs.candidates = [];
            obs.signature = '';
            obs.nextAt = null;
          }
        } else {
          this._dropDiscovery(target);
        }
        continue;
      }
      if (!obs) {
        if (this.discovery.size >= MAX_DISCOVERY) {
          for (const [key, candidate] of Array.from(this.discovery.entries())) {
            if (!this._routeForRemote(key)) this._dropDiscovery(key);
            if (this.discovery.size < MAX_DISCOVERY) break;
          }
          if (this.discovery.size >= MAX_DISCOVERY) continue;
        }
        obs = {
          firstAt: now,
          candidates,
          signature: sig,
          attempts: new Map(),
          totalAttempts: 0,
          dormant: false,
          nextAt: now + BRIDGE_WAIT_MS,
          timer: null,
          lastBridge: null
        };
        this.discovery.set(target, obs);
      } else if (obs.signature !== sig) {
        obs.candidates = candidates;
        obs.signature = sig;
        obs.attempts = new Map();
        obs.totalAttempts = 0;
        obs.dormant = false;
        obs.lastBridge = null;
        this._clearObsTimer(obs);
        obs.nextAt = Math.max(obs.firstAt + BRIDGE_WAIT_MS, now + FAILOVER_DELAY_MS);
      }
      if (this._routeForRemote(target)) {
        this._clearObsTimer(obs);
        obs.nextAt = null;
        continue;
      }
      if (obs.dormant) {
        this._clearObsTimer(obs);
        continue;
      }
      if (obs.nextAt == null) {
        obs.nextAt = Math.max(obs.firstAt + BRIDGE_WAIT_MS, now + FAILOVER_DELAY_MS);
      }
      this._scheduleObs(target, obs);
    }
    // Cancelled/departed targets are dropped outright: no historical key churn.
    for (const target of Array.from(this.discovery.keys())) {
      if (!targets.has(target)) this._dropDiscovery(target);
    }
  }

  _attemptBridge(remoteId) {
    if (this.closed) return;
    const obs = this.discovery.get(remoteId);
    if (!obs || obs.dormant) return;
    if (this._isDirect(remoteId)) { this._dropDiscovery(remoteId); return; }
    if (this._routeForRemote(remoteId)) { this._clearObsTimer(obs); return; }
    const candidates = this._computeCandidates(remoteId);
    const sig = candidates.join('|');
    if (obs.signature !== sig) {
      obs.candidates = candidates;
      obs.signature = sig;
      obs.attempts = new Map();
      obs.totalAttempts = 0;
      obs.dormant = false;
      obs.lastBridge = null;
    } else {
      obs.candidates = candidates;
    }
    if (candidates.length === 0) { obs.nextAt = null; return; }
    if (obs.totalAttempts >= MAX_TOTAL_ATTEMPTS) { obs.dormant = true; obs.nextAt = null; return; }
    if (this.routes.size >= MAX_ROUTES) {
      obs.totalAttempts++;
      if (obs.totalAttempts >= MAX_TOTAL_ATTEMPTS) { obs.dormant = true; obs.nextAt = null; return; }
      obs.nextAt = Date.now() + RETRY_COOLDOWN_MS;
      this._scheduleObs(remoteId, obs);
      return;
    }
    const start = obs.lastBridge ? candidates.indexOf(obs.lastBridge) + 1 : 0;
    let bridgeId = null;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[(start + i) % candidates.length];
      if ((obs.attempts.get(cand) || 0) < MAX_PER_CANDIDATE_ATTEMPTS) { bridgeId = cand; break; }
    }
    if (!bridgeId) { obs.dormant = true; obs.nextAt = null; return; }

    const routeId = this._randomRouteId();
    obs.attempts.set(bridgeId, (obs.attempts.get(bridgeId) || 0) + 1);
    obs.totalAttempts++;
    obs.lastBridge = bridgeId;
    obs.nextAt = null;
    const route = this._createEndpointOfferRoute(remoteId, bridgeId, routeId);
    if (!route) {
      obs.dormant = true;
      obs.nextAt = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Outer ctrl (`bridge-*`) dispatch
  // ---------------------------------------------------------------------------

  _dispatchOuter(from, msg) {
    switch (msg.type) {
      case 'bridge-cap': this._handleCap(from, msg); return;
      case 'bridge-route-request': this._bridgeHandleRequest(from, msg); return;
      case 'bridge-route-invite': this._endpointHandleInvite(from, msg); return;
      case 'bridge-route-accepted': this._bridgeHandleAccepted(from, msg); return;
      case 'bridge-route-ready': this._endpointHandleReady(from, msg); return;
      case 'bridge-route-reject': this._handleOuterReject(from, msg); return;
      case 'bridge-route-signal': this._handleOuterSignal(from, msg); return;
      case 'bridge-route-terminate': this._handleOuterTerminate(from, msg); return;
      default: return; // unknown bridge-* frames are handled (true) and ignored
    }
  }

  _sendReject(peerId, routeId, reason) {
    this._sendOuter(peerId, {
      type: 'bridge-route-reject', v: PROTO_V, from: this.localId, routeId, reason
    });
  }

  _handleOuterReject(from, msg) {
    const route = this.routes.get(msg.routeId);
    if (!route || route.closed || (msg.from !== undefined && msg.from !== from)) return;
    if (route.kind === 'endpoint' && route.initiator && route.state === 'requested' && route.via === from) {
      this._failEndpointRoute(route, 'reject:' + (msg.reason || ''), {
        notifyVia: false, callOnClose: false, rediscover: true
      });
    } else if (route.kind === 'bridge' && route.state === 'inviting' && route.highId === from) {
      this._terminateBridgeRoute(route, 'invite-rejected');
    }
  }

  _handleOuterTerminate(from, msg) {
    const route = this.routes.get(msg.routeId);
    if (!route || route.closed || (msg.from !== undefined && msg.from !== from)) return;
    if (route.kind === 'endpoint') {
      if (route.via !== from) return;
      this._failEndpointRoute(route, 'terminated', {
        notifyVia: false, callOnClose: true, rediscover: route.initiator
      });
    } else if (route.kind === 'bridge') {
      if (from !== route.lowId && from !== route.highId) return;
      this._terminateBridgeRoute(route, 'terminated');
    }
  }

  _handleOuterSignal(from, msg) {
    const route = this.routes.get(msg.routeId);
    if (!route || route.closed || (msg.from !== undefined && msg.from !== from)) return;
    if (route.kind === 'endpoint') {
      if (route.via !== from || !route.pc) return;
      this._applyEndpointSignal(route, msg).catch(noop);
    } else if (route.kind === 'bridge') {
      if (from === route.lowId) this._applyBridgeLegSignal(route, 'low', msg).catch(noop);
      else if (from === route.highId) this._applyBridgeLegSignal(route, 'high', msg).catch(noop);
    }
  }

  // ---------------------------------------------------------------------------
  // Endpoint routes (initiator = lexicographically smaller peer)
  // ---------------------------------------------------------------------------

  _createEndpointOfferRoute(remoteId, via, routeId) {
    if (this.closed || this.routes.size >= MAX_ROUTES || this._routeForRemote(remoteId)) return null;
    const route = {
      kind: 'endpoint', routeId, remoteId, via, initiator: true,
      state: 'requested', pc: null, dc: null, watchedDcs: new Set(),
      onPeerCalled: false, closeNotified: false, closed: false,
      timers: new Set(), requestTimerEntry: null, connectTimerEntry: null,
      stabilityTimerEntry: null, retryBudgetRestored: false,
      pendingCandidates: [], signaling: false
    };
    this.routes.set(routeId, route);
    route.requestTimerEntry = this._setTimer(route.timers, () => {
      route.requestTimerEntry = null;
      this._failEndpointRoute(route, 'request-timeout', {
        notifyVia: true, callOnClose: false, rediscover: true
      });
    }, REQUEST_TIMEOUT_MS);
    const sent = this._sendOuter(via, {
      type: 'bridge-route-request', v: PROTO_V, from: this.localId, routeId, target: remoteId
    });
    if (!sent) {
      this._failEndpointRoute(route, 'request-send-failed', {
        notifyVia: false, callOnClose: false, rediscover: true
      });
    }
    return route;
  }

  _endpointHandleReady(from, msg) {
    const route = this.routes.get(msg.routeId);
    if (!route || route.closed || route.kind !== 'endpoint' || !route.initiator) return;
    if (route.via !== from || route.state !== 'requested') return;
    if (msg.from !== undefined && msg.from !== from) return;
    if (msg.target !== undefined && msg.target !== route.remoteId) return;
    this._cancelTimer(route.requestTimerEntry);
    route.requestTimerEntry = null;
    this._endpointStartOffer(route);
  }

  async _endpointStartOffer(route) {
    if (this.closed || route.closed || route.state !== 'requested') return;
    // The pair can become direct while the relay negotiates the invitation,
    // before its new ctrl channel has opened and appeared in directOpen.
    if (this._isDirect(route.remoteId)) {
      this._dropDiscovery(route.remoteId);
      this._failEndpointRoute(route, 'direct-up', { notifyVia: true, callOnClose: false });
      return;
    }
    let pc;
    try { pc = this.createPeerConnection(); } catch (_) {
      this._failEndpointRoute(route, 'pc-error', { notifyVia: true, callOnClose: false, rediscover: true });
      return;
    }
    route.pc = pc;
    route.state = 'creating';
    try {
      pc.addTransceiver('video', { direction: 'sendrecv' });
      pc.addTransceiver('audio', { direction: 'sendrecv' });
    } catch (_) {
      this._failEndpointRoute(route, 'transceiver-error', { notifyVia: true, callOnClose: false, rediscover: true });
      return;
    }
    const dc = pc.createDataChannel('ctrl', { ordered: true });
    route.dc = dc;
    this._watchEndpointDc(route, dc);
    this._watchEndpointPc(route, pc);
    route.onPeerCalled = true;
    try {
      // Synchronous onPeer after transceiver + ctrl setup, before ANY remote
      // SDP. Main binds the upper-layer session here and asynchronously calls
      // replaceTrack on these pre-slotted sendrecv transceivers.
      this.onPeerFn(route.remoteId, pc, dc, this._peerInfo(route.via, route.routeId));
    } catch (_) {
      this._failEndpointRoute(route, 'onpeer-error', { notifyVia: true, callOnClose: true, rediscover: true });
      return;
    }
    route.state = 'connecting';
    // Let the app's async replaceTrack attach local media before createOffer so
    // the initial SDP carries the video/audio source (no renegotiation needed).
    await Promise.resolve();
    await Promise.resolve();
    if (this.closed || route.closed) return;
    this._armEndpointConnectTimer(route);
    try {
      const offer = await pc.createOffer();
      if (this.closed || route.closed) return;
      await pc.setLocalDescription(offer);
      if (this.closed || route.closed) return;
      const sdp = pc.localDescription && pc.localDescription.sdp;
      if (!validSdp(sdp)) throw new Error('bad local offer');
      if (!this._sendOuter(route.via, {
        type: 'bridge-route-signal', v: PROTO_V, from: this.localId,
        routeId: route.routeId, sdp: { type: 'offer', sdp }
      })) throw new Error('offer send failed');
    } catch (_) {
      this._failEndpointRoute(route, 'offer-error', {
        notifyVia: true, callOnClose: true, rediscover: true
      });
    }
  }

  _endpointHandleInvite(from, msg) {
    const routeId = msg.routeId;
    const reject = (reason) => this._sendReject(from, routeId, reason);
    if (msg.via !== undefined && msg.via !== from) { reject('bad-invite'); return; }
    const inviterId = msg.from;
    const existing = this.routes.get(routeId);
    if (existing && !existing.closed && existing.kind === 'endpoint'
      && !existing.initiator && existing.remoteId === inviterId && existing.via === from
      && existing.state === 'invited') {
      // Idempotent invite resend from the bridge.
      this._sendOuter(from, { type: 'bridge-route-accepted', v: PROTO_V, from: this.localId, routeId });
      return;
    }
    if (inviterId === this.localId || inviterId === from || !(inviterId < this.localId)) {
      reject('not-initiator'); return;
    }
    if (!this.directOpen.has(from) || !this.support.has(from)) { reject('bridge-unsupported'); return; }
    const cap = this.caps.get(from);
    if (!cap || !cap.neighbors.has(inviterId)) { reject('unknown-target'); return; }
    if (this._isDirect(inviterId)) { reject('direct'); return; }
    if (this._routeForRemote(inviterId)) { reject('duplicate'); return; }
    if (this.routes.size >= MAX_ROUTES || existing) { reject('route-limit'); return; }

    let pc;
    try { pc = this.createPeerConnection(); } catch (_) { reject('pc-error'); return; }
    const route = {
      kind: 'endpoint', routeId, remoteId: inviterId, via: from, initiator: false,
      state: 'invited', pc, dc: null, watchedDcs: new Set(),
      onPeerCalled: false, closeNotified: false, closed: false,
      timers: new Set(), requestTimerEntry: null, connectTimerEntry: null,
      stabilityTimerEntry: null, retryBudgetRestored: false,
      pendingCandidates: [], signaling: false
    };
    this.routes.set(routeId, route);
    this._watchEndpointPc(route, pc);
    // The incoming offer supplies the answerer's slots. Pre-creating them
    // here leaves unassociated transceivers ahead of the negotiated ones.
    route.onPeerCalled = true;
    try {
      // Bind identity before any remote SDP. The offer supplies transceivers,
      // onReady attaches local tracks, and Main receives the incoming ctrl.
      this.onPeerFn(inviterId, pc, null, this._peerInfo(from, routeId));
    } catch (_) {
      this._failEndpointRoute(route, 'onpeer-error', { notifyVia: true, callOnClose: true, rediscover: false });
      reject('onpeer-error');
      return;
    }
    this._armEndpointConnectTimer(route);
    if (!this._sendOuter(from, { type: 'bridge-route-accepted', v: PROTO_V, from: this.localId, routeId })) {
      this._failEndpointRoute(route, 'accept-send-failed', {
        notifyVia: false, callOnClose: true, rediscover: false
      });
    }
  }

  _peerInfo(via, routeId) {
    const info = {};
    if (via !== undefined) info.via = via;
    if (routeId !== undefined) info.routeId = routeId;
    return info;
  }

  _armEndpointConnectTimer(route) {
    this._cancelTimer(route.connectTimerEntry);
    route.connectTimerEntry = this._setTimer(route.timers, () => {
      route.connectTimerEntry = null;
      this._failEndpointRoute(route, 'connect-timeout', {
        notifyVia: true, callOnClose: true, rediscover: route.initiator
      });
    }, CONNECT_TIMEOUT_MS);
  }

  _clearEndpointConnectTimer(route) {
    this._cancelTimer(route.connectTimerEntry);
    route.connectTimerEntry = null;
  }

  _watchEndpointPc(route, pc) {
    pc.addEventListener('icecandidate', (ev) => {
      if (this.closed || route.closed) return;
      const cand = this._candidateFromEvent(ev.candidate);
      if (!cand) return;
      this._sendOuter(route.via, {
        type: 'bridge-route-signal', v: PROTO_V, from: this.localId,
        routeId: route.routeId, candidate: cand
      });
    });
    pc.addEventListener('connectionstatechange', () => {
      if (this.closed || route.closed) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        route.state = 'active';
        this._clearEndpointConnectTimer(route);
        this._armEndpointStabilityTimer(route);
      } else if (state === 'failed' || state === 'closed') {
        this._failEndpointRoute(route, 'pc-' + state, {
          notifyVia: true, callOnClose: true, rediscover: route.initiator
        });
      }
    });
    pc.addEventListener('datachannel', (ev) => {
      if (this.closed || route.closed) return;
      if (ev.channel.label === 'ctrl' && !route.dc) {
        route.dc = ev.channel;
        this._watchEndpointDc(route, ev.channel);
      }
    });
  }

  _watchEndpointDc(route, dc) {
    if (route.watchedDcs.has(dc)) return;
    route.watchedDcs.add(dc);
    dc.addEventListener('open', () => {
      if (this.closed || route.closed) return;
      route.state = 'active';
      this._clearEndpointConnectTimer(route);
      this._armEndpointStabilityTimer(route);
    });
    dc.addEventListener('close', () => {
      if (this.closed || route.closed) return;
      this._failEndpointRoute(route, 'ctrl-closed', {
        notifyVia: true, callOnClose: true, rediscover: route.initiator
      });
    });
  }

  async _applyEndpointSignal(route, msg) {
    if (this.closed || route.closed || !route.pc) return;
    if (msg.candidate && !msg.sdp) {
      const cand = this._normalizeCandidate(msg.candidate);
      if (!cand) return;
      if (!this._applyCandidate(route.pc, cand, route.pendingCandidates)) {
        this._failEndpointRoute(route, 'ice-queue', {
          notifyVia: true, callOnClose: true, rediscover: route.initiator
        });
      }
      return;
    }
    const desc = msg.sdp;
    if (desc.type === 'offer') {
      if (route.initiator || route.signaling || route.pc.signalingState !== 'stable') return;
      route.signaling = true;
      try {
        await route.pc.setRemoteDescription({ type: 'offer', sdp: desc.sdp });
        if (this.closed || route.closed) return;
        this._primeSendrecv(route.pc);
        await this.onReadyFn(route.remoteId, route.pc);
        if (this.closed || route.closed) return;
        this._drainCandidates(route.pc, route.pendingCandidates);
        const answer = await route.pc.createAnswer();
        if (this.closed || route.closed) return;
        await route.pc.setLocalDescription(answer);
        if (this.closed || route.closed) return;
        const sdp = route.pc.localDescription && route.pc.localDescription.sdp;
        if (!validSdp(sdp)) throw new Error('bad local answer');
        if (!this._sendOuter(route.via, {
          type: 'bridge-route-signal', v: PROTO_V, from: this.localId,
          routeId: route.routeId, sdp: { type: 'answer', sdp }
        })) throw new Error('answer send failed');
      } catch (_) {
        this._failEndpointRoute(route, 'answer-error', {
          notifyVia: true, callOnClose: true, rediscover: false
        });
      } finally {
        route.signaling = false;
      }
    } else if (desc.type === 'answer') {
      if (!route.initiator || route.pc.signalingState !== 'have-local-offer') return;
      try {
        await route.pc.setRemoteDescription({ type: 'answer', sdp: desc.sdp });
        if (this.closed || route.closed) return;
        this._drainCandidates(route.pc, route.pendingCandidates);
      } catch (_) {
        this._failEndpointRoute(route, 'answer-apply-error', {
          notifyVia: true, callOnClose: true, rediscover: true
        });
      }
    }
  }

  _failEndpointRoute(route, reason, opts) {
    if (this.closed || !route || route.closed) return;
    const o = opts || {};
    route.closed = true;
    this._clearTimerSet(route.timers);
    this.routes.delete(route.routeId);
    if (o.notifyVia !== false && !this.closed) {
      this._sendOuter(route.via, {
        type: 'bridge-route-terminate', v: PROTO_V, from: this.localId,
        routeId: route.routeId, reason: reason || 'failed'
      });
    }
    this._closePcQuietly(route.pc);
    if (route.onPeerCalled && o.callOnClose !== false && !this.closed && !route.closeNotified) {
      route.closeNotified = true;
      // PC identity is the exact guard Main uses to clean only the matching
      // session; route is already removed so callbacks cannot re-enter here.
      try { this.onCloseFn(route.remoteId, route.pc); } catch (_) {}
    }
    if (!this.closed && o.rediscover) this._onRouteLost(route, o);
  }

  // Count only consecutive construction failures against the per-candidate
  // budget. A route that stayed active for the stability window earns a fresh
  // opportunity, while totalAttempts remains monotonic and capped.
  _armEndpointStabilityTimer(route) {
    if (this.closed || !route || route.closed || route.stabilityTimerEntry
      || route.retryBudgetRestored || route.state !== 'active') return;
    route.stabilityTimerEntry = this._setTimer(route.timers, () => {
      route.stabilityTimerEntry = null;
      if (this.closed || route.closed || route.state !== 'active') return;
      const pcConnected = route.pc && route.pc.connectionState === 'connected';
      const ctrlOpen = route.dc && route.dc.readyState === 'open';
      if (pcConnected || ctrlOpen) this._restoreEndpointRetryBudget(route);
    }, STABLE_ROUTE_WINDOW_MS);
  }

  _restoreEndpointRetryBudget(route) {
    if (!route || route.retryBudgetRestored) return;
    route.retryBudgetRestored = true;
    const obs = this.discovery.get(route.remoteId);
    if (!obs || !obs.attempts) return;
    // Keep totalAttempts intact: this is a bounded recovery epoch, not an
    // unlimited retry loop. Only the candidate used by this stable route gets
    // its consecutive-failure counter restored.
    obs.attempts.delete(route.via);
  }

  _onRouteLost(route, opts) {
    if (this.closed || !route.initiator || !opts || !opts.rediscover) return;
    const remoteId = route.remoteId;
    if (this._isDirect(remoteId)) return;
    const obs = this.discovery.get(remoteId);
    if (obs && !obs.dormant) {
      if (!obs.timer) {
        obs.nextAt = Date.now() + RETRY_COOLDOWN_MS;
        this._scheduleObs(remoteId, obs);
      }
    }
    this._evaluateDiscovery();
  }

  _closePcQuietly(pc) {
    try { if (pc) pc.close(); } catch (_) {}
  }

  _primeSendrecv(pc) {
    try {
      for (const tr of pc.getTransceivers()) {
        const kind = (tr.receiver && tr.receiver.track && tr.receiver.track.kind)
          || (tr.sender && tr.sender.track && tr.sender.track.kind);
        if (kind === 'video' || kind === 'audio') {
          try { tr.direction = 'sendrecv'; } catch (_) {}
        }
      }
    } catch (_) {}
  }

  _remoteUfrags(pc) {
    try {
      const sdp = pc.remoteDescription && pc.remoteDescription.sdp;
      if (typeof sdp !== 'string') return null;
      const out = new Set();
      const re = /a=ice-ufrag:(\S+)/g;
      let m;
      while ((m = re.exec(sdp))) out.add(m[1]);
      return out.size ? out : null;
    } catch (_) { return null; }
  }

  _applyCandidate(pc, cand, pending) {
    if (!pc || pc.signalingState === 'closed') return true;
    if (!pc.remoteDescription) {
      if (pending.length >= ICE_QUEUE_MAX) return false;
      pending.push(cand);
      return true;
    }
    const ufrags = this._remoteUfrags(pc);
    // Username-fragment fence: old-generation trickle candidates never reach a
    // replaced PC even when an answer/offer raced.
    if (ufrags && cand.usernameFragment && !ufrags.has(cand.usernameFragment)) return true;
    try { pc.addIceCandidate(cand).catch(noop); } catch (_) {}
    return true;
  }

  _drainCandidates(pc, pending) {
    const list = pending.splice(0);
    const sink = [];
    for (const cand of list) this._applyCandidate(pc, cand, sink);
  }

  // ---------------------------------------------------------------------------
  // Bridge (middle) primary route: two real PCs, track + ctrl forwarding
  // ---------------------------------------------------------------------------

  _bridgeHandleRequest(from, msg) {
    const reject = (reason) => this._sendReject(from, msg.routeId, reason);
    const routeId = msg.routeId;
    const target = msg.target;
    if (msg.from !== undefined && msg.from !== from) { reject('bad-request'); return; }
    // A valid route request itself proves protocol support by the requester.
    this.support.add(from);
    if (target === this.localId || target === from || !(from < target)) { reject('invalid-target'); return; }
    if (!this.directOpen.has(from) || !this.directOpen.has(target)) { reject('not-direct'); return; }
    if (!this.support.has(target) || !this.caps.has(target)) { reject('target-unsupported'); return; }
    const existing = this.routes.get(routeId);
    if (existing && !existing.closed && existing.kind === 'bridge') {
      if (existing.lowId === from && existing.highId === target) {
        if (existing.state === 'accepted') {
          this._sendOuter(from, {
            type: 'bridge-route-ready', v: PROTO_V, from: this.localId,
            routeId, via: this.localId, target
          });
        } else if (existing.state === 'inviting') {
          this._sendOuter(target, {
            type: 'bridge-route-invite', v: PROTO_V, from,
            routeId, via: this.localId
          });
        }
        return;
      }
      reject('duplicate-route-id');
      return;
    }
    if (this.routes.size >= MAX_ROUTES) { reject('route-limit'); return; }
    const route = this._createBridgeRoute(from, target, routeId);
    if (!route) { reject('route-limit'); return; }
    route.state = 'inviting';
    route.acceptTimerEntry = this._setTimer(route.timers, () => {
      route.acceptTimerEntry = null;
      this._terminateBridgeRoute(route, 'invite-timeout');
      this._sendReject(from, routeId, 'invite-timeout');
    }, INVITE_TIMEOUT_MS);
    const sent = this._sendOuter(target, {
      type: 'bridge-route-invite', v: PROTO_V, from,
      routeId, via: this.localId
    });
    if (!sent) {
      this._terminateBridgeRoute(route, 'invite-send-failed');
      this._sendReject(from, routeId, 'invite-send-failed');
    }
  }

  _createBridgeRoute(lowId, highId, routeId) {
    const route = {
      kind: 'bridge', routeId, lowId, highId, state: 'new', closed: false,
      timers: new Set(),
      acceptTimerEntry: null,
      connectTimerEntry: null,
      low: { pc: null, dc: null, pendingCandidates: [], pendingTracks: [] },
      high: { pc: null, dc: null, pendingCandidates: [], pendingTracks: [] },
      ctrlChain: Promise.resolve(),
      chainCount: 0,
      chainBytes: 0,
      outbox: {
        low: { items: [], bytes: 0, timerEntry: null },
        high: { items: [], bytes: 0, timerEntry: null }
      },
      file: null,
      fileGen: 0,
      pendingFileIce: { low: [], high: [] },
      fileHolds: {
        low: { items: [], bytes: 0, timerEntry: null },
        high: { items: [], bytes: 0, timerEntry: null }
      },
      voice: null,
      voiceGen: 0,
      lastReinitAt: 0
    };
    this.routes.set(routeId, route);
    return route;
  }

  _bridgeHandleAccepted(from, msg) {
    const route = this.routes.get(msg.routeId);
    if (!route || route.closed || route.kind !== 'bridge' || route.state !== 'inviting') return;
    if (from !== route.highId || (msg.from !== undefined && msg.from !== from)) return;
    this._cancelTimer(route.acceptTimerEntry);
    route.acceptTimerEntry = null;
    route.state = 'accepted';
    if (!this._sendOuter(route.lowId, {
      type: 'bridge-route-ready', v: PROTO_V, from: this.localId,
      routeId: route.routeId, via: this.localId, target: route.highId
    })) {
      this._terminateBridgeRoute(route, 'ready-send-failed');
      this._sendReject(route.lowId, route.routeId, 'ready-send-failed');
      return;
    }
    this._armBridgeConnectTimer(route);
    this._startBridgeHighLeg(route);
  }

  _armBridgeConnectTimer(route) {
    this._cancelTimer(route.connectTimerEntry);
    route.connectTimerEntry = this._setTimer(route.timers, () => {
      route.connectTimerEntry = null;
      this._terminateBridgeRoute(route, 'connect-timeout');
    }, CONNECT_TIMEOUT_MS);
  }

  _clearBridgeConnectTimer(route) {
    this._cancelTimer(route.connectTimerEntry);
    route.connectTimerEntry = null;
  }

  _maybeBridgeActive(route) {
    if (route.closed || route.state === 'active') return;
    if (route.low.dc && route.low.dc.readyState === 'open'
      && route.high.dc && route.high.dc.readyState === 'open') {
      route.state = 'active';
      this._clearBridgeConnectTimer(route);
    }
  }

  _newBridgeLegPc(route, side) {
    const leg = route[side];
    const peerId = side === 'low' ? route.lowId : route.highId;
    const pc = this.createPeerConnection();
    leg.pc = pc;
    if (leg.pendingTracks && leg.pendingTracks.length) this._flushPendingTracks(route, route, leg);
    // NOTE: no pc._remotePeerId is set on middle legs; native direct-failure
    // test instrumentation keys off the logical peer and must not mistake a
    // relay leg for a direct attempt.
    pc.addEventListener('icecandidate', (ev) => {
      if (this.closed || route.closed) return;
      const cand = this._candidateFromEvent(ev.candidate);
      if (!cand) return;
      this._sendOuter(peerId, {
        type: 'bridge-route-signal', v: PROTO_V, from: this.localId,
        routeId: route.routeId, candidate: cand
      });
    });
    pc.addEventListener('track', (ev) => {
      if (this.closed || route.closed) return;
      this._pipeTrack(route, route, side, ev);
    });
    pc.addEventListener('connectionstatechange', () => {
      if (this.closed || route.closed) return;
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') {
        this._terminateBridgeRoute(route, 'leg-' + side + '-' + st);
      }
    });
    pc.addEventListener('datachannel', (ev) => {
      if (this.closed || route.closed) return;
      if (side === 'low' && ev.channel.label === 'ctrl' && !leg.dc) {
        this._attachBridgeCtrl(route, side, ev.channel);
      } else {
        try { ev.channel.close(); } catch (_) {}
      }
    });
    return pc;
  }

  async _startBridgeHighLeg(route) {
    if (this.closed || route.closed) return;
    try {
      const pc = this._newBridgeLegPc(route, 'high');
      pc.addTransceiver('video', { direction: 'sendrecv' });
      pc.addTransceiver('audio', { direction: 'sendrecv' });
      this._flushPendingTracks(route, route, route.high);
      const dc = pc.createDataChannel('ctrl', { ordered: true });
      this._attachBridgeCtrl(route, 'high', dc);
      const offer = await pc.createOffer();
      if (this.closed || route.closed || route.high.pc !== pc) return;
      await pc.setLocalDescription(offer);
      if (this.closed || route.closed || route.high.pc !== pc) return;
      const sdp = pc.localDescription && pc.localDescription.sdp;
      if (!validSdp(sdp)) throw new Error('bad bridge offer');
      if (!this._sendOuter(route.highId, {
        type: 'bridge-route-signal', v: PROTO_V, from: this.localId,
        routeId: route.routeId, sdp: { type: 'offer', sdp }
      })) throw new Error('offer send failed');
    } catch (_) {
      this._terminateBridgeRoute(route, 'high-leg-error');
    }
  }

  async _applyBridgeLegSignal(route, side, msg) {
    if (this.closed || route.closed) return;
    if (msg.candidate && !msg.sdp) {
      const cand = this._normalizeCandidate(msg.candidate);
      if (!cand) return;
      const leg = route[side];
      if (!leg.pc) {
        if (leg.pendingCandidates.length >= ICE_QUEUE_MAX) return;
        leg.pendingCandidates.push(cand);
        return;
      }
      if (!this._applyCandidate(leg.pc, cand, leg.pendingCandidates)) {
        this._terminateBridgeRoute(route, 'ice-queue');
      }
      return;
    }
    const desc = msg.sdp;
    if (side === 'low' && desc.type === 'offer') {
      if (route.low.pc) return; // one primary offer per route
      try {
        const pc = this._newBridgeLegPc(route, 'low');
        await pc.setRemoteDescription({ type: 'offer', sdp: desc.sdp });
        if (this.closed || route.closed || route.low.pc !== pc) return;
        this._primeSendrecv(pc);
        this._drainCandidates(pc, route.low.pendingCandidates);
        const answer = await pc.createAnswer();
        if (this.closed || route.closed || route.low.pc !== pc) return;
        await pc.setLocalDescription(answer);
        if (this.closed || route.closed || route.low.pc !== pc) return;
        const sdp = pc.localDescription && pc.localDescription.sdp;
        if (!validSdp(sdp)) throw new Error('bad bridge answer');
        if (!this._sendOuter(route.lowId, {
          type: 'bridge-route-signal', v: PROTO_V, from: this.localId,
          routeId: route.routeId, sdp: { type: 'answer', sdp }
        })) throw new Error('answer send failed');
        this._flushPendingTracks(route, route, route.low);
      } catch (_) {
        this._terminateBridgeRoute(route, 'low-leg-error');
      }
    } else if (side === 'high' && desc.type === 'answer') {
      const pc = route.high.pc;
      if (!pc || pc.signalingState !== 'have-local-offer') return;
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp: desc.sdp });
        if (this.closed || route.closed || route.high.pc !== pc) return;
        this._drainCandidates(pc, route.high.pendingCandidates);
        this._flushPendingTracks(route, route, route.high);
      } catch (_) {
        this._terminateBridgeRoute(route, 'high-answer-error');
      }
    }
  }

  _pipeTrack(route, owner, sourceSide, ev) {
    if (this.closed || route.closed || owner.closed) return;
    const track = ev.track;
    const kind = track && track.kind;
    if (kind !== 'audio' && kind !== 'video') return;
    if (kind === 'audio') {
      // Chromium needs an active playout sink to pull decoded remote audio
      // into another RTP sender. Keep the relay silent and own its lifetime.
      owner.audioSinks ||= new Map();
      if (!owner.audioSinks.has(track)) {
        const sink = document.createElement('audio');
        sink.autoplay = true;
        sink.muted = true;
        sink.srcObject = new MediaStream([track]);
        owner.audioSinks.set(track, sink);
        sink.play().catch(() => {});
      }
    }
    const targetSide = sourceSide === 'low' ? 'high' : 'low';
    const targetLeg = owner[targetSide];
    if (!targetLeg) return;
    const mid = ev.transceiver ? ev.transceiver.mid : null;
    const targetPc = targetLeg.pc;
    // The high leg can deliver a track before the low leg's PC exists (or vice
    // versa). Keep a bounded pending binding on the leg and flush it as soon
    // as that leg's PC/transceivers appear; otherwise the sender binding would
    // be lost forever until another track event.
    if (!targetPc) {
      targetLeg.pendingTracks = targetLeg.pendingTracks || [];
      if (targetLeg.pendingTracks.length < 8) targetLeg.pendingTracks.push({ track, kind, mid });
      return;
    }
    if (targetPc.signalingState === 'closed') return;
    const sender = this._findSender(targetPc, kind, mid);
    if (sender) {
      this._replaceTrack(route, owner, sender, track);
      return;
    }
    targetLeg.pendingTracks = targetLeg.pendingTracks || [];
    if (targetLeg.pendingTracks.length < 8) {
      targetLeg.pendingTracks.push({ track, kind, mid });
    }
  }

  _findSender(pc, kind, mid) {
    try {
      const matches = pc.getTransceivers().filter((tr) => {
        const k = (tr.receiver && tr.receiver.track && tr.receiver.track.kind)
          || (tr.sender && tr.sender.track && tr.sender.track.kind);
        return k === kind && tr.sender;
      });
      if (!matches.length) return null;
      const byMid = mid != null ? matches.find((tr) => tr.mid === mid) : null;
      const chosen = byMid || matches.find((tr) => !tr.stopped) || matches[0];
      return chosen && chosen.sender ? chosen.sender : null;
    } catch (_) { return null; }
  }

  _replaceTrack(route, owner, sender, track) {
    // Bind muted tracks immediately (waiting for 'unmute' loses first frames).
    // A failed replaceTrack on a middle leg would silently black-hole one
    // direction of media, so tear the affected relay down instead of faking
    // success.
    const fail = () => {
      if (this.closed || route.closed || owner.closed) return;
      if (owner === route) this._terminateBridgeRoute(route, 'primary-track-fail');
      else this._destroyVoice(route, owner, ['low', 'high']);
    };
    try {
      Promise.resolve(sender.replaceTrack(track)).catch(fail);
    } catch (_) {
      fail();
    }
  }

  _flushPendingTracks(route, owner, leg) {
    if (!leg || !leg.pc || !leg.pendingTracks || !leg.pendingTracks.length) return;
    const list = leg.pendingTracks.splice(0);
    for (const item of list) {
      const sender = this._findSender(leg.pc, item.kind, item.mid);
      if (sender) this._replaceTrack(route, owner, sender, item.track);
      else if (leg.pendingTracks.length < 8) leg.pendingTracks.push(item);
    }
  }

  _terminateBridgeRoute(route, reason) {
    if (this.closed || !route || route.closed || route.disposed) return;
    route.closed = true; // stops all handlers/callbacks immediately (no re-entry)
    this.routes.delete(route.routeId);
    const frame = {
      type: 'bridge-route-terminate', v: PROTO_V, from: this.localId,
      routeId: route.routeId, reason: reason || 'closed'
    };
    if (this.directOpen.has(route.lowId)) this._rawSend(route.lowId, frame);
    if (this.directOpen.has(route.highId)) this._rawSend(route.highId, frame);
    this._closeRouteSilently(route);
  }

  // ---------------------------------------------------------------------------
  // Bridge middle ctrl plane: ready-aware ordered outboxes, bounded queues,
  // serialized async negotiation interception, zero-copy file lane piping.
  // ---------------------------------------------------------------------------

  _attachBridgeCtrl(route, side, dc) {
    const leg = route[side];
    leg.dc = dc;
    try { dc.bufferedAmountLowThreshold = CTRL_LOW_WATERMARK; } catch (_) {}
    dc.onopen = () => {
      if (this.closed || route.closed) return;
      this._flushOutbox(route, side);
      this._maybeBridgeActive(route);
    };
    dc.onclose = () => {
      if (this.closed || route.closed) return;
      this._terminateBridgeRoute(route, 'ctrl-' + side + '-closed');
    };
    dc.onerror = () => {
      if (this.closed || route.closed) return;
      this._terminateBridgeRoute(route, 'ctrl-' + side + '-error');
    };
    dc.onbufferedamountlow = () => {
      if (this.closed || route.closed) return;
      this._flushOutbox(route, side);
    };
    dc.onmessage = (ev) => {
      if (this.closed || route.closed) return;
      this._onBridgeCtrlMessage(route, side, ev.data);
    };
  }

  _onBridgeCtrlMessage(route, fromSide, data) {
    if (typeof data !== 'string') {
      this._terminateBridgeRoute(route, 'ctrl-non-string');
      return;
    }
    if (data.length > MAX_SIGNAL_FRAME_CHARS) {
      this._terminateBridgeRoute(route, 'ctrl-frame-limit');
      return;
    }
    // No bridge-* management on a relay leg. Keep valid payloads byte-for-byte;
    // malformed JSON must not consume the other participant's outbox.
    const msg = decodeCtrlFrame(data);
    if (!msg) return;
    // ICE is processed out-of-band: a replacement filePc negotiation can be
    // awaiting signalling while its own trickle candidates still arrive;
    // queuing ICE behind that wait would deadlock SCTP setup.
    if (msg.type === 'file-pc-ice') {
      this._handleFileIce(route, fromSide, msg);
      return;
    }
    route.chainCount++;
    route.chainBytes += data.length;
    if (route.chainCount > MAX_QUEUE_FRAMES || route.chainBytes > MAX_CTRL_QUEUE_BYTES) {
      this._terminateBridgeRoute(route, 'ctrl-queue-limit');
      return;
    }
    const fileFailureEpoch = route.fileFailureEpoch || 0;
    route.ctrlChain = route.ctrlChain.then(async () => {
      try { await this._processBridgeCtrl(route, fromSide, data, msg, fileFailureEpoch); } catch (_) {}
      finally {
        route.chainCount = Math.max(0, route.chainCount - 1);
        route.chainBytes = Math.max(0, route.chainBytes - data.length);
      }
    });
  }

  _enqueueOutbox(route, side, raw) {
    if (this.closed || route.closed) return false;
    if (raw.length > MAX_SIGNAL_FRAME_CHARS) {
      this._terminateBridgeRoute(route, 'ctrl-frame-limit');
      return false;
    }
    const ob = route.outbox[side];
    ob.items.push(raw);
    ob.bytes += raw.length;
    if (ob.items.length > MAX_QUEUE_FRAMES || ob.bytes > MAX_CTRL_QUEUE_BYTES) {
      this._terminateBridgeRoute(route, 'ctrl-outbox-limit');
      return false;
    }
    this._flushOutbox(route, side);
    return true;
  }

  _sendCtrlObject(route, side, obj) {
    return this._enqueueOutbox(route, side, encodeCtrlFrame(obj));
  }

  _flushOutbox(route, side) {
    if (this.closed || route.closed) return;
    const dc = route[side].dc;
    const ob = route.outbox[side];
    if (!dc || dc.readyState !== 'open') return;
    while (ob.items.length) {
      if (dc.bufferedAmount > CTRL_HIGH_WATERMARK) {
        if (!ob.timerEntry) {
          try { dc.bufferedAmountLowThreshold = CTRL_LOW_WATERMARK; } catch (_) {}
          ob.timerEntry = this._setTimer(route.timers, () => {
            ob.timerEntry = null;
            this._flushOutbox(route, side);
          }, 80);
        }
        return;
      }
      const raw = ob.items.shift();
      ob.bytes -= raw.length;
      try { dc.send(raw); } catch (_) {
        this._terminateBridgeRoute(route, 'ctrl-send-error');
        return;
      }
    }
    if (ob.timerEntry) {
      this._cancelTimer(ob.timerEntry);
      ob.timerEntry = null;
    }
  }

  _otherSide(side) {
    return side === 'low' ? 'high' : 'low';
  }

  _sidePeerId(route, side) {
    return side === 'low' ? route.lowId : route.highId;
  }

  async _processBridgeCtrl(route, fromSide, raw, msg, fileFailureEpoch = route.fileFailureEpoch || 0) {
    if (this.closed || route.closed) return;
    const other = this._otherSide(fromSide);
    switch (msg.type) {
      case 'file-pc-offer':
        await this._handleFileOffer(route, fromSide, msg);
        return;
      case 'file-pc-answer':
        await this._handleFileAnswer(route, fromSide, msg);
        return;
      case 'file-pc-reinit':
        this._handleFileReinit(route, fromSide, raw);
        return;
      case 'voice-offer':
        // The lexicographically smaller endpoint is the deterministic voice
        // offerer; ignore offers from the other side rather than forwarding
        // an SDP the receiver app would reject.
        if (fromSide === 'low') await this._handleVoiceOffer(route, fromSide, msg);
        return;
      case 'voice-answer':
        await this._handleVoiceAnswer(route, fromSide, msg);
        return;
      case 'voice-stop':
        this._handleVoiceStop(route, fromSide, raw);
        return;
      case 'file-meta':
      case 'file-done':
      case 'file-abort':
      case 'file-accept':
      case 'file-reject':
      case 'file-done-ack':
        // Keep seq ownership across filePc rebuilds: old receipts and queued
        // ctrl work must never acknowledge a replacement transport's files.
        if (!this._trackFileControl(route, fromSide, msg, fileFailureEpoch)) return;
        // File ctrl must not outrun the bridge's own real filePc lanes. Held
        // (per direction, bounded) until all 4 lanes are open on both legs.
        if (route.file && route.file.ready && !route.file.failed) {
          this._enqueueOutbox(route, other, raw);
        } else {
          this._holdFileData(route, fromSide, raw);
        }
        return;
      default:
        // dc-ping/pong, chat-*, display-name, device-info, peer-leave,
        // voice-state and every other app ctrl frame are forwarded verbatim.
        this._enqueueOutbox(route, other, raw);
        return;
    }
  }

  // ---------------------------------------------------------------------------
  // filePc interception: two real PCs, 4 pre-created output lanes, ArrayBuffer
  // zero-copy piping with bounded bufferedAmount backpressure.
  // ---------------------------------------------------------------------------

  _fileMsg(msg, type, sdp) {
    const out = { ...msg, type, sdp };
    if (msg.sup !== undefined && !(typeof msg.sup === 'string' && msg.sup.length <= 16)) delete out.sup;
    return out;
  }

  _trackFileControl(route, fromSide, msg, epoch) {
    const transfers = route.fileTransfers ||= {
      low: new Set(), high: new Set(),
      seen: { low: 0, high: 0 }, failedThrough: { low: 0, high: 0 }
    };
    const reply = msg.type === 'file-accept' || msg.type === 'file-reject' || msg.type === 'file-done-ack';
    const sender = reply ? this._otherSide(fromSide) : fromSide;
    const pending = transfers[sender];
    if (msg.type === 'file-meta') {
      transfers.seen[sender] = Math.max(transfers.seen[sender], msg.seq);
      if (epoch !== (route.fileFailureEpoch || 0) || msg.seq <= transfers.failedThrough[sender]) {
        // A sender may have allocated a seq before the failure but emitted its
        // metadata later. Fail that old work explicitly, never replay it.
        transfers.failedThrough[sender] = Math.max(transfers.failedThrough[sender], msg.seq);
        this._sendCtrlObject(route, sender, { type: 'file-reject', seq: msg.seq });
        this._sendCtrlObject(route, this._otherSide(sender), { type: 'file-abort', seq: msg.seq });
        return false;
      }
      if (pending.size >= MAX_QUEUE_FRAMES && !pending.has(msg.seq)) {
        // Without bounded receipt ownership we cannot safely isolate a file.
        this._terminateBridgeRoute(route, 'file-transfer-limit');
        return false;
      }
      pending.add(msg.seq);
    } else {
      if (epoch !== (route.fileFailureEpoch || 0) || !pending.has(msg.seq)) return false;
      if (msg.type === 'file-abort' || msg.type === 'file-reject' || msg.type === 'file-done-ack') {
        pending.delete(msg.seq);
      }
    }
    return true;
  }

  _clearFileHolds(route) {
    for (const side of ['low', 'high']) {
      const hold = route.fileHolds[side];
      this._cancelTimer(hold.timerEntry);
      hold.timerEntry = null;
      hold.items = [];
      hold.bytes = 0;
    }
  }

  _holdFileData(route, fromSide, raw) {
    if (this.closed || route.closed) return;
    const hold = route.fileHolds[fromSide];
    hold.items.push(raw);
    hold.bytes += raw.length;
    if (hold.items.length > MAX_QUEUE_FRAMES || hold.bytes > MAX_FILE_HOLD_BYTES) {
      this._terminateBridgeRoute(route, 'file-hold-limit');
      return;
    }
    if (!hold.timerEntry) {
      hold.timerEntry = this._setTimer(route.timers, () => {
        hold.timerEntry = null;
        if (this.closed || route.closed) return;
        if (route.file && route.file.ready && !route.file.failed) this._flushFileHolds(route);
        else this._terminateBridgeRoute(route, 'file-not-ready');
      }, FILE_READY_TIMEOUT_MS);
    }
    if (route.file && route.file.ready && !route.file.failed) this._flushFileHolds(route);
  }

  _flushFileHolds(route) {
    if (this.closed || route.closed) return;
    for (const side of ['low', 'high']) {
      const hold = route.fileHolds[side];
      this._cancelTimer(hold.timerEntry);
      hold.timerEntry = null;
      const items = hold.items.splice(0);
      hold.bytes = 0;
      for (const raw of items) this._enqueueOutbox(route, this._otherSide(side), raw);
      if (route.closed) return;
    }
  }

  _checkFileReady(route, file) {
    if (file.ready || file.failed || file.closed || route.closed) return;
    const openCount = (map) => {
      let n = 0;
      for (const dc of map.values()) if (dc.readyState === 'open') n++;
      return n;
    };
    if (openCount(file.lanesOffer) >= FILE_CHANNEL_COUNT
      && openCount(file.lanesAnswer) >= FILE_CHANNEL_COUNT) {
      file.ready = true;
      this._flushFileHolds(route);
    }
  }

  _newFileLegPc(route, file, side, isOfferer) {
    const pc = this.createPeerConnection();
    pc.addEventListener('icecandidate', (ev) => {
      if (this.closed || route.closed || file.failed || file.closed) return;
      const cand = this._candidateFromEvent(ev.candidate);
      if (!cand) return;
      this._sendCtrlObject(route, side, { type: 'file-pc-ice', candidate: cand });
    });
    pc.addEventListener('connectionstatechange', () => {
      if (this.closed || route.closed) return;
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') this._failFileGeneration(route, file, 'file-pc-' + st);
    });
    pc.addEventListener('datachannel', (ev) => {
      if (this.closed || route.closed || file.failed || file.closed) return;
      if (side !== file.offerSide) { try { ev.channel.close(); } catch (_) {} return; }
      const m = /^file-(\d+)$/.exec(ev.channel.label || '');
      if (!m) { try { ev.channel.close(); } catch (_) {} return; }
      const lane = Number(m[1]);
      if (lane < 0 || lane >= FILE_CHANNEL_COUNT) { try { ev.channel.close(); } catch (_) {} return; }
      this._setupFileLane(route, file, side, lane, ev.channel);
    });
    return pc;
  }

  _setupFileLane(route, file, side, lane, dc) {
    const map = side === file.offerSide ? file.lanesOffer : file.lanesAnswer;
    if (route.closed || file.failed || file.closed || map.has(lane) || lane < 0 || lane >= FILE_CHANNEL_COUNT) {
      try { dc.close(); } catch (_) {}
      return;
    }
    map.set(lane, dc);
    try { dc.binaryType = 'arraybuffer'; } catch (_) {}
    try { dc.bufferedAmountLowThreshold = FILE_LOW_WATERMARK; } catch (_) {}
    dc.onopen = () => {
      if (this.closed || route.closed || file.failed || file.closed) return;
      this._checkFileReady(route, file);
      this._flushFileQueueTarget(route, file, side, lane);
    };
    dc.onmessage = (ev) => {
      if (this.closed || route.closed || file.failed || file.closed) return;
      this._onFileLaneData(route, file, side, lane, ev.data);
    };
    dc.onclose = () => {
      if (this.closed || route.closed || file.failed || file.closed) return;
      this._failFileGeneration(route, file, 'file-lane-close');
    };
    dc.onerror = () => {
      if (this.closed || route.closed || file.failed || file.closed) return;
      this._failFileGeneration(route, file, 'file-lane-error');
    };
    dc.onbufferedamountlow = () => {
      if (this.closed || route.closed || file.failed || file.closed) return;
      this._flushFileQueueTarget(route, file, side, lane);
    };
    this._flushFileQueueTarget(route, file, side, lane);
  }

  _onFileLaneData(route, file, fromSide, lane, data) {
    if (this.closed || route.closed || file.failed || file.closed) return;
    // ArrayBuffer forwarded directly: no base64, no copy, exact packet bytes.
    if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_FILE_FRAME_BYTES) {
      this._terminateBridgeRoute(route, 'file-frame-limit');
      return;
    }
    const q = fromSide === file.offerSide ? file.qOA[lane] : file.qAO[lane];
    if (q.items.length >= MAX_FILE_QUEUE_FRAMES || file.qBytes + data.byteLength > MAX_FILE_QUEUE_BYTES) {
      // No chunk may be silently dropped. Fail this entire file generation,
      // including its outstanding receipts, while keeping ctrl/media alive.
      this._failFileGeneration(route, file, 'file-backpressure');
      return;
    }
    q.items.push(data);
    q.bytes += data.byteLength;
    file.qBytes += data.byteLength;
    this._flushFileQueueTarget(route, file, this._otherSide(fromSide), lane);
  }

  _flushFileQueueTarget(route, file, toSide, lane) {
    if (this.closed || route.closed || file.failed || file.closed) return;
    const fromSide = this._otherSide(toSide);
    const q = fromSide === file.offerSide ? file.qOA[lane] : file.qAO[lane];
    const targetMap = toSide === file.offerSide ? file.lanesOffer : file.lanesAnswer;
    const dc = targetMap.get(lane);
    if (!dc || dc.readyState !== 'open') return;
    while (q.items.length && dc.bufferedAmount <= FILE_HIGH_WATERMARK) {
      const buf = q.items.shift();
      q.bytes -= buf.byteLength;
      file.qBytes -= buf.byteLength;
      try { dc.send(buf); } catch (_) {
        this._failFileGeneration(route, file, 'file-lane-send');
        return;
      }
    }
    if (q.items.length) this._armFileQueueFlush(route, file, fromSide, lane);
    else if (q.timerEntry) {
      this._cancelTimer(q.timerEntry);
      q.timerEntry = null;
    }
  }

  _armFileQueueFlush(route, file, fromSide, lane) {
    const q = fromSide === file.offerSide ? file.qOA[lane] : file.qAO[lane];
    if (q.timerEntry || !q.items.length || file.failed || file.closed) return;
    q.timerEntry = this._setTimer(file.timers, () => {
      q.timerEntry = null;
      this._flushFileQueueTarget(route, file, this._otherSide(fromSide), lane);
    }, 100);
  }

  _adoptFilePendingIce(route, file, side) {
    const list = route.pendingFileIce[side].splice(0);
    const pending = side === file.offerSide ? file.pendingIceOffer : file.pendingIceAnswer;
    for (const cand of list) {
      if (pending.length >= ICE_QUEUE_MAX) break;
      pending.push(cand);
    }
  }

  async _handleFileOffer(route, fromSide, msg) {
    if (this.closed || route.closed) return;
    const answerSide = this._otherSide(fromSide);
    const hadOld = route.fileGen > 0;
    if (route.file) this._failFileGeneration(route, route.file, 'file-replaced', false);
    if (route.closed) return;
    this._clearFileHolds(route);
    // Preserve pre-offer trickle candidates: local SLD can emit candidates
    // before the offer frame reaches us; _adoptFilePendingIce attaches them to
    // the new legs and the ufrag fence discards any stale-generation ones.
    const file = {
      gen: ++route.fileGen,
      offerSide: fromSide,
      answerSide,
      pcOffer: null,
      pcAnswer: null,
      lanesOffer: new Map(),
      lanesAnswer: new Map(),
      pendingIceOffer: [],
      pendingIceAnswer: [],
      qOA: Array.from({ length: FILE_CHANNEL_COUNT }, () => ({ items: [], bytes: 0, timerEntry: null })),
      qAO: Array.from({ length: FILE_CHANNEL_COUNT }, () => ({ items: [], bytes: 0, timerEntry: null })),
      qBytes: 0,
      ready: false,
      failed: false,
      closed: false,
      building: true,
      timers: new Set()
    };
    route.file = file;
    const isCurrent = () => !this.closed && !route.closed && route.file === file && !file.failed && !file.closed;
    const answerMsg = this._fileMsg(msg, 'file-pc-answer', '');
    const offerMsg = this._fileMsg(msg, 'file-pc-offer', '');

    const answerTask = async () => {
      try {
        const pc = this._newFileLegPc(route, file, fromSide, false);
        file.pcOffer = pc;
        this._adoptFilePendingIce(route, file, fromSide);
        await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        if (!isCurrent()) return;
        this._drainCandidates(pc, file.pendingIceOffer);
        const answer = await pc.createAnswer();
        if (!isCurrent()) return;
        await pc.setLocalDescription(answer);
        if (!isCurrent()) return;
        const sdp = pc.localDescription && pc.localDescription.sdp;
        if (!validSdp(sdp)) throw new Error('bad file answer');
        this._sendCtrlObject(route, fromSide, { ...answerMsg, sdp });
      } catch (_) {
        if (isCurrent()) this._terminateBridgeRoute(route, 'file-answer-error');
      }
    };

    const offerTask = async () => {
      try {
        // On filePc rebuild, let the previous answerer leg finish closing and
        // let any in-flight old-generation answer drain before offering anew.
        if (hadOld) {
          const ok = await this._waitTimer(file.timers, FILE_REBUILD_SETTLE_MS);
          if (!ok || !isCurrent()) return;
        }
        const pc = this._newFileLegPc(route, file, answerSide, true);
        file.pcAnswer = pc;
        this._adoptFilePendingIce(route, file, answerSide);
        // Output pre-creates all 4 ordered file lanes before offer.
        for (let lane = 0; lane < FILE_CHANNEL_COUNT; lane++) {
          const dc = pc.createDataChannel('file-' + lane, { ordered: true });
          this._setupFileLane(route, file, answerSide, lane, dc);
        }
        const offer = await pc.createOffer();
        if (!isCurrent() || file.pcAnswer !== pc) return;
        await pc.setLocalDescription(offer);
        if (!isCurrent() || file.pcAnswer !== pc) return;
        const sdp = pc.localDescription && pc.localDescription.sdp;
        if (!validSdp(sdp)) throw new Error('bad file offer');
        this._sendCtrlObject(route, answerSide, { ...offerMsg, sdp });
      } catch (_) {
        if (isCurrent()) this._terminateBridgeRoute(route, 'file-offer-error');
      }
    };

    await Promise.all([answerTask(), offerTask()]);
    if (isCurrent()) file.building = false;
  }

  async _handleFileAnswer(route, fromSide, msg) {
    if (this.closed || route.closed) return;
    const file = route.file;
    if (!file || file.failed || file.closed || fromSide !== file.answerSide) return;
    const pc = file.pcAnswer;
    // Old-generation answer guard: only the current local offer may be answered.
    if (!pc || pc.signalingState !== 'have-local-offer' || pc.localDescription?.type !== 'offer') return;
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      if (this.closed || route.closed || route.file !== file || file.failed) return;
      this._drainCandidates(pc, file.pendingIceAnswer);
    } catch (_) {
      if (route.file === file && !file.failed) this._failFileGeneration(route, file, 'file-answer-error');
    }
  }

  _handleFileReinit(route, fromSide, raw) {
    if (this.closed || route.closed) return;
    const now = Date.now();
    if (now - route.lastReinitAt < 1000) return;
    const file = route.file;
    if (file && (file.building || file.ready || !file.failed && !file.closed)) return;
    route.lastReinitAt = now;
    this._enqueueOutbox(route, this._otherSide(fromSide), raw);
  }

  _handleFileIce(route, fromSide, msg) {
    if (this.closed || route.closed) return;
    const cand = this._normalizeCandidate(msg.candidate);
    if (!cand) return; // app's own queueFileIceCandidate drops malformed candidates
    const file = route.file;
    if (!file || file.failed || file.closed) {
      this._queuePreFileIce(route, fromSide, cand);
      return;
    }
    const pc = fromSide === file.offerSide ? file.pcOffer : file.pcAnswer;
    if (!pc) {
      this._queuePreFileIce(route, fromSide, cand);
      return;
    }
    const pending = fromSide === file.offerSide ? file.pendingIceOffer : file.pendingIceAnswer;
    if (!this._applyCandidate(pc, cand, pending)) {
      this._terminateBridgeRoute(route, 'file-ice-queue');
    }
  }

  _queuePreFileIce(route, side, cand) {
    const list = route.pendingFileIce[side];
    if (list.length >= ICE_QUEUE_MAX) return;
    list.push(cand);
  }

  _destroyFile(route, file) {
    if (!file) return true;
    file.failed = true;
    file.closed = true;
    this._clearTimerSet(file.timers);
    for (const q of [...file.qOA, ...file.qAO]) {
      this._cancelTimer(q.timerEntry);
      q.timerEntry = null;
      q.items = [];
      q.bytes = 0;
    }
    file.qBytes = 0;
    for (const map of [file.lanesOffer, file.lanesAnswer]) {
      for (const dc of map.values()) {
        try { dc.onopen = dc.onmessage = dc.onclose = dc.onerror = dc.onbufferedamountlow = null; } catch (_) {}
        try { dc.close(); } catch (_) {}
      }
      map.clear();
    }
    let isolated = !file.ready || !!(file.pcOffer && file.pcAnswer);
    for (const pc of [file.pcOffer, file.pcAnswer]) {
      if (!pc) continue;
      try { pc.close(); } catch (_) { isolated = false; }
      if (pc.connectionState !== 'closed') isolated = false;
    }
    file.pcOffer = null;
    file.pcAnswer = null;
    if (route.file === file) route.file = null;
    return isolated;
  }

  _failFileGeneration(route, file, reason, clearPendingIce = true) {
    if (!file || file.failed || file.closed || route.closed || route.file !== file) return;
    // Fence callbacks before closing anything. The endpoint apps settle all
    // unconfirmed receipts/incomplete receives when their real file lanes close.
    route.fileFailureEpoch = (route.fileFailureEpoch || 0) + 1;
    const isolated = this._destroyFile(route, file);
    this._clearFileHolds(route);
    if (clearPendingIce) route.pendingFileIce.low.length = route.pendingFileIce.high.length = 0;
    if (!isolated) {
      this._terminateBridgeRoute(route, reason + '-isolation-failed');
      return;
    }
    // A buffered old done/ack must not escape after the failure notifications.
    // Preserve all chat/voice/control traffic in its original order.
    for (const side of ['low', 'high']) {
      const ob = route.outbox[side];
      ob.items = ob.items.filter((raw) => !decodeCtrlFrame(raw)?.type.startsWith('file-'));
      ob.bytes = ob.items.reduce((sum, raw) => sum + raw.length, 0);
    }
    const transfers = route.fileTransfers;
    if (transfers) {
      for (const sender of ['low', 'high']) {
        transfers.failedThrough[sender] = transfers.seen[sender];
        for (const seq of transfers[sender]) {
          this._sendCtrlObject(route, sender, { type: 'file-reject', seq });
          this._sendCtrlObject(route, this._otherSide(sender), { type: 'file-abort', seq });
          if (route.closed) return; // ctrl cannot carry failure: whole-route fallback
        }
        transfers[sender].clear();
      }
    }
    // File-only recovery/reinit remains the endpoints' existing bounded path.
    // No failed transfer is queued for resend on the replacement transport.
  }

  // ---------------------------------------------------------------------------
  // voicePc interception: full-SDP two-leg voicePCs + bidirectional audio pipe
  // ---------------------------------------------------------------------------

  _destroyVoice(route, voice, notifySides) {
    if (!voice) return;
    voice.closed = true;
    this._closeAudioSinks(voice);
    this._clearTimerSet(voice.timers);
    // Teardown never re-binds pending tracks; just drop their references.
    if (voice.low) { voice.low.pendingTracks = []; }
    if (voice.high) { voice.high.pendingTracks = []; }
    this._closePcQuietly(voice.low && voice.low.pc);
    this._closePcQuietly(voice.high && voice.high.pc);
    if (route.voice === voice) route.voice = null;
    if (!this.closed && !route.closed && Array.isArray(notifySides)) {
      for (const side of notifySides) {
        this._sendCtrlObject(route, side, { type: 'voice-stop' });
      }
    }
  }

  _newVoiceLegPc(route, voice, side) {
    const pc = this.createPeerConnection();
    const leg = side === 'low' ? voice.low : voice.high;
    leg.pc = pc;
    if (leg.pendingTracks && leg.pendingTracks.length) this._flushPendingTracks(route, voice, leg);
    pc.addEventListener('track', (ev) => {
      if (this.closed || route.closed || voice.closed) return;
      this._pipeTrack(route, voice, side, ev);
    });
    pc.addEventListener('iceconnectionstatechange', () => {
      if (this.closed || route.closed || voice.closed) return;
      const st = pc.iceConnectionState;
      if (st === 'failed' || st === 'closed') this._destroyVoice(route, voice, ['low', 'high']);
    });
    pc.addEventListener('connectionstatechange', () => {
      if (this.closed || route.closed || voice.closed) return;
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') this._destroyVoice(route, voice, ['low', 'high']);
    });
    return pc;
  }

  async _handleVoiceOffer(route, fromSide, msg) {
    if (this.closed || route.closed) return;
    if (route.voice) this._destroyVoice(route, route.voice, null);
    const voice = {
      gen: ++route.voiceGen,
      attemptId: msg.attemptId,
      origOffer: msg,
      low: { pc: null, pendingTracks: [] },
      high: { pc: null, pendingTracks: [] },
      timers: new Set(),
      closed: false
    };
    route.voice = voice;
    const isCurrent = () => !this.closed && !route.closed && route.voice === voice && !voice.closed;
    const answerTask = async () => {
      try {
        const pc = this._newVoiceLegPc(route, voice, 'low');
        await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        if (!isCurrent()) return;
        this._primeSendrecv(pc);
        this._flushPendingTracks(route, voice, voice.low);
        const answer = await pc.createAnswer();
        if (!isCurrent()) return;
        await pc.setLocalDescription(answer);
        if (!isCurrent()) return;
        // voice uses full pre-gathered SDP (no voice-ice in app.js).
        await this._waitIceGather(pc, voice.timers, VOICE_ICE_TIMEOUT_MS);
        if (!isCurrent()) return;
        const sdp = pc.localDescription && pc.localDescription.sdp;
        if (!validSdp(sdp)) throw new Error('bad voice answer');
        this._sendCtrlObject(route, fromSide, {
          ...voice.origOffer, type: 'voice-answer', attemptId: voice.attemptId, sdp
        });
        this._flushPendingTracks(route, voice, voice.low);
      } catch (_) {
        if (isCurrent()) this._destroyVoice(route, voice, ['low', 'high']);
      }
    };
    const offerTask = async () => {
      try {
        const pc = this._newVoiceLegPc(route, voice, 'high');
        pc.addTransceiver('audio', { direction: 'sendrecv' });
        this._flushPendingTracks(route, voice, voice.high);
        const offer = await pc.createOffer();
        if (!isCurrent() || voice.high.pc !== pc) return;
        await pc.setLocalDescription(offer);
        if (!isCurrent() || voice.high.pc !== pc) return;
        await this._waitIceGather(pc, voice.timers, VOICE_ICE_TIMEOUT_MS);
        if (!isCurrent()) return;
        const sdp = pc.localDescription && pc.localDescription.sdp;
        if (!validSdp(sdp)) throw new Error('bad voice offer');
        this._sendCtrlObject(route, this._otherSide(fromSide), {
          ...voice.origOffer, type: 'voice-offer', attemptId: voice.attemptId, sdp
        });
      } catch (_) {
        if (isCurrent()) this._destroyVoice(route, voice, ['low', 'high']);
      }
    };
    await Promise.all([answerTask(), offerTask()]);
  }

  async _handleVoiceAnswer(route, fromSide, msg) {
    if (this.closed || route.closed) return;
    const voice = route.voice;
    if (!voice || voice.closed || fromSide !== 'high') return;
    // Stale voice answer from an older attempt never touches the new PCs.
    if (msg.attemptId !== voice.attemptId) return;
    const pc = voice.high.pc;
    if (!pc || pc.signalingState !== 'have-local-offer') return;
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      if (this.closed || route.closed || route.voice !== voice || voice.closed) return;
      this._flushPendingTracks(route, voice, voice.high);
    } catch (_) {
      if (route.voice === voice && !voice.closed) this._destroyVoice(route, voice, ['low', 'high']);
    }
  }

  _handleVoiceStop(route, fromSide, raw) {
    if (this.closed || route.closed) return;
    if (route.voice) this._destroyVoice(route, route.voice, null);
    this._enqueueOutbox(route, this._otherSide(fromSide), raw);
  }

  // ---------------------------------------------------------------------------
  // Full teardown (no epoch leakage, no callbacks after close)
  // ---------------------------------------------------------------------------

  _closeAudioSinks(owner) {
    if (!owner.audioSinks) return;
    for (const sink of owner.audioSinks.values()) {
      sink.pause();
      sink.srcObject = null;
    }
    owner.audioSinks.clear();
  }

  _closeRouteSilently(route) {
    if (!route || route.disposed) return;
    route.disposed = true;
    route.closed = true;
    this._closeAudioSinks(route);
    this._clearTimerSet(route.timers);
    if (route.kind === 'endpoint') {
      if (route.dc) {
        try { route.dc.onopen = route.dc.onmessage = route.dc.onerror = route.dc.onclose = null; } catch (_) {}
      }
      if (route.pc) {
        try { route.pc.ontrack = route.pc.ondatachannel = null; } catch (_) {}
      }
      this._closePcQuietly(route.pc);
      return;
    }
    if (route.file) this._destroyFile(route, route.file);
    this._clearFileHolds(route);
    if (route.voice) this._destroyVoice(route, route.voice, null);
    for (const side of ['low', 'high']) {
      const ob = route.outbox[side];
      this._cancelTimer(ob.timerEntry);
      ob.timerEntry = null;
      ob.items = [];
      ob.bytes = 0;
      const leg = route[side];
      const dc = leg.dc;
      if (dc) {
        try { dc.onopen = dc.onmessage = dc.onerror = dc.onclose = dc.onbufferedamountlow = null; } catch (_) {}
        try { dc.close(); } catch (_) {}
      }
      this._closePcQuietly(leg.pc);
    }
    route.pendingFileIce.low = [];
    route.pendingFileIce.high = [];
  }
}
