// Manual-code codec (pure helpers: VD1 envelope, CRC32, base64, room fingerprint).
import { encodeManualCode, decodeManualCode, roomFingerprint, normalizeRoomToken } from './manual-code.js';
import { PeerBridge } from './peer-bridge.js';
import { buildShareUrls, formatRoomHash, parseRoomHash, ROOM_MODES, SIGNAL_METHODS } from './room-links.js';
import { SHELL_MSG, isRoomCommand, isRoomReport } from './shell-protocol.js';
import {
  decodeCtrlFrame, encodeCtrlFrame, validSdp, validPeerId, isPeerUuid, PEER_UUID_RE, TRACKER_PEER_RE,
  FILE_ACCEPT_SUP, FILE_CHANNEL_COUNT, MAX_SIGNAL_FRAME_CHARS, MAX_CANDIDATE_CHARS,
  CHAT_TEXT_MAX_CODEPOINTS, CHAT_NAME_MAX_CODEPOINTS, CHAT_RETENTION_MAX_RECORDS, CHAT_SYNC_BATCH_MAX_RECORDS,
} from './ctrl-protocol.js';
// FilePc wire framing, receive geometry, name/MIME sanitation and lane
// backpressure (pure helpers; on-wire format unchanged).
import {
  FILE_CHUNK_SIZE, FILE_HIGH_WATERMARK, FILE_LOW_WATERMARK,
  FILE_RECEIVE_MAX_SIZE, validFileGeometry, encodeFilePacket,
  readFileFrameHeader, readFileFramePayload,
  sanitizeIncomingFileName, sanitizeIncomingMime, waitForBufferDrain,
} from './file-transfer.js';

    (() => {
      'use strict';

      // i18n (window.VDonzI18n from i18n.js, loaded sync in <head>).
      const t = window.VDonzI18n.t;
      const getLanguage = window.VDonzI18n.getLanguage;
      const setLanguage = window.VDonzI18n.setLanguage;

      // ============================================================
      // 1. Constants & Config
      // ============================================================
      const DEFAULT_TRACKERS = [
        'wss://tracker.openwebtorrent.com',
        'wss://tracker.webtorrent.dev',
        'wss://open.ftorrent.com:443',
        'wss://tracker.btorrent.xyz',
        'wss://tracker.files.fm:7073/announce',
        'wss://video.blender.org/tracker/socket',
        'wss://peertube.live/tracker/socket',
        'wss://open.tube/tracker/socket',
        'wss://qot.abiir.top:443/announce',
        'wss://tracker.novage.com.ua'
      ];

      const ICE_SERVERS = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' }
      ];

      const ICE_GATHER_TIMEOUT_MS = 2800;
      const P2P_CONNECT_TIMEOUT_MS = 15000; // Restored: 15s strict P2P watchdog (bind + manual-answer paths depend on it).
      const ICE_DISCONNECT_GRACE_MS = 12000; // Sustained 'disconnected' longer than this is treated as a dead peer (transient blips recover inside the window).
      const CTRL_PING_INTERVAL_MS = 4000; // Ctrl heartbeat: one tiny dc-ping per tick; peer replies dc-pong (nothing else).
      const PING_GRACE_MS = 12000; // No dc-pong for this long (≈ two missed pings) → same failure path as the ICE grace.
      const P2P_REPAIR_DELAY_MIN_MS = 600; // Coalesced fast re-discovery after an established edge dies (600-1000ms)
      const P2P_REPAIR_DELAY_JITTER_MS = 400;
      const P2P_REPAIR_RETRY_MS = 15500; // One bounded follow-up just past the 15s hello dedup window
      const TRACKER_CONNECT_TIMEOUT_MS = 10000; // Bounded per-attempt WS CONNECTING deadline
      const TRACKER_RETRY_BASE_MS = 2000; // Exponential backoff base on transport failure
      const TRACKER_RETRY_MAX_MS = 15000; // Backoff cap, plus 0~50% jitter
      const TRACKER_STABLE_MS = 8000; // OPEN held this long resets the backoff ladder
      const DISCOVERY_TIMEOUT_MS = 20000; // Room lookup notice, distinct from ICE watchdog
      const MAX_CONCURRENT_FILES = 2; // Up to 2 files transmitting simultaneously
      // FilePc wire framing, receive geometry and per-file limits live in
      // ./file-transfer.js (same 8-byte header, 64 KiB chunks).
      const FILE_RECEIVE_MAX_COUNT = 64; // Max simultaneous/retained incoming receive records per room.
      const FILE_RECEIVE_MAX_TOTAL = 512 * 1024 * 1024; // Aggregate per-room ceiling across all retained receive records (sum of item.size); metadata that would exceed it is rejected before allocation.
      const FILE_PC_REINIT_GRACE_MS = 800; // peer says its lanes are gone: let local close events propagate before one replacement offer.
      const FILE_PC_DEFERRED_OFFER_MS = 30000; // A replacement offer deferred behind local close detection stays adoptable only this long.
      const FILE_ACCEPT_TIMEOUT_MS = 5000; // Bounded wait for a capable receiver to accept file-meta before any binary is sent.
      const FILE_RECV_INACTIVITY_MS = 30000; // Bounded silence for an incomplete receive; refreshed only by a newly stored valid chunk.
      const FILE_DONE_TIMEOUT_MS = 30000; // Bounded wait, from file-done dispatch, for a capable receiver to confirm assembly. Early acks are captured, so fast receivers never wait on slower workers.
      const STORAGE_KEY_TRACKERS = 'v_donz_si_trackers_v2';
      const STORAGE_KEY_MQTT = 'v_donz_si_mqtt_v1';
      const STORAGE_KEY_NOSTR = 'v_donz_si_nostr_v1';
      const DISPLAY_NAME_STORAGE_KEY = 'v_donz_si_display_name_v1';
      // Stable per-browser identity UUID persisted for this origin and reused
      // across reloads/rooms. It IS the protocol/routing key (state.peerId) and
      // the stable user discriminator; the editable display name stays the
      // human-facing chat ID. The raw browser fingerprint signals never leave
      // the page — only this opaque UUID is announced.
      const PEER_UUID_STORAGE_KEY = 'v_donz_si_identity_uuid_v1';
      // Tracker wire identity stays the legacy 20-byte format that public
      // WebTorrent trackers expect; the app UUID remains authoritative.
      const TRACKER_PEER_PREFIX = '-VD0100-';
      const TRACKER_PEER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
      const TRACKER_PEER_TOKEN_LEN = 12;
      // Saved rooms: room ID + mode + signaling method + last-entry time, this
      // browser only. The room key IS the credential, so nothing else is kept
      // and nothing is synced; one room is active at a time in this tab.
      const SAVED_ROOMS_STORAGE_KEY = 'v_donz_si_saved_rooms_v1';
      const SAVED_ROOMS_MAX = 8;
      const MUTED_ROOMS_STORAGE_KEY = 'v_donz_si_muted_rooms_v1';
      const MUTED_ROOMS_MAX = 100;
      // Conversation sidebar collapsed/expanded (desktop/tablet only): one
      // boolean, this browser only. Mobile keeps its drawer flow and ignores it.
      const CONVERSATION_COLLAPSED_STORAGE_KEY = 'v_donz_si_conversation_collapsed_v1';
      // Multi-room shell: the parent tab hosts one same-origin iframe per
      // joined room (each running this engine with ?embed=1), so switching
      // the visible room never tears down another room's session. Only OBS
      // clean mode stays a direct standalone page.
      const MAX_LIVE_ROOMS = 4;
      const SHELL_EMBED_PARAM = 'embed';
      // ?embed=1 runs the engine as a shell-owned room frame: no shell of its
      // own (recursion is structurally impossible), parent-owned lists and
      // storage sync suppressed, sidebar hidden. Works top-level too, which
      // legacy engine tests use to reach unchanged in-room behavior.
      const embedMode = new URLSearchParams(window.location.search).get(SHELL_EMBED_PARAM) === '1';
      if (embedMode) document.body.classList.add('embed-mode');
      // Top-level ?embed=1 (no parent shell) is a plain engine page, so it is
      // fully visible; only a real framed instance starts hidden.
      const embedFramed = embedMode && window.parent !== window;
      // Framed-only chrome hiding lives in CSS; a top-level ?embed=1 page
      // keeps its normal, fully visible engine UI.
      if (embedFramed) document.body.classList.add('embed-framed');
      const CHAT_CAPABILITY = 'chat-v1';
      const VOICE_CAPABILITY = 'voice-v1';
      // Durable local history (IndexedDB, NOT cookies): a cookie is capped at
      // ~4 KiB, so arbitrary text + file bytes cannot live there — and cookies
      // accompany every same-origin request, so they are the wrong place for
      // retained chat. IndexedDB has no per-origin request leakage and holds
      // megabytes. See the retention constants below for the full policy.
      const CHAT_IDB_NAME = 'v_donz_si_chat_v3';
      const CHAT_IDB_VERSION = 2;
      const CHAT_IDB_MSGS = 'msgs';   // per-room encrypted record batch: {k: roomFp, e: iv||ct}
      const CHAT_IDB_FILES = 'files'; // per-attachment encrypted bytes: {aid: roomFp+'|'+aid, e: chunked AES-GCM}
      const CHAT_RETENTION_MS = 48 * 60 * 60 * 1000; // Own chat/files stay 48h after leaving; expired entries are pruned on startup and room access.
      const CHAT_RETENTION_MAX_FILE_BYTES = 512 * 1024 * 1024; // Aggregate retained attachment bytes per origin (oldest evicted first).
      const CHAT_FILE_ENCRYPT_CHUNK = 1024 * 1024; // Attachment bytes are AES-GCM sealed in 1 MiB chunks.
      const CHAT_EXCLUSIONS_MAX = 1000; // Local deletion tombstones; capped, pruned with the same 48h horizon.
      const CHAT_SYNC_MAX_RECORDS = 200; // History replay covers every retained non-expired record, byte-batched.
      const CHAT_SYNC_BATCH_MAX_BYTES = 12 * 1024; // Per ctrl batch: one DC message must stay far below the ~256 KiB channel limit.
      const CHAT_SYNC_OFFER_WINDOW_MS = 3000; // Collect offers this long, then pick exactly one donor (smallest peerId). A donor whose offer is delayed behind the shared persist lock (IDB read + room decrypt + post-write prune) still joins the pick inside this window, so the deterministic smallest-peerId choice actually holds.
      const CHAT_SYNC_MAX_ATTEMPTS = 3; // Donor left mid-replay: bounded retries with the next offer, then give up quietly.
      const CHAT_SYNC_ATTACHMENT_MAX = 512 * 1024 * 1024; // Per-attachment replay cap (mirrors FILE_RECEIVE_MAX_SIZE).
      const CHAT_SYNC_EXPIRY_MS = 60000; // Per-donor bounded replay window (set when the pull goes out).
      const CHAT_SYNC_RETRY_DELAY_MS = 800; // Backoff before the next replay attempt after a donor window expires.
      const CHAT_SYNC_CANCEL_ACK_MS = 1200; // Explicit user clear waits briefly for donor replay cancellation ACK.
      const CHAT_REACTION_EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🎉']; // Whitelist; order also fixes chip/picker order.
      const CHAT_REACTION_EMOJI_SET = new Set(CHAT_REACTION_EMOJI);
      const CHAT_REACTION_MAX_PEERS = 64; // Bounded reactors per emoji per record.
      const CHAT_TYPING_THROTTLE_MS = 1000; // Outgoing chat-typing throttle floor.
      const CHAT_TYPING_AUTO_OFF_MS = 2500; // Incoming typing auto-off window.
      const CHAT_TYPING_MAX_PEERS = 64; // Bounded concurrent typing peers tracked.
      const CHAT_PIN_STORAGE_KEY = 'v_donz_si_chat_pinned_v1'; // Local-only per-room pin map keyed by the room fp (never the room secret).
      const CHAT_PIN_MAX_ROOMS = 100; // Bounded pin map entries.
      const CHAT_BYTES_WAIT_MS = 20000; // Donor-side cap for waiting on bytes of an in-flight live send before skipping.
      const CHAT_BYTES_POLL_MS = 300; // Donor-side poll interval while bytes are still pending.
      const DISPLAY_NAME_MAX_LENGTH = 24;
      const DISPLAY_NAME_SYNC_RETRY_MS = 1500;
      const DISPLAY_NAME_SYNC_MAX_ATTEMPTS = 8;
      const DEVICE_INFO_SYNC_RETRY_MS = 1500;
      const DEVICE_INFO_SYNC_MAX_ATTEMPTS = 8;
      const USER_AGENT_MAX_LENGTH = 200;
      const AUTO_METHOD = 'auto'; // MQTT + Nostr first; Tracker is a fallback.
      const AUTO_FALLBACK_MS = 2000;
      const MAX_BASE_PCS = 16; // Includes all pre-bind offer reservations, even during ICE gathering.
      const MAX_HELLOS = 128;
      const MAX_SEEN_OFFERS = 400;
      const AUTO_ENCRYPTED_METHODS = ['mqtt', 'nostr']; // one logical envelope, two transports

      // --- Trickle ICE constants (early-SDP over the encrypted envelopes) ---
      const TRICKLE_SUP = 'ti';            // sup bit: early-SDP supported in BOTH directions
      const TRICKLE_FLUSH_MS = 100;        // coalescing window for candidate batches
      const TRICKLE_MAX_CANDS = 64;        // cumulative prefix cap (sender stop, receiver reject)
      // ~1 KiB envelope headroom under the 36 KiB decoded plaintext seal
      // bound: each local toJSON record is budgeted ONCE at append (2x its
      // JSON UTF-8 bytes + separator covers JSON-in-JSON escaping), and
      // signalSend stringifies each emitted snapshot exactly once.
      const TRICKLE_CAND_BUDGET_CHARS = 34000;
      const HELLO_TTL_MS = 25000; // Presence replay window; mirrors the 25s hello cadence

      // ============================================================
      // 2. App State
      // ============================================================
      const state = {
        mode: 'home', // 'home' | 'push' | 'view' | 'file'
        globalStatus: { key: 'status.ready', args: {}, tone: '' },
        cleanMode: false,
        roomId: '',
        // Conversation-first UI is pure presentation: media pane visibility,
        // details drawer, mobile pane and the saved-room list (localStorage;
        // only the ACTIVE entry feeds signaling/media/chat state).
        roomUi: {
          mediaVisible: false, mediaUserChoice: false, detailsOpen: false, chatReply: null,
          // Composer edit mode (per-frame transient): { id, previousDraft }.
          chatEditing: null,
          // Message multi-select (per-frame transient): Set(record ids) or null.
          chatSelection: null,
          // Room-details shared content view (transient; default files tab).
          sharedTab: 'files', sharedLimit: 50,
          // Local-only per-room pinned message (record id + room fp key; never in records).
          chatPinnedId: null, chatPinnedFp: null,
          // Incoming typing peers: peerId -> { name, timer }; outgoing throttle state.
          typingPeers: new Map(), typingOutgoing: false, typingSentAt: 0,
          mobilePane: 'chat', recentRooms: [], mutedRooms: new Set(), unread: 0, searchQuery: '', roomFilter: 'all',
          // Docked sidebar collapsed to its rail (>= tablet width; the mobile
          // drawer ignores it). Presentation only, persisted locally.
          conversationCollapsed: false,
        // In-room chat find: purely local and never persisted. mediaHidden
        // remembers a media pane this search hid so closing restores it.
        chatSearch: { open: false, query: '', matches: [], index: -1, mediaHidden: false, resultsOpen: false },
        // Embed frames only: visibility handed over by the shell parent and
        // unread records accumulated while hidden (posted to the parent).
        // A fresh framed instance starts hidden; the parent's VISIBLE message
        // wins. A top-level ?embed=1 page is visible.
        shellVisible: !embedFramed, shellUnread: 0, shellEpoch: null, shellApplyPending: null,
        // Unread divider boundary for this frame's timeline: the first
        // record appended while hidden (pending), moved to shown on return.
        chatUnreadPending: null, chatUnreadShown: null,
        },
        // Multi-room shell (parent tab only): roomId -> { iframe, mode,
        // signal, live, ready, unread }, plus the visible room. Never used
        // inside an embed frame; switching rooms only toggles visibility.
        shell: { rooms: new Map(), visibleRoom: '', nextEpoch: 0, nextApply: 0 },
        infoHash: '',
        peerId: generatePeerId(),
        runId: 0, // Signaling ownership identity; bumped on room entry/restart/leave, guards stale signaling callbacks
        // Media/chat/file epoch: changes only with the ROOM (entry/leave) or a
        // full peer teardown restart — never on a keepEstablished settings
        // apply. PC-bound async work (file lanes, replay, stats, voice join,
        // attachment reads) keys on this so retained sessions stay usable.
        roomEpoch: 0,
        signalMethod: 'tracker', // 'tracker' | 'mqtt' | 'nostr' | 'manual'
        signalEntries: new Map(), // method -> Map(url -> { socket, timer, retryTimer, ... } for mqtt/nostr)
        signalRoom: null, // createSignalRoom() handle {topic, seal, open} for mqtt/nostr
        signalHellosSeen: new Map(), // peerId -> timestamp, dedup hello across endpoints
        p2pRepair: null, // { runId, roomId, pending, fastTimer, retryDue, retryTimer } coalesced edge-death rediscovery
        pendingSignalOffers: new Map(), // remoteId -> { pc, dcCtrl, offerId, expiry, run }
        seenOfferIds: new Map(), // offerId -> timestamp, dedup one logical envelope across routes
        autoRun: null, // {id, timer}; null outside active auto discovery
        trackerRoute: null, // identity also invalidates builds inside the same auto run
        helloTimer: null, // 25s presence keepalive in auto/mqtt/nostr rooms
        manualPending: null, // Single pending manual invite (including ICE collection)
        manualAnswer: null, // Current manual answer owner (including ICE collection)
        manualPublishedAnswer: null, // Last published answer: { session, code }
        manualInviteRev: 0, // Reset/new invite invalidates an in-flight answer.
        manualAppliedOffers: new Set(), // Offer IDs already consumed
        sockets: new Map(), // url -> { ws, status, timer, retryTimer, consecutiveFailures, openedAt, runId }
        runTrackerUrls: [], // Tracker list snapshot taken at route start; status rows render THIS, not live storage
        runEncryptedUrls: null, // { mqtt: string[], nostr: string[] } snapshot at encrypted start; null when not running
        pendingOffers: new Map(), // offerId -> { pc, dcCtrl, offer, createdAt }
        peers: new Map(), // remotePeerId -> PeerSession
        peerBridge: null, // Room-scoped, one-hop relay through directly connected members.
        localStream: null,
        isMuted: false,
        isCamOff: false,
        mirrorLocalCameraPreview: false,
        statsTimer: null,
        announceTimer: null,
        discoveryTimer: null,
        discoveryFired: false,
        discoveryHadProgress: false,
        offerBatchPromise: null, // Coalesces concurrent on-open offer generation
        transfers: new Map(), // transferId -> transferObj
        sendQueue: [],
        activeFileSends: 0,
        nextFileSeq: 1,
        pinnedTileId: null,
        viewQualityPreferences: new Map(),
        viewQualitySequence: 0,
        selectedViewPeerId: null,
        displayName: loadStoredDisplayName(),
        localSourceType: 'camera',
        localAddress: null,
        chatRecords: [],
        chatPendingInserts: new WeakSet(), // Record objects not yet acknowledged by a durable write.
        chatSeen: new Set(),
        chatStorageOk: true,
        chatLastStatus: '',
        chatLastStatusKey: '', // i18n key of chatLastStatus ('' when none)
        chatLastStatusArgs: {}, // interpolation args for chatLastStatusKey (re-rendered on langchange)
        chatLoadStatusId: null, // unique token of the load that currently owns 'chat.history.loading'
        voiceStream: null,
        voiceJoined: false,
        voiceMuted: false,
        voiceJoining: false,
        chatDb: null, // Opened IndexedDB handle (durable 48h local history).
        chatDbOpening: null, // Single in-flight openChatDb() promise; dedupes concurrent reopens.
        chatPersistChain: Promise.resolve(), // Serializes async persist work against synchronous snapshot flushes.
        chatRoomCtx: null, // { fp, key, loadGen } for the active room's durable store; identity-guarded against room switches.
        chatRoomLookup: null, // Early fingerprint lookup while the room's key/context is still loading.
        chatClearGenerations: new Map(), // roomId -> clear count; lets a clear land during loadChatForRoom's pre-context awaits and still be observed by that load.
        chatClearBoundaries: new Map(), // roomId -> ciphertext snapshot requested synchronously at the clear click.
        chatSyncIn: null, // Incoming replay session: { donorPeerId, expiresAt, seen:Set(rid) }
        chatSyncOut: new Map(), // remotePeerId -> { session }
        chatSyncCancelAcks: new Map(), // rid -> { peerId, timer, resolve } for explicit-clear cancels
        chatExclusions: null, // Local deletion tombstones for the active room: Map(rid -> { ts, aid? }); rid + durable-aid identity, survives "clear".
        chatRestorePending: new Set(), // transferIds with an in-flight durable-bytes restore (dedupes concurrent card refreshes)
        chatRestoreFailed: new Set(), // transferIds whose durable bytes could not be restored; card shows unavailable, no fake transfer row
      };

      // ============================================================
      // 3. DOM References
      // ============================================================
      const $ = (id) => document.getElementById(id);
      const els = {
        brandHomeBtn: $('brandHomeBtn'),
        globalStatusPill: $('globalStatusPill'),
        globalStatusText: $('globalStatusText'),
        leaveRoomBtn: $('leaveRoomBtn'),
        landingView: $('landingView'),
        studioView: $('studioView'),
        roomInput: $('roomInput'),
        roomFrameHost: $('roomFrameHost'),
        saveRoomBtn: $('saveRoomBtn'),
        savedRoomList: $('savedRoomList'),
        regenRoomBtn: $('regenRoomBtn'),
        copyRoomBtn: $('copyRoomBtn'),
        roomForm: $('roomForm'),
        signalConfigBtn: $('signalConfigBtn'),
        signalConfigDialog: $('signalConfigDialog'),
        signalConfigCloseBtn: $('signalConfigCloseBtn'),
        signalTrackerInput: $('signalTrackerInput'),
        signalMqttInput: $('signalMqttInput'),
        signalNostrInput: $('signalNostrInput'),
        signalTrackerSaveBtn: $('signalTrackerSaveBtn'),
        signalMqttSaveBtn: $('signalMqttSaveBtn'),
        signalNostrSaveBtn: $('signalNostrSaveBtn'),
        signalTrackerResetBtn: $('signalTrackerResetBtn'),
        signalMqttResetBtn: $('signalMqttResetBtn'),
        signalNostrResetBtn: $('signalNostrResetBtn'),
        signalTrackerFeedback: $('signalTrackerFeedback'),
        signalMqttFeedback: $('signalMqttFeedback'),
        signalNostrFeedback: $('signalNostrFeedback'),
        signalApplyBtn: $('signalApplyBtn'),
        signalApplyHint: $('signalApplyHint'),
        videoStage: $('videoStage'),
        videoGrid: $('videoGrid'),
        stagePlaceholder: $('stagePlaceholder'),
        languageSelect: $('languageSelect'),
        captureStatus: $('captureStatus'),
        receiverMonitorCard: $('receiverMonitorCard'),
        receiverList: $('receiverList'),
        selfInfoLine: $('selfInfoLine'),
        placeholderIcon: $('placeholderIcon'),
        placeholderTitle: $('placeholderTitle'),
        placeholderSub: $('placeholderSub'),
        hudRoleChip: $('hudRoleChip'),
        hudStreamChip: $('hudStreamChip'),
        exitCleanBtn: $('exitCleanBtn'),
        p2pErrorOverlay: $('p2pErrorOverlay'),
        p2pErrorDiag: $('p2pErrorDiag'),
        retryP2pBtn: $('retryP2pBtn'),
        dismissErrorBtn: $('dismissErrorBtn'),
        controlsCardTitle: $('controlsCardTitle'),
        peerCountLabel: $('peerCountLabel'),
        pushControlsWrap: $('pushControlsWrap'),
        viewControlsWrap: $('viewControlsWrap'),
        btnStartCam: $('btnStartCam'),
        btnStartScreen: $('btnStartScreen'),
        btnToggleMute: $('btnToggleMute'),
        btnToggleCam: $('btnToggleCam'),
        btnMirrorCam: $('btnMirrorCam'),
        btnStopMedia: $('btnStopMedia'),
        selResolution: $('selResolution'),
        selFps: $('selFps'),
        selBitrate: $('selBitrate'),
        selCodec: $('selCodec'),
        selHint: $('selHint'),
        chkProAudio: $('chkProAudio'),
        displayNameInput: $('displayNameInput'),
        displayNameSaveBtn: $('displayNameSaveBtn'),
        btnUnmuteView: $('btnUnmuteView'),
        btnFullscreen: $('btnFullscreen'),
        stageFullscreenBtn: $('stageFullscreenBtn'),
        btnPip: $('btnPip'),
        btnEnterClean: $('btnEnterClean'),
        btnReconnectView: $('btnReconnectView'),
        viewQualitySource: $('viewQualitySource'),
        viewQualityResolution: $('viewQualityResolution'),
        viewQualityBitrate: $('viewQualityBitrate'),
        viewQualityStatus: $('viewQualityStatus'),
        obsUrlInput: $('obsUrlInput'),
        copyObsUrlBtn: $('copyObsUrlBtn'),
        viewUrlInput: $('viewUrlInput'),
        copyViewUrlBtn: $('copyViewUrlBtn'),
        meetingUrlInput: $('meetingUrlInput'),
        copyMeetingUrlBtn: $('copyMeetingUrlBtn'),
        meetingLinkWrap: $('meetingLinkWrap'),
        icePairType: $('icePairType'),
        statBitrate: $('statBitrate'),
        statRes: $('statRes'),
        statRtt: $('statRtt'),
        statLoss: $('statLoss'),
        fileChannelStatus: $('fileChannelStatus'),
        fileDropZone: $('fileDropZone'),
        fileInput: $('fileInput'),
        transferList: $('transferList'),
        chatCard: $('chatCard'),
        chatList: $('chatList'),
        chatEmpty: $('chatEmpty'),
        chatComposer: $('chatComposer'),
        chatInput: $('chatInput'),
        chatSendBtn: $('chatSendBtn'),
        chatReplyBar: $('chatReplyBar'),
        chatReplyAuthor: $('chatReplyAuthor'),
        chatReplyExcerpt: $('chatReplyExcerpt'),
        chatReplyCancel: $('chatReplyCancel'),
        chatAttachBtn: $('chatAttachBtn'),
        chatFileInput: $('chatFileInput'),
        chatClearBtn: $('chatClearBtn'),
        chatContextMenu: $('chatContextMenu'),
        chatReceiptDetails: $('chatReceiptDetails'),
        chatSelectionBar: $('chatSelectionBar'),
        chatSelectionCount: $('chatSelectionCount'),
        chatSelectionCopy: $('chatSelectionCopy'),
        chatSelectionDelete: $('chatSelectionDelete'),
        chatSelectionCancel: $('chatSelectionCancel'),
        chatStatus: $('chatStatus'),
        chatPeerStatus: $('chatPeerStatus'),
        btnVoiceJoin: $('btnVoiceJoin'),
        btnVoiceMute: $('btnVoiceMute'),
        btnVoiceLeave: $('btnVoiceLeave'),
        voiceStatus: $('voiceStatus'),
        voiceAudioWrap: $('voiceAudioWrap'),
        trackerSummary: $('trackerSummary'),
        trackerStatusList: $('trackerStatusList'),
        signalSelect: $('signalSelect'),
        trackerStatusCard: $('trackerStatusCard'),
        signalStatusCard: $('signalStatusCard'),
        signalStatusTitle: $('signalStatusTitle'),
        signalSummary: $('signalSummary'),
        mqttStatusList: $('mqttStatusList'),
        nostrStatusList: $('nostrStatusList'),
        manualPanel: $('manualPanel'),
        manualOfferCode: $('manualOfferCode'),
        manualAnswerCode: $('manualAnswerCode'),
        manualOfferQr: $('manualOfferQr'),
        manualAnswerQr: $('manualAnswerQr'),
        manualOfferHint: $('manualOfferHint'),
        manualAnswerHint: $('manualAnswerHint'),
        manualGenOfferBtn: $('manualGenOfferBtn'),
        manualApplyOfferBtn: $('manualApplyOfferBtn'),
        manualApplyAnswerBtn: $('manualApplyAnswerBtn'),
        manualCopyOfferBtn: $('manualCopyOfferBtn'),
        manualCopyAnswerBtn: $('manualCopyAnswerBtn'),
        manualResetBtn: $('manualResetBtn'),
        toastWrap: $('toastWrap'),
        conversationNav: $('conversationNav'),
        chatColumn: $('chatColumn'),
        conversationNavCloseBtn: $('conversationNavCloseBtn'),
        conversationCollapseBtn: $('conversationCollapseBtn'),
        conversationList: $('conversationList'),
        conversationContextMenu: $('conversationContextMenu'),
        conversationLeaveBtn: $('conversationLeaveBtn'),
        conversationSearchInput: $('conversationSearchInput'),
        conversationSearchClearBtn: $('conversationSearchClearBtn'),
        conversationFilterBar: $('conversationFilterBar'),
        conversationTitle: $('conversationTitle'),
        conversationSubtitle: $('conversationSubtitle'),
        conversationAvatar: $('conversationAvatar'),
        conversationBackBtn: $('conversationBackBtn'),
        roomIdentityValue: $('roomIdentityValue'),
        roomDetailsBtn: $('roomDetailsBtn'),
        roomDetailsPanel: $('roomDetailsPanel'),
        roomDetailsCloseBtn: $('roomDetailsCloseBtn'),
        roomDetailsAvatar: $('roomDetailsAvatar'),
        roomDetailsName: $('roomDetailsName'),
        roomDetailsSubtitle: $('roomDetailsSubtitle'),
        roomShared: $('roomShared'),
        sharedCount: $('sharedCount'),
        sharedFilesBtn: $('sharedFilesBtn'),
        sharedLinksBtn: $('sharedLinksBtn'),
        sharedSearch: $('sharedSearch'),
        sharedList: $('sharedList'),
        sharedMoreBtn: $('sharedMoreBtn'),
        sharedEmpty: $('sharedEmpty'),
        roomMediaBtn: $('roomMediaBtn'),
        roomMediaPanel: $('roomMediaPanel'),
        roomMemberList: $('roomMemberList'),
        roomVoiceSummary: $('roomVoiceSummary'),
        chatJumpLatestBtn: $('chatJumpLatestBtn'),
        chatJumpCount: $('chatJumpCount'),
        chatScrollDate: $('chatScrollDate'),
        chatSearchBtn: $('chatSearchBtn'),
        chatSearchBar: $('chatSearchBar'),
        chatSearchInput: $('chatSearchInput'),
        chatSearchPrev: $('chatSearchPrev'),
        chatSearchNext: $('chatSearchNext'),
        chatSearchCount: $('chatSearchCount'),
        chatSearchResultsBtn: $('chatSearchResultsBtn'),
        chatSearchResults: $('chatSearchResults'),
        chatSearchClose: $('chatSearchClose'),
        chatUrlInput: $('chatUrlInput'),
        copyChatUrlBtn: $('copyChatUrlBtn')
      };

      // ============================================================
      // 4. Utility Functions & 10-Word Mnemonic Token (256-word list = 80-bit entropy)
      // ============================================================
      const MNEMONIC_WORDS = ["acorn", "agate", "alder", "amber", "anchor", "anise", "apple", "apron", "arbor", "arrow", "aspen", "atlas", "attic", "audio", "autumn", "azure", "badge", "baker", "bamboo", "banjo", "barley", "basil", "basin", "bayou", "beacon", "beech", "berry", "birch", "bison", "blade", "bloom", "bluff", "board", "bough", "brass", "bread", "breeze", "brick", "bridge", "brook", "brush", "cabin", "cairn", "camel", "canal", "canoe", "canyon", "caper", "cargo", "carol", "cedar", "cello", "chalk", "charm", "chest", "chime", "cider", "cinder", "citron", "civic", "clasp", "clear", "cliff", "cloak", "clock", "cloud", "clover", "coach", "coast", "cobalt", "cocoa", "comet", "coral", "cornet", "cotton", "court", "craft", "crane", "crater", "creek", "crest", "crisp", "crown", "crumb", "crypt", "cubic", "cumin", "curio", "curve", "cypress", "daisy", "delta", "depot", "desert", "diode", "diver", "doric", "dowel", "draft", "drake", "drift", "drone", "druid", "dunes", "dusk", "eagle", "earth", "easel", "ebony", "echo", "eddy", "egret", "elder", "ember", "enamel", "epoch", "equine", "ermine", "etch", "ether", "fable", "facet", "falcon", "fennel", "ferry", "fiber", "field", "fig", "finch", "fjord", "flame", "flank", "flask", "flint", "flock", "flora", "flute", "focus", "folio", "forge", "fossil", "foyer", "frame", "frost", "fudge", "fungi", "gable", "gale", "garnet", "gauge", "gavel", "gecko", "geode", "giant", "ginger", "glade", "glaze", "gleam", "glint", "globe", "gloss", "glyph", "goose", "gorge", "grain", "grant", "grape", "graph", "gravel", "grove", "guild", "gully", "harbor", "harp", "haven", "hazel", "heath", "hedge", "helix", "heron", "hickory", "hollow", "honey", "horizon", "hound", "humble", "husky", "hydra", "icicle", "ivory", "jacket", "jade", "jasper", "jolly", "joust", "judge", "juniper", "kayak", "keel", "kelp", "kernel", "kettle", "khaki", "kiln", "kiosk", "kite", "knoll", "koala", "label", "labyrinth", "lagoon", "lance", "larch", "lark", "laser", "latch", "laurel", "ledge", "lemon", "lemur", "lens", "lilac", "linen", "lizard", "llama", "lobby", "locket", "lodge", "lotus", "lumen", "lunar", "lute", "lynx", "lyric", "macaw", "magnet", "magpie", "mallet", "mango", "manor", "maple", "marble", "margin", "marsh", "mason", "meadow", "medal", "melon", "mesa", "meter", "mica", "midge", "miller", "mint", "mirror", "mist"];

      function generateMnemonicToken(wordCount = 10) {
        const arr = new Uint8Array(wordCount);
        crypto.getRandomValues(arr);
        const picked = [];
        for (let i = 0; i < wordCount; i++) {
          picked.push(MNEMONIC_WORDS[arr[i]]);
        }
        return picked.join('-');
      }

      function randomString(len) {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
        const arr = new Uint8Array(len);
        crypto.getRandomValues(arr);
        let out = '';
        for (let i = 0; i < len; i++) out += chars[arr[i] % chars.length];
        return out;
      }

      // Short human-visible discriminator: first 8 UUID chars; legacy ids keep
      // their last-5 tag.
      function shortPeerId(id) {
        const s = String(id || '');
        return isPeerUuid(s) ? s.slice(0, 8) : s.slice(-5);
      }
      function validOfferId(id) {
        return typeof id === 'string' && id.length === 20 && /^[A-HJ-NP-Za-km-z2-9]{20}$/.test(id);
      }
      function hasBaseSlot() {
        let used = state.peers.size + state.pendingSignalOffers.size + state.pendingOffers.size + Number(!!state.manualPending);
        for (const peer of state.peers.values()) if (peer.directProbe) used++;
        return used < MAX_BASE_PCS;
      }
      // Browser-fingerprint signals seed local identity generation only. They
      // are combined with crypto entropy so identical hardware/UA profiles get
      // distinct UUIDs, and with the persisted store so a browser keeps its
      // UUID across reloads/rooms.
      function collectFingerprintSignals() {
        const n = typeof navigator !== 'undefined' ? navigator : {};
        const s = typeof screen !== 'undefined' ? screen : {};
        let tz = '', locale = '';
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) {}
        try { locale = Intl.DateTimeFormat().resolvedOptions().locale || ''; } catch (_) {}
        return [
          'ua=' + (n.userAgent || ''),
          'lang=' + (n.language || ''),
          'langs=' + (Array.isArray(n.languages) ? n.languages.join(',') : ''),
          'platform=' + (n.platform || ''),
          'cores=' + (n.hardwareConcurrency || ''),
          'mem=' + (n.deviceMemory || ''),
          'touch=' + (n.maxTouchPoints || ''),
          'screen=' + [s.width || 0, s.height || 0, s.availWidth || 0, s.availHeight || 0, s.colorDepth || 0].join('x'),
          'dpr=' + (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 0),
          'tz=' + tz,
          'tzoff=' + new Date().getTimezoneOffset(),
          'locale=' + locale,
        ].join('|');
      }
      // Deterministic 128-bit FNV-1a-based digest of the local fingerprint
      // string; mixed into UUID bytes, never transmitted or persisted raw.
      function fingerprintDigestBytes(input) {
        const out = new Uint8Array(16);
        for (let lane = 0; lane < 4; lane++) {
          let h = (0x811c9dc5 ^ Math.imul(lane + 1, 0x9e3779b9)) >>> 0;
          for (let i = 0; i < input.length; i++) {
            h ^= input.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
          }
          h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
          h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0;
          h ^= h >>> 16;
          out[lane * 4] = (h >>> 24) & 255;
          out[lane * 4 + 1] = (h >>> 16) & 255;
          out[lane * 4 + 2] = (h >>> 8) & 255;
          out[lane * 4 + 3] = h & 255;
        }
        return out;
      }
      function formatUuidBytes(bytes) {
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
      }
      // Tracker compatibility encoding: 12 base-57 chars (the exact legacy
      // peer-id charset, 57^12 ≈ 2^70 states) pack into 72 UUID payload
      // bits, so a generated UUID <-> legacy tracker peer_id mapping is exact
      // and reversible. Remaining 50 UUID payload bits are deterministic
      // token-derived padding (canonical UUID v4 format stays intact).
      function trackerTokenFromDigits(digits) {
        if (!Array.isArray(digits) || digits.length !== TRACKER_PEER_TOKEN_LEN) return null;
        let token = '';
        for (let i = 0; i < TRACKER_PEER_TOKEN_LEN; i++) {
          const d = digits[i];
          if (!Number.isInteger(d) || d < 0 || d >= TRACKER_PEER_ALPHABET.length) return null;
          token += TRACKER_PEER_ALPHABET[d];
        }
        return token;
      }
      function trackerDigitsFromToken(token) {
        if (typeof token !== 'string' || token.length !== TRACKER_PEER_TOKEN_LEN) return null;
        const digits = new Array(TRACKER_PEER_TOKEN_LEN);
        for (let i = 0; i < TRACKER_PEER_TOKEN_LEN; i++) {
          const d = TRACKER_PEER_ALPHABET.indexOf(token[i]);
          if (d < 0) return null;
          digits[i] = d;
        }
        return digits;
      }
      function uuidFromTrackerDigits(digits) {
        const token = trackerTokenFromDigits(digits);
        if (!token) return null;
        const bytes = new Uint8Array(16);
        bytes[0] = (digits[0] << 2) | (digits[1] >> 4);
        bytes[1] = ((digits[1] & 0x0f) << 4) | (digits[2] >> 2);
        bytes[2] = ((digits[2] & 0x03) << 6) | digits[3];
        bytes[3] = (digits[4] << 2) | (digits[5] >> 4);
        bytes[4] = ((digits[5] & 0x0f) << 4) | (digits[6] >> 2);
        bytes[5] = ((digits[6] & 0x03) << 6) | digits[7];
        const tail = (digits[8] << 18) | (digits[9] << 12) | (digits[10] << 6) | digits[11];
        bytes[6] = 0x40 | ((tail >>> 20) & 0x0f);
        bytes[7] = (tail >>> 12) & 0xff;
        bytes[8] = 0x80 | ((tail >>> 6) & 0x3f);
        const derived = fingerprintDigestBytes('v-donz-si/tracker-uuid/v1|' + token);
        bytes[9] = ((derived[0] & 0x03) << 6) | (tail & 0x3f);
        for (let i = 0; i < 6; i++) bytes[10 + i] = derived[1 + i];
        return formatUuidBytes(bytes);
      }
      function trackerDigitsFromUuid(uuid) {
        if (typeof uuid !== 'string' || !PEER_UUID_RE.test(uuid)) return null;
        const hex = uuid.replace(/-/g, '');
        const bytes = new Uint8Array(16);
        for (let i = 0; i < 16; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        if ((bytes[6] & 0xf0) !== 0x40 || (bytes[8] & 0xc0) !== 0x80) return null;
        const digits = [
          bytes[0] >> 2,
          ((bytes[0] & 0x03) << 4) | (bytes[1] >> 4),
          ((bytes[1] & 0x0f) << 2) | (bytes[2] >> 6),
          bytes[2] & 0x3f,
          bytes[3] >> 2,
          ((bytes[3] & 0x03) << 4) | (bytes[4] >> 4),
          ((bytes[4] & 0x0f) << 2) | (bytes[5] >> 6),
          bytes[5] & 0x3f,
        ];
        const tail = ((bytes[6] & 0x0f) << 20) | (bytes[7] << 12) | ((bytes[8] & 0x3f) << 6) | (bytes[9] & 0x3f);
        digits.push((tail >>> 18) & 0x3f, (tail >>> 12) & 0x3f, (tail >>> 6) & 0x3f, tail & 0x3f);
        const token = trackerTokenFromDigits(digits);
        if (!token) return null;
        // Require the token-derived padding so arbitrary v4 UUIDs (imported
        // or injected) are not mistaken for the reversible alias image.
        const derived = fingerprintDigestBytes('v-donz-si/tracker-uuid/v1|' + token);
        if (((bytes[9] >> 6) & 0x03) !== (derived[0] & 0x03)) return null;
        for (let i = 0; i < 6; i++) if (bytes[10 + i] !== derived[1 + i]) return null;
        return digits;
      }
      function trackerPeerIdForUuid(uuid) {
        const digits = trackerDigitsFromUuid(uuid);
        if (digits) return TRACKER_PEER_PREFIX + trackerTokenFromDigits(digits);
        // Imported/pre-change UUIDs outside the reversible image still get a
        // deterministic valid 20-char alias; it cannot be inverted without the
        // local UUID (reported compatibility limitation, no generated ID hits it).
        const digest = fingerprintDigestBytes('v-donz-si/tracker-peer/v1|' + String(uuid || ''));
        let token = '';
        for (let i = 0; i < TRACKER_PEER_TOKEN_LEN; i++) token += TRACKER_PEER_ALPHABET[digest[i] % TRACKER_PEER_ALPHABET.length];
        return TRACKER_PEER_PREFIX + token;
      }
      function trackerIdentityFromPeerId(peerId) {
        if (typeof peerId !== 'string' || !TRACKER_PEER_RE.test(peerId)) return null;
        const digits = trackerDigitsFromToken(peerId.slice(TRACKER_PEER_PREFIX.length));
        return digits ? uuidFromTrackerDigits(digits) : null;
      }
      function generatePeerId() {
        try {
          const stored = String(localStorage.getItem(PEER_UUID_STORAGE_KEY) || '').trim().toLowerCase();
          if (PEER_UUID_RE.test(stored)) return stored;
        } catch (_) {}
        // First draw stays 12 bytes (the legacy generatePeerId draw size/order
        // deterministic tests seed), then a 4-byte tail. Twelve base-57 digits
        // pack reversibly into the UUID; digit 0 uses only leading entropy so
        // seeded lexicographic ordering is preserved, while digits 1..11 bind
        // all entropy + browser fingerprint signals.
        const head = new Uint8Array(12);
        crypto.getRandomValues(head);
        const tail = new Uint8Array(4);
        crypto.getRandomValues(tail);
        const fp = fingerprintDigestBytes(collectFingerprintSignals());
        const mix = fingerprintDigestBytes(
          'v-donz-si/identity-seed/v1|' + Array.from(head).join(',') + '|' + Array.from(tail).join(',') + '|' + Array.from(fp).join(',')
        );
        const digits = new Array(TRACKER_PEER_TOKEN_LEN);
        digits[0] = head[0] % TRACKER_PEER_ALPHABET.length;
        for (let i = 1; i < TRACKER_PEER_TOKEN_LEN; i++) digits[i] = mix[i - 1] % TRACKER_PEER_ALPHABET.length;
        const uuid = uuidFromTrackerDigits(digits);
        try { localStorage.setItem(PEER_UUID_STORAGE_KEY, uuid); } catch (_) {}
        return uuid;
      }

      async function computeInfoHash(roomId) {
        const data = new TextEncoder().encode('v-donz-si-v1:' + normalizeRoomToken(roomId));
        const hashBuf = await crypto.subtle.digest('SHA-1', data);
        const bytes = new Uint8Array(hashBuf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) {
          bin += String.fromCharCode(bytes[i]);
        }
        return bin;
      }

      // Stored signaling endpoints are re-validated at load time, not only
      // when saved through the panel: a tampered or legacy localStorage entry
      // must never downgrade signaling to plaintext. Only wss:// survives,
      // plus ws:// to loopback for local testing; anything else is dropped
      // (and the built-in defaults take over when nothing valid remains).
      function isUsableStoredEndpoint(u) {
        if (typeof u !== 'string' || !u) return false;
        try {
          const parsed = new URL(u);
          if (parsed.protocol === 'wss:') return !!parsed.hostname;
          if (parsed.protocol === 'ws:') {
            return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
          }
        } catch (_) {}
        return false;
      }

      function usableStoredEndpoints(list) {
        return Array.isArray(list) ? list.filter(isUsableStoredEndpoint) : [];
      }

      function loadTrackers() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY_TRACKERS);
          if (raw) {
            const parsed = usableStoredEndpoints(JSON.parse(raw));
            if (parsed.length > 0) return parsed;
          }
        } catch (_) {}
        return [...DEFAULT_TRACKERS];
      }

      function showToast(msg, type = 'ok') {
        const el = document.createElement('div');
        el.className = 'toast ' + type;
        el.textContent = msg;
        els.toastWrap.appendChild(el);
        setTimeout(() => {
          el.style.opacity = '0';
          el.style.transition = 'opacity 0.25s';
          setTimeout(() => el.remove(), 260);
        }, 2800);
      }

      async function copyText(text, label = t('copy.label')) {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            showToast(label, 'ok');
            return;
          }
        } catch (_) {}
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
          showToast(label, 'ok');
        } catch (_) {
          showToast(t('copy.failed'), 'err');
        }
        ta.remove();
      }

      function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB'];
        const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
        return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2) + ' ' + units[i];
      }

      function renderGlobalStatus() {
        const { key, args = {}, tone } = state.globalStatus;
        const { nameKey, ...translatedArgs } = args;
        if (nameKey) translatedArgs.name = t(nameKey);
        els.globalStatusText.textContent = t(key, translatedArgs);
        els.globalStatusPill.className = 'pill' + (tone ? ' ' + tone : '');
      }

      function setGlobalStatus(key, tone = '', args = {}) {
        state.globalStatus = { key, args, tone };
        renderGlobalStatus();
      }

      renderGlobalStatus();

      // Re-label state-dependent controls after a locale switch; the payload
      // values (URLs, key, codes) are locale-independent and stay untouched.

      function renderI18nStatefulUI() {
        if (state.isMuted) els.btnToggleMute.textContent = t('btn.unmute');
        else if (state.localStream) els.btnToggleMute.textContent = t('btn.mute');
        if (state.isCamOff) els.btnToggleCam.textContent = t('btn.cam.resume');
        else if (state.localStream) els.btnToggleCam.textContent = t('btn.cam.pause');
        updatePeerCount();
        updateFileChannelBadge();
        renderReceiverMonitors();
        renderTrackerList();
        renderSignalList('mqtt');
        renderSignalList('nostr');
        renderTransfers();
        renderChatMessages();
        renderChatReplyBar();
        renderChatTypingIndicator();
        applyChatPinnedUI();
        updateChatStatus();
        updateVoiceUI();
        renderCaptureReadout();
        renderModeTexts(state.mode);
        refreshAllTileLabels();
        updateStageFullscreen();
        renderSelfInfoLine();
        if (state.mode !== 'home') syncPanelApplyRow();
        setMediaButtonStates();
        renderConversationIdentity();
        renderRoomMembers();
        renderSavedRooms();
        updateMediaButton();
        updateChatJump();
        // Room labels inside the sidebar are locale-dependent too.
        renderConversationList();
      }

      document.addEventListener('vdonzsi:langchange', renderGlobalStatus);

      // ============================================================
      // 5. High-Bitrate SDP Munging & Codec Preferences
      // ============================================================
      // UI bitrate select = a live SENDER CAP over negotiated video encodings.
      // Negotiation always carries the highest selectable ceiling so a later
      // UI raise never needs renegotiation; Opus/pro-audio path untouched.
      const SDP_VIDEO_CEILING_KBPS = 50000;
      const captureSync = { seq: 0 };
      const mediaCapture = { seq: 0 };
      const voiceCapture = { seq: 0 };
      const SDP_PRIMARY_VIDEO_CODECS = new Set(['vp8', 'vp9', 'av1', 'h264']);
      const SDP_AUX_VIDEO_CODECS = new Set(['rtx', 'red', 'ulpfec', 'flexfec', 'fec']);
      function mungeSdpForHighBitrate(sdp, _unusedBitrateKbps, proAudio) {
        // Legacy param kept for call shape compatibility; SDP ceilings are
        // constant and the per-UI cap lives solely in RTCRtpSender.setParameters.
        if (!sdp) return sdp;
        // Accept browser CRLF and LF-only fixture SDP; SDP is always emitted
        // with CRLF once parsed, regardless of the input's newline style.
        const lines = sdp.split(/\r?\n/);
        // Pre-scan each video section so fmtp qualification never depends on
        // rtpmap/fmtp line order. Only primary video codecs this app supports
        // receive the x-google encoder ceiling. RTX/RED/ULPFEC/FEC fmtp lines
        // carry apt/repair parameters and must stay untouched.
        const videoFmtpAllowed = new Set();
        const videoStarts = [];
        lines.forEach((line, index) => { if (line.startsWith('m=')) videoStarts.push(index); });
        for (let section = 0; section < videoStarts.length; section++) {
          const start = videoStarts[section];
          if (!lines[start].startsWith('m=video')) continue;
          const end = section + 1 < videoStarts.length ? videoStarts[section + 1] : lines.length;
          const primary = new Set();
          const auxiliary = new Set();
          for (let j = start + 1; j < end; j++) {
            const rtpmap = /^a=rtpmap:(\d+)\s+([^/\s]+)\//i.exec(lines[j]);
            if (!rtpmap) continue;
            const codec = rtpmap[2].toLowerCase();
            if (SDP_PRIMARY_VIDEO_CODECS.has(codec)) primary.add(rtpmap[1]);
            else if (SDP_AUX_VIDEO_CODECS.has(codec)) auxiliary.add(rtpmap[1]);
          }
          for (let j = start + 1; j < end; j++) {
            const fmtp = /^a=fmtp:(\d+)/.exec(lines[j]);
            if (fmtp && primary.has(fmtp[1]) && !auxiliary.has(fmtp[1])) videoFmtpAllowed.add(j);
          }
        }
        const out = [];
        let inVideo = false;
        let inAudio = false;
        let videoBwAdded = false;
        const bps = SDP_VIDEO_CEILING_KBPS * 1000;
        const startKbps = Math.max(2000, Math.floor(SDP_VIDEO_CEILING_KBPS * 0.6));

        for (let i = 0; i < lines.length; i++) {
          let line = lines[i];

          if (line.startsWith('m=video')) {
            inVideo = true;
            inAudio = false;
            videoBwAdded = false;
            out.push(line);
            // Standard media sections carry c=IN; if one does not, keep the
            // b= pair inside this section immediately after m= rather than
            // silently dropping the ceiling.
            let hasSectionConnection = false;
            for (let j = i + 1; j < lines.length && !lines[j].startsWith('m='); j++) {
              if (lines[j].startsWith('c=IN')) { hasSectionConnection = true; break; }
            }
            if (!hasSectionConnection) {
              out.push('b=AS:' + SDP_VIDEO_CEILING_KBPS);
              out.push('b=TIAS:' + bps);
              videoBwAdded = true;
            }
            continue;
          }
          if (line.startsWith('m=audio')) {
            inVideo = false;
            inAudio = true;
            out.push(line);
            continue;
          }
          if (line.startsWith('m=')) {
            inVideo = false;
            inAudio = false;
            out.push(line);
            continue;
          }

          // Remove existing bandwidth caps in video section
          if (inVideo && (line.startsWith('b=AS:') || line.startsWith('b=TIAS:'))) {
            continue;
          }

          // Inject high bitrate right after c=IN line in video section
          if (inVideo && line.startsWith('c=IN')) {
            out.push(line);
            if (!videoBwAdded) {
              out.push('b=AS:' + SDP_VIDEO_CEILING_KBPS);
              out.push('b=TIAS:' + bps);
              videoBwAdded = true;
            }
            continue;
          }

          // Append x-google bitrate hints only on supported primary video
          // codec fmtp lines (never RTX/RED/ULPFEC auxiliary parameters).
          if (inVideo && line.startsWith('a=fmtp:')) {
            if (videoFmtpAllowed.has(i) && !line.includes('x-google-max-bitrate')) {
              line += `;x-google-max-bitrate=${SDP_VIDEO_CEILING_KBPS};x-google-start-bitrate=${startKbps};x-google-min-bitrate=1500`;
            }
            out.push(line);
            continue;
          }

          // Pro Audio Opus 510kbps Stereo
          if (inAudio && proAudio && line.startsWith('a=fmtp:') && line.includes('minptime=')) {
            const extras = [];
            if (!line.includes('stereo=')) extras.push('stereo=1');
            if (!line.includes('sprop-stereo=')) extras.push('sprop-stereo=1');
            if (!line.includes('maxaveragebitrate=')) extras.push('maxaveragebitrate=510000');
            if (!line.includes('cbr=')) extras.push('cbr=1');
            if (!line.includes('useinbandfec=')) extras.push('useinbandfec=1');
            if (extras.length) line += ';' + extras.join(';');
            out.push(line);
            continue;
          }

          out.push(line);
        }

        return out.join('\r\n');
      }

      // Browser serialization may drop media-level b=AS during
      // setLocalDescription while keeping b=TIAS. Re-run the idempotent munge
      // on the FINAL serialized description for every outbound video SDP so
      // the wire still carries the intended ceiling; receivers munge again.
      function finalOutboundSdp(sdp, proAudio = els.chkProAudio.checked) {
        return mungeSdpForHighBitrate(sdp, 0, proAudio);
      }

      function applyCodecPreference(pc) {
        const pref = els.selCodec.value;
        if (pref === 'AUTO' || typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
        const caps = RTCRtpSender.getCapabilities('video');
        if (!caps || !caps.codecs) return;

        const mimeTarget = 'video/' + pref.toLowerCase();
        const preferred = caps.codecs.filter((c) => c.mimeType.toLowerCase() === mimeTarget);
        const others = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== mimeTarget);
        if (!preferred.length) return;

        pc.getTransceivers().forEach((tr) => {
          if (tr.sender && tr.sender.track && tr.sender.track.kind === 'video' && tr.setCodecPreferences) {
            try {
              tr.setCodecPreferences([...preferred, ...others]);
            } catch (_) {}
          }
        });
      }

      // Content hint is a track property: apply it to the local stream at
      // capture time so later-attaching peers see the chosen hint too.
      function applyLocalStreamHint() {
        if (state.localStream) {
          state.localStream.getVideoTracks().forEach(applyTrackContentHint);
        }
      }

      function applyTrackContentHint(track) {
        if (!track || track.kind !== 'video' || !('contentHint' in track)) return;
        try { track.contentHint = els.selHint.value; } catch (_) {}
      }

      // Video cap from the UI select; audio keeps the fixed Opus pro-audio
      // ceiling. Sender-level only: SDP carries the fixed 50 Mbps ceiling.
      function selectedVideoBitrateKbps() {
        const value = parseInt(els.selBitrate.value, 10);
        return Number.isFinite(value) && value > 0 ? value : 20000;
      }

      // Serialize getParameters → setParameters per sender. WebRTC parameters
      // carry a transaction ID, so concurrent writes from UI, ICE, and track
      // replacement must each fetch a fresh snapshot after the prior write.
      const senderParameterWrites = new WeakMap();
      const VIEWER_QUALITY_CAPABILITY = 'viewer-quality-v1';

      function enqueueSenderParameterWrite(sender, kind, session) {
        const previous = senderParameterWrites.get(sender) || Promise.resolve();
        const write = previous.catch(() => {}).then(async () => {
          if (!sender.track || sender.track.kind !== kind) return 'skipped';
          if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return 'unsupported';
          const params = sender.getParameters();
          const encodings = Array.isArray(params.encodings) ? params.encodings : [];
          if (!encodings.length) return 'skipped'; // Negotiation has not created sender encodings yet

          if (kind === 'video') {
            const requestedBitrate = session && session.remoteVideoQuality && session.remoteVideoQuality.bitrateKbps;
            const bitrateKbps = Number.isFinite(requestedBitrate)
              ? Math.min(selectedVideoBitrateKbps(), requestedBitrate)
              : selectedVideoBitrateKbps();
            const fps = parseInt(els.selFps.value, 10) || 60;
            const resolution = session && session.remoteVideoQuality && session.remoteVideoQuality.resolution;
            let scale = 1;
            let resolutionUnsupported = false;
            if (resolution) {
              const [targetWidth, targetHeight] = resolution.split('x').map(Number);
              const settings = sender.track.getSettings ? sender.track.getSettings() : {};
              if (Number.isFinite(settings.width) && Number.isFinite(settings.height) && targetWidth && targetHeight) {
                scale = Math.max(1, settings.width / targetWidth, settings.height / targetHeight);
              } else {
                resolutionUnsupported = true;
              }
            }
            encodings.forEach((enc) => {
              enc.maxBitrate = bitrateKbps * 1000;
              enc.maxFramerate = fps;
              enc.scaleResolutionDownBy = scale;
            });
            params.degradationPreference = 'maintain-resolution';
            await sender.setParameters(params);
            return resolutionUnsupported ? 'resolution-unsupported' : 'written';
          }

          encodings.forEach((enc) => { enc.maxBitrate = 510000; });
          await sender.setParameters(params);
          return 'written';
        }).catch((err) => {
          console.warn('Failed to apply RTP sender settings:', err);
          return 'failed';
        });
        senderParameterWrites.set(sender, write);
        return write;
      }

      async function writePeerSenderSettings(pc, { video = true, audio = true } = {}, session = null) {
        if (!pc || pc.connectionState === 'closed') {
          return { writes: 0, failed: 0, unsupported: 0, pending: 0, resolutionUnsupported: 0, audioWrites: 0, audioFailed: 0 };
        }
        const videoWrites = [];
        const audioWrites = [];
        for (const sender of pc.getSenders()) {
          if (!sender.track) continue;
          if (video && sender.track.kind === 'video') {
            applyTrackContentHint(sender.track);
            videoWrites.push(enqueueSenderParameterWrite(sender, 'video', session));
          } else if (audio && sender.track.kind === 'audio' && els.chkProAudio.checked) {
            audioWrites.push(enqueueSenderParameterWrite(sender, 'audio', session));
          }
        }
        const [videoResults, audioResults] = await Promise.all([
          Promise.all(videoWrites), Promise.all(audioWrites)
        ]);
        return {
          writes: videoResults.filter((result) => result === 'written' || result === 'resolution-unsupported').length,
          failed: videoResults.filter((result) => result === 'failed').length,
          unsupported: videoResults.filter((result) => result === 'unsupported').length,
          pending: videoResults.filter((result) => result === 'skipped').length,
          resolutionUnsupported: videoResults.filter((result) => result === 'resolution-unsupported').length,
          audioWrites: audioResults.filter((result) => result === 'written').length,
          audioFailed: audioResults.filter((result) => result === 'failed').length
        };
      }

      function viewerQualityStatusForResult(result) {
        if (result.failed > 0) return 'rejected';
        if (result.unsupported > 0) return 'unsupported';
        if (result.pending > 0 || result.writes === 0) return 'pending';
        if (result.resolutionUnsupported > 0) return 'partial';
        return 'applied';
      }

      async function applyLiveSenderBitrate(pc, { video = true, audio = true } = {}) {
        const targets = pc
          ? [{ pc, session: Array.from(state.peers.values()).find((peer) => peer.pc === pc) || null }]
          : Array.from(state.peers.values(), (session) => ({ pc: session.pc, session }));
        const results = await Promise.all(targets.map(async ({ pc: peerPc, session }) => {
          const requestId = session ? session.remoteQualityRequestId : null;
          const result = await writePeerSenderSettings(peerPc, { video, audio }, session);
          if (video && (state.mode === 'push' || state.mode === 'file') && session && requestId !== null && requestId === session.remoteQualityRequestId) {
            sendViewerQualityResult(session, requestId, viewerQualityStatusForResult(result));
          }
          return result;
        }));
        return results.reduce((total, result) => ({
          writes: total.writes + result.writes,
          failed: total.failed + result.failed,
          unsupported: total.unsupported + result.unsupported,
          pending: total.pending + result.pending,
          resolutionUnsupported: total.resolutionUnsupported + result.resolutionUnsupported,
          audioWrites: total.audioWrites + result.audioWrites,
          audioFailed: total.audioFailed + result.audioFailed
        }), { writes: 0, failed: 0, unsupported: 0, pending: 0, resolutionUnsupported: 0, audioWrites: 0, audioFailed: 0 });
      }
      function sendViewerQualityResult(session, requestId, status) {
        if (!isCurrentPeerSession(session) || session.remoteQualityRequestId !== requestId ||
          !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        try {
          session.dcCtrl.send(encodeCtrlFrame({ type: 'viewer-quality-result', requestId, status }));
        } catch (_) {}
      }

      async function handleViewerQualityRequest(session, msg) {
        if (state.mode !== 'push' && state.mode !== 'file') return;
        if (session.remoteQualityRequestId !== null && msg.requestId <= session.remoteQualityRequestId) return;
        session.remoteQualityRequestId = msg.requestId;
        session.remoteVideoQuality = {
          resolution: msg.resolution === 'auto' ? null : msg.resolution,
          bitrateKbps: msg.bitrateKbps
        };
        await applyLiveSenderBitrate(session.pc, { video: true, audio: false });
      }

      function getViewQualityPreference(remotePeerId) {
        let preference = state.viewQualityPreferences.get(remotePeerId);
        if (!preference) {
          preference = { resolution: null, bitrateKbps: null, requestId: 0, status: 'waiting' };
          state.viewQualityPreferences.set(remotePeerId, preference);
        }
        return preference;
      }

      function isViewQualitySource(session) {
        return !!session.device?.capabilities?.includes(VIEWER_QUALITY_CAPABILITY) ||
          !!session.remoteStream?.getVideoTracks().length;
      }

      function renderViewQualityControls() {
        if (state.mode !== 'view' || !els.viewQualitySource) return;
        const sessions = Array.from(state.peers.values()).filter(isViewQualitySource);
        let selected = sessions.find((session) => session.remotePeerId === state.selectedViewPeerId) || null;
        if (!selected && !state.selectedViewPeerId) {
          selected = sessions[0] || null;
          state.selectedViewPeerId = selected ? selected.remotePeerId : null;
        }

        els.viewQualitySource.replaceChildren();
        if (!sessions.length) {
          const option = document.createElement('option');
          option.value = '';
          option.textContent = t('view.quality.source.none');
          els.viewQualitySource.appendChild(option);
        } else {
          sessions.forEach((session) => {
            const option = document.createElement('option');
            option.value = session.remotePeerId;
            option.textContent = t('view.quality.peer', { id: shortPeerId(session.remotePeerId) });
            els.viewQualitySource.appendChild(option);
          });
        }
        els.viewQualitySource.value = selected ? selected.remotePeerId : '';
        els.viewQualitySource.disabled = sessions.length === 0;
        els.viewQualityResolution.disabled = !selected;
        els.viewQualityBitrate.disabled = !selected;
        if (!selected) {
          els.viewQualityStatus.textContent = t('view.quality.status.no-source');
          return;
        }

        const preference = getViewQualityPreference(selected.remotePeerId);
        els.viewQualityResolution.value = preference.resolution || 'auto';
        els.viewQualityBitrate.value = preference.bitrateKbps === null ? 'auto' : String(preference.bitrateKbps);
        els.viewQualityStatus.textContent = t('view.quality.status.' + preference.status);
      }

      function sendViewerQualityRequest(session) {
        if (state.mode !== 'view' || !session || session.remotePeerId !== state.selectedViewPeerId || !isCurrentPeerSession(session)) return;
        const preference = getViewQualityPreference(session.remotePeerId);
        if (!isViewQualitySource(session)) {
          preference.status = 'waiting';
          renderViewQualityControls();
          return;
        }
        if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') {
          preference.status = 'waiting';
          renderViewQualityControls();
          return;
        }
        if (session.deviceInfoReceived && !session.device?.capabilities?.includes(VIEWER_QUALITY_CAPABILITY)) {
          preference.status = 'unsupported';
          renderViewQualityControls();
          return;
        }

        const requestId = ++state.viewQualitySequence;
        preference.requestId = requestId;
        preference.status = 'sending';
        clearTimeout(session.viewQualityTimer);
        try {
          session.dcCtrl.send(encodeCtrlFrame({
            type: 'viewer-quality-request',
            requestId,
            resolution: preference.resolution || 'auto',
            bitrateKbps: preference.bitrateKbps
          }));
        } catch (_) {
          preference.status = 'waiting';
          renderViewQualityControls();
          return;
        }
        session.viewQualityTimer = setTimeout(() => {
          if (!isCurrentPeerSession(session) || preference.requestId !== requestId || preference.status !== 'sending') return;
          preference.status = 'no-response';
          renderViewQualityControls();
        }, 5000);
        renderViewQualityControls();
      }

      function handleViewerQualityResult(session, msg) {
        if (state.mode !== 'view') return;
        const preference = getViewQualityPreference(session.remotePeerId);
        if (msg.requestId !== preference.requestId) return;
        clearTimeout(session.viewQualityTimer);
        preference.status = msg.status;
        if (state.selectedViewPeerId === session.remotePeerId) renderViewQualityControls();
      }

      // The explicit bitrate action uses the same serialized writer as
      // negotiation, capture replacement, and the FPS control.
      async function applySelectedBitrateNow() {
        const { writes, failed } = await applyLiveSenderBitrate();
        return { writes, failed };
      }

      // Apply contentHint to every local video track right now (track-level,
      // independent of senders — peers may attach the track later).
      function applyContentHintToAllLocalTracks() {
        applyLocalStreamHint();
      }

      function localVideoTrack() {
        return state.localStream ? state.localStream.getVideoTracks()[0] || null : null;
      }

      function captureStatusText() {
        const track = localVideoTrack();
        if (!track) return '';
        if (!track.getSettings) return '';
        const s = track.getSettings();
        return t('capture.readout', {
          target: els.selResolution.value.replace('x', '×') + ' @ ' + els.selFps.value,
          actual: (s.width && s.height ? s.width + '×' + s.height : '—') + ' @ ' + (s.frameRate ? Math.round(s.frameRate) : '—')
        });
      }

      function renderCaptureReadout() {
        els.captureStatus.textContent = captureStatusText();
      }

      // Latest-wins live resolution/fps: applyConstraints on the ACTIVE local
      // video track. Rejected constraints are honestly labeled, never claimed
      // as applied; the select keeps the user's target for the next capture.
      async function applyCaptureConstraints() {
        const seq = ++captureSync.seq;
        const track = localVideoTrack();
        if (!track) return;
        const [w, h] = els.selResolution.value.split('x').map(Number);
        const fps = parseInt(els.selFps.value, 10) || 60;
        try {
          await track.applyConstraints({ width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: fps } });
        } catch (err) {
          if (seq !== captureSync.seq) return; // A newer choice superseded this one
          const s = track.getSettings ? track.getSettings() : {};
          showToast(t('capture.rejected', { w, h, cur: (s.width && s.height) ? s.width + '×' + s.height : '—' }), 'warn');
        }
        if (seq === captureSync.seq) {
          renderCaptureReadout();
          state.peers.forEach((session) => applyLiveSenderBitrate(session.pc, { video: true, audio: false }));
        }
      }

      function setMediaButtonStates() {
        const hasStream = !!state.localStream;
        const isCamera = hasStream && state.localSourceType === 'camera';
        els.btnToggleMute.disabled = !hasStream;
        els.btnToggleCam.disabled = !hasStream;
        els.btnStopMedia.disabled = !hasStream;
        els.btnMirrorCam.disabled = !isCamera;
        els.btnMirrorCam.setAttribute('aria-pressed', String(state.mirrorLocalCameraPreview));
        const localVideo = document.querySelector('#tile_local video');
        if (localVideo) {
          localVideo.classList.toggle('camera-mirrored', isCamera && state.mirrorLocalCameraPreview);
        }
      }

      // ============================================================
      // 6. WebRTC Peer Connection & Strict P2P Failure Watchdog
      // ============================================================
      // Shared WebRTC options for EVERY peer connection (media PCs and
      // per-peer file PCs alike). Encryption itself does not come from these
      // options: WebRTC media is DTLS-SRTP and data channels are DTLS-SCTP,
      // with no plaintext mode. These settings pin the bundled/muxed profile.
      // ICE_SERVERS has STUN only. PeerBridge can relay through a connected
      // room member, terminating encryption on that member at each hop.
      // Peer authentication depends on SDP delivery (ARCHITECTURE.md §9).
      const PC_SECURITY_OPTIONS = {
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require'
      };

      function createPeerConnection(remotePeerId = null) {
        const pc = new RTCPeerConnection({
          ...PC_SECURITY_OPTIONS,
          iceServers: ICE_SERVERS,
          // Each PC immediately negotiates its own bundled transport. On cold
          // Chromium starts a pre-gathered pool can strand the answer in
          // 'gathering' with zero local candidates despite a complete remote set.
          iceCandidatePoolSize: 0
        });

        const gatheredTypes = new Set();

        pc.addEventListener('icecandidate', (ev) => {
          if (ev.candidate && ev.candidate.candidate) {
            const m = ev.candidate.candidate.match(/typ\s+(\w+)/);
            if (m) gatheredTypes.add(m[1]);
          }
          // Trickle sender hook: _candSink is attached BEFORE
          // setLocalDescription on negotiated trickle attempts only; always
          // null on legacy tracker / manual / filePc PCs (no behavior change).
          if (pc._candSink) pc._candSink(ev);
        });

        pc._gatheredTypes = gatheredTypes;
        pc._remotePeerId = remotePeerId;
        return pc;
      }

      function waitForIceGathering(pc) {
        if (pc.iceGatheringState === 'complete') return Promise.resolve();
        return new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            pc.removeEventListener('icegatheringstatechange', onState);
            clearTimeout(timer);
            resolve();
          };
          const onState = () => {
            if (pc.iceGatheringState === 'complete') finish();
          };
          const timer = setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
          pc.addEventListener('icegatheringstatechange', onState);
        });
      }

      const MANUAL_ICE_GATHER_TIMEOUT_MS = 12000;

      function hasManualIceDestination(sdp) {
        // One-shot codes need an actual destination on the bundled/muxed ICE
        // component, not just a candidate event or a final gathering state.
        // mDNS hostnames are valid; TCP active-only entries cannot accept checks.
        const pattern = /^a=candidate:\S+[ \t]+1[ \t]+(udp|tcp)[ \t]+\d+[ \t]+(\S+)[ \t]+(\d{1,5})[ \t]+typ[ \t]+(?:host|srflx|prflx|relay)(?=[ \t\r\n]|$)([^\r\n]*)/gim;
        for (const [, protocol, address, port, extensions] of sdp.matchAll(pattern)) {
          if (+port === 0 || +port > 65535 || address === '0.0.0.0' || address === '::') continue;
          if (protocol.toLowerCase() === 'udp' || /[ \t]tcptype[ \t]+(?:passive|so)(?:[ \t]|$)/i.test(extensions)) return true;
        }
        return false;
      }

      async function gatherManualLocalSdp(pc, signal) {
        if (!signal.aborted && pc.iceGatheringState !== 'complete') {
          await new Promise((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              pc.removeEventListener('icegatheringstatechange', onState);
              signal.removeEventListener('abort', finish);
              resolve();
            };
            const onState = () => { if (pc.iceGatheringState === 'complete') finish(); };
            const timer = setTimeout(finish, MANUAL_ICE_GATHER_TIMEOUT_MS);
            pc.addEventListener('icegatheringstatechange', onState);
            signal.addEventListener('abort', finish);
          });
        }
        if (signal.aborted) return null;
        // The serialized SDP is what reaches the peer, even if gathering
        // continues after the deadline. A usable partial snapshot is allowed.
        const snapshot = pc.localDescription?.sdp;
        const sdp = snapshot && finalOutboundSdp(snapshot);
        if (!sdp || !hasManualIceDestination(sdp)) throw new Error('manual-no-local-candidates');
        return { sdp, complete: pc.iceGatheringState === 'complete' };
      }

      // ============================================================
      // 6a. Multi-Person Adaptive Video Grid Manager
      // ============================================================
      function updateGridLayout() {
        const tiles = els.videoGrid.querySelectorAll('.video-tile');
        const count = tiles.length;
        els.videoGrid.setAttribute('data-count', count > 6 ? 'many' : String(count));
        if (count === 0) {
          els.stagePlaceholder.classList.remove('hidden');
          state.pinnedTileId = null;
          els.videoGrid.classList.remove('has-pinned');
        } else {
          els.stagePlaceholder.classList.add('hidden');
        }
        // Clear pin if pinned tile was removed
        if (state.pinnedTileId && !document.getElementById('tile_' + state.pinnedTileId)) {
          state.pinnedTileId = null;
          els.videoGrid.classList.remove('has-pinned');
        }
      }

      function applyTileMutePolicy(tile, video) {
        if (video) video.muted = tile.id === 'tile_local' || (embedMode && !state.roomUi.shellVisible) || tile.dataset.userMuted === '1';
      }

      function upsertVideoTile(tileId, stream, label, isLocal = false) {
        let tile = document.getElementById('tile_' + tileId);
        let video;
        if (!tile) {
          tile = document.createElement('div');
          tile.className = 'video-tile';
          tile.id = 'tile_' + tileId;
          tile.innerHTML = `
            <video autoplay playsinline></video>
            <div class="tile-bar">
              <span class="tile-label"></span>
              <div class="tile-actions">
                <button class="tile-btn" data-pin="${escapeHtml(tileId)}">${escapeHtml(t('tile.pin'))}</button>
                ${isLocal ? '' : `<button class="tile-btn" data-mute="${escapeHtml(tileId)}">${escapeHtml(t('tile.mute'))}</button>`}
              </div>
            </div>
          `;
          els.videoGrid.appendChild(tile);
          const newLbl = tile.querySelector('.tile-label');
          if (newLbl) newLbl.textContent = label;
        } else {
          const lbl = tile.querySelector('.tile-label');
          if (lbl) lbl.textContent = label;
        }
        if (!isLocal && typeof tileId === 'string' && tileId.slice(0, 5) === 'peer_') {
          const peerSession = state.peers.get(tileId.slice(5));
          if (peerSession) {
            if (tile.dataset.userMuted === undefined && peerSession.tileMuted === '1') {
              tile.dataset.userMuted = '1';
              tile.querySelector('[data-mute]').textContent = t('tile.unmute');
            }
            const infoTitle = buildPeerInfoTitle(peerSession);
            if (infoTitle) tile.title = infoTitle;
            else tile.removeAttribute('title');
          }
        }
        video = tile.querySelector('video');
        if (video.srcObject !== stream) {
          video.srcObject = stream;
        }
        applyTileMutePolicy(tile, video);
        video.play().catch(() => {
          if (!isLocal) {
            video.muted = true;
            video.play().catch(() => {});
            showToast(t('autoplay.blocked'), 'warn');
          }
        });
        updateGridLayout();
      }

      // Re-apply the hidden-room media policy to already rendered elements.
      function applyShellMediaPolicy() {
        if (!embedMode) return;
        applyEmbedVisibility();
      }

      function removeVideoTile(tileId) {
        const tile = document.getElementById('tile_' + tileId);
        if (tile) {
          const v = tile.querySelector('video');
          if (v) v.srcObject = null;
          tile.remove();
        }
        updateGridLayout();
      }

      function togglePinTile(tileId) {
        const tile = document.getElementById('tile_' + tileId);
        if (!tile) return;
        if (state.pinnedTileId === tileId) {
          state.pinnedTileId = null;
          tile.classList.remove('pinned');
          els.videoGrid.classList.remove('has-pinned');
          const btn = tile.querySelector('[data-pin]');
          if (btn) btn.textContent = t('tile.pin');
        } else {
          els.videoGrid.querySelectorAll('.video-tile.pinned').forEach((el) => {
            el.classList.remove('pinned');
            const b = el.querySelector('[data-pin]');
            if (b) b.textContent = t('tile.pin');
          });
          state.pinnedTileId = tileId;
          tile.classList.add('pinned');
          els.videoGrid.classList.add('has-pinned');
          const btn = tile.querySelector('[data-pin]');
          if (btn) btn.textContent = t('tile.unpin');
        }
      }

      function closePeerBridge() {
        const bridge = state.peerBridge;
        if (!bridge) return;
        try { bridge.close(); }
        finally { if (state.peerBridge === bridge) state.peerBridge = null; }
      }

      function directPeerOpen(peerId) {
        const peer = state.peers.get(peerId);
        return !!(peer && !peer.bridge && peer.dcCtrl?.readyState === 'open');
      }

      function syncPeerBridge(create = false) {
        if (!state.peerBridge && create && state.mode !== 'home') {
          const epoch = state.roomEpoch;
          const hasDirect = (peerId) => {
            const session = state.peers.get(peerId);
            // A connected PC can precede its ctrl channel's open event. It
            // already owns the peer slot, but cannot relay control frames yet.
            return !!session && !session.bridge && isPeerSessionEstablished(session);
          };
          const bridge = new PeerBridge({
            localId: state.peerId,
            createPeerConnection: () => new RTCPeerConnection({
              ...PC_SECURITY_OPTIONS, iceServers: ICE_SERVERS, iceCandidatePoolSize: 0,
            }),
            hasDirect,
            send: (peerId, frame) => {
              if (state.peerBridge !== bridge || state.roomEpoch !== epoch || !directPeerOpen(peerId)) return false;
              try { state.peers.get(peerId).dcCtrl.send(encodeCtrlFrame(frame, { direct: true })); return true; }
              catch (_) { return false; }
            },
            onPeer: (remoteId, pc, ctrl, info) => {
              pc._bridgeVia = info.via;
              pc._remotePeerId = remoteId;
              if (state.peerBridge !== bridge || state.roomEpoch !== epoch || hasDirect(remoteId)) {
                pc.close();
                return;
              }
              bindPeerSession(remoteId, pc, ctrl, 'bridge', true, info);
            },
            onReady: (remoteId, pc) => {
              const session = state.peers.get(remoteId);
              if (state.peerBridge !== bridge || state.roomEpoch !== epoch || session?.pc !== pc) return;
              if (state.localStream) return replaceTracksOnNegotiatedPc(pc, state.localStream);
            },
            onClose: (remoteId, pc) => {
              if (state.peerBridge !== bridge || state.roomEpoch !== epoch) return;
              const session = state.peers.get(remoteId);
              if (session?.bridge && session.pc === pc) cleanupPeer(remoteId, session);
            },
          });
          state.peerBridge = bridge;
        }
        if (state.peerBridge) {
          state.peerBridge.updatePeers(Array.from(state.peers.keys()).filter(directPeerOpen));
        }
      }

      function renderConnectedStatus() {
        const bridged = openCtrlSessions().filter((peer) => peer.bridge).length;
        setGlobalStatus(bridged ? 'status.p2p.bridged' : 'status.p2p.connected', 'live', { n: bridged });
      }

      function isCurrentPeerSession(session) {
        return state.peers.get(session.remotePeerId) === session;
      }

      function isPeerSessionEstablished(session) {
        return (session.dcCtrl && session.dcCtrl.readyState === 'open') ||
          session.pc.connectionState === 'connected';
      }

      // Only a binding that actually carried traffic (ctrl opened or PC
      // connected) earns fast rediscovery when it dies; provisional handshake
      // reservations are dropped silently.
      function wasPeerSessionEstablished(session) {
        return !!(session && (session.everOpenedCtrl || session.connected ||
          (session.dcCtrl && session.dcCtrl.readyState === 'open') ||
          isPeerSessionEstablished(session)));
      }

      function clearPeerConnectWatchdog(session) {
        clearTimeout(session.watchdog);
        session.watchdog = null;
      }

      function armPeerConnectWatchdog(session) {
        if (session.watchdog !== null || !isCurrentPeerSession(session)) return;
        if (session.manual && (session.everOpenedCtrl || !isCurrentRun(session.runId))) return;
        session.watchdog = setTimeout(() => {
          session.watchdog = null;
          if (!isCurrentPeerSession(session)) return;
          if (session.manual) {
            if (!isCurrentRun(session.runId) || session.everOpenedCtrl || session.dcCtrl?.readyState === 'open') return;
          } else {
            const ice = session.pc.iceConnectionState;
            if (session.connected || ice === 'connected' || ice === 'completed') return;
          }
          triggerP2pFailure(session, t('p2p.timeout'));
        }, P2P_CONNECT_TIMEOUT_MS);
      }

      function deferInitialManualFailure(session, transportState) {
        if (!session.manual || session.everOpenedCtrl ||
            (transportState !== 'failed' && transportState !== 'disconnected')) return false;
        // End this attempt without closing the peer. Terminal close still
        // follows the normal cleanup path.
        clearPeerConnectWatchdog(session);
        return true;
      }

      // Stopping a capture doesn't end the other browser's negotiated receiver.
      // Signal explicit stops; a transient RTP mute alone must not unpin a tile.
      function sendMediaState(session) {
        if (session.dcCtrl?.readyState !== 'open') return;
        try { session.dcCtrl.send(encodeCtrlFrame({ type: 'media-state', active: !!state.localStream })); } catch (_) {}
      }

      function syncRemoteTile(session) {
        if (!isCurrentPeerSession(session)) return;
        const id = 'peer_' + session.remotePeerId;
        const tile = document.getElementById('tile_' + id);
        const stream = session.remoteStream;
        const video = stream?.getVideoTracks().find((track) => track.readyState === 'live');
        if (!video || session.remoteMediaActive === false) {
          if (tile) {
            session.tileMuted = tile.dataset.userMuted;
            removeVideoTile(id);
          }
        } else if (!tile && (session.remoteMediaActive === true || !video.muted)) {
          // After simultaneous offers, rollback can leave a receiving track
          // muted without another unmute event. Only legacy peers without
          // media-state need unmute as evidence that publishing started.
          upsertVideoTile(id, stream, getRemoteTileLabel(session), false);
        }
      }

      // One owner for an incoming remote track (native 'track' event OR a
      // reconciled track that arrived before binding installed the listener).
      // Idempotent per track; rendering follows the same muted/live rules.
      function handlePeerRemoteTrack(session, ev) {
        const remoteId = session.remotePeerId;
        if (!session.remoteStream) {
          session.remoteStream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream();
        }
        if (!session.remoteStream.getTracks().includes(ev.track)) {
          session.remoteStream.addTrack(ev.track);
        }
        if (state.mode === 'view') {
          renderViewQualityControls();
          if (state.selectedViewPeerId === remoteId) sendViewerQualityRequest(session);
        }
        // Audio can arrive first, including silence from a bridge. Only a
        // live video track should claim a cell in the meeting grid.
        if (ev.track.kind === 'video') {
          ev.track.onunmute = () => syncRemoteTile(session);
          syncRemoteTile(session);
        }
        ev.track.onended = () => {
          if (!isCurrentPeerSession(session)) return;
          session.remoteStream.removeTrack(ev.track);
          syncRemoteTile(session);
          if (state.mode === 'view') renderViewQualityControls();
        };
      }

      // A bridge owns the logical peer slot, so ordinary discovery correctly
      // ignores it. Negotiate a replacement on that exact bridge instead. No
      // media, chat or file payload is sent on a speculative connection.
      function directProbeIdle(session) {
        return !state.activeFileSends && !session.fileReceipts.size && !session.incomingFiles.size &&
          !state.chatSyncOut.has(session.remotePeerId) && state.chatSyncIn?.donorPeerId !== session.remotePeerId &&
          !session.dcCtrl.bufferedAmount;
      }

      function startDirectProbe(session, offer = null) {
        const id = session.remotePeerId;
        // Same deterministic offerer as the dedicated file transport.
        const outgoing = state.peerId > id;
        if (outgoing === !!offer || session.directProbe || !session.directProbeCapable ||
            !session.bridge || session.dcCtrl?.readyState !== 'open' || !isCurrentPeerSession(session) ||
            Date.now() < (session.nextProbeAt || 0) || !hasBaseSlot() || !directProbeIdle(session)) return;
        const attemptId = offer ? offer.attemptId : randomString(20);
        const probe = session.directProbe = { committing: false };
        const owns = () => session.directProbe === probe && isCurrentPeerSession(session);
        const lanes = new Map();
        let pc, filePc, ctrl, readySent = false, remoteReady = false;
        const timer = setTimeout(cancel, P2P_CONNECT_TIMEOUT_MS);
        function release() {
          clearTimeout(timer);
          session.directProbe = null;
          if (probe.committing && state.sendQueue.length) queueMicrotask(processFileSendQueue);
        }
        function cancel() {
          if (session.directProbe !== probe) return;
          release();
          pc?.close();
          filePc?.close();
          // Only the offerer drives retries. Limit allocation on both sides,
          // including a remote sending repeated offers on a blocked path.
          session.probeDelay = outgoing ? Math.min((session.probeDelay || 2000) * 2, 60000) : 2000;
          session.nextProbeAt = Date.now() + session.probeDelay;
        }
        probe.cancel = cancel;
        const open = () => ctrl?.readyState === 'open' && lanes.size === FILE_CHANNEL_COUNT &&
          [...lanes.values()].every(dc => dc.readyState === 'open');
        function signal(value) {
          try { ctrl.send(value); return true; } catch (_) { cancel(); return false; }
        }
        function checkReady() {
          if (!owns() || readySent || !open() || (outgoing && !remoteReady)) return;
          if (!directProbeIdle(session)) return cancel();
          readySent = true;
          probe.committing = outgoing;
          signal(outgoing ? 'switch' : 'ready');
        }
        function onHandshake({ data }) {
          if (!owns()) return;
          if (outgoing && data === 'ready' && !remoteReady) {
            remoteReady = true;
            checkReady();
            return;
          }
          if (!readySent || !open() || data !== (outgoing ? 'accepted' : 'switch')) return cancel();
          if (!outgoing && (!directProbeIdle(session) || !signal('accepted'))) return cancel();
          // The ACK precedes every app frame on this same ordered channel.
          // Leave the responder's old ctrl PC to PeerBridge until the offerer
          // commits. Closing it here can race the ACK on the other transport.
          session.retiringBridge = !outgoing;
          release();
          pc.ondatachannel = filePc.ondatachannel = null;
          pc.onconnectionstatechange = filePc.onconnectionstatechange = null;
          ctrl.onopen = ctrl.onclose = ctrl.onmessage = null;
          for (const dc of lanes.values()) dc.onopen = dc.onclose = null;
          const next = bindPeerSession(id, pc, ctrl, outgoing ? 'outbound' : 'inbound', true, null, { filePc, lanes });
          pc.dispatchEvent(new Event('iceconnectionstatechange'));
          for (const { track } of pc.getReceivers()) {
            if (track?.readyState === 'live' && isCurrentPeerSession(next)) handlePeerRemoteTrack(next, { track });
          }
        }
        function watch(dc) {
          dc.onopen = checkReady;
          dc.onclose = cancel;
          if (dc.readyState === 'open') checkReady();
        }
        function mainChannel(dc) {
          if (!owns() || ctrl || dc.label !== 'ctrl' || !dc.ordered) return dc.close();
          ctrl = dc;
          ctrl.onmessage = onHandshake;
          watch(dc);
        }
        function fileChannel(dc) {
          const match = /^file-(\d)$/.exec(dc.label);
          const lane = match ? Number(match[1]) : -1;
          if (!owns() || lane < 0 || lane >= FILE_CHANNEL_COUNT || lanes.has(lane) || !dc.ordered) return dc.close();
          lanes.set(lane, dc);
          watch(dc);
        }
        async function negotiate() {
          pc = createPeerConnection(id);
          filePc = createPeerConnection(id);
          for (const transport of [pc, filePc]) {
            transport.onconnectionstatechange = () => {
              if (['failed', 'closed'].includes(transport.connectionState)) cancel();
            };
          }
          if (outgoing) {
            addAlternateSendrecvTransceivers(pc);
            mainChannel(pc.createDataChannel('ctrl'));
            for (let i = 0; i < FILE_CHANNEL_COUNT; i++) fileChannel(filePc.createDataChannel(`file-${i}`));
          } else {
            pc.ondatachannel = e => mainChannel(e.channel);
            filePc.ondatachannel = e => fileChannel(e.channel);
            await apply(offer);
            if (!owns()) return;
            primeAnswererTransceivers(pc, null);
          }
          await Promise.all([pc, filePc].map(async transport => {
            const desc = outgoing ? await transport.createOffer() : await transport.createAnswer();
            if (!owns()) return;
            if (transport === pc) desc.sdp = mungeSdpForHighBitrate(desc.sdp, 0, els.chkProAudio.checked);
            await transport.setLocalDescription(desc);
            if (owns()) await waitForIceGathering(transport);
          }));
          if (!owns()) return;
          if (outgoing) probe.answer = msg => {
            if (msg.attemptId !== attemptId) return;
            probe.answer = null;
            apply(msg).catch(cancel);
          };
          session.dcCtrl.send(encodeCtrlFrame({ type: 'direct-probe', v: 1, attemptId,
            phase: outgoing ? 'offer' : 'answer', sdp: finalOutboundSdp(pc.localDescription.sdp),
            fileSdp: filePc.localDescription.sdp }));
        }
        function apply(msg) {
          return Promise.all([pc.setRemoteDescription({ type: msg.phase, sdp: msg.sdp }),
            filePc.setRemoteDescription({ type: msg.phase, sdp: msg.fileSdp })]);
        }
        negotiate().catch(cancel);
      }

      function bindPeerSession(remotePeerId, pc, dcCtrl, direction, negotiated = false, bridge = null, upgrade = null) {
        // Close existing session if replacing
        const previousSession = state.peers.get(remotePeerId) || null;
        if (state.peers.has(remotePeerId)) {
          cleanupPeer(remotePeerId, state.peers.get(remotePeerId));
        }
        const session = {
          remotePeerId,
          pc,
          dcCtrl,
          direction,
          bridge, // { via, routeId } for a real RTC connection through a room member.
          negotiated, // true: pre-negotiated sendrecv slots (envelope/manual/bridge) → replaceTrack; false: legacy tracker SDP → addTrack+renegotiate
          runId: state.runId, // run that created this binding; old-run trickle is disposed on family stop
          boundEpoch: state.roomEpoch, // room epoch guard for transient chat frames on this binding
          manual: !bridge && state.signalMethod === 'manual',
          offerId: null, // exchange id; trickle routing key (set by accept/apply paths)
          trickle: false, // negotiated early-SDP pair (this exchange only)
          filePc: null,
          filePcRecovery: null, // one-shot transport recovery { attempted, requested, timer }
          filePcDeferredOffer: null, // genuine replacement offer seen before local old PC reports failure
          fileIceQueue: null, // lazy: early file-pc-ice candidates awaiting a remote description on filePc
          voicePc: null,
          voiceAttemptId: null,
          voicePhase: 'off', // consent (voiceJoined) is separate from transport health
          voiceGeneration: 0,
          voiceRetryCount: 0,
          voiceRetryTimer: null,
          voiceConnectTimer: null,
          voiceAudioEl: null,
          remoteVoiceStream: null,
          chatCapable: false,
          voiceCapable: false,
          remoteVoiceState: 'off',
          renegotiationChain: Promise.resolve(), // serialized legacy renegotiation ops
          renegotiationPending: false, // track change not yet conveyed by an offer/answer
          renegotiationQueued: false, // a drain op is already queued on the chain
          renegotiationRev: 0, // bumped on every mark; detects marks during an op
          fileChannels: new Map(), // laneIdx (0..3) -> RTCDataChannel
          incomingFiles: new Map(), // fileSeq -> TransferObj
          fileAckCapable: false, // negotiated on this session's filePc via sup:'fa1'; reset on every filePc re-init
          fileReceipts: new Map(), // fileSeq -> one receipt per in-flight capable send (stage + resolvers); settled on teardown
          connected: false,
          watchdog: null,
          disconnectTimer: null, // Sustained-ICE-disconnected grace timer; armed on 'disconnected', cancelled on recovery/cleanup
          pingTimer: null, // Ctrl heartbeat interval; started at ctrl open, cleared on close/cleanup
          lastPong: 0, // Timestamp of the last dc-pong reply (0 = no roundtrip yet)
          pongDeadline: 0, // Only armed while a probe is outstanding
          boundAt: Date.now(), // Original bind age: heartbeat's never-opened-channel deadline anchor (NOT reset by handover/adoption)
          everOpenedCtrl: false, // Set once the ctrl channel first opens; absence branch only applies while false
          device: null, // Self-reported coarse receiver device: { os, browser, app }
          deviceSent: false, // latest 'device-info' accepted by send() on this ctrl channel (sync below owns retries)
          deviceInfoReceived: false,
          deviceInfoAcked: false,
          deviceInfoSyncTimer: null,
          deviceInfoSyncAttempts: 0,
          remoteDisplayName: previousSession ? previousSession.remoteDisplayName || null : null,
          remoteDisplayNameRev: previousSession ? (previousSession.remoteDisplayNameRev ?? null) : null,
          remoteDisplayNameReceived: previousSession ? !!previousSession.remoteDisplayNameReceived : false,
          localDisplayNameRev: previousSession ? Math.max(previousSession.localDisplayNameRev || 0, previousSession.remoteDisplayNameRev || 0) : 0,
          displayNameAcked: false,
          displayNameSyncTimer: null,
          displayNameSyncAttempts: 0,
          remoteUA: null,
          remoteAddress: null,
          localAddress: null,
          remoteVideoQuality: null,
          remoteQualityRequestId: null,
          viewQualityTimer: null,
          monitor: null, // Latest per-peer outbound video metrics row
          statsSample: null // Per-session stats baseline; never compare receivers
        };

        state.peers.set(remotePeerId, session);
        if (upgrade) {
          session.chatCapable = previousSession.chatCapable;
          session.fileAckCapable = true;
          session.fileChannels = upgrade.lanes;
          bindFileTransport(session, upgrade.filePc);
          for (const dc of session.fileChannels.values()) setupFileLane(session, dc, upgrade.filePc);
        }
        updatePeerCount();
        if (state.mode === 'view') {
          getViewQualityPreference(remotePeerId).status = 'waiting';
          renderViewQualityControls();
        }

        // A manual session starts its deadline at handoff, not at bind.
        if (!session.manual) armPeerConnectWatchdog(session);

        pc.addEventListener('iceconnectionstatechange', () => {
          if (!isCurrentPeerSession(session)) return;
          const st = pc.iceConnectionState;
          if (deferInitialManualFailure(session, st)) return;
          if (st === 'connected' || st === 'completed') {
            session.connected = true;
            updateAutoFallback(state.runId);
            if (!session.manual) clearPeerConnectWatchdog(session);
            clearTimeout(session.disconnectTimer);
            session.disconnectTimer = null;
            els.p2pErrorOverlay.classList.add('hidden');
            renderConnectedStatus();
            applyLiveSenderBitrate(pc);
            updateFileChannelBadge();
            renderReceiverMonitors();
            // Cover the race where the ctrl 'open' edge fired before this
            // session's handlers existed (rebound/already-open channel): the
            // latest saved display name is re-sent idempotently on every
            // connect/recovery. No delivery is claimed beyond dcCtrl.send.
            broadcastDisplayName();
            broadcastDeviceInfo();
            scheduleDisplayNameSync(session);
            scheduleDeviceInfoSync(session);
            if (!resumeChatReads(session)) sendChatHello(session);
            sendVoiceState(session);
          } else if (st === 'failed') {
            clearPeerConnectWatchdog(session);
            clearTimeout(session.disconnectTimer);
            session.disconnectTimer = null;
            triggerP2pFailure(session, t('p2p.fail.state'));
          } else if (st === 'disconnected') {
            session.readSyncInterrupted = true;
            setGlobalStatus('status.p2p.recovering', 'warn');
            session.monitor = null;
            session.statsSample = null;
            renderReceiverMonitors();
            // Transient 'disconnected' usually recovers; only a SUSTAINED
            // disconnect (grace window) is promoted to failure below. The
            // timer is bound to this exact session object and re-checks both
            // session identity and live state before acting — EITHER state
            // machine being disconnected/failed suffices (they can disagree;
            // a pc stuck in connectionState 'disconnected' is equally dead).
            clearTimeout(session.disconnectTimer);
            session.disconnectTimer = setTimeout(() => {
              session.disconnectTimer = null;
              if (!isCurrentPeerSession(session)) return;
              const iceSt = pc.iceConnectionState, connSt = pc.connectionState;
              if (iceSt !== 'disconnected' && iceSt !== 'failed' && connSt !== 'disconnected' && connSt !== 'failed') return;
              triggerP2pFailure(session, t('p2p.fail.state'));
            }, ICE_DISCONNECT_GRACE_MS);
          } else if (st === 'closed') {
            // Unexpected transport close (manual cleanup/peer-leave delete the
            // session first, so their own close never reaches here).
            const repairRunId = state.runId;
            const recoverable = !session.manual && state.signalMethod !== 'manual' &&
              wasPeerSessionEstablished(session);
            cleanupPeer(remotePeerId, session);
            if (recoverable) scheduleP2pFastRepair(remotePeerId, repairRunId);
          }
        });
        pc.addEventListener('connectionstatechange', () => {
          if (!isCurrentPeerSession(session)) return;
          const cst = pc.connectionState;
          if (deferInitialManualFailure(session, cst)) return;
          if (cst === 'failed' || cst === 'closed') {
            // Abrupt transport death (tab killed, network dropped, PC closed
            // underneath us) often lands here without a usable ICE 'failed'
            // edge. Deliberate graceful leave arrives as peer-leave instead;
            // this is only the backstop so the dead tile/session is removed.
            // Grace is preserved: 'disconnected' connection state alone never
            // expires a peer, and delayed public presence packets never do.
            triggerP2pFailure(session, t('p2p.fail.state'));
          } else if (cst === 'connected') {
            resumeChatReads(session);
          } else if (cst === 'disconnected') {
            session.readSyncInterrupted = true;
            // Chrome can report 'disconnected' on connectionState while the
            // ICE handler never fires (the two state machines disagree —
            // crbug 41453618), so a sustained disconnect reported HERE must
            // arm the SAME bounded grace timer the ICE handler uses: one
            // timer, either machine's recovery edge clears it, and the
            // callback re-checks BOTH machines before promoting to failure.
            clearTimeout(session.disconnectTimer);
            session.disconnectTimer = setTimeout(() => {
              session.disconnectTimer = null;
              if (!isCurrentPeerSession(session)) return;
              const iceSt = pc.iceConnectionState, connSt = pc.connectionState;
              if (iceSt !== 'disconnected' && iceSt !== 'failed' && connSt !== 'disconnected' && connSt !== 'failed') return;
              triggerP2pFailure(session, t('p2p.fail.state'));
            }, ICE_DISCONNECT_GRACE_MS);
          }
        });

        pc.addEventListener('track', (ev) => {
          if (!isCurrentPeerSession(session)) return;
          handlePeerRemoteTrack(session, ev);
        });

        if (!negotiated) {
          pc.addEventListener('negotiationneeded', () => {
            if (!isCurrentPeerSession(session) || session.negotiated) return;
            markLegacyRenegotiation(session);
            if (pc.signalingState === 'stable' && session.dcCtrl && session.dcCtrl.readyState === 'open') {
              queueLegacyRenegotiation(session);
            }
          });
        }

        pc.addEventListener('datachannel', (ev) => {
          if (!isCurrentPeerSession(session)) return;
          if (ev.channel.label === 'ctrl') {
            session.dcCtrl = ev.channel;
            setupCtrlChannel(session);
          }
        });

        if (dcCtrl) setupCtrlChannel(session);

        // Attach local stream if pushing. Slotted sessions (envelope / manual
        // offers) already own sendrecv m-lines: replace tracks onto them, never
        // addTrack — that would create extra m-lines and break the handshake.
        if (state.localStream) {
          if (negotiated) {
            replaceTracksOnNegotiatedPc(pc, state.localStream);
          } else {
            attachStreamToPc(pc, state.localStream);
          }
        }

        // The FINAL bound object always owns a heartbeat timer: when the
        // ctrl channel arrives via pc.ondatachannel AFTER this call (inbound
        // path), setupCtrlChannel ran for a binding whose object may since
        // have been replaced — arming here guarantees the live object is
        // never timerless (armCtrlHeartbeat clears the target's own timer
        // first, so the single-timer invariant holds; a session replaced
        // LATER is handled by the tick's isCurrentPeerSession guard).
        armCtrlHeartbeat(session);

        return session;
      }

      function triggerP2pFailure(session, reason) {
        if (!isCurrentPeerSession(session)) return;
        const repairRunId = state.runId;
        const recoverable = !session.manual && state.signalMethod !== 'manual' &&
          wasPeerSessionEstablished(session);
        const otherConnected = Array.from(state.peers.values()).some((s) => s !== session && s.connected);
        const shortPeer = shortPeerId(session.remotePeerId);
        if (otherConnected) {
          showToast(t('peer.p2p.fail.toast', { id: shortPeer, reason }), 'err');
          cleanupPeer(session.remotePeerId, session);
          if (recoverable) scheduleP2pFastRepair(session.remotePeerId, repairRunId);
          return;
        }
        setGlobalStatus('status.p2p.failed', 'error');
        const types = Array.from(session.pc._gatheredTypes || []).join(', ') || 'none';
        els.p2pErrorDiag.textContent =
          t('diag.node', { id: shortPeer, reason }) + '\n' +
          `ICE State: ${session.pc.iceConnectionState} | Signaling: ${session.pc.signalingState}\n` +
          t('diag.local', { types });
        els.p2pErrorOverlay.classList.remove('hidden');
        // Diagnose first (status + overlay above stay visible for retry),
        // then ALWAYS remove this dead session/tile — including single-peer
        // rooms — so a failed peer never lingers as a frozen window.
        cleanupPeer(session.remotePeerId, session);
        if (recoverable) scheduleP2pFastRepair(session.remotePeerId, repairRunId);
      }

      // One receipt per capable in-flight send, keyed by seq on the sender
      // session. The record itself persists across stages (accepted /
      // confirmed are sticky); only the single active waiter is stage-scoped.
      // Installing a waiter clears any previous one, and every resolution
      // path (reply, timeout, cancel) goes through resolveFileWaiter, so a
      // stale promise can never be awaited in a later stage.
      function resolveFileWaiter(entry, ok) {
        if (!entry || !entry.waiter) return;
        const waiter = entry.waiter;
        entry.waiter = null;
        if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
        waiter.resolve(!!ok);
      }

      function installFileWaiter(session, entry, ms) {
        resolveFileWaiter(entry, false);
        let resolve;
        const promise = new Promise((res) => { resolve = res; });
        entry.waiter = { promise, resolve };
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          entry.unconfirmed = true;
          deleteFileReceipt(session, entry.seq, entry);
          resolveFileWaiter(entry, false);
        }, ms);
        return promise;
      }

      function deleteFileReceipt(session, seq, entry) {
        if (session && session.fileReceipts && session.fileReceipts.get(seq) === entry) session.fileReceipts.delete(seq);
      }

      function cancelFileReceipt(session, entry) {
        if (!entry || entry.canceled || entry.confirmed) return;
        entry.canceled = true;
        resolveFileWaiter(entry, false);
      }

      function handleFileReceipt(session, msg) {
        // Acceptance/confirmation are sticky, but only the active stage's
        // waiter is resolved. A late reply cannot revive a canceled seq.
        const entry = session.fileReceipts && session.fileReceipts.get(msg.seq);
        if (!entry || entry.canceled) return;
        if (msg.type === 'file-done-ack') {
          if (entry.accepted) {
            entry.confirmed = true;
            resolveFileWaiter(entry, true);
          }
        } else if (msg.type === 'file-accept') {
          entry.accepted = true;
          if (entry.stage === 'accept') resolveFileWaiter(entry, true);
        } else if (msg.type === 'file-reject' && !entry.confirmed) {
          entry.rejected = true;
          cancelFileReceipt(session, entry);
        }
      }

      function settleAllFileReceipts(session) {
        const replay = session && state.chatSyncOut.get(session.remotePeerId);
        if (replay && replay.session === session) cancelChatSyncReplay(replay);
        if (!session || !session.fileReceipts) return;
        session.fileReceipts.forEach((entry) => cancelFileReceipt(session, entry));
        session.fileReceipts.clear();
      }

      function cleanupPeer(remotePeerId, expectedSession, drainLeave = false) {
        const session = state.peers.get(remotePeerId);
        if (!session || (expectedSession && session !== expectedSession)) return;
        session.detached = true;
        session.directProbe?.cancel();
        state.peers.delete(remotePeerId);
        syncPeerBridge();
        updateAutoFallback(state.runId);
        if (state.manualAnswer?.session === session) {
          state.manualAnswer.gathering.abort();
          state.manualAnswer = null;
        }
        if (state.manualPublishedAnswer?.session === session) {
          if (els.manualAnswerCode.value === state.manualPublishedAnswer.code) clearManualAnswerCode();
          else state.manualPublishedAnswer = null;
        }
        clearPeerConnectWatchdog(session);
        clearTimeout(session.viewQualityTimer);
        clearTimeout(session.disconnectTimer);
        if (session.pingTimer) { clearInterval(session.pingTimer); session.pingTimer = null; }
        clearTimeout(session.displayNameSyncTimer);
        clearTimeout(session.deviceInfoSyncTimer);
        // A donor whose session is torn down cannot finish its replay: with
        // the peer gone, no further batch/chunk can arrive, so let the
        // failover path start NOW instead of waiting out the full silence
        // window. (Leaving/clearing runs its own endChatSyncIn('clear')
        // and pre-empts this.)
        if (state.chatSyncIn && state.chatSyncIn.donorPeerId === remotePeerId) endChatSyncIn('expired');
        teardownVoicePeer(session);
        // Trickle ownership dies with the bound session: stop scheduled
        // flushes and queued applies so nothing lingers or replays.
        if (session.pc && session.pc._trickle) teardownTrickle(session.pc);
        const pc = session.pc, ctrl = session.dcCtrl;
        if (ctrl) ctrl.onopen = ctrl.onmessage = ctrl.onerror = ctrl.onclose = null;
        const closeTransport = () => {
          try { ctrl?.close(); } catch (_) {}
          try { pc?.close(); } catch (_) {}
        };
        session.fileChannels.forEach((dc) => { try { dc.close(); } catch (_) {} });
        session.fileChannels.clear();
        try { session.filePc && session.filePc.close(); } catch (_) {}
        if (session.filePcRecovery) {
          clearTimeout(session.filePcRecovery.timer);
          session.filePcRecovery = null;
        }
        settleAllFileReceipts(session);
        failIncomingFiles(session); // Unfinished receives die with the session; finalized rows keep their blob/download.
        if (drainLeave) setTimeout(closeTransport, 150);
        else if (!session.retiringBridge) closeTransport();
        clearChatTypingPeer(remotePeerId);
        removeVideoTile('peer_' + remotePeerId);
        updatePeerCount();
        updateFileChannelBadge();
        if (hasConnectedPeer()) renderConnectedStatus();
        renderReceiverMonitors(); // Row disappears with the session
        renderViewQualityControls();
        // The live pill mirrors "at least one connected peer". When the last
        // one leaves, it must stop claiming a connection. Only while this room
        // is still the active session (runRoomToken is cleared during a
        // deliberate leave): manual rooms wait for codes, others re-arm the
        // shared seek (pill + discovery notice).
        if (!hasConnectedPeer() && state.mode !== 'home' && runRoomToken && runRoomToken === state.roomId) {
          if (state.signalMethod === 'manual') setGlobalStatus('manual.wait.codes', 'warn');
          else beginSignalingSeek(state.runId);
        }
      }

      // Reuse one sender per kind: after stopLocalMedia the old track is ended
      // but its sender/m-line remains the anchor. A restarted camera/screen
      // must replaceTrack onto that m-line instead of addTrack() into a new
      // one (duplicated m-lines leave the receiver presenting the first,
      // frozen track). A rejected replacement NEVER falls back to addTrack —
      // that recreates the duplicate-m-line bug. Returns true only when a
      // sender was actually added, so callers queue legacy renegotiation for
      // additions, never for swaps. Fully synchronous: no await boundaries at
      // any call site (initial attach before SDP stays atomic).
      function attachStreamToPc(pc, stream) {
        let added = false;
        const replacements = [];
        const claimed = new Set();
        const senders = pc.getSenders();

        for (const track of stream.getTracks()) {
          if (senders.some((sender) => sender.track === track)) continue; // identical: ignore
          if (track.kind === 'video') applyTrackContentHint(track);

          const sender = senders.find((candidate) =>
            candidate.track &&
            candidate.track.kind === track.kind &&
            !claimed.has(candidate)
          );

          if (!sender) {
            pc.addTrack(track, stream);
            added = true;
          } else {
            claimed.add(sender);
            try {
              replacements.push(sender.replaceTrack(track));
            } catch (err) {
              console.warn('Failed to replace peer track:', err);
            }
          }
        }

        applyCodecPreference(pc);
        if (replacements.length) {
          Promise.allSettled(replacements).then(() => applyLiveSenderBitrate(pc));
        } else {
          applyLiveSenderBitrate(pc);
        }
        return added;
      }

      // Legacy (tracker) renegotiation: one serialized op chain per session
      // shared by local offers and ctrl offer/answer handling, so async
      // createOffer/SRD/answer steps can never interleave. Glare: the lower
      // peerId is impolite (isOffererForPair) — on a colliding incoming
      // offer while have-local-offer it ignores the offer and keeps its own;
      // the polite side applies the incoming offer (implicit rollback of its
      // own) and answers. Either side may still offer while stable, so
      // single-sided camera/screen starts are unaffected. Track changes
      // requested while busy stay pending (rev-marked) and drain on stable.
      function markLegacyRenegotiation(session) {
        session.renegotiationRev = (session.renegotiationRev || 0) + 1;
        session.renegotiationPending = true;
      }

      function enqueueLegacyRenegotiationOp(session, op) {
        const run = Promise.resolve(session.renegotiationChain).then(() => op()).catch(() => {});
        session.renegotiationChain = run;
        return run;
      }

      function queueLegacyRenegotiation(session) {
        if (!isCurrentPeerSession(session) || session.negotiated) return;
        markLegacyRenegotiation(session);
        if (session.renegotiationQueued) return;
        session.renegotiationQueued = true;
        enqueueLegacyRenegotiationOp(session, async () => {
          session.renegotiationQueued = false;
          await drainLegacyRenegotiation(session);
        });
      }

      function resumeLegacyRenegotiation(session) {
        if (!session.renegotiationPending) return;
        if (!session.renegotiationQueued) {
          queueLegacyRenegotiation(session);
          return;
        }
        // A drain is already queued, but it may have been enqueued before
        // this pending mark and can therefore pass its pending check before
        // seeing it. Append a tail op on the same chain so the retry always
        // runs after the existing drain/glare work settles.
        markLegacyRenegotiation(session);
        enqueueLegacyRenegotiationOp(session, async () => {
          session.renegotiationQueued = false;
          await drainLegacyRenegotiation(session);
        });
      }

      async function drainLegacyRenegotiation(session) {
        if (!isCurrentPeerSession(session) || session.negotiated) return;
        if (!session.renegotiationPending) return;
        const pc = session.pc;
        if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        if (pc.signalingState !== 'stable') return;
        session.renegotiationPending = false;
        const revAtOffer = session.renegotiationRev || 0;
        try {
          const offer = await pc.createOffer();
          if (!isCurrentPeerSession(session)) return;
          offer.sdp = mungeSdpForHighBitrate(offer.sdp, 0, els.chkProAudio.checked);
          await pc.setLocalDescription(offer);
          if (!isCurrentPeerSession(session)) return;
          if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') {
            session.renegotiationPending = true;
            return;
          }
          session.dcCtrl.send(encodeCtrlFrame({
            type: 'renegotiate-offer',
            sdp: finalOutboundSdp(pc.localDescription.sdp)
          }));
        } catch (err) {
          console.warn('Renegotiate failed:', err);
          return;
        }
        if ((session.renegotiationRev || 0) !== revAtOffer) resumeLegacyRenegotiation(session);
      }

      async function handleLegacyRenegotiateOffer(session, sdp) {
        if (!isCurrentPeerSession(session)) return;
        const pc = session.pc;
        let retryLocalChanges = false;
        let answerAddedLocalSenders = false;
        if (pc.signalingState === 'have-local-offer') {
          // Impolite peer keeps its own offer. The polite peer must roll its
          // local offer back explicitly: setRemoteDescription(offer) is
          // invalid in have-local-offer, and rollback can drop transceivers
          // created by the local addTrack. state.localStream is the source of
          // truth, so reattach and re-offer after answering instead of
          // silently losing the local tracks.
          if (isOffererForPair(session.remotePeerId)) return;
          try {
            await pc.setLocalDescription({ type: 'rollback' });
          } catch (err) {
            console.warn('Handle renegotiate rollback error:', err);
            return;
          }
          if (!isCurrentPeerSession(session)) return;
          retryLocalChanges = true;
        }
        try {
          await pc.setRemoteDescription({ type: 'offer', sdp });
          if (!isCurrentPeerSession(session)) return;
          // Rollback may remove transceivers created by our local addTrack.
          // Reattach the source-of-truth stream BEFORE createAnswer so the
          // answer itself carries local video. Only a newly added sender needs
          // a retry offer (an answer cannot add an m-line); a swapped track on
          // an existing sender is fully conveyed by the answer.
          if (retryLocalChanges && state.localStream) {
            answerAddedLocalSenders = attachStreamToPc(pc, state.localStream);
          }
          const revAtAnswer = session.renegotiationRev || 0;
          const answer = await pc.createAnswer();
          answer.sdp = mungeSdpForHighBitrate(answer.sdp, 0, els.chkProAudio.checked);
          await pc.setLocalDescription(answer);
          if (!isCurrentPeerSession(session)) return;
          if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') {
            session.renegotiationPending = true;
            return;
          }
          session.dcCtrl.send(encodeCtrlFrame({
            type: 'renegotiate-answer',
            sdp: finalOutboundSdp(pc.localDescription.sdp)
          }));
          if (retryLocalChanges) {
            // The answer already carries every local track that reused an
            // existing sender; re-offering here only recreates the glare and
            // can strand the sender. Re-offer only when addTrack had to create
            // a new sender/m-line, or when a newer local change raced the
            // answer.
            if (answerAddedLocalSenders || (session.renegotiationRev || 0) !== revAtAnswer) {
              session.renegotiationPending = true;
              resumeLegacyRenegotiation(session);
            } else {
              session.renegotiationPending = false;
            }
          } else if ((session.renegotiationRev || 0) === revAtAnswer) {
            session.renegotiationPending = false;
          } else {
            resumeLegacyRenegotiation(session);
          }
        } catch (err) {
          console.warn('Handle renegotiate offer error:', err);
          if (retryLocalChanges && isCurrentPeerSession(session)) {
            session.renegotiationPending = true;
            resumeLegacyRenegotiation(session);
          }
        }
      }

      async function handleLegacyRenegotiateAnswer(session, sdp) {
        if (!isCurrentPeerSession(session)) return;
        const pc = session.pc;
        if (pc.signalingState !== 'have-local-offer') return;
        try {
          await pc.setRemoteDescription({ type: 'answer', sdp });
          if (!isCurrentPeerSession(session)) return;
          applyLiveSenderBitrate(pc);
        } catch (err) {
          console.warn('Handle renegotiate answer error:', err);
          return;
        }
        resumeLegacyRenegotiation(session);
      }

      function setupCtrlChannel(session) {
        session.readSyncReady = false;
        resetReadSync(session);
        session.readSyncInterrupted = false;
        const dc = session.dcCtrl;
        let ctrlOpenHandled = false;
        const handleCtrlOpen = () => {
          if (ctrlOpenHandled || dc.readyState !== 'open') return;
          ctrlOpenHandled = true;
          if (!isCurrentPeerSession(session)) return;
          session.everOpenedCtrl = true; // liveness: proves this channel WAS open (transient closes are not deaths)
          if (!session.bridge) syncPeerBridge(true);
          renderConnectedStatus();
          sendMediaState(session);
          if (session.manual) clearPeerConnectWatchdog(session);
          updateFileChannelBadge();
          sendDeviceInfo(session);
          sendDeviceInfoSyncRequest(session);
          deviceInfoNoteSent(session);
          session.deviceInfoSyncAttempts = 0;
          scheduleDeviceInfoSync(session);
          sendDisplayNameSyncRequest(session);
          sendDisplayName(session);
          session.displayNameSyncAttempts = 0;
          scheduleDisplayNameSync(session);
          if (state.mode === 'view') {
            renderViewQualityControls();
            if (state.selectedViewPeerId === session.remotePeerId) sendViewerQualityRequest(session);
          }
          // If we already have a local stream and tracks weren't in initial SDP, renegotiate.
          // Sessions with pre-negotiated sendrecv slots (envelope/manual offers,
          // any method) already replaced tracks — adding tracks here would
          // create extra m-lines, so only legacy tracker SDP renegotiates.
          if (state.localStream && !session.negotiated) {
            if (attachStreamToPc(session.pc, state.localStream) || session.renegotiationPending) {
              queueLegacyRenegotiation(session);
            }
          }
          updateAutoFallback(state.runId);
          // Deterministic initiator spins up dedicated filePc (isolated from media congestion control)
          if (state.peerId > session.remotePeerId && !session.filePc) {
            initFilePeerConnection(session, true);
          }
          // Capability + voice-state sync for this (possibly new) pair.
          // Live fan-out only; any member (also a returning one with
          // partial history) may ASK for retained history via the bounded
          // request/offer/pull replay — the ask is idempotent, once per
          // session pair (the peer's chat-hello reply re-checks the same
          // guard).
          sendChatHello(session);
          requestMissingReads(session);
          sendVoiceState(session);
          if (!session.chatSyncRequested && state.chatRoomCtx) {
            maybeRequestChatHistory();
          }
          updateChatStatus();
          updateVoiceUI();
        };
        dc.onopen = handleCtrlOpen;
        // Race: a rebound channel (or one whose 'open' edge fired before
        // these handlers were assigned) is already open — assigning onopen
        // alone would miss the edge forever. Run the same idempotent open
        // path once for an already-open channel so the latest saved display
        // name (and device info) still propagates to this peer.
        if (dc.readyState === 'open') handleCtrlOpen();
        // Bounded ctrl heartbeat (silent-death detection): Chrome delivers
        // NO state edge when a peer process is killed outright (SCTP/DTLS
        // never notice; consent expiry can lag far beyond the room's
        // bounded windows), so liveness is tracked HERE. Every 4s a tiny
        // {dc-ping} goes out and the peer replies {dc-pong} (nothing else).
        // Only a dc-pong clears the outstanding probe deadline.
        // Two missed rounds (~12s, the ICE grace) without
        // one promote the session to failure through the SAME
        // triggerP2pFailure path — peer drop + chat failover follow.
        // Arming ALSO happens at the end of bindPeerSession (final-bound
        // object always owns a timer even when setupCtrlChannel ran for a
        // predecessor binding); armCtrlHeartbeat is idempotent per session.
        armCtrlHeartbeat(session);
        dc.onclose = () => {
          // Stale-binding close promotion, keyed by PC IDENTITY (not
          // channel readiness): the earlier guard returned on the DYING
          // channel (its readyState is always 'closed' at close time, so
          // neither liveOpen nor dcOpen ever held) and the silent-kill
          // deadlock was proven — the peer stayed in state.peers forever
          // and the wantAids retry never fired. Rules:
          //  1. No live binding → nothing to promote (peer already gone).
          //  2. live.pc !== session.pc → the close belongs to a DIFFERENT
          //     (old) PC; the live session rides a new PC whose own
          //     lifecycle handles itself. Never promote from it.
          //  3. live.dcCtrl points at another channel → an independent
          //     successor exists; this stale close must not kill it.
          //  4. Otherwise the live binding rides the SAME PC/channel as
          //     this close → adopt and run the full close body (the close
          //     event itself is conclusive for silent kills: the ICE
          //     machines stay 'connected' on loopback forever).
          if (!isCurrentPeerSession(session)) {
            const live = !session.detached && state.peers.get(session.remotePeerId);
            if (!live) return;
            if (live.pc !== session.pc) return;
            if (live.dcCtrl && live.dcCtrl !== dc) return;
            live.dcCtrl = dc;
            session = live;
          }
          // Expected teardown (deliberate leave / room switch / replace)
          // bumps state.runId BEFORE the channels close: a close from an old
          // run is ordinary bookkeeping, never a peer death — the cleanup
          // paths own it. A silent process kill never changes runId, so the
          // promotion below still fires for exactly the unexpected case.
          if (session.runId !== state.runId ||
            (session.manual && !session.everOpenedCtrl && session.watchdog === null)) return;
          if (session.pingTimer) { clearInterval(session.pingTimer); session.pingTimer = null; }
          // If the CLOSING session is the replay's donor and the replay has
          // unfinished bytes, end the replay session BEFORE
          // failIncomingFiles/settle: endChatSyncIn('expired') collects the
          // pending placeholders while they are still !failed and emits the
          // wantAids retry — failIncomingFiles would mark them failed
          // FIRST, the expired collector would then find nothing
          // (!done && !failed), unresolved.length === 0, and the retry
          // would never be sent (the exact silent-kill deadlock the
          // liveness work chased). cleanupPeer keeps the same hook as a
          // backstop for the other death orders; both orders are now safe.
          if (state.chatSyncIn && state.chatSyncIn.donorPeerId === session.remotePeerId
            && !state.chatSyncIn.doneReceived
            && (state.chatSyncIn.pendingHistIds || []).some((tid) => {
              const t = state.transfers.get(tid);
              // Any UNFINISHED pending item (failed counts: failed means
              // bytes missing, which is exactly what a retry must serve)
              // makes this sync incomplete.
              return t && !t.done;
            })) {
            endChatSyncIn('expired');
          }
          settleAllFileReceipts(session);
          failIncomingFiles(session);
          updateFileChannelBadge();
          // The ctrl channel IS the transport's only observable here: after
          // a silent process kill the ICE/connection machines can stay
          // 'connected' forever (no disconnect/failed edge ever arrives —
          // zombie-open file lanes prove this), so arming the disconnect
          // grace would deadlock: its recheck requires a state that never
          // comes, and the closed channel kills the heartbeat that could
          // otherwise re-arm it. A channel close on the LIVE binding is
          // itself conclusive — the heartbeat staleness path remains the
          // FASTER silent-kill detector while the channel is still open.
          // (Recovery is unaffected: a genuine reconnect builds a NEW
          // channel and session; a closed channel never 'recovers'.)
          clearTimeout(session.disconnectTimer);
          triggerP2pFailure(session, t('p2p.fail.state'));
        };
        dc.onmessage = async (ev) => {
          // Rebind takeover: when a binding was REPLACED (state.peers holds a
          // newer session object for this peer), frames that still arrive on
          // THIS closure's channel belong to the LIVE binding — the pc and
          // its datachannels were carried over, only the session object
          // changed. Dropping them silently loses exactly the frames sent in
          // that window (a newcomer's chat-sync-request was observed lost
          // this way). Resolve the local `session` to the live object and
          // accept this channel only while open, with no DIFFERENT open
          // successor. The heartbeat may already have adopted this exact
          // channel; its replies must still reach the live binding.
          if (!isCurrentPeerSession(session)) {
            const live = !session.detached && state.peers.get(session.remotePeerId);
            if (!live) return;
            const liveOpen = live.dcCtrl && live.dcCtrl.readyState === 'open';
            const dcOpen = dc.readyState === 'open';
            if ((liveOpen && live.dcCtrl !== dc) || !dcOpen) return;
            live.dcCtrl = dc; // adopt this open channel into the live binding
            live.readSyncCovered = session.readSyncCovered;
            session = live;
          }
          // Self-heal: a session rebound WITHOUT a new ctrl datachannel edge
          // (no second setupCtrlChannel run) must still get a heartbeat —
          // any ctrl traffic on the live binding re-arms it if missing.
          if (!session.pingTimer) armCtrlHeartbeat(session);
          const msg = decodeCtrlFrame(ev.data, { direct: !session.bridge });
          if (!msg) return;
          if (!session.bridge && state.peerBridge?.handle(session.remotePeerId, msg)) return;
          if (msg.type === 'direct-probe') {
            if (!session.bridge) return;
            if (msg.phase === 'offer') startDirectProbe(session, msg);
            else session.directProbe?.answer?.(msg);
            return;
          }
          if (msg.type === 'dc-ping') {
            // Heartbeat reply ONLY (nothing else): the requester's liveness
            // is proven by THIS exact response shape.
            try { dc.send(encodeCtrlFrame({ type: 'dc-pong' })); } catch (_) {}
            return;
          }
          if (msg.type === 'dc-pong') {
            session.lastPong = Date.now();
            session.pongDeadline = 0;
            return;
          }
          if (msg.type === 'media-state') {
            session.remoteMediaActive = msg.active;
            syncRemoteTile(session);
            return;
          }
          if (msg.type === 'viewer-quality-request') {
            await handleViewerQualityRequest(session, msg);
            return;
          }
          if (msg.type === 'viewer-quality-result') {
            handleViewerQualityResult(session, msg);
            return;
          }
          if (msg.type === 'renegotiate-offer') {
            enqueueLegacyRenegotiationOp(session, () => handleLegacyRenegotiateOffer(session, msg.sdp));
          } else if (msg.type === 'renegotiate-answer') {
            enqueueLegacyRenegotiationOp(session, () => handleLegacyRenegotiateAnswer(session, msg.sdp));
          } else if (msg.type === 'file-pc-offer') {
            await handleFilePcOffer(session, msg.sdp, msg.sup);
          } else if (msg.type === 'file-pc-reinit') {
            handleFilePcReinit(session);
          } else if (msg.type === 'file-pc-answer') {
            // An answer is valid only for the CURRENT local offer. A late
            // answer from a replaced filePc must not flip capability or be
            // applied to a newer negotiation.
            const answerFpc = session.filePc;
            if (!answerFpc || answerFpc.localDescription?.type !== 'offer'
              || answerFpc.signalingState !== 'have-local-offer') return;
            if (msg.sup === FILE_ACCEPT_SUP) session.fileAckCapable = true;
            try {
              await applyFilePcRemoteDescription(session, { type: 'answer', sdp: msg.sdp });
            } catch (err) {
              console.warn('file-pc-answer error:', err);
            }
          } else if (msg.type === 'file-pc-ice') {
            queueFileIceCandidate(session, msg.candidate);
          } else if (msg.type === 'peer-leave') {
            // Deliberate departure announced on the open ctrl channel before
            // the sender tears down. Remove that session/tile now instead of
            // waiting out the ICE disconnect grace. Session-bound: only the
            // exact peer that shared this channel can trigger its own cleanup.
            cleanupPeer(session.remotePeerId, session);
          } else if (msg.type === 'display-name-request') {
            sendDisplayNameSyncRequestReply(session);
          } else if (msg.type === 'display-name-ack') {
            handleDisplayNameAck(session, msg);
          } else if (msg.type === 'display-name') {
            handleDisplayName(session, msg);
          } else if (msg.type === 'device-info-request') {
            sendDeviceInfoSyncRequestReply(session);
          } else if (msg.type === 'device-info-ack') {
            handleDeviceInfoAck(session);
          } else if (msg.type === 'device-info') {
            handleDeviceInfoReceived(session, msg);
          } else if (msg.type === 'chat-hello') {
            session.chatCapable = true;
            if (session.bridge && msg.directProbe === 1) session.directProbeCapable = true;
            if (msg.readSync === 1) {
              session.readSyncReady = true;
              if (msg.resumed === true) resetReadSync(session);
              requestMissingReads(session);
            }
            session.voiceCapable = msg.voice === true;
            setRemoteVoiceState(session, session.voiceCapable && (msg.voiceState === 'live' || msg.voiceState === 'muted') ? msg.voiceState : 'off');
            updateChatStatus();
            updateVoiceUI();
            // If we are already in voice, offer initiation for this pair now.
            maybeInitVoice(session);
            // History source discovery: any member (including one with
            // partial history) asks every capable peer; bounded to once per
            // session pair and while no replay is in progress. The request
            // carries the requester's known ids so donors skip them.
            if (session.chatCapable && !session.chatSyncRequested && state.chatRoomCtx) {
              maybeRequestChatHistory();
            }
          } else if (msg.type === 'chat-message') {
            handleChatMessage(session, msg);
          } else if (msg.type === 'chat-read-request') {
            handleChatReadRequest(session, msg);
          } else if (msg.type === 'chat-delivery-ack' || msg.type === 'chat-read-ack') {
            handleChatReceipt(session, msg);
          } else if (msg.type === 'chat-typing') {
            handleChatTyping(session, msg);
          } else if (msg.type === 'chat-reaction') {
            handleChatReaction(session, msg);
          } else if (msg.type === 'chat-edit') {
            handleChatEdit(session, msg);
          } else if (msg.type === 'chat-sync-request') {
            handleChatSyncRequest(session, msg);
          } else if (msg.type === 'chat-sync-offer') {
            handleChatSyncOffer(session, msg);
          } else if (msg.type === 'chat-sync-pull') {
            handleChatSyncPull(session, msg);
          } else if (msg.type === 'chat-sync-cancel') {
            handleChatSyncCancel(session, msg);
          } else if (msg.type === 'chat-sync-cancel-ack') {
            handleChatSyncCancelAck(session, msg);
          } else if (msg.type === 'chat-history') {
            handleChatHistoryBatch(session, msg);
          } else if (msg.type === 'voice-state') {
            session.voiceCapable = true;
            setRemoteVoiceState(session, msg.state);
            // Recovery requests reuse the consent frame; only the designated
            // offerer may act, and only for its still-current attempt.
            if (state.peerId < session.remotePeerId && session.voicePc &&
                msg.retryAttemptId === session.voiceAttemptId && typeof msg.retryAttemptId === 'string') {
              failVoicePeer(session, session.voicePc);
            }
            updateVoiceUI();
            maybeInitVoice(session);
          } else if (msg.type === 'voice-offer') {
            handleVoiceOffer(session, msg);
          } else if (msg.type === 'voice-answer') {
            handleVoiceAnswer(session, msg);
          } else if (msg.type === 'voice-stop') {
            setRemoteVoiceState(session, 'off');
            updateVoiceUI();
          } else if (msg.type === 'file-meta') {
            // Harden peer-supplied metadata before ANY allocation: the sender
            // is authenticated only as "some room peer", so seq/size/counts/
            // name/mime are all untrusted until validated below. The remote
            // msg.id is never adopted as a DOM id — a receiver-local id is
            // generated instead.
            const seq = msg.seq;
            const size = msg.size;
            const totalChunks = msg.totalChunks;
            const name = sanitizeIncomingFileName(msg.name);
            const mime = sanitizeIncomingMime(msg.mime);
            const activeReceives = new Set();
            state.peers.forEach((peer) => peer.incomingFiles.forEach((item) => activeReceives.add(item)));
            // bytesPersisted alone does not prove the history card linked:
            // linkHistoryBytesToRecord can exhaust its retries and leave a
            // Blob-backed row. Linked rows are synchronously deleted by
            // releaseHistoricalTransferIfLinked before their ACK, so only
            // genuinely unlinked rows remain here and must stay counted.
            const recvItems = Array.from(state.transfers.values()).filter((item) => item.dir === 'recv'
              && !item.failed && !item.histAwait
              && (activeReceives.has(item) || (item.done && item.blobUrl)));
            const recvCount = recvItems.length;
            const recvTotalBytes = recvItems.reduce((sum, item) => sum + (Number.isSafeInteger(item.size) ? item.size : 0), 0);
            if (!validFileGeometry(seq, size, totalChunks) ||
              !name || session.incomingFiles.has(seq) || recvCount >= FILE_RECEIVE_MAX_COUNT ||
              recvTotalBytes + size > FILE_RECEIVE_MAX_TOTAL) {
              // A capable sender is waiting on this seq: say no explicitly
              // instead of going silent, so it never mistakes rejection for
              // a slow receiver that accepted. Echo seq only when it is a
              // usable key; anything else leaves the sender to its timeout.
              if (session.fileAckCapable && Number.isInteger(seq) && seq >= 1 && seq <= 0xffffffff &&
                session.dcCtrl && session.dcCtrl.readyState === 'open') {
                try { session.dcCtrl.send(encodeCtrlFrame({ type: 'file-reject', seq })); } catch (_) {}
              }
              return;
            }
            if (msg.chat === true) {
              // Chat attachments reuse this same seq-keyed transfer: the
              // caption is optional text, the file itself is required. Any
              // chat-level rejection is explicit when the sender is waiting
              // on this seq, never a silent drop that stalls it to timeout.
              const rejectChat = () => {
                if (session.fileAckCapable && session.dcCtrl && session.dcCtrl.readyState === 'open') {
                  try { session.dcCtrl.send(encodeCtrlFrame({ type: 'file-reject', seq })); } catch (_) {}
                }
              };
              if (session.chatCapable !== true) { rejectChat(); return; }
              if (msg.hist === true) {
                const aid = typeof msg.aid === 'string' && /^[a-z0-9_]{8,48}$/.test(msg.aid) ? msg.aid : '';
                const rec = aid && state.chatRecords.find((r) => r.kind === 'file' && r.file && r.file.aid === aid);
                const active = rec && rec.file.transferId && state.transfers.get(rec.file.transferId);
                if (rec && (!active || active.failed)) {
                  const ctx = state.chatRoomCtx;
                  const stored = ctx ? await loadChatAttachmentBytes(ctx, aid) : null;
                  if (!isCurrentPeerSession(session) || state.chatRoomCtx !== ctx) return;
                  // Verified durable bytes already satisfy this card. Skip the
                  // replay explicitly; do not open a transfer or send a false
                  // accept/done-ack for bytes this operation did not verify.
                  if (stored && stored.blob.size === size) { rejectChat(); return; }
                }
              }
              const caption = sanitizeChatText(msg.caption);
              if (!tObjForChatFile(session, msg, seq, size, totalChunks, name, mime, caption)) { rejectChat(); return; }
            } else {
              const tObj = {
                id: 'r_' + randomString(10),
                seq,
                name,
                size,
                mime,
                totalChunks,
                receivedChunks: 0,
                dir: 'recv',
                received: 0,
                chunks: new Array(totalChunks),
                startedAt: performance.now(),
                done: false,
                blobUrl: null,
                chat: false
              };
              session.incomingFiles.set(seq, tObj);
              state.transfers.set(tObj.id, tObj);
              armReceiveInactivity(session, tObj);
              renderTransfers();
            }
            // One acceptance for every valid setup, ordinary and chat alike:
            // the receiver record now exists (chat records ride the same
            // seq-keyed transfer), so chunks have somewhere to land. Tell
            // the sender before any binary can arrive; a capable sender
            // holds its chunks until now.
            if (session.fileAckCapable && session.dcCtrl && session.dcCtrl.readyState === 'open') {
              try { session.dcCtrl.send(encodeCtrlFrame({ type: 'file-accept', seq })); } catch (_) {}
            }
          } else if (msg.type === 'file-accept' || msg.type === 'file-reject' || msg.type === 'file-done-ack') {
            // Replies update the persistent receipt first, then resolve only
            // the waiter for the stage they belong to. A done-ack requires a
            // prior accept on this ordered ctrl channel: a capable sender
            // sent no binary before accepting, so a legitimate receiver's
            // done-ack always follows its accept. It may still arrive before
            // the completion waiter installs and is cached as confirmed.
            handleFileReceipt(session, msg);
          } else if (msg.type === 'file-done') {
            const tObj = session.incomingFiles.get(msg.seq);
            if (tObj && !tObj.done && tObj.totalChunks === 0) {
              finalizeIncomingFile(session, tObj);
            }
          } else if (msg.type === 'file-abort') {
            const tObj = session.incomingFiles.get(msg.seq);
            if (tObj && failIncomingFile(session, tObj)) renderTransfers();
          }
        };
      }
      // Pure deadline check shared by the heartbeat and the global sweep.
      // ICE connectivity alone does not prove that the ctrl channel works.
      function isPeerCtrlTimedOut(session, now) {
        if (session.dcCtrl?.readyState === 'open') {
          return !!session.pongDeadline && now > session.pongDeadline;
        }
        return !session.manual && now - session.boundAt >= P2P_CONNECT_TIMEOUT_MS;
      }

      function sweepPeerLiveness() {
        state.peers.forEach((session) => {
          if (!isCurrentPeerSession(session)) return;
          const channelOpen = session.dcCtrl?.readyState === 'open';
          if (channelOpen && !session.pingTimer) armCtrlHeartbeat(session);
          // A previously-open channel absent during rebind is left to its
          // own heartbeat/close handler, not expired earlier by the 1s sweep.
          if ((channelOpen || !session.everOpenedCtrl) && isPeerCtrlTimedOut(session, Date.now())) {
            triggerP2pFailure(session, t('p2p.fail.state'));
          }
        });
      }

      // Arms (or re-arms) the ctrl heartbeat for ONE session. Idempotent per
      // session: an existing timer on THIS session object is cleared first,
      // so a self-heal call from dc.onmessage can never stack a second
      // interval on the same live binding (single-timer invariant).
      function armCtrlHeartbeat(session) {
        if (!session) return;
        // Arm even without a channel: before the channel opens, this
        // interval covers an absent ctrl even when ICE connected. Manual
        // sessions have a separate handoff-based initial deadline.
        if (!session.boundAt) session.boundAt = Date.now();
        if (session.pingTimer) { clearInterval(session.pingTimer); session.pingTimer = null; }
        session.lastPong = 0;
        session.pongDeadline = 0;
        session.pingTimer = setInterval(() => {
          if (!isCurrentPeerSession(session)) {
            // Stale-object tick: do NOT just self-clear — hand the heartbeat
            // to the LIVE binding for this peer. A rebind replaces the
            // session in state.peers without re-running setupCtrlChannel,
            // so the live object otherwise ends up timerless (the probe
            // timeline showed exactly that silent gap). If the live object
            // has no OPEN channel while this stale closure does, adopt the
            // channel first (dcCtrl only — lastPong is NOT carried over: it
            // stays the live object's own value). Then re-arm REGARDLESS of
            // an existing live timer: armCtrlHeartbeat clears the live
            // object's own timer first, keeping the single-timer invariant.
            const live = !session.detached && state.peers.get(session.remotePeerId);
            if (live) {
              const staleOpen = session.dcCtrl && session.dcCtrl.readyState === 'open' ? session.dcCtrl : null;
              const liveOpen = live.dcCtrl && live.dcCtrl.readyState === 'open' ? live.dcCtrl : null;
              if (staleOpen && !liveOpen) live.dcCtrl = staleOpen;
              armCtrlHeartbeat(live);
            }
            clearInterval(session.pingTimer);
            session.pingTimer = null;
            return;
          }
          // Any old-binding channel adoption happened above. After the
          // identity guard the Map contains this very session, so looking
          // there again cannot find a different, open candidate channel.
          // Keep the original bind-age grace when ctrl is absent, including
          // ICE-connected sessions; manual handoff owns its initial deadline.
          const now = Date.now();
          if (isPeerCtrlTimedOut(session, now)) {
            clearInterval(session.pingTimer);
            session.pingTimer = null;
            triggerP2pFailure(session, t('p2p.fail.state'));
            return;
          }
          if (session.dcCtrl?.readyState !== 'open') return;
          if (!session.pongDeadline) {
            // A suspended page can miss the entire next probe interval. Count
            // at most one normal interval since the last reply, not the time
            // we couldn't send. Further probes (including throws) never extend it.
            const baseline = session.lastPong ? Math.max(session.lastPong, now - CTRL_PING_INTERVAL_MS) : now;
            session.pongDeadline = baseline + PING_GRACE_MS;
          }
          if (session.directProbeCapable) startDirectProbe(session);
          try { session.dcCtrl.send(encodeCtrlFrame({ type: 'dc-ping' })); } catch (_) {}
        }, CTRL_PING_INTERVAL_MS);
      }

      // ===== Receiver monitor (push side) =====
      // Coarse, self-reported device family over the established encrypted ctrl
      // channel. Fixed token sets only — no raw UA, no device IDs, no IPs.
      const DEVICE_OS = ['windows', 'macos', 'linux', 'android', 'ios', 'other'];
      const DEVICE_BROWSER = ['chrome', 'edge', 'firefox', 'safari', 'obs', 'electron', 'other'];
      const DEVICE_APP = ['browser', 'obs'];

      function localDeviceInfo() {
        const ua = navigator.userAgent || '';
        const os = /Windows/i.test(ua) ? 'windows'
          : /Android/i.test(ua) ? 'android'
          : /(iPhone|iPad)/i.test(ua) ? 'ios'
          : /Mac OS X/i.test(ua) ? 'macos'
          : /Linux/i.test(ua) ? 'linux' : 'other';
        // OBS browser source is Chromium but reports "OBS" in the UA.
        const browser = /\bOBS\b/i.test(ua) ? 'obs'
          : /Edg\//.test(ua) ? 'edge'
          : /OPR\//.test(ua) ? 'chrome'
          : /Firefox\//.test(ua) ? 'firefox'
          : /Chrome\//.test(ua) ? 'chrome'
          : /Safari\//.test(ua) ? 'safari' : 'other';
        const app = /\bOBS\b/i.test(ua) ? 'obs' : 'browser';
        return {
          os: DEVICE_OS.includes(os) ? os : 'other',
          browser: DEVICE_BROWSER.includes(browser) ? browser : 'other',
          app: DEVICE_APP.includes(app) ? app : 'browser'
        };
      }

      function sanitizeDeviceInfo(raw) {
        if (!raw || typeof raw !== 'object') return null;
        const pick = (v, set) => (typeof v === 'string' && set.includes(v) ? v : null);
        const device = {
          os: pick(raw.os, DEVICE_OS),
          browser: pick(raw.browser, DEVICE_BROWSER),
          app: pick(raw.app, DEVICE_APP),
          capabilities: (Array.isArray(raw.capabilities) ? raw.capabilities : []).filter((c) => c === VIEWER_QUALITY_CAPABILITY || c === CHAT_CAPABILITY || c === VOICE_CAPABILITY),
          ua: sanitizeUserAgent(raw.ua)
        };
        return (device.os || device.browser || device.app || device.ua) ? device : null;
      }

      function sendDeviceInfo(session) {
        if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return false;
        try {
          const device = localDeviceInfo();
          device.ua = sanitizeUserAgent(navigator.userAgent || '') || undefined;
          device.capabilities = [...(state.mode === 'push' || state.mode === 'file' ? [VIEWER_QUALITY_CAPABILITY] : []), CHAT_CAPABILITY, VOICE_CAPABILITY];
          session.dcCtrl.send(encodeCtrlFrame({ type: 'device-info', device }));
          session.deviceSent = true;
          return true;
        } catch (_) { session.deviceSent = false; return false; }
      }
      function sendDeviceInfoSyncRequest(session) {
        if (!session || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        try { session.dcCtrl.send(encodeCtrlFrame({ type: 'device-info-request' })); } catch (_) {}
      }
      function sendDeviceInfoSyncRequestReply(session) {
        // A request can arrive before this side's own open-edge announce (or
        // after a dropped one): always re-send the current snapshot. The
        // receiver applies it idempotently and acks the latest send.
        if (sendDeviceInfo(session)) deviceInfoNoteSent(session);
      }
      function deviceInfoNoteSent(session) {
        session.deviceInfoAcked = false;
        maybeFinishDeviceInfoSync(session);
      }
      function maybeFinishDeviceInfoSync(session) {
        if (session.deviceInfoAcked && session.deviceInfoReceived) stopDeviceInfoSync(session);
      }
      function handleDeviceInfoReceived(session, msg) {
        const device = sanitizeDeviceInfo(msg.device);
        if (!device) return;
        session.deviceInfoReceived = true;
        session.device = device;
        session.remoteUA = device.ua ? device.ua : null;
        updateRemoteTileLabel(session);
        if (state.mode === 'view') {
          renderViewQualityControls();
          if (state.selectedViewPeerId === session.remotePeerId) {
            const preference = getViewQualityPreference(session.remotePeerId);
            if (!device.capabilities.includes(VIEWER_QUALITY_CAPABILITY)) {
              clearTimeout(session.viewQualityTimer);
              preference.status = 'unsupported';
              renderViewQualityControls();
            } else if (preference.status === 'waiting') {
              sendViewerQualityRequest(session);
            }
          }
        }
        renderReceiverMonitors();
        try { session.dcCtrl.send(encodeCtrlFrame({ type: 'device-info-ack' })); } catch (_) {}
        maybeFinishDeviceInfoSync(session);
      }
      function handleDeviceInfoAck(session) {
        session.deviceInfoAcked = true;
        maybeFinishDeviceInfoSync(session);
      }
      function stopDeviceInfoSync(session) {
        if (session && session.deviceInfoSyncTimer) {
          clearTimeout(session.deviceInfoSyncTimer);
          session.deviceInfoSyncTimer = null;
        }
      }
      function scheduleDeviceInfoSync(session) {
        if (!session || !isCurrentPeerSession(session)) return;
        stopDeviceInfoSync(session);
        if (session.deviceInfoAcked && session.deviceInfoReceived) return;
        const attemptSync = () => {
          session.deviceInfoSyncTimer = null;
          if (!isCurrentPeerSession(session)) return;
          if (session.deviceInfoAcked && session.deviceInfoReceived) return;
          if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          session.deviceInfoSyncAttempts = (session.deviceInfoSyncAttempts || 0) + 1;
          sendDeviceInfoSyncRequest(session);
          if (sendDeviceInfo(session)) deviceInfoNoteSent(session);
          if (session.deviceInfoSyncAttempts >= DEVICE_INFO_SYNC_MAX_ATTEMPTS) return;
          session.deviceInfoSyncTimer = setTimeout(attemptSync, DEVICE_INFO_SYNC_RETRY_MS);
        };
        session.deviceInfoSyncTimer = setTimeout(attemptSync, DEVICE_INFO_SYNC_RETRY_MS);
      }
      function broadcastDeviceInfo() {
        state.peers.forEach((session) => {
          if (sendDeviceInfo(session)) deviceInfoNoteSent(session);
        });
      }
      function sanitizeDisplayName(raw) {
        if (typeof raw !== 'string') return '';
        const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
        return Array.from(cleaned).slice(0, DISPLAY_NAME_MAX_LENGTH).join('').trim();
      }
      function loadStoredDisplayName() {
        try { return sanitizeDisplayName(localStorage.getItem(DISPLAY_NAME_STORAGE_KEY) || ''); } catch (_) { return ''; }
      }
      function persistDisplayName(name) {
        try {
          if (name) localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, name);
          else localStorage.removeItem(DISPLAY_NAME_STORAGE_KEY);
        } catch (_) {}
      }
      function sanitizeUserAgent(raw) {
        if (typeof raw !== 'string') return null;
        const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, USER_AGENT_MAX_LENGTH);
        return cleaned || null;
      }
      function truncateText(text, max) {
        if (!text) return '';
        const chars = Array.from(text);
        return chars.length <= max ? text : chars.slice(0, max).join('') + '…';
      }
      function formatCandidateAddress(candidate) {
        if (!candidate || typeof candidate.address !== 'string') return null;
        const address = candidate.address.trim().slice(0, 128);
        if (!address) return null;
        return typeof candidate.port === 'number' && candidate.port > 0 ? `${address}:${candidate.port}` : address;
      }
      function getLocalTileLabel() {
        return state.displayName || t(state.localSourceType === 'screen' ? 'tile.local.screen' : 'tile.local.camera');
      }
      function getRemoteTileLabel(session) {
        if (session && session.remoteDisplayName) return session.remoteDisplayName;
        return t('tile.remote', { id: shortPeerId(session.remotePeerId) });
      }
      function buildPeerInfoTitle(session) {
        if (!session) return '';
        const lines = [];
        if (session.bridge) lines.push(t('peer.bridge', { id: shortPeerId(session.bridge.via) }));
        if (session.remoteDisplayName) lines.push(`${t('display.name.label')}: ${session.remoteDisplayName}`);
        const shortUuid = shortPeerId(session.remotePeerId);
        if (shortUuid) lines.push(`${t('peer.uuid.label')}: ${shortUuid}`);
        if (session.remoteAddress) lines.push(`${t(session.bridge ? 'peer.bridge.ip' : 'peer.ip.label')}: ${session.remoteAddress}`);
        const ua = session.remoteUA || (session.device && session.device.ua) || null;
        if (ua) lines.push(`${t('peer.ua.label')}: ${ua}`);
        return lines.join('\n');
      }
      function updateLocalTileLabel() {
        const tile = document.getElementById('tile_local');
        if (!tile) return;
        const lbl = tile.querySelector('.tile-label');
        if (lbl) lbl.textContent = getLocalTileLabel();
      }
      function updateRemoteTileLabel(session) {
        if (!session || !isCurrentPeerSession(session)) return;
        const tile = document.getElementById('tile_peer_' + session.remotePeerId);
        if (!tile) return;
        const lbl = tile.querySelector('.tile-label');
        if (lbl) lbl.textContent = getRemoteTileLabel(session);
        const infoTitle = buildPeerInfoTitle(session);
        if (infoTitle) tile.title = infoTitle;
        else tile.removeAttribute('title');
      }
      function refreshAllTileLabels() {
        updateLocalTileLabel();
        els.videoGrid.querySelectorAll('.video-tile').forEach((tile) => {
          const pinBtn = tile.querySelector('[data-pin]');
          if (pinBtn) pinBtn.textContent = tile.classList.contains('pinned') ? t('tile.unpin') : t('tile.pin');
          const muteBtn = tile.querySelector('[data-mute]');
          // Label reflects only the stored user choice, never the forced
          // background mute a hidden room applies to the <video>.
          if (muteBtn) muteBtn.textContent = tile.dataset.userMuted === '1' ? t('tile.unmute') : t('tile.mute');
        });
        state.peers.forEach((session) => updateRemoteTileLabel(session));
      }
      // The editable persisted identity IS the user-visible custom ID. The
      // stable per-browser UUID state.peerId stays the protocol/routing key
      // and is never replaced by user input; only the shown human ID changes.
      function sendDisplayName(session) {
        if (!session || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        const rev = session.localDisplayNameRev || 0;
        try { session.dcCtrl.send(encodeCtrlFrame({ type: 'display-name', name: state.displayName || '', rev })); } catch (_) {}
      }
      function sendDisplayNameSyncRequest(session) {
        if (!session || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        try { session.dcCtrl.send(encodeCtrlFrame({ type: 'display-name-request' })); } catch (_) {}
      }
      function sendDisplayNameSyncRequestReply(session) {
        sendDisplayName(session);
      }
      function stopDisplayNameSync(session) {
        if (session && session.displayNameSyncTimer) {
          clearTimeout(session.displayNameSyncTimer);
          session.displayNameSyncTimer = null;
        }
      }
      function maybeFinishDisplayNameSync(session) {
        if (session.displayNameAcked && session.remoteDisplayNameReceived) stopDisplayNameSync(session);
      }
      function handleDisplayNameAck(session, msg) {
        const rev = (typeof msg.rev === 'number' && Number.isFinite(msg.rev)) ? msg.rev : null;
        if (rev === null) return;
        if (rev < (session.localDisplayNameRev || 0)) return;
        session.displayNameAcked = true;
        maybeFinishDisplayNameSync(session);
      }
      function handleDisplayName(session, msg) {
        const rev = (typeof msg.rev === 'number' && Number.isFinite(msg.rev)) ? msg.rev : null;
        if (rev !== null && session.remoteDisplayNameRev != null && rev < session.remoteDisplayNameRev) return;
        if (rev !== null) session.remoteDisplayNameRev = rev;
        const name = sanitizeDisplayName(msg.name) || null;
        const changed = !session.remoteDisplayNameReceived || session.remoteDisplayName !== name;
        session.remoteDisplayName = name;
        session.remoteDisplayNameReceived = true;
        if (changed) refreshChatPeerIdentity(session.remotePeerId);
        updateRemoteTileLabel(session);
        renderRoomMembers();
        renderConversationIdentity();
        if (state.mode === 'push' || state.mode === 'file') renderReceiverMonitors();
        try {
          session.dcCtrl.send(encodeCtrlFrame({ type: 'display-name-ack', rev: rev !== null ? rev : (session.remoteDisplayNameRev || 0) }));
        } catch (_) {}
        maybeFinishDisplayNameSync(session);
      }
      function scheduleDisplayNameSync(session) {
        if (!session || !isCurrentPeerSession(session)) return;
        stopDisplayNameSync(session);
        if (session.displayNameAcked && session.remoteDisplayNameReceived) return;
        const attemptSync = () => {
          session.displayNameSyncTimer = null;
          if (!isCurrentPeerSession(session)) return;
          if (session.displayNameAcked && session.remoteDisplayNameReceived) return;
          if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          session.displayNameSyncAttempts = (session.displayNameSyncAttempts || 0) + 1;
          sendDisplayNameSyncRequest(session);
          sendDisplayName(session);
          if (session.displayNameSyncAttempts >= DISPLAY_NAME_SYNC_MAX_ATTEMPTS) return;
          session.displayNameSyncTimer = setTimeout(attemptSync, DISPLAY_NAME_SYNC_RETRY_MS);
        };
        session.displayNameSyncTimer = setTimeout(attemptSync, DISPLAY_NAME_SYNC_RETRY_MS);
      }
      // Bounded deliberate-leave notice on every open ctrl channel. Sent
      // synchronously inside leaveCurrentRoom BEFORE any teardown so the
      // receiver can remove this peer's tile/session immediately. Returns
      // true when at least one channel accepted the message and a short
      // flush window is warranted before closing the channels.
      function broadcastPeerLeave() {
        const payload = encodeCtrlFrame({ type: 'peer-leave' });
        const sent = new Set();
        state.peers.forEach((session) => {
          if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          try { session.dcCtrl.send(payload); sent.add(session); } catch (_) {}
        });
        return sent;
      }
      function broadcastDisplayName() {
        state.peers.forEach((session) => sendDisplayName(session));
      }
      function applyDisplayNameFromInput() {
        const name = sanitizeDisplayName(els.displayNameInput.value);
        els.displayNameInput.value = name;
        persistDisplayName(name);
        applyDisplayName(name);
      }
      function applyDisplayName(name) {
        // Another open room can save the shared ID while this one has a draft.
        if (els.displayNameInput.value === state.displayName) els.displayNameInput.value = name;
        state.displayName = name;
        state.peers.forEach((session) => {
          session.localDisplayNameRev = (session.localDisplayNameRev || 0) + 1;
          session.displayNameAcked = false;
          session.displayNameSyncAttempts = 0;
        });
        updateLocalTileLabel();
        broadcastDisplayName();
        state.peers.forEach((session) => scheduleDisplayNameSync(session));
        renderSelfInfoLine();
        renderRoomMembers();
      }
      function renderSelfInfoLine() {
        const el = els.selfInfoLine;
        if (!el) return;
        const ua = sanitizeUserAgent(navigator.userAgent || '');
        const shortUuid = shortPeerId(state.peerId);
        const parts = [t('peer.self.label')];
        if (state.displayName) parts.push(state.displayName);
        if (shortUuid) parts.push(`${t('peer.uuid.label')}: ${shortUuid}`);
        if (state.localAddress) parts.push(`${t('peer.ip.label')}: ${state.localAddress}`);
        if (ua) parts.push(`${t('peer.ua.label')}: ${truncateText(ua, 40)}`);
        el.textContent = parts.join(' · ');
        const lines = [t('peer.self.label')];
        if (state.displayName) lines.push(`${t('display.name.label')}: ${state.displayName}`);
        if (shortUuid) lines.push(`${t('peer.uuid.label')}: ${shortUuid}`);
        if (state.localAddress) lines.push(`${t('peer.ip.label')}: ${state.localAddress}`);
        if (ua) lines.push(`${t('peer.ua.label')}: ${ua}`);
        el.title = lines.join('\n');
      }

      // Only connected media peers retain monitor rows or outbound samples.
      function isPeerTransportConnected(session) {
        if (!session || !session.connected || !session.pc) return false;
        return session.pc.iceConnectionState === 'connected' || session.pc.iceConnectionState === 'completed';
      }

      function clearPeerMonitorStats() {
        state.peers.forEach((session) => {
          session.monitor = null;
          session.statsSample = null;
        });
        if (state.mode === 'push' || state.mode === 'file') renderReceiverMonitors();
      }

      function renderReceiverMonitors() {
        const wrap = els.receiverList;
        if (!wrap) return;
        wrap.innerHTML = '';
        renderSelfInfoLine();
        if (state.mode !== 'push' && state.mode !== 'file') return;
        Array.from(state.peers.values()).filter(isPeerTransportConnected).forEach((session) => {
          const div = document.createElement('div');
          div.className = 'tracker-item rcv-item';
          const dev = session.device;
          const osLabel = dev ? t(
            dev.os === 'windows' ? 'device.os.windows' : dev.os === 'macos' ? 'device.os.macos'
            : dev.os === 'linux' ? 'device.os.linux' : dev.os === 'android' ? 'device.os.android'
            : dev.os === 'ios' ? 'device.os.ios' : 'device.os.other') : '';
          const brLabel = dev ? t(
            dev.browser === 'chrome' ? 'device.browser.chrome' : dev.browser === 'edge' ? 'device.browser.edge'
            : dev.browser === 'firefox' ? 'device.browser.firefox' : dev.browser === 'safari' ? 'device.browser.safari'
            : dev.browser === 'obs' ? 'device.browser.obs' : dev.browser === 'electron' ? 'device.browser.electron'
            : 'device.browser.other') : '';
          const devLabel = dev
            ? `${t('rcv.title')} · ${osLabel} · ${brLabel}`
            : t('rcv.unknown');
          const nameSpan = document.createElement('span');
          nameSpan.className = 'tracker-url';
          nameSpan.textContent = session.remoteDisplayName || devLabel;
          div.appendChild(nameSpan);
          const parts = [];
          if (state.mode === 'push' || state.localStream) {
            const m = session.monitor;
            if (m && m.res) parts.push(t('rcv.metrics.partial', { res: m.res, fps: m.fps ?? '--' }));
            else parts.push(t('rcv.wait'));
            parts.push(m && m.mbps != null ? `${m.mbps.toFixed(1)} Mbps` : '-- Mbps');
            parts.push(`RTT ${m && m.rtt != null ? m.rtt : '--'} ms`);
            if (m && m.codec) parts.push(t('rcv.codec', { codec: m.codec }));
          }
          if (session.bridge) parts.push(t('peer.bridge', { id: shortPeerId(session.bridge.via) }));
          if (session.remoteAddress) parts.push(`${t(session.bridge ? 'peer.bridge.ip' : 'peer.ip.label')}: ${session.remoteAddress}`);
          const ua = session.remoteUA || (dev && dev.ua) || null;
          if (ua) parts.push(`${t('peer.ua.label')}: ${truncateText(ua, 40)}`);
          if (parts.length) {
            const badge = document.createElement('span');
            badge.className = 'badge ok';
            badge.textContent = parts.join(' · ');
            div.appendChild(badge);
          }
          const infoTitle = buildPeerInfoTitle(session);
          if (infoTitle) div.title = infoTitle;
          wrap.appendChild(div);
        });
      }

      // ============================================================
      // 7. Multi-Concurrent P2P File Transfer Engine
      //    Dedicated filePc (isolated from Media PC) + 4 parallel binary lanes
      // ============================================================
      function filePcHasOpenLane(session) {
        if (!session || !session.fileChannels) return false;
        for (const dc of session.fileChannels.values()) if (dc.readyState === 'open') return true;
        return false;
      }
      function filePcAllKnownLanesClosed(session) {
        if (!session || !session.fileChannels || session.fileChannels.size === 0) return false;
        for (const dc of session.fileChannels.values()) if (dc.readyState !== 'closed') return false;
        return true;
      }
      function filePcReplaceable(session) {
        if (!session || !session.filePc) return true;
        const st = session.filePc.connectionState;
        if (st === 'failed' || st === 'closed' || st === 'disconnected') return true;
        return filePcAllKnownLanesClosed(session);
      }
      function filePcRecoveryState(session) {
        return session.filePcRecovery || (session.filePcRecovery = {
          attempted: false, requested: false, timer: null, reofferTimer: null,
          fpc: null, generation: 0, reofferSent: false,
        });
      }
      function clearFilePcRecovery(session) {
        if (!session) return;
        session.filePcDeferredOffer = null;
        const st = session.filePcRecovery;
        if (!st) return;
        clearTimeout(st.timer);
        clearTimeout(st.reofferTimer);
        session.filePcRecovery = null;
      }
      function beginFilePcRecovery(session) {
        if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return false;
        const st = filePcRecoveryState(session);
        if (st.attempted) return false;
        st.attempted = true;
        st.generation++;
        st.reofferSent = false;
        st.fpc = session.filePc;
        clearTimeout(st.timer);
        clearTimeout(st.reofferTimer);
        st.timer = null;
        st.reofferTimer = null;
        initFilePeerConnection(session, true).catch(() => {});
        return true;
      }
      function sendCurrentFilePcOfferForRecovery(session) {
        const st = session && session.filePcRecovery;
        const fpc = session && session.filePc;
        if (!st || !st.attempted || !fpc || st.fpc !== fpc || st.reofferSent) return false;
        if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return false;
        if (fpc.connectionState === 'connected' && filePcHasOpenLane(session)) return false;
        if (fpc.connectionState === 'failed' || fpc.connectionState === 'closed'
          || fpc.connectionState === 'disconnected') return false;
        if (!fpc.localDescription || fpc.localDescription.type !== 'offer') return false;
        try {
          session.dcCtrl.send(encodeCtrlFrame({
            type: 'file-pc-offer', sdp: fpc.localDescription.sdp, sup: FILE_ACCEPT_SUP,
          }));
          st.reofferSent = true;
          return true;
        } catch (_) {
          return false;
        }
      }
      function requestFilePcReinit(session) {
        if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return false;
        if (state.peerId > session.remotePeerId) return false;
        const st = filePcRecoveryState(session);
        if (st.requested) return false;
        st.requested = true;
        st.fpc = session.filePc;
        try {
          session.dcCtrl.send(encodeCtrlFrame({ type: 'file-pc-reinit' }));
          return true;
        } catch (_) {
          st.requested = false;
          return false;
        }
      }
      function onFilePcHardFailure(session, fpc) {
        if (!isCurrentPeerSession(session) || session.filePc !== fpc || !fpc) return;
        if (fpc.connectionState !== 'failed' && fpc.connectionState !== 'closed'
          && !filePcAllKnownLanesClosed(session)) return;
        const st = filePcRecoveryState(session);
        if (st.attempted) return;
        st.fpc = fpc;
        // Fence the dead transport once: receipts and incomplete receives are
        // terminal, but their failed rows stay visible. No old transfer is
        // queued for resend.
        settleAllFileReceipts(session);
        failIncomingFiles(session);
        const deferred = session.filePcDeferredOffer;
        session.filePcDeferredOffer = null;
        if (deferred && state.peerId <= session.remotePeerId
          && deferred.fpc === fpc
          && Date.now() - deferred.at <= FILE_PC_DEFERRED_OFFER_MS) {
          // The offerer replacement arrived before OUR old PC surfaced its
          // failure. Adopt that genuine offer only if it is bound to the PC
          // that just failed and is still fresh. This must run even if an
          // earlier remote-close attempt already sent one reinit request.
          handleFilePcOffer(session, deferred.sdp, deferred.sup);
          return;
        }
        if (state.peerId <= session.remotePeerId && st.requested) return;
        if (state.peerId > session.remotePeerId) beginFilePcRecovery(session);
        else requestFilePcReinit(session);
      }
      function handleFilePcReinit(session) {
        if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        if (state.peerId <= session.remotePeerId) return; // only the deterministic offerer acts
        const st = filePcRecoveryState(session);
        if (st.attempted) {
          // The answerer only asks after it has abandoned its old PC. If our
          // first replacement offer raced ahead of that close and was
          // deferred/dropped, resend the CURRENT replacement offer once.
          if (sendCurrentFilePcOfferForRecovery(session)) return;
          if (st.reofferSent || st.reofferTimer) return;
          st.reofferTimer = setTimeout(() => {
            st.reofferTimer = null;
            if (session.filePcRecovery === st && st.fpc === session.filePc) {
              sendCurrentFilePcOfferForRecovery(session);
            }
          }, 300);
          return;
        }
        const fpc = session.filePc;
        if (!fpc || fpc.connectionState === 'failed' || fpc.connectionState === 'closed'
          || fpc.connectionState === 'disconnected' || !filePcHasOpenLane(session)) {
          beginFilePcRecovery(session);
          return;
        }
        // Remote lanes died before ours observed it. One bounded grace lets
        // close propagation land; then still act so the single request is
        // never lost. Do not restart immediately while lanes actually live.
        if (st.timer) return;
        st.fpc = fpc;
        st.timer = setTimeout(() => {
          if (session.filePcRecovery !== st) return;
          st.timer = null;
          if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          if (st.attempted || session.filePc !== fpc) return;
          beginFilePcRecovery(session);
        }, FILE_PC_REINIT_GRACE_MS);
      }

      function bindFileTransport(session, fpc) {
        session.filePc = fpc;
        if (session.filePcRecovery && session.filePcRecovery.attempted) session.filePcRecovery.fpc = fpc;

        fpc.addEventListener('connectionstatechange', () => {
          if (!isCurrentPeerSession(session) || session.filePc !== fpc) return;
          if (fpc.connectionState === 'failed' || fpc.connectionState === 'closed') {
            onFilePcHardFailure(session, fpc);
          }
        });

        fpc.addEventListener('icecandidate', (ev) => {
          if (!isCurrentPeerSession(session) || session.filePc !== fpc) return;
          if (ev.candidate && session.dcCtrl && session.dcCtrl.readyState === 'open') {
            session.dcCtrl.send(encodeCtrlFrame({
              type: 'file-pc-ice',
              candidate: ev.candidate
            }));
          }
        });

        fpc.addEventListener('datachannel', (ev) => {
          const m = ev.channel.label.match(/^file-(\d+)$/);
          const lane = m ? Number(m[1]) : -1;
          if (session.filePc !== fpc || !isCurrentPeerSession(session) || lane < 0 || lane >= FILE_CHANNEL_COUNT || session.fileChannels.has(lane)) {
            ev.channel.close();
            return;
          }
          session.fileChannels.set(lane, ev.channel);
          setupFileLane(session, ev.channel, fpc);
        });
      }

      async function initFilePeerConnection(session, isInitiator, negotiatedAccept = false) {
        if (!isCurrentPeerSession(session)) return;
        if (session.filePc) {
          const oldFilePc = session.filePc;
          session.filePc = null;
          session.fileChannels.clear();
          session.fileIceQueue = null;
          session.filePcDeferredOffer = null;
          settleAllFileReceipts(session);
          failIncomingFiles(session);
          try { oldFilePc.close(); } catch (_) {}
        }
        // Capability is per filePc negotiation. The answerer installs it
        // through this argument so the reset below cannot erase a capability
        // the peer already offered; the initiator leaves it false until the
        // file-pc-answer echoes sup back (handled on ctrl, before SRD).
        session.fileAckCapable = negotiatedAccept === true;
        const fpc = new RTCPeerConnection({ ...PC_SECURITY_OPTIONS, iceServers: ICE_SERVERS, iceCandidatePoolSize: 0 });
        bindFileTransport(session, fpc);

        if (isInitiator) {
          for (let lane = 0; lane < FILE_CHANNEL_COUNT; lane++) {
            const dc = fpc.createDataChannel('file-' + lane, { ordered: true });
            session.fileChannels.set(lane, dc);
            setupFileLane(session, dc, fpc);
          }
          try {
            const offer = await fpc.createOffer();
            if (!isCurrentPeerSession(session) || session.filePc !== fpc) return;
            await fpc.setLocalDescription(offer);
            if (!isCurrentPeerSession(session) || session.filePc !== fpc) return;
            if (session.dcCtrl && session.dcCtrl.readyState === 'open') {
              session.dcCtrl.send(encodeCtrlFrame({
                type: 'file-pc-offer',
                sdp: fpc.localDescription.sdp,
                sup: FILE_ACCEPT_SUP
              }));
            }
          } catch (err) {
            console.warn('initFilePeerConnection offer error:', err);
          }
        }
      }

      // Early file ICE can arrive before filePc exists or before its remote
      // description is set; queue full candidates and drain once per pc.
      function addFileIceCandidate(fpc, candidate) {
        fpc.addIceCandidate(candidate).catch((err) => {
          console.warn('file-pc-ice error:', err);
        });
      }

      function queueFileIceCandidate(session, candidate) {
        const fpc = session.filePc;
        if (!fpc?.remoteDescription && session.fileIceQueue?.length >= TRICKLE_MAX_CANDS) return;
        const { candidate: line, sdpMid, sdpMLineIndex, usernameFragment } = candidate;
        const init = { candidate: line, sdpMid, sdpMLineIndex, usernameFragment };
        if (fpc?.remoteDescription) addFileIceCandidate(fpc, init);
        else (session.fileIceQueue ??= []).push(init);
      }

      async function drainQueuedFileIce(session, fpc) {
        const queued = session.fileIceQueue || [];
        session.fileIceQueue = null;
        for (const candidate of queued) {
          if (!isCurrentPeerSession(session) || session.filePc !== fpc) return;
          addFileIceCandidate(fpc, candidate);
        }
      }

      // Single SRD path for offer/answer: capture the pc, apply (throws to
      // the caller warning path), drain queued candidates, return pc or null.
      async function applyFilePcRemoteDescription(session, description) {
        const fpc = session.filePc;
        if (!fpc) return null;
        await fpc.setRemoteDescription(description);
        if (!isCurrentPeerSession(session) || session.filePc !== fpc) return null;
        await drainQueuedFileIce(session, fpc);
        return isCurrentPeerSession(session) && session.filePc === fpc ? fpc : null;
      }

      async function handleFilePcOffer(session, sdp, sup) {
        if (!validSdp(sdp) || !isCurrentPeerSession(session) || state.peerId > session.remotePeerId) return;
        if (!filePcReplaceable(session)) {
          // The deterministic offerer may detect failure first and replace its
          // PC while ours still looks connected. Keep that genuine offer and
          // adopt it when our own PC surfaces the same failure; never replace
          // visibly live lanes immediately.
          if (!session.filePcDeferredOffer) {
            session.filePcDeferredOffer = { sdp, sup, fpc: session.filePc, at: Date.now() };
          }
          return;
        }
        session.filePcDeferredOffer = null;
        await initFilePeerConnection(session, false, sup === FILE_ACCEPT_SUP);
        const fpc = session.filePc;
        if (!fpc) return;
        try {
          const applied = await applyFilePcRemoteDescription(session, { type: 'offer', sdp });
          if (!applied || applied !== fpc) return;
          const answer = await fpc.createAnswer();
          await fpc.setLocalDescription(answer);
          if (!isCurrentPeerSession(session) || session.filePc !== fpc) return;
          if (session.dcCtrl && session.dcCtrl.readyState === 'open') {
            session.dcCtrl.send(encodeCtrlFrame({
              type: 'file-pc-answer',
              sdp: fpc.localDescription.sdp,
              ...(session.fileAckCapable ? { sup: FILE_ACCEPT_SUP } : {})
            }));
          }
        } catch (err) {
          console.warn('handleFilePcOffer error:', err);
        }
      }

      function setupFileLane(session, dc, fpc) {
        dc.binaryType = 'arraybuffer';
        dc.bufferedAmountLowThreshold = FILE_LOW_WATERMARK;

        dc.onopen = () => {
          if (!isCurrentPeerSession(session)) return;
          if (fpc && session.filePc !== fpc) return;
          // Clear recovery only when a lane of the REPLACEMENT pc opens.
          // An old lane opening while a reinit request/timer is pending must
          // not cancel the one authoritative request from the peer.
          if (fpc) {
            const st = session.filePcRecovery;
            // A lane of the replacement fpc IS the successful generation:
            // clear its attempted/request bounds so a LATER failure starts
            // a new recovery instead of resending this PC's stale offer.
            if (st && st.fpc === fpc) clearFilePcRecovery(session);
            if (session.filePc === fpc) session.filePcDeferredOffer = null;
          }
          updateFileChannelBadge();
          processFileSendQueue();
        };
        dc.onclose = () => {
          if (!isCurrentPeerSession(session)) return;
          if (fpc && session.filePc !== fpc) return;
          updateFileChannelBadge();
          if (fpc) onFilePcHardFailure(session, fpc);
        };

        dc.onmessage = (ev) => {
          // Rebind takeover (mirror of the ctrl-channel one): chunks arriving
          // on this lane belong to the LIVE binding for the peer — resolve
          // the local `session` to it and adopt the lane, so a transfer
          // straddling a rebind keeps receiving bytes. A lane that already
          // has its own open successor on the live object is a stale
          // duplicate and is dropped.
          if (!isCurrentPeerSession(session)) {
            const live = !session.detached && state.peers.get(session.remotePeerId);
            if (!live) return;
            const liveLane = Array.from(live.fileChannels.values()).find((c) => c === dc);
            if (!liveLane && Array.from(live.fileChannels.values()).some((c) => c.readyState === 'open' && c !== dc && dc.label && c.label === dc.label)) return;
            if (!liveLane) {
              // Adopt this lane into the live binding's map (same label slot).
              const m = (dc.label || '').match(/^file-(\d+)$/);
              if (m) live.fileChannels.set(Number.parseInt(m[1], 10), dc);
              else return;
            }
            session = live;
          }
          const header = readFileFrameHeader(ev.data);
          if (!header) return;
          const tObj = session.incomingFiles.get(header.seq);
          if (!tObj || tObj.done || tObj.failed) return;
          // Bound-check BEFORE any payload work: index in range, raw payload
          // not over one chunk, and exact length for this chunk (the final
          // chunk is short unless size is an exact multiple). Only then is
          // the payload view created.
          const payload = readFileFramePayload(ev.data, header, tObj.size, tObj.totalChunks);
          if (!payload) return;

          if (!tObj.chunks[header.chunkIdx]) {
            tObj.chunks[header.chunkIdx] = payload;
            tObj.receivedChunks++;
            armReceiveInactivity(session, tObj); //progress: only a stored chunk refreshes
            tObj.received += payload.byteLength;
            scheduleTransferProgress(tObj);
            // Any replay bytes are donor liveness: restart the replay's
            // silence watchdog so a slow-but-streaming donor keeps its
            // bounded window.
            if (state.chatSyncIn && tObj.histAid) armChatSyncSilence(state.chatSyncIn);
            if (tObj.receivedChunks >= tObj.totalChunks) {
              finalizeIncomingFile(session, tObj);
            }
          }
        };
      }

      // Receiver side of a chat attachment: one ordinary transfer record
      // (receiver-local id only; the peer-supplied id is never adopted as
      // state or DOM id) plus exactly one chat card keyed by that local id.
      // Returns false without registering anything when the chat metadata
      // is unusable, so the caller can reject the seq explicitly.
      function tObjForChatFile(session, msg, seq, size, totalChunks, name, mime, caption) {
        try {
          if (!session || !msg || !session.incomingFiles || !state.transfers) return false;
          if (!validFileGeometry(seq, size, totalChunks)) return false;
          if (!name || session.incomingFiles.has(seq)) return false;
          const senderName = sanitizeChatName(msg.senderName);
          const ts = Number.isSafeInteger(msg.ts) && msg.ts > 0 ? msg.ts : Date.now();
          const replyTo = sanitizeChatReplyTo(msg.replyTo);
          const isHistoryReplay = msg.hist === true;
          // Validated durable attachment id, computed once: chatAid feeds
          // the live-card linkage; histAid makes the SAME id visible to the
          // failover machinery (endChatSyncIn collector / needsBytes /
          // knownAids missing-detection all read histAid — without it the
          // active r_ row was invisible to the retry and unresolved stayed
          // empty; final45 proof).
          const chatAid = typeof msg.aid === 'string' && /^[a-z0-9_]{8,48}$/.test(msg.aid) ? msg.aid : '';
          if (chatAid && chatAidExcluded(chatAid)) return false;
          // Reject a stale history duplicate BEFORE registering a transfer,
          // arming its inactivity watchdog, or rendering a zero-byte row.
          // The current replay's donor is authoritative; file-meta has no rid
          // on the wire (and does not need one: no-fa1 peers must remain
          // compatible), so the ctrl replay session's donor is the gate.
          // Completed cards protect their bytes; a live in-flight transfer
          // protects its ownership. A failed or metadata-only histAwait
          // placeholder remains replaceable by the next donor.
          const existingCard = chatAid
            ? state.chatRecords.find((r) => r.kind === 'file' && r.file && r.file.aid === chatAid)
            : null;
          const existingTransfer = existingCard && existingCard.file.transferId
            ? state.transfers.get(existingCard.file.transferId)
            : null;
          if (isHistoryReplay) {
            const syncIn = state.chatSyncIn;
            if (!syncIn || !syncIn.donorPeerId || syncIn.donorPeerId !== session.remotePeerId) return false;
            if (existingTransfer && (existingTransfer.done
              || (!existingTransfer.failed && !existingTransfer.histAwait))) return false;
          } else if (existingCard && (!existingTransfer || !existingTransfer.histAwait)) {
            // Preserve ordinary live duplicate rejection; only a metadata-only
            // placeholder may be adopted by a live transfer.
            return false;
          }
          const tObj = {
            chatCtx: state.chatRoomCtx,
            id: 'r_' + randomString(10),
            seq,
            name,
            size,
            mime,
            totalChunks,
            receivedChunks: 0,
            dir: 'recv',
            received: 0,
            chunks: new Array(totalChunks),
            startedAt: performance.now(),
            done: false,
            blobUrl: null,
            chat: true,
            hist: isHistoryReplay,
            chatAid,
            histAid: isHistoryReplay ? chatAid : '',
            chatCaption: caption || '',
            chatSenderName: senderName,
            chatTs: ts
          };
          session.incomingFiles.set(seq, tObj);
          state.transfers.set(tObj.id, tObj);
          armReceiveInactivity(session, tObj);
          renderTransfers();
          if (isHistoryReplay) {
            linkHistoryBytesToRecord(tObj);
          } else {
            // Two donors may replay the SAME historical attachment (same aid)
            // concurrently; the file-meta card path dedups on the durable aid
            // so the newcomer keeps exactly one card. The bytes themselves
            // land through whichever transfer wins the race (both are
            // identical); the other transfer is dropped as a duplicate.
            const dupAid = tObj.chatAid && state.chatRecords.find((r) => r.kind === 'file' && r.file && r.file.aid === tObj.chatAid);
            if (dupAid && dupAid.file.transferId && (state.transfers.get(dupAid.file.transferId) || {}).histAwait) {
              // Live-race repoint: the record's card still holds a histAwait
              // placeholder whose bytes never existed locally (e.g. this
              // member joined mid-send and the donor skipped the replay).
              // The live transfer carries identical bytes under the SAME
              // durable aid — adopt it instead of leaving the placeholder
              // pending forever.
              tObj.histAid = tObj.chatAid;
              linkHistoryBytesToRecord(tObj);
              return true; // the new live transfer replaces metadata-only placeholder bytes.
            }
            if (dupAid) {
              session.incomingFiles.delete(seq);
              state.transfers.delete(tObj.id); // no orphan 0% row in the transfer list
              renderTransfers();
              return false; // explicit reject for this seq; the first copy continues
            }
            appendChatRecord({
              // Live cards adopt the durable attachment id so the same file
              // replayed by a later donor (or re-requested after reload)
              // collapses onto this card instead of duplicating it.
              id: 'c_' + randomString(20),
              from: session.remotePeerId,
              fromShort: chatPeerShort(session.remotePeerId),
              name: senderName,
              text: caption || '',
              ts,
              kind: 'file',
              file: { transferId: tObj.id, aid: tObj.chatAid || '', name: tObj.name, size: tObj.size, mime: tObj.mime },
              replyTo,
              mine: false,
              read: false,
            });
          }
          return true;
        } catch (_) {
          return false;
        }
      }

      // One done-ack per transfer. The last-chunk path and the explicit
      // zero-byte file-done path must not double-ack the same seq.
      function sendFileDoneAck(session, tObj) {
        if (!tObj || tObj.ackSent) return;
        tObj.ackSent = true;
        if (!session || !session.fileAckCapable || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        try { session.dcCtrl.send(encodeCtrlFrame({ type: 'file-done-ack', seq: tObj.seq })); } catch (_) {}
      }

      // Free a completed historical receive ONLY after its durable bytes row
      // committed AND its card is repointed to this transfer. Before the
      // repoint the card still names the metadata placeholder; after it, the
      // normal absent-row fallback downloads from IndexedDB exactly like a
      // reloaded historical card.
      function releaseHistoricalTransferIfLinked(tObj) {
        if (!tObj || tObj.hist !== true || !tObj.bytesPersisted) return false;
        if (state.transfers.get(tObj.id) !== tObj) return false;
        const rec = state.chatRecords.find((r) => r.kind === 'file' && r.file && r.file.aid === tObj.chatAid);
        if (!rec || rec.file.transferId !== tObj.id) return false;
        if (tObj.blobUrl) { try { URL.revokeObjectURL(tObj.blobUrl); } catch (_) {} tObj.blobUrl = null; }
        tObj.chunks = [];
        tObj.file = null;
        tObj.histBlob = null;
        clearReceiveInactivity(tObj);
        state.transfers.delete(tObj.id);
        renderTransfers();
        refreshChatFileCards();
        return true;
      }

      // Historical replay bytes: the donor waits for this ack before its
      // next serialized attachment, so commit first. The ack still means
      // assembled/available, not that durable storage is guaranteed: a
      // failed persist keeps the page-only transfer/download and still acks.
      async function settleHistoricalChatTransfer(session, tObj, blob) {
        const syncIn = state.chatSyncIn;
        if (syncIn && tObj.histAid) syncIn.persistPending = (syncIn.persistPending || 0) + 1;
        let persisted = false;
        try {
          persisted = await persistChatAttachmentBytes(tObj.chatCtx, tObj.chatAid, blob, false);
        } catch (_) {
          persisted = false;
        } finally {
          if (syncIn) {
            syncIn.persistPending = Math.max(0, (syncIn.persistPending || 1) - 1);
            if (state.chatSyncIn === syncIn) {
              // Settlement was blocked while this commit was outstanding.
              // Re-check now (success or failure) so a completed replay ends
              // on its own settle path; otherwise keep the progress watchdog
              // armed, bounded by the same hard deadline.
              if (historySyncBytesSettled(syncIn)) {
                endChatSyncIn('settled');
                scheduleChatPersist();
              } else {
                armChatSyncSilence(syncIn);
              }
            }
          }
        }
        if (persisted && state.transfers.get(tObj.id) === tObj) {
          tObj.bytesPersisted = true;
          releaseHistoricalTransferIfLinked(tObj);
        }
        sendFileDoneAck(session, tObj);
      }

      // Bounded inactivity for an incomplete receive (live and historical):
      // refreshed ONLY when a new valid chunk is stored. The timer is guarded
      // by exact session/map/object identity so a stale timer can never fail a
      // successor transfer.
      function clearReceiveInactivity(tObj) {
        if (tObj && tObj.inactivityTimer) { clearTimeout(tObj.inactivityTimer); tObj.inactivityTimer = null; }
      }
      function armReceiveInactivity(session, tObj) {
        if (!tObj || tObj.done || tObj.failed) return;
        clearReceiveInactivity(tObj);
        tObj.inactivityTimer = setTimeout(() => {
          tObj.inactivityTimer = null;
          if (!tObj || tObj.done || tObj.failed) return;
          if (!session || session.incomingFiles.get(tObj.seq) !== tObj) return;
          if (state.transfers.get(tObj.id) !== tObj) return;
          if (failIncomingFile(session, tObj, true)) renderTransfers();
        }, FILE_RECV_INACTIVITY_MS);
      }

      function finalizeIncomingFile(session, tObj) {
        if (tObj.done || tObj.failed) return;
        clearReceiveInactivity(tObj);
        const blob = new Blob(tObj.chunks, { type: tObj.mime });
        tObj.chunks = [];
        tObj.done = true;
        tObj.received = tObj.size;
        tObj.blobUrl = URL.createObjectURL(blob);
        session.incomingFiles.delete(tObj.seq);
        renderTransfers();
        refreshChatFileCards();
        // Chat attachment bytes go into the durable 48h store (receiver side
        // too, so a reload can still re-download them from IndexedDB). Never
        // for ordinary (non-chat) transfers — those auto-download once.
        const settleHistory = tObj.hist === true && !!(tObj.chat && tObj.chatAid && tObj.chatCtx);
        if (tObj.chat && tObj.chatAid && tObj.chatCtx) {
          if (settleHistory) {
            // Historical replay: bounded persistence completes (or fails)
            // before the ACK, so the next serialized attachment does not
            // consume this retained row against the 64-row receive cap.
            settleHistoricalChatTransfer(session, tObj, blob);
          } else {
            persistChatAttachmentBytes(tObj.chatCtx, tObj.chatAid, blob, false).catch(() => {});
          }
        }
        // Replay session end: once every historical attachment settled.
        if (state.chatSyncIn && historySyncBytesSettled(state.chatSyncIn)) {
          endChatSyncIn('settled');
          scheduleChatPersist();
        } else if (tObj.histAid) {
          armChatSyncSilence(state.chatSyncIn); // donor settle = liveness
        }
        // Ordinary receives remain available from the transfer row until the
        // user explicitly downloads them; chat bytes retain their existing path.
        // Completion means the bytes are assembled and the download has been
        // triggered here; it does not promise the user saved them to disk.
        // A capable sender is waiting on exactly this confirmation.
        if (!settleHistory) sendFileDoneAck(session, tObj);
      }

      // Abort one unfinished receive: free its buffered chunks, drop it from
      // the pending map (late chunks then find nothing), mark the row failed.
      // Finalized rows are already out of the map and keep their blob.
      // `localTimeout` marks the receiver's own inactivity expiry: that is
      // proof of donor silence, never donor liveness, so it must not extend
      // the chat-sync replay watchdog (a donor-initiated file-abort still
      // re-arms it below).
      function failIncomingFile(session, tObj, localTimeout) {
        if (!tObj || tObj.done || tObj.failed) return false;
        clearReceiveInactivity(tObj);
        tObj.failed = true;
        tObj.chunks = [];
        session.incomingFiles.delete(tObj.seq);
        refreshChatFileCards();
        // A failed history attachment also settles its replay session.
        if (state.chatSyncIn && historySyncBytesSettled(state.chatSyncIn)) {
          endChatSyncIn('settled');
          scheduleChatPersist();
        } else if (tObj.histAid && !localTimeout) {
          armChatSyncSilence(state.chatSyncIn); // donor settle = liveness
        }
        return true;
      }

      function failIncomingFiles(session) {
        if (!session || !session.incomingFiles || session.incomingFiles.size === 0) return;
        let changed = false;
        Array.from(session.incomingFiles.values()).forEach((tObj) => {
          if (failIncomingFile(session, tObj)) changed = true;
        });
        if (changed) renderTransfers();
      }

      function triggerDownload(url, filename) {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }

      function getReadyFileSessions() {
        const ready = [];
        state.peers.forEach((s) => {
          const openLanes = [];
          s.fileChannels.forEach((dc) => {
            if (dc.readyState === 'open') openLanes.push(dc);
          });
          if (openLanes.length > 0 && s.dcCtrl && s.dcCtrl.readyState === 'open') {
            ready.push({ session: s, lanes: openLanes });
          }
        });
        return ready;
      }

      // One capability predicate for the chat-file path, shared by the
      // prechecks, the enqueue gate and the dispatch snapshot. A peer that
      // never announced chat support must not be a target for a chat
      // attachment: its receiver would explicitly reject the chat meta and
      // an otherwise healthy send would then be reported as a failure.
      function isChatFileTarget(session) {
        return !!session && session.chatCapable === true;
      }

      function getFileSendTargets(chatOnly) {
        const ready = getReadyFileSessions();
        return chatOnly ? ready.filter((r) => isChatFileTarget(r.session)) : ready;
      }

      function fileSendTargets(tObj) {
        return getFileSendTargets(!!(tObj && tObj.chat));
      }

      function enqueueFilesForSend(fileList, opts) {
        // One sanitized-name gate shared by drop, picker and chat attachment
        // paths. A pure-dot name sanitizes to '' and would otherwise be
        // accepted here, then rejected by every receiver: refuse it locally
        // before any transfer row/meta exists.
        const files = Array.from(fileList || []);
        let invalidNames = 0;
        const named = files.filter((file) => {
          if (sanitizeIncomingFileName(file && file.name)) return true;
          invalidNames++;
          return false;
        });
        if (invalidNames) showToast(t('file.name.invalid'), 'err');
        if (!named.length) return [];
        fileList = named;
        if (!opts?.chat) {
          const valid = named.filter((file) => file.size <= FILE_RECEIVE_MAX_SIZE);
          if (valid.length !== named.length) showToast(t('file.too.large'), 'err');
          if (!valid.length) return [];
          fileList = valid;
        }
        const ready = getFileSendTargets(opts?.chat === true);
        if (!ready.length) {
          showToast(t('file.not.ready'), 'err');
          return [];
        }
        const created = [];
        Array.from(fileList).forEach((file, fi) => {
          const id = 'f_' + randomString(10);
          const seq = state.nextFileSeq++;
          const totalChunks = Math.ceil(file.size / FILE_CHUNK_SIZE);
          const tObj = {
            id,
            seq,
            name: sanitizeIncomingFileName(file.name),
            size: file.size,
            mime: file.type || 'application/octet-stream',
            totalChunks,
            dir: 'send',
            sent: 0,
            startedAt: performance.now(),
            done: false,
            file,
            chatCtx: opts?.chat ? state.chatRoomCtx : null,
            epoch: state.roomEpoch,
            ...(opts && opts.chat ? { chat: true, chatAid: (opts.aidList && opts.aidList[fi]) || '', chatCaption: opts.caption || '', chatSenderName: opts.senderName || '', chatTs: Date.now(), chatReplyTo: sanitizeChatReplyTo(opts.replyTo) } : {})
          };
          state.transfers.set(id, tObj);
          state.sendQueue.push(tObj);
          created.push(tObj);
        });
        renderTransfers();
        processFileSendQueue();
        return created;
      }

      // Room-scoped send lifecycle: every queued/active send is tagged with
      // the room epoch (NOT the signaling run: a keepEstablished settings
      // apply must not cancel live transfers over retained peers).
      // leaveCurrentRoom bumps the epoch and clears the queue, so old-room
      // work is never picked up or continued in a new room (both the dequeue
      // loop and the per-chunk worker re-check).
      function isCurrentFileSend(tObj) {
        return !!tObj && tObj.epoch === state.roomEpoch
          && state.transfers.get(tObj.id) === tObj
          && !tObj.failed && !tObj.done && !!tObj.file;
      }
      function processFileSendQueue() {
        // Do not start a transfer on the old lanes between switch and ACK.
        // Both commit and cancellation resume the queue on the live binding.
        if (state.sendQueue.length) {
          for (const peer of state.peers.values()) if (peer.directProbe?.committing) return;
        }
        while (state.activeFileSends < MAX_CONCURRENT_FILES && state.sendQueue.length > 0) {
          const tObj = state.sendQueue.shift();
          if (!isCurrentFileSend(tObj)) continue;
          state.activeFileSends++;
          sendSingleFileParallel(tObj).finally(() => {
            tObj.cancelSend = null;
            state.activeFileSends--;
            processFileSendQueue();
          });
        }
      }

      // Sender-side durable copy of one chat attachment, persisted exactly
      // once after delivery settles, under THIS room's identity (the write
      // commits this room's snapshot even if the user already left — same
      // rule as every other durable write). The card probe is cleared so the
      // freshly stored bytes upgrade the card without waiting for a reload.
      function persistOwnChatFile(tObj, blob) {
        if (!tObj || !tObj.chatAid || !tObj.chatCtx || !blob) return;
        persistChatAttachmentBytes(tObj.chatCtx, tObj.chatAid, blob, true).then((ok) => {
          if (state.transfers.get(tObj.id) !== tObj) return;
          // A failed on-demand read taken while this write was in flight
          // must not keep the card unavailable now that the bytes are
          // durable.
          if (ok) state.chatRestoreFailed.delete(tObj.id);
          const el = els.chatList.querySelector(`[data-chat-file-status="${CSS.escape(tObj.id)}"]`);
          if (el) delete el.dataset.probed;
          refreshChatFileCards();
        });
      }

      async function sendSingleFileParallel(tObj) {
        if (!isCurrentFileSend(tObj)) return;
        const ready = fileSendTargets(tObj);
        if (!ready.length) {
          tObj.failed = true;
          tObj.file = null;
          renderTransfers();
          showToast(t('file.send.aborted', { name: tObj.name }), 'err');
          return;
        }

        tObj.startedAt = performance.now();
        const metaMsg = encodeCtrlFrame({
          type: 'file-meta',
          seq: tObj.seq,
          id: tObj.id,
          name: tObj.name,
          size: tObj.size,
          mime: tObj.mime,
          totalChunks: tObj.totalChunks,
          ...(tObj.chat ? { chat: true, aid: tObj.chatAid || '', caption: tObj.chatCaption, senderName: tObj.chatSenderName || '', ts: tObj.chatTs || Date.now(), ...(tObj.chatReplyTo ? { replyTo: tObj.chatReplyTo } : {}) } : {})
        });
        const abortMsg = encodeCtrlFrame({ type: 'file-abort', seq: tObj.seq, id: tObj.id });

        // Per-recipient state rides on the ready records (no per-chunk state):
        // `failed` latches the first time a lane stops or throws for that
        // recipient; the abort goes out once, on ctrl, while ctrl can carry it.
        ready.forEach((r) => { r.failed = false; r.metaSent = false; });
        let activeRecipients = ready.length;
        const sendEpoch = tObj.epoch;
        const failRecipient = (r) => {
          if (r.failed) return;
          // Once the receiver confirmed assembly (file-done-ack), its terminal
          // state is success: a later used-lane close (or any other failure
          // signal) must not mark it failed while another recipient is still
          // active. Unconfirmed recipients keep today's failure semantics.
          if (r.receipt && r.receipt.confirmed) return;
          r.failed = true;
          activeRecipients--;
          // Cancel this recipient's receipt so its current stage wait wakes
          // as failed instead of timing out on its own.
          const entry0 = r.receipt;
          if (entry0) {
            cancelFileReceipt(r.session, entry0);
            deleteFileReceipt(r.session, tObj.seq, entry0);
          }
          const ctrl = r.session.dcCtrl;
          // A local cancellation before the first meta must reveal nothing.
          // Only recipients that saw metadata need a terminal abort.
          if (r.metaSent && ctrl && ctrl.readyState === 'open') {
            try { ctrl.send(abortMsg); } catch (_) {}
          }
        };
        // Wake/abort in-flight sends immediately, even while a file read is
        // pending. Queued sends never install this hook or send any frames.
        tObj.cancelSend = () => ready.forEach(failRecipient);

        // Capable recipients get one receipt each, registered before their
        // meta goes out. Early replies (including a done-ack from a fast
        // receiver that finishes while other workers are still sending) are
        // recorded on the receipt, so no ordering between binary chunks,
        // file-done, and ctrl replies can lose a confirmation.
        ready.forEach((r) => {
          r.receipt = null;
          r.acceptPromise = null;
          r.donePromise = null;
          if (r.session.fileAckCapable) {
            if (!r.session.fileReceipts) r.session.fileReceipts = new Map();
            r.receipt = {
              seq: tObj.seq, stage: 'accept', accepted: false, confirmed: false,
              canceled: false, rejected: false, unconfirmed: false,
              waiter: null, timer: null, epoch: sendEpoch
            };
            r.session.fileReceipts.set(tObj.seq, r.receipt);
          }
        });

        ready.forEach((r) => {
          if (!isCurrentFileSend(tObj)) { failRecipient(r); return; }
          const ctrl = r.session.dcCtrl;
          if (!ctrl || ctrl.readyState !== 'open') { failRecipient(r); return; }
          // Install the bounded accept waiter before sending, so a silent
          // or rejecting receiver fails this recipient instead of stalling
          // the send or accepting a false completion later.
          if (r.receipt) r.acceptPromise = installFileWaiter(r.session, r.receipt, FILE_ACCEPT_TIMEOUT_MS);
          try { ctrl.send(metaMsg); r.metaSent = true; } catch (_) { failRecipient(r); }
        });

        // Hold binary until every capable recipient has accepted or failed.
        // Legacy recipients skip this entirely and keep today's semantics.
        {
          const waits = ready.filter((r) => r.receipt && !r.failed).map(async (r) => {
            const ok = await r.acceptPromise;
            if (sendEpoch !== state.roomEpoch) return;
            if (r.receipt.confirmed || (!r.receipt.canceled && (ok || r.receipt.accepted))) r.accepted = true;
            else if (!r.failed) failRecipient(r);
          });
          if (waits.length) await Promise.all(waits);
        }

        if (!isCurrentFileSend(tObj)) {
          ready.forEach(failRecipient);
          return;
        }
        const file = tObj.file;
        const laneCount = Math.min(...ready.map((r) => r.lanes.length));
        const usedLanes = Math.min(laneCount, tObj.totalChunks);

        // Per-recipient independent chunk cursors over a SMALL SHARED packet
        // cache. A slow/backpressured recipient no longer stalls every other
        // recipient of the same lane (each advances its own cursor); the file
        // slice is read once per cached chunk, and a lagging recipient may
        // re-read ONLY an evicted chunk (bounded memory: never a whole-file
        // copy per peer, never an unbounded per-recipient queue). Each
        // recipient still uses its own DataChannel lanes, so `send` copies
        // into that lane's SCTP buffer exactly as before.
        const PACKET_CACHE_MAX = 8;
        const packetCache = new Map(); // chunkIdx -> Promise<ArrayBuffer packet>
        const deliveredChunks = new Set();
        const packetForChunk = (idx, start, end) => {
          let packet = packetCache.get(idx);
          if (packet) {
            // Refresh LRU recency.
            packetCache.delete(idx);
            packetCache.set(idx, packet);
            return packet;
          }
          packet = file.slice(start, end).arrayBuffer().then((buf) => {
            if (buf.byteLength !== end - start) throw new Error('short chunk read');
            return encodeFilePacket(tObj.seq, idx, buf);
          });
          packet.catch(() => packetCache.delete(idx));
          packetCache.set(idx, packet);
          if (packetCache.size > PACKET_CACHE_MAX) packetCache.delete(packetCache.keys().next().value);
          return packet;
        };
        const noteDeliveredChunk = (idx, byteLength) => {
          // Progress counts each chunk ONCE even when several recipients
          // receive it; per-recipient receipts remain the completion truth.
          if (deliveredChunks.has(idx)) return;
          deliveredChunks.add(idx);
          tObj.sent += byteLength;
          scheduleTransferProgress(tObj);
        };
        const drainCanceled = (r) => r.failed || tObj.failed || sendEpoch !== state.roomEpoch
          || !isCurrentPeerSession(r.session)
          || (r.receipt && r.receipt.canceled);

        const worker = async (r, laneIdx) => {
          while (activeRecipients > 0 && !r.failed && !tObj.failed && sendEpoch === state.roomEpoch) {
            if (drainCanceled(r)) { failRecipient(r); break; }
            const idx = r.chunkCursor || 0;
            if (idx >= tObj.totalChunks) break;
            r.chunkCursor = idx + 1;
            const start = idx * FILE_CHUNK_SIZE;
            const end = Math.min(start + FILE_CHUNK_SIZE, file.size);
            let packet;
            try {
              packet = await packetForChunk(idx, start, end);
            } catch (_) {
              failRecipient(r);
              break;
            }
            if (r.failed || tObj.failed || sendEpoch !== state.roomEpoch) break;
            if (drainCanceled(r)) { failRecipient(r); break; }
            const dc = r.lanes[laneIdx];
            if (!dc || dc.readyState !== 'open') { failRecipient(r); break; }
            if (dc.bufferedAmount > FILE_HIGH_WATERMARK
              && !await waitForBufferDrain(dc, Date.now() + 30000, () => drainCanceled(r))) {
              failRecipient(r);
              break;
            }
            if (r.failed || tObj.failed || sendEpoch !== state.roomEpoch) break;
            if (!dc || dc.readyState !== 'open') { failRecipient(r); break; }
            try {
              dc.send(packet);
              noteDeliveredChunk(idx, end - start);
            } catch (_) {
              failRecipient(r);
              break;
            }
          }
        };

        const workers = [];
        for (const r of ready) {
          r.chunkCursor = 0;
          for (let i = 0; i < laneCount; i++) workers.push(worker(r, i));
        }
        await Promise.all(workers);
        if (!isCurrentFileSend(tObj)) {
          ready.forEach(failRecipient);
          return;
        }

        // Receipt cancellation is terminal even when no binary worker ran
        // (empty files), or acceptance resolved before another peer replied.
        // Confirmed recipients stay successful after a later transport loss.
        for (const r of ready) {
          if (r.failed || (r.receipt && r.receipt.confirmed)) continue;
          if (r.receipt && (drainCanceled(r) || !r.lanes.some((dc) => dc.readyState === 'open'))) {
            failRecipient(r);
            continue;
          }
          // Legacy peers retain their used-lane completion semantics.
          for (let i = 0; i < usedLanes; i++) {
            const dc = r.lanes[i];
            if (!dc || dc.readyState !== 'open') { failRecipient(r); break; }
          }
        }
        // Every chunk is dispatched. Until the receiver's done-ack (legacy
        // recipients without a receipt finish immediately below) the panel
        // and card show "waiting for confirmation" instead of a live bar.
        if (ready.some((r) => !r.failed)) {
          tObj.confirming = true;
          scheduleTransferProgress(tObj);
        }
        const doneMsg = encodeCtrlFrame({ type: 'file-done', seq: tObj.seq, id: tObj.id });
        ready.forEach((r) => {
          if (r.failed) return;
          if (r.receipt && !r.receipt.confirmed && drainCanceled(r)) { failRecipient(r); return; }
          // Advance the receipt to its completion stage before dispatching
          // file-done. A receiver that already assembled the bytes has its
          // done-ack cached as confirmed (accepted first, on this ordered
          // ctrl channel); it needs no new wait at all, and no acceptance
          // promise is ever reused as completion evidence.
          if (r.receipt && !r.receipt.canceled && !r.receipt.confirmed && r.receipt.epoch === sendEpoch) {
            r.receipt.stage = 'done';
            r.donePromise = installFileWaiter(r.session, r.receipt, FILE_DONE_TIMEOUT_MS);
          }
          const ctrl = r.session.dcCtrl;
          if (!ctrl || ctrl.readyState !== 'open') { failRecipient(r); return; }
          try { ctrl.send(doneMsg); } catch (_) { failRecipient(r); }
        });

        // Capable recipients must confirm assembly; silence past the bound
        // fails only that recipient through the existing abort path.
        {
          const waits = ready.filter((r) => r.receipt && !r.failed && r.donePromise).map(async (r) => {
            const ok = await r.donePromise;
            if (sendEpoch !== state.roomEpoch) return;
            if (!ok && !r.receipt.confirmed && !r.failed) failRecipient(r);
          });
          if (waits.length) await Promise.all(waits);
          ready.forEach((r) => {
            if (r.receipt) {
              // Never infer fa1 success from an earlier acceptance, a missing
              // waiter, or the absence of a local lane error. Only ACK proves it.
              if (!r.receipt.confirmed && !r.failed) {
                if (!r.receipt.canceled && !r.receipt.rejected) r.receipt.unconfirmed = true;
                failRecipient(r);
              }
              deleteFileReceipt(r.session, tObj.seq, r.receipt);
            }
          });
        }

        if (tObj.failed || sendEpoch !== state.roomEpoch) return;
        tObj.recipientResults = ready.map((r) => ({
          peerId: r.session.remotePeerId,
          name: getRemoteTileLabel(r.session),
          accepted: r.receipt ? r.receipt.accepted : false,
          confirmed: r.receipt ? r.receipt.confirmed : false,
          failed: r.failed,
          status: !r.receipt ? (r.failed ? 'failed' : 'sent')
            : r.receipt.confirmed ? 'confirmed'
            : r.receipt.rejected ? 'rejected'
            : r.receipt.unconfirmed ? 'unconfirmed' : 'canceled',
        }));
        // This browser keeps its own selected bytes for a chat attachment
        // once at least one eligible recipient confirmed the whole file. A
        // partial delivery still reports that recipient's failure on the
        // transfer row and toast, but the sender's copy is not thrown away
        // because another peer dropped: every chat card stays downloadable
        // from the durable room store. When NO recipient received anything,
        // no copy is retained — the explicit abort is the whole outcome and
        // there is no delivered artifact to reopen.
        const chatBlob = tObj.chat && tObj.chatAid && tObj.chatCtx ? tObj.file : null;
        const deliveredToAny = ready.some((r) => r.receipt ? r.receipt.confirmed : !r.failed);
        tObj.file = null;
        tObj.confirming = false;
        if (!deliveredToAny) {
          tObj.failed = true;
          renderTransfers();
          showToast(t('file.send.aborted', { name: tObj.name }) + fileSendFailureMembers(tObj), 'err');
          return;
        }
        if (ready.some((r) => r.failed)) {
          tObj.failed = true;
          if (chatBlob) persistOwnChatFile(tObj, chatBlob);
          renderTransfers();
          showToast(t('file.send.aborted', { name: tObj.name }) + fileSendFailureMembers(tObj), 'err');
          return;
        }
        tObj.done = true;
        if (chatBlob) persistOwnChatFile(tObj, chatBlob);
        renderTransfers();
        showToast(t('file.send.done', { n: laneCount, name: tObj.name }), 'ok');
      }


      // ============================================================
      // 7a. Room chat + voice (live fan-out on ctrl; lazy per-pair voice PCs)
      // ============================================================
      // Protocol (ctrl JSON, per-pair):
      //   chat-hello     {type, voice:true, voiceState:'live'|'muted'|'off'}
      //   chat-message   {type, v:1, id, from, name, text, ts, kind:'text'|'file',
      //                   file:{name,size,mime}|null, replyTo:id}
      //                   (transferId is receiver-local, never sent; replyTo is the
      //                   original stable record id, never quoted text)
      //   chat-read-request {type, v:1, ids}  author → original recipient after
      //                   both have loaded their own local records (readSync:1).
      //   chat-delivery-ack / chat-read-ack {type, v:1, id}  live text only;
      //                   sent directly to the author, never into history replay.
      //   chat-typing    {type, v:1, from, on:boolean}  transient, no record/unread
      //   chat-reaction  {type, v:1, from, id, emoji, op:'add'|'remove'}  synced toggle
      //   chat-edit      {type, v:1, from, id, text, ts}  synced text edit (author only)
      //   (pin is LOCAL-only per room; persisted in localStorage under the room fp)
      //   voice-state    {type, state:'live'|'muted'|'off'}
      //   voice-offer/-answer/-ice {type, sdp|candidate}  (voicePc negotiation)
      //   voice-stop     {type}  (peer left voice; receiver tears down its voicePc)
      // History replay to a newcomer (each member keeps a durable 48h local
      // copy; when nobody old is online there is simply no source):
      //   chat-sync-request {type, v:1, rid}        newcomer → every ready peer
      //   chat-sync-offer   {type, rid, count}      members with retained history
      //   chat-sync-pull    {type, rid, from:ts}    newcomer picks ONE donor
      //   chat-history      {type, rid, batch:[...], done}  donor's bounded byte-batches
      // Text replays via ctrl batches; attachment bytes reuse the established
      // filePc machinery (never JSON/base64 on ctrl): the donor opens a
      // synthetic send via enqueueChatHistoryFileSend (file-meta with
      // hist:true + aid) and the newcomer receives through the normal
      // accept/assemble path. Replayed records are appended LOCALLY ONLY:
      // the receiver never re-broadcasts them (no loops).
      // Chat files reuse the existing filePc transfer: sender tags the
      // transfer tObj.chat=true + tObj.chatCaption before the queue drains, so
      // its file-meta carries {chat:true, caption}; the receiver creates ONE
      // chat record keyed by the receiver-local transfer id (never remote id)
      // and suppresses auto-download for it.
      const CHAT_COOKIE_NAME = 'v_donz_si_chat_v2';

      // Optional reply reference: the ORIGINAL stable record id only, never
      // quoted text, so a deleted source stays a reference, not content.
      function sanitizeChatReplyTo(raw) {
        return typeof raw === 'string' && raw && raw.length <= 80 && /^[A-Za-z0-9_.:-]+$/.test(raw) ? raw : null;
      }

      function sanitizeChatText(raw) {
        if (typeof raw !== 'string') return '';
        const normalized = raw.replace(/\r\n?/g, '\n');
        // Boundary-only ZWSP strip: U+200B is invisible and survives
        // .trim(), so ZWSP-only input must not render as an (empty-looking)
        // message. Interior ZWSP in real text is preserved exactly.
        const cleaned = normalized.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').replace(/^\u200B+|\u200B+$/g, '').trim();
        return Array.from(cleaned).slice(0, CHAT_TEXT_MAX_CODEPOINTS).join('').replace(/^\u200B+|\u200B+$/g, '').trim();
      }
      function sanitizeChatName(raw) {
        if (typeof raw !== 'string') return '';
        const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
        return Array.from(cleaned).slice(0, CHAT_NAME_MAX_CODEPOINTS).join('').trim();
      }
      function chatPeerShort(peerId) { return shortPeerId(peerId); }
      function openCtrlSessions() {
        return Array.from(state.peers.values()).filter((se) => se.dcCtrl && se.dcCtrl.readyState === 'open');
      }
      function sendChatHello(session, resumed = false) {
        if (!session || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        try {
          session.dcCtrl.send(encodeCtrlFrame({
            type: 'chat-hello', voice: true,
            ...(session.bridge ? { directProbe: 1 } : {}),
            ...(!state.chatLoadStatusId && session.everOpenedCtrl ? { readSync: 1 } : {}),
            ...(resumed ? { resumed: true } : {}),
            voiceState: voiceStateValue(),
          }));
        } catch (_) {}
      }
      function sendVoiceState(session) {
        if (!session || !session.dcCtrl || session.dcCtrl.readyState !== 'open' || session.voiceCapable !== true) return;
        try {
          session.dcCtrl.send(encodeCtrlFrame({
            type: 'voice-state',
            state: voiceStateValue(),
          }));
        } catch (_) {}
      }
      function broadcastVoiceState() { state.peers.forEach((se) => sendVoiceState(se)); }
      // The stored status is a translation KEY plus its args, never the
      // rendered string: a locale switch must re-translate interpolation
      // (e.g. chat.too.long {max}) instead of freezing the old language.
      function chatStatusText() {
        if (!state.chatLastStatusKey) return '';
        return t(state.chatLastStatusKey, state.chatLastStatusArgs || {});
      }
      function updateChatStatus() {
        if (!els.chatStatus) return;
        state.chatLastStatus = chatStatusText();
        const open = openCtrlSessions().length;
        els.chatPeerStatus.textContent = open ? t('peers.count', { n: open }) : '';
        els.chatStatus.textContent = state.chatStorageOk
          ? (state.chatLastStatus || (open ? '' : t('chat.no.peers')))
          : t('chat.history.unavailable');
        // Open ctrl channels are the online-member truth; keep the
        // conversation identity/list in step whenever that changes.
        renderConversationIdentity();
      }
      function setChatStatus(key, args) {
        state.chatLastStatusKey = key || '';
        state.chatLastStatusArgs = key ? { ...(args || {}) } : {};
        state.chatLastStatus = key ? t(key, state.chatLastStatusArgs) : '';
        updateChatStatus();
      }
      // Clear only the status this caller still owns. A newer real status
      // (sync done/none, cleared, storage failure) survives.
      function clearChatStatus(key) {
        if (!key || state.chatLastStatusKey === key) setChatStatus(null);
      }
      function refreshChatStatusLanguage() { updateChatStatus(); }
      // Loading status ownership: a superseded load (new room, settings apply)
      // must not clear the newer load's status when it finally settles.
      function beginChatLoadStatus() {
        // Unique object (not a counter): a room leave/re-entry or a
        // superseded load can never make an old token equal a newer one.
        const id = {};
        state.chatLoadStatusId = id;
        setChatStatus('chat.history.loading');
        return id;
      }
      function finishChatLoadStatus(id) {
        if (!id || id !== state.chatLoadStatusId) return;
        state.chatLoadStatusId = null;
        clearChatStatus('chat.history.loading');
        // The channel may have opened while IndexedDB was still decrypting.
        for (const session of state.peers.values()) {
          if (session.dcCtrl?.readyState !== 'open') continue;
          sendChatHello(session);
          requestMissingReads(session);
        }
      }
      document.addEventListener('vdonzsi:langchange', refreshChatStatusLanguage);

      // ---------- rendering (textContent only; no innerHTML on peer data) ----------
      // ONE reusable, translated placeholder node: it survives partial chat
      // re-renders (delete-last, append-trim) and locale switches, and is
      // hidden while any record is rendered. renderChatMessages replaces the
      // list children, so the same node is re-attached rather than recreated.
      function ensureChatEmptyElement() {
        const list = els.chatList;
        if (!list) return null;
        let empty = els.chatEmpty && els.chatEmpty.isConnected ? els.chatEmpty : document.getElementById('chatEmpty');
        if (!empty && els.chatEmpty) empty = els.chatEmpty;
        if (!empty) {
          empty = document.createElement('div');
          empty.className = 'chat-empty';
          empty.id = 'chatEmpty';
          empty.setAttribute('data-i18n', 'chat.empty');
        }
        if (!list.contains(empty)) list.prepend(empty);
        empty.textContent = t('chat.empty');
        els.chatEmpty = empty;
        return empty;
      }
      // ---------- timeline dividers (derived from visible records) ----------
      function chatDateKey(ts) {
        const d = new Date(ts || Date.now());
        return Number.isFinite(d.getTime()) ? d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate() : '';
      }
      function chatDateDividerLabel(ts) {
        const d = new Date(ts || Date.now());
        if (!Number.isFinite(d.getTime())) return '';
        const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
        const dayDiff = Math.round((startOfDay(new Date()) - startOfDay(d)) / 86400000);
        if (dayDiff === 0) return t('chat.date.today');
        if (dayDiff === 1) return t('chat.date.yesterday');
        try {
          const opts = { month: 'numeric', day: 'numeric' };
          if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
          return new Intl.DateTimeFormat(window.VDonzI18n.getLanguage(), opts).format(d);
        } catch (_) { return d.toLocaleDateString(); }
      }
      function chatDateDividerElement(ts) {
        const el = document.createElement('div');
        el.className = 'chat-date-divider';
        el.textContent = chatDateDividerLabel(ts);
        return el;
      }
      function chatUnreadDividerElement() {
        const el = document.createElement('div');
        el.className = 'chat-unread-divider';
        el.textContent = t('chat.unread.divider');
        return el;
      }
      // Group only consecutive messages from the SAME stable sender identity
      // (peer id, or self) within five minutes on the SAME day. Display names
      // can change and must never decide grouping; dividers break a group.
      function chatSenderKey(rec) {
        if (!rec) return '';
        if (rec.mine || (rec.from && rec.from === state.peerId)) return 'self';
        // No short-id fallback: an identity-less record never groups.
        return typeof rec.from === 'string' ? rec.from : '';
      }
      function chatCanGroup(prev, rec) {
        if (!prev || !rec) return false;
        if (chatDateKey(prev.ts) !== chatDateKey(rec.ts)) return false;
        const a = Number(prev.ts) || 0, b = Number(rec.ts) || 0;
        if (!a || !b || b < a || b - a > 5 * 60 * 1000) return false;
        return !!chatSenderKey(prev) && chatSenderKey(prev) === chatSenderKey(rec);
      }
      function chatUnreadBoundaryRecord() {
        const b = state.roomUi.chatUnreadShown || state.roomUi.chatUnreadPending;
        if (!b) return null;
        // By id first; if that record was deleted/evicted, the next record
        // at/after its timestamp becomes the first unread.
        return state.chatRecords.find((r) => r && r.id === b.id)
          || state.chatRecords.find((r) => r && (Number(r.ts) || 0) >= b.ts) || null;
      }
      // Live HTMLCollection of inline date dividers in DOM order; the browser
      // keeps it current across render/append/trim without manual resync.
      const chatDateDividerNodes = els.chatList
        ? els.chatList.getElementsByClassName('chat-date-divider')
        : null;
      let chatScrollDateTimer = 0;
      let chatScrollDateText = '';
      let chatScrollDateRaf = 0;
      let chatJumpUiKey = '';
      const CHAT_SCROLL_DATE_HIDE_MS = 1100;
      // Swipe-left-to-reply gesture state, kept with the timeline it belongs to.
      let chatSwipe = null;
      const resetChatSwipe = () => {
        if (!chatSwipe) return;
        const node = chatSwipe.node;
        if (node && node.isConnected) { node.style.transform = ''; node.classList.remove('chat-swiping'); }
        chatSwipe = null;
      };
      function renderChatMessages() {
        const list = els.chatList;
        if (!list) return;
        const dialog = els.chatReceiptDetails;
        if (dialog.open) {
          const rec = chatRecordById(dialog.dataset.recordId);
          if (rec?.readers?.length) renderReceiptDetails(rec);
          else dialog.close();
        }
        // Preserve the reader's position when they are reading older messages:
        // anchor by distance from the bottom, which is stable across a full
        // re-render (append, trim or locale switch). Only auto-follow when the
        // list was already at the bottom.
        const nearBottom = chatNearBottom();
        const fromBottom = list.scrollHeight - list.scrollTop - list.clientHeight;
        const focusedSelectionId = state.roomUi.chatSelection instanceof Set &&
          document.activeElement && list.contains(document.activeElement) && document.activeElement.closest
          ? ((document.activeElement.closest('.chat-msg[data-chat-id]') || {}).dataset || {}).chatId || null
          : null;
        chatReadObserver.disconnect();
        chatReadPending.clear();
        list.replaceChildren();
        resetChatSwipe();
        ensureChatEmptyElement();
        const unreadBoundaryRec = chatUnreadBoundaryRecord();
        let prevRec = null;
        for (const rec of state.chatRecords) {
          const newDay = !prevRec || chatDateKey(prevRec.ts) !== chatDateKey(rec.ts);
          const unread = unreadBoundaryRec && rec === unreadBoundaryRec;
          if (newDay) list.appendChild(chatDateDividerElement(rec.ts));
          if (unread) list.appendChild(chatUnreadDividerElement());
          list.appendChild(chatRecordElement(rec, !newDay && !unread && chatCanGroup(prevRec, rec)));
          prevRec = rec;
        }
        if (nearBottom) {
          list.scrollTop = list.scrollHeight;
          state.roomUi.unread = 0;
        } else list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight - fromBottom);
        updateChatEmptyState();
        refreshChatFileCards();
        applyChatPinnedUI();
        renderChatTypingIndicator();
        syncChatSelectionUI();
        if (focusedSelectionId && state.roomUi.chatSelection instanceof Set && state.roomUi.chatSelection.has(focusedSelectionId)) {
          const focused = list.querySelector('[data-chat-id="' + CSS.escape(focusedSelectionId) + '"]');
          if (focused) focused.focus({ preventScroll: true });
        }
        hideChatScrollDate();
        updateChatJump();
        notifyRoomSharedChanged();
      }
      // Latest-message summary for the shell sidebar: the latest record's text
      // (or file name), truncated, never the full record. It READS current
      // state, so every path that re-renders the timeline (append, history
      // load, delete, clear) republishes it through updateChatEmptyState.
      let embedPreviewKey = '';
      // Draft state is frame-local (the textarea itself is never cleared by
      // a switch, so text survives A->B->A and cannot leak across rooms).
      // Only the nonempty/empty boolean crosses the bridge, on transitions.
      let embedDraft = false;
      function embedSyncDraft() {
        if (!embedFramed) return;
        const draft = !!(els.chatInput && els.chatInput.value);
        if (draft === embedDraft) return;
        embedDraft = draft;
        embedPost(SHELL_MSG.DRAFT, { draft });
      }
      function embedSyncPreview() {
        if (!embedFramed) return;
        const last = state.chatRecords.length ? state.chatRecords[state.chatRecords.length - 1] : null;
        let text = '';
        let ts = 0;
        if (last) {
          ts = Number.isFinite(last.ts) ? last.ts : 0;
          text = last.kind === 'file' && last.file
            ? t('conversation.preview.file', { name: String(last.file.name || '') })
            : sanitizeChatText(last.text || '');
          text = truncateText(text, 80);
        }
        const key = text + '\u0000' + ts;
        if (key === embedPreviewKey) return;
        embedPreviewKey = key;
        embedPost(SHELL_MSG.PREVIEW, { text, ts });
      }
      function updateChatEmptyState() {
        const e = ensureChatEmptyElement();
        if (e) e.classList.toggle('hidden', state.chatRecords.length > 0);
        embedSyncPreview();
        // Every append/delete/clear/history render funnels through here, so
        // the find results track the current room's records without hooks.
        refreshChatSearch();
      }
      // ---------- in-room chat find (local only, no persistence) ----------
      const CHAT_SEARCH_HIGHLIGHT_NAME = 'chat-search-match';
      function chatSearchState() { return state.roomUi.chatSearch; }
      function chatSearchQuery() { return chatSearchState().query.trim(); }
      function chatSearchLiteralRegExp(query, flags = 'giu') {
        const escaped = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(escaped, flags);
      }
      function chatSearchRecordMatches(rec, regex) {
        if (!rec || !regex) return false;
        const text = typeof rec.text === 'string' ? rec.text : '';
        const fileName = rec.kind === 'file' && rec.file && typeof rec.file.name === 'string' ? rec.file.name : '';
        return (!!text && regex.test(text)) || (!!fileName && regex.test(fileName));
      }
      function clearChatSearchHighlights() {
        try {
          if (window.CSS && CSS.highlights) CSS.highlights.delete(CHAT_SEARCH_HIGHLIGHT_NAME);
        } catch (_) {}
      }
      function chatSearchMatchRanges(node, query) {
        const targets = node ? [node.querySelector('.chat-text'), node.querySelector('.chat-file-meta')].filter(Boolean) : [];
        if (!targets.length || !query) return [];
        const re = chatSearchLiteralRegExp(query);
        const ranges = [];
        for (const target of targets) {
          const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
          let textNode;
          while ((textNode = walker.nextNode())) {
            const value = textNode.nodeValue || '';
            for (const match of value.matchAll(re)) {
              const range = document.createRange();
              range.setStart(textNode, match.index);
              range.setEnd(textNode, match.index + match[0].length);
              ranges.push(range);
            }
          }
        }
        return ranges;
      }
      function updateChatSearchHighlights() {
        const ui = chatSearchState();
        const query = ui.open ? chatSearchQuery() : '';
        if (!query || !els.chatList) { clearChatSearchHighlights(); return null; }
        const node = chatSearchSelectedNode();
        const ranges = chatSearchMatchRanges(node, query);
        if (!ranges.length) { clearChatSearchHighlights(); return null; }
        if (window.CSS && CSS.highlights && typeof window.Highlight === 'function') {
          try {
            const highlight = new window.Highlight();
            for (const range of ranges) highlight.add(range);
            CSS.highlights.set(CHAT_SEARCH_HIGHLIGHT_NAME, highlight);
          } catch (_) { clearChatSearchHighlights(); }
        } else clearChatSearchHighlights();
        return ranges[0];
      }
      function appendChatSearchSnippet(el, source, query) {
        const text = String(source || '');
        if (!query) { el.textContent = text; return; }
        let pos = 0;
        for (const match of text.matchAll(chatSearchLiteralRegExp(query))) {
          const hit = match.index;
          if (hit > pos) el.appendChild(document.createTextNode(text.slice(pos, hit)));
          const mark = document.createElement('mark');
          mark.textContent = match[0];
          el.appendChild(mark);
          pos = hit + match[0].length;
        }
        if (pos < text.length) el.appendChild(document.createTextNode(text.slice(pos)));
        if (!el.childNodes.length) el.textContent = text;
      }
      function chatSearchSnippet(rec, query) {
        const text = typeof rec.text === 'string' ? rec.text : '';
        const fileName = rec.kind === 'file' && rec.file && typeof rec.file.name === 'string' ? rec.file.name : '';
        let source = text || fileName;
        const re = chatSearchLiteralRegExp(query);
        const textMatch = text ? re.exec(text) : null;
        if (textMatch) source = text;
        else if (fileName && re.exec(fileName)) source = fileName;
        re.lastIndex = 0;
        const match = re.exec(source);
        if (!match) return source.slice(0, 120) + (source.length > 120 ? '…' : '');
        const start = Math.max(0, match.index - 12);
        const end = Math.min(source.length, match.index + match[0].length + 72);
        return (start > 0 ? '…' : '') + source.slice(start, end) + (end < source.length ? '…' : '');
      }
      function createChatSearchResultRow(rec, query, activeId) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'chat-search-result';
        row.dataset.searchId = rec.id;
        if (rec.id === activeId) row.setAttribute('aria-current', 'true');
        const head = document.createElement('span');
        head.className = 'chat-search-result-head';
        const sender = document.createElement('span');
        sender.className = 'chat-search-result-sender';
        sender.textContent = chatRecordAuthorName(rec);
        const time = document.createElement('span');
        time.className = 'chat-search-result-time';
        const d = new Date(rec.ts || Date.now());
        time.textContent = Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        head.appendChild(sender);
        head.appendChild(document.createTextNode(' '));
        head.appendChild(time);
        const snippet = document.createElement('span');
        snippet.className = 'chat-search-result-snippet';
        appendChatSearchSnippet(snippet, chatSearchSnippet(rec, query), query);
        row.appendChild(head);
        row.appendChild(snippet);
        return row;
      }
      function renderChatSearchResults() {
        const host = els.chatSearchResults;
        if (!host) return;
        const ui = chatSearchState();
        const query = chatSearchQuery();
        const activeId = ui.index >= 0 ? ui.matches[ui.index] || null : null;
        const scrollTop = host.scrollTop;
        host.replaceChildren();
        if (!ui.open || !ui.resultsOpen || !query || !ui.matches.length) return;
        const wanted = new Set(ui.matches);
        for (let i = state.chatRecords.length - 1; i >= 0; i--) {
          const rec = state.chatRecords[i];
          if (!rec || !wanted.has(rec.id)) continue;
          host.appendChild(createChatSearchResultRow(rec, query, activeId));
        }
        host.scrollTop = scrollTop;
      }
      function syncChatSearchResultsActive(scroll = false) {
        const host = els.chatSearchResults;
        if (!host) return;
        const ui = chatSearchState();
        const activeId = ui.index >= 0 ? ui.matches[ui.index] || null : null;
        let activeRow = null;
        host.querySelectorAll('.chat-search-result').forEach((row) => {
          if (activeId && row.dataset.searchId === activeId) {
            row.setAttribute('aria-current', 'true');
            activeRow = row;
          } else row.removeAttribute('aria-current');
        });
        if (!scroll || !activeRow) return;
        const hostRect = host.getBoundingClientRect();
        const rowRect = activeRow.getBoundingClientRect();
        if (rowRect.top < hostRect.top) host.scrollTop -= hostRect.top - rowRect.top + 4;
        else if (rowRect.bottom > hostRect.bottom) host.scrollTop += rowRect.bottom - hostRect.bottom + 4;
      }
      function selectChatSearchResult(id) {
        const ui = chatSearchState();
        const index = ui.matches.indexOf(id);
        if (index < 0) return false;
        ui.index = index;
        setChatSearchResultsOpen(false);
        applyChatSearchCurrent(true);
        if (els.chatSearchInput) els.chatSearchInput.focus({ preventScroll: true });
        return true;
      }
      function setChatSearchTimelineInert(open) {
        const inert = !!open;
        if (els.chatList) els.chatList.toggleAttribute('inert', inert);
        if (els.chatJumpLatestBtn) els.chatJumpLatestBtn.toggleAttribute('inert', inert);
      }
      function setChatSearchResultsOpen(open, { focus = false } = {}) {
        const ui = chatSearchState();
        const next = !!(open && ui.open && ui.matches.length);
        ui.resultsOpen = next;
        setChatSearchTimelineInert(next);
        const host = els.chatSearchResults;
        if (host) {
          host.classList.toggle('hidden', !next);
          if (!next) { host.replaceChildren(); host.scrollTop = 0; }
        }
        if (els.chatSearchResultsBtn) {
          els.chatSearchResultsBtn.disabled = !ui.matches.length;
          els.chatSearchResultsBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
        }
        if (next) {
          renderChatSearchResults();
          syncChatSearchResultsActive(false);
        } else if (focus && els.chatSearchInput) {
          els.chatSearchInput.focus({ preventScroll: true });
        }
        scheduleChatReadRefresh();
        return next;
      }
      function chatSearchSelectedNode() {
        const ui = chatSearchState();
        const id = ui.matches[ui.index];
        return id && els.chatList ? els.chatList.querySelector('[data-chat-id="' + CSS.escape(id) + '"]') : null;
      }
      function renderChatSearchStatus() {
        const ui = chatSearchState();
        const has = ui.matches.length > 0;
        if (els.chatSearchPrev) els.chatSearchPrev.disabled = !has;
        if (els.chatSearchNext) els.chatSearchNext.disabled = !has;
        if (els.chatSearchResultsBtn) {
          els.chatSearchResultsBtn.disabled = !has;
          els.chatSearchResultsBtn.setAttribute('aria-expanded', ui.resultsOpen && has ? 'true' : 'false');
        }
        if (els.chatSearchResults) els.chatSearchResults.classList.toggle('hidden', !(ui.resultsOpen && has));
        if (!els.chatSearchCount) return;
        if (!chatSearchQuery()) { els.chatSearchCount.textContent = ''; els.chatSearchCount.removeAttribute('aria-label'); return; }
        if (!has) { els.chatSearchCount.textContent = t('chat.search.none'); els.chatSearchCount.removeAttribute('aria-label'); return; }
        els.chatSearchCount.textContent = `${ui.index + 1}/${ui.matches.length}`;
        els.chatSearchCount.setAttribute('aria-label', t('chat.search.count.aria', { current: ui.index + 1, total: ui.matches.length }));
      }
      function applyChatSearchCurrent(scroll) {
        const list = els.chatList;
        if (!list) return;
        list.querySelectorAll('.chat-msg.search-current').forEach((node) => node.classList.remove('search-current'));
        const node = chatSearchSelectedNode();
        renderChatSearchStatus();
        if (node) node.classList.add('search-current');
        const firstRange = updateChatSearchHighlights();
        if (node && scroll) {
          // Keep the hit inside the timeline only; never scroll the page.
          const listRect = list.getBoundingClientRect();
          let rect = firstRange ? firstRange.getBoundingClientRect() : null;
          if (!rect || (!rect.width && !rect.height)) rect = node.getBoundingClientRect();
          if (rect.top < listRect.top) list.scrollTop -= listRect.top - rect.top + 8;
          else if (rect.bottom > listRect.bottom) list.scrollTop += rect.bottom - listRect.bottom + 8;
        }
        syncChatSearchResultsActive(scroll);
      }
      function refreshChatSearch(scroll = false) {
        const ui = chatSearchState();
        if (!ui.open) return;
        const query = chatSearchQuery();
        const selectedId = ui.matches[ui.index] || null;
        if (!query) {
          ui.matches = [];
        } else {
          const testRe = chatSearchLiteralRegExp(query, 'iu');
          ui.matches = [];
          for (const rec of state.chatRecords) {
            if (rec && typeof rec.id === 'string' && chatSearchRecordMatches(rec, testRe)) ui.matches.push(rec.id);
          }
        }
        if (!ui.matches.length) ui.index = -1;
        else {
          const kept = selectedId ? ui.matches.indexOf(selectedId) : -1;
          ui.index = kept >= 0 ? kept : ui.matches.length - 1;
        }
        if (ui.resultsOpen) {
          if (ui.matches.length) renderChatSearchResults();
          else setChatSearchResultsOpen(false);
        }
        applyChatSearchCurrent(scroll);
      }
      function chatSearchStep(delta) {
        const ui = chatSearchState();
        if (!ui.matches.length) return;
        ui.index = (ui.index + delta + ui.matches.length) % ui.matches.length;
        applyChatSearchCurrent(true);
      }
      function setChatSearchOpen(open, { restoreMedia = true, focus = true } = {}) {
        const ui = chatSearchState();
        const next = !!open;
        if (els.chatSearchBar) els.chatSearchBar.classList.toggle('hidden', !next);
        if (els.chatSearchBtn) els.chatSearchBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
        if (next) {
          ui.open = true;
          setChatSearchResultsOpen(false);
          // The find bar shares the column with media + timeline: give it the
          // room by hiding media while it is open, and restore it on close.
          if (!ui.mediaHidden && state.roomUi.mediaVisible) { ui.mediaHidden = true; setMediaVisible(false); }
          refreshChatSearch(true);
          if (focus && els.chatSearchInput) { els.chatSearchInput.focus(); els.chatSearchInput.select(); }
          scheduleChatReadRefresh();
          return;
        }
        ui.open = false;
        ui.query = '';
        ui.matches = [];
        ui.index = -1;
        setChatSearchResultsOpen(false);
        if (els.chatSearchInput) els.chatSearchInput.value = '';
        applyChatSearchCurrent(false);
        if (ui.mediaHidden) {
          if (restoreMedia && !state.roomUi.mediaVisible) setMediaVisible(true);
          ui.mediaHidden = false;
        }
        if (focus && els.chatSearchBtn) els.chatSearchBtn.focus();
        scheduleChatReadRefresh();
      }
      // A synced empty name is an explicit clear, not a missing announcement.
      // Keep the stored snapshot for offline history; never rewrite messages.
      function chatPeerName(peerId, storedName) {
        const session = state.peers.get(peerId);
        return session?.remoteDisplayNameReceived ? session.remoteDisplayName : sanitizeChatName(storedName);
      }
      function chatRecordAuthorName(rec) {
        if (!rec) return '';
        if (rec.mine) return t('chat.you');
        return chatPeerName(rec.from, rec.name) || '…' + (rec.fromShort || shortPeerId(rec.from));
      }
      function refreshChatPeerIdentity(peerId) {
        if (state.roomUi.typingPeers?.has(peerId)) renderChatTypingIndicator();
        const dialog = els.chatReceiptDetails;
        if (dialog.open) {
          const rec = chatRecordById(dialog.dataset.recordId);
          if (rec?.readers?.some((reader) => reader.id === peerId)) renderReceiptDetails(rec);
        }
        // Update grouped messages and references in place. Rebuilding the
        // timeline here would interrupt selection, scrolling and read tracking.
        const records = new Map();
        for (const rec of state.chatRecords) {
          if (!rec.mine && rec.from === peerId) records.set(rec.id, rec);
        }
        if (!records.size) return;
        const update = (container, selector, idKey, label) => {
          for (const row of container.querySelectorAll(selector)) {
            const rec = records.get(row.dataset[idKey]);
            if (rec) row.querySelector(label).textContent = chatRecordAuthorName(rec);
          }
        };
        update(els.chatList, '.chat-msg', 'chatId', '.chat-name');
        update(els.chatList, '.chat-quote', 'chatQuote', '.chat-quote-author');
        update(els.chatSearchResults, '.chat-search-result', 'searchId', '.chat-search-result-sender');
        if (records.has(state.roomUi.chatReply?.id)) renderChatReplyBar();
        if (els.roomShared.open) notifyRoomSharedChanged();
      }
      function chatRecordElement(rec, grouped = false) {
        const wrap = document.createElement('div');
        wrap.className = 'chat-msg' + (grouped ? ' chat-grouped' : '') + (rec.mine ? ' chat-self' : '') +
          (state.roomUi.chatPinnedId === rec.id ? ' chat-pinned' : '');
        wrap.dataset.chatId = rec.id;
        const head = document.createElement('div');
        head.className = 'chat-head';
        const nameEl = document.createElement('span');
        nameEl.className = 'chat-name';
        nameEl.textContent = chatRecordAuthorName(rec);
        // Continuations hide the repeated author visually; the name stays in
        // the DOM (and accessible tree) so tests/screen readers keep it.
        if (grouped) nameEl.classList.add('chat-name-hidden');
        const timeEl = document.createElement('span');
        timeEl.className = 'chat-time';
        const d = new Date(rec.ts || Date.now());
        timeEl.textContent = Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        head.appendChild(nameEl);
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'chat-del';
        del.dataset.chatDel = rec.id;
        del.setAttribute('aria-label', t('chat.delete.aria'));
        del.textContent = '×';
        head.appendChild(del);
        wrap.appendChild(head);
        // Reply reference: the target is resolved locally from the id, so a
        // deleted/missing original shows a fallback label instead of stale
        // quoted text (nothing is ever copied into the record).
        if (rec.replyTo) {
          const original = state.chatRecords.find((r) => r && r.id === rec.replyTo) || null;
          const quote = document.createElement('button');
          quote.type = 'button';
          quote.className = 'chat-quote' + (original ? '' : ' is-missing');
          quote.dataset.chatQuote = rec.replyTo;
          const qAuthor = document.createElement('span');
          qAuthor.className = 'chat-quote-author';
          qAuthor.textContent = original ? chatRecordAuthorName(original) : t('chat.reply.missing');
          const qExcerpt = document.createElement('span');
          qExcerpt.className = 'chat-quote-excerpt';
          qExcerpt.textContent = original
            ? truncateText(original.kind === 'file' && original.file
              ? t('conversation.preview.file', { name: original.file.name })
              : (original.text || ''), 60)
            : '';
          quote.appendChild(qAuthor);
          if (qExcerpt.textContent) quote.appendChild(qExcerpt);
          wrap.appendChild(quote);
        }
        const textEl = document.createElement('div');
        textEl.className = 'chat-text';
        textEl.textContent = rec.text || '';
        wrap.appendChild(textEl);
        // Only live incoming text can carry this local flag, including after
        // a reload. Observe its actual node on both append and full render.
        if (rec.readReceipt === 'pending') {
          chatReadPending.set(rec.id, { rec, node: textEl });
          chatReadObserver.observe(textEl);
        }
        if (rec.kind === 'file' && rec.file) {
          const row = document.createElement('div');
          row.className = 'chat-file';
          row.dataset.chatTransferId = rec.file.transferId;
          const meta = document.createElement('span');
          meta.className = 'chat-file-meta';
          meta.textContent = rec.file.name + ' · ' + formatBytes(rec.file.size || 0);
          const status = document.createElement('span');
          status.className = 'chat-file-status';
          status.dataset.chatFileStatus = rec.file.transferId;
          const progress = document.createElement('progress');
          progress.className = 'chat-file-progress';
          progress.setAttribute('max', '100');
          progress.setAttribute('value', '0');
          progress.hidden = true;
          progress.setAttribute('aria-label', t('chat.file.progress.aria', { name: rec.file.name }));
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn btn-sm hidden';
          btn.dataset.chatDl = rec.file.transferId;
          btn.textContent = t('chat.download');
          row.appendChild(meta); row.appendChild(progress); row.appendChild(status); row.appendChild(btn);
          wrap.appendChild(row);
        }
        // Reactions host is always present inside the bubble; hidden when empty.
        const reactionsEl = document.createElement('div');
        reactionsEl.className = 'chat-reactions';
        renderChatReactionsInto(reactionsEl, rec);
        wrap.appendChild(reactionsEl);
        // Real bottom footer for every message: edited marker + time (+ the
        // receipt button renderChatReceipt appends for eligible own texts).
        // Keeping it in flow means the time can never cover text or files.
        const stamp = document.createElement('div');
        stamp.className = 'chat-stamp';
        if (rec.edited === true) stamp.appendChild(chatEditedMarker());
        stamp.appendChild(timeEl);
        wrap.appendChild(stamp);
        // Per-bubble reply entry point (the hover/context menu owns its own UI
        // and only calls beginChatReply with this record id).
        const replyBtn = document.createElement('button');
        replyBtn.type = 'button';
        replyBtn.className = 'chat-reply-btn';
        replyBtn.dataset.chatReply = rec.id;
        replyBtn.setAttribute('aria-label', t('chat.reply.aria'));
        replyBtn.title = t('chat.reply');
        replyBtn.textContent = '↩';
        head.insertBefore(replyBtn, del);
        const reactBtn = document.createElement('button');
        reactBtn.type = 'button';
        reactBtn.className = 'chat-react-btn';
        reactBtn.dataset.chatReact = rec.id;
        reactBtn.setAttribute('aria-label', t('chat.react'));
        reactBtn.title = t('chat.react');
        reactBtn.textContent = '☺';
        head.insertBefore(reactBtn, replyBtn);
        if (chatReceiptEligible(rec)) renderChatReceipt(wrap, rec);
        return wrap;
      }
      // Chat-file card state. Two independent truths:
      //  - a live in-page transfer renders its own progress while bytes are
      //    still moving, and Done with its current Blob URL once assembled;
      //  - every settled / failed / absent row asks the durable store whether
      //    THIS room's encrypted bytes exist. A failed or partial DELIVERY
      //    never fabricates "unavailable" while the local copy is still
      //    there, and a successful row never advertises evicted bytes.
      // Probes are memoized per card so repeated transfer renders do not
      // re-open IndexedDB; the async result re-checks identity so a record
      // deleted/cleared (or a room switch) during the read is never revived.
      function refreshChatFileCards() {
        if (!els.chatList) return;
        els.chatList.querySelectorAll('[data-chat-file-status]').forEach((el) => {
          const tid = el.getAttribute('data-chat-file-status');
          const item = tid ? state.transfers.get(tid) : null;
          const row = el.parentElement;
          const btn = row ? row.querySelector('[data-chat-dl]') : null;
          const progress = row ? row.querySelector('progress.chat-file-progress') : null;
          if (item) {
            const itemState = transferState(item);
            paintChatFileRow(row, item);
            if (itemState === 'active' || itemState === 'confirming' || itemState === 'waiting') {
              btn?.classList.add('hidden');
              return;
            }
            if (itemState === 'done' && item.blobUrl) {
              el.textContent = t('file.tx.done');
              el.dataset.state = 'done';
              btn?.classList.remove('hidden');
              return;
            }
            if (itemState === 'failed') {
              // Failed stays failed; only the sender's own durable copy (if
              // one exists) may still offer a download.
              const recFailed = tid && state.chatRecords.find((record) => record.file?.transferId === tid);
              const ctxFailed = state.chatRoomCtx;
              if (el.dataset.probed === tid) {
                btn?.classList.toggle('hidden', state.chatRestoreFailed.has(tid) || el.dataset.downloadAvailable !== '1');
                return;
              }
              btn?.classList.add('hidden');
              delete el.dataset.downloadAvailable;
              if (!ctxFailed || !recFailed?.file.aid || state.chatRestoreFailed.has(tid)) return;
              el.dataset.probed = tid;
              hasChatAttachmentBytes(ctxFailed, recFailed.file.aid).then((exists) => {
                if (!el.isConnected || state.chatRoomCtx !== ctxFailed || el.dataset.chatFileStatus !== tid ||
                    (state.transfers.get(tid) || null) !== item || recFailed.file.transferId !== tid) return;
                if (state.chatRecords.find((record) => record.file?.transferId === tid) !== recFailed) return;
                if (state.chatRestoreFailed.has(tid)) return;
                if (exists) {
                  el.dataset.downloadAvailable = '1';
                  btn?.classList.remove('hidden');
                }
              });
              return;
            }
          } else if (progress) {
            progress.hidden = true;
            if (row) row.removeAttribute('data-transfer-state');
          }
          const rec = tid && state.chatRecords.find((record) => record.file?.transferId === tid);
          const ctx = state.chatRoomCtx;
          if (!ctx || !rec?.file.aid || state.chatRestoreFailed.has(tid)) {
            el.textContent = t('chat.file.unavailable');
            el.dataset.state = 'unavailable';
            if (progress) progress.hidden = true;
            btn?.classList.add('hidden');
            return;
          }
          if (el.dataset.probed === tid) return;
          el.dataset.probed = tid;
          el.textContent = t('chat.history.loading');
          el.dataset.state = 'loading';
          if (progress) progress.hidden = true;
          btn?.classList.add('hidden');
          hasChatAttachmentBytes(ctx, rec.file.aid).then((exists) => {
            if (!el.isConnected || state.chatRoomCtx !== ctx || el.dataset.chatFileStatus !== tid ||
                (state.transfers.get(tid) || null) !== (item || null) || rec.file.transferId !== tid) return;
            // The card/record may have been deleted or cleared while the
            // durable probe was pending: never resurrect it.
            if (state.chatRecords.find((record) => record.file?.transferId === tid) !== rec) return;
            if (state.chatRestoreFailed.has(tid)) return;
            el.textContent = t(exists ? 'file.tx.done' : 'chat.file.unavailable');
            el.dataset.state = exists ? 'done' : 'unavailable';
            btn?.classList.toggle('hidden', !exists);
          });
        });
      }
      // Retained chat attachments are read on demand: the download click
      // below loads the bytes, triggers the browser download and revokes the
      // one-shot URL. Nothing keeps an idle history card's Blob in memory.
      // Identity-guarded: a room switch must never download another room's
      // bytes, and a record deleted/cleared while the read is pending must
      // never download after the fact.
      // Shared metadata-only availability probe for downloads and history
      // cursors. Probe all requested aids in ONE transaction, without reading
      // ciphertext/Blobs. A retained card is not evidence of retained bytes.
      async function chatAttachmentByteAids(ctx, aids) {
        if (!ctx || !ctx.fp || !aids.length) return new Set();
        try {
          return await withChatPersistLock(async () => {
            const db = await openChatDb();
            if (!db) return new Set();
            const store = db.transaction(CHAT_IDB_FILES, 'readonly').objectStore(CHAT_IDB_FILES);
            const keys = await Promise.all(aids.map((aid) =>
              idbRequest(store.getKey(ctx.fp + '|' + aid)).then((key) => key ? aid : null)));
            return new Set(keys.filter(Boolean));
          });
        } catch (_) { return new Set(); }
      }
      async function hasChatAttachmentBytes(ctx, aid) {
        return !!aid && (await chatAttachmentByteAids(ctx, [aid])).has(aid);
      }
      function chatAttachmentTransferHasBytes(item) {
        return !!(item && (item.file || item.histBlob || (item.done && item.blobUrl)));
      }
      // Writes/active receives own their aid until settlement; do not start a
      // competing replay while encryption or the durable commit is pending.
      function chatAttachmentLocallyOwned(ctx, rec, durableAids) {
        const aid = rec.file.aid;
        if (durableAids.has(aid) || ctx.pendingAttachmentWrites?.has(aid)) return true;
        const item = state.transfers.get(rec.file.transferId);
        return chatAttachmentTransferHasBytes(item) || !!(item && !item.failed && !item.done && !item.histAwait);
      }

      async function downloadChatAttachment(transferId) {
        const rec = state.chatRecords.find((r) => r.file && r.file.transferId === transferId);
        const ctx = state.chatRoomCtx;
        if (!rec || !rec.file.aid || !ctx || state.chatRestorePending.has(transferId)) return;
        const myEpoch = state.roomEpoch;
        const myRoom = state.roomId;
        const myMode = state.mode;
        state.chatRestorePending.add(transferId);
        try {
          const stored = await loadChatAttachmentBytes(ctx, rec.file.aid);
          const stillCurrent = () => state.chatRoomCtx === ctx && state.roomEpoch === myEpoch
            && state.roomId === myRoom && state.mode === myMode
            && state.chatRecords.some((r) => r.file && r.file.transferId === transferId && r.file.aid === rec.file.aid);
          if (!stillCurrent()) return;
          if (!stored || stored.blob.size !== rec.file.size) {
            // Bytes are genuinely gone: the card must show unavailable, never
            // a fake Done or a dead download.
            state.chatRestoreFailed.add(transferId);
            refreshChatFileCards();
            return;
          }
          const url = URL.createObjectURL(stored.blob);
          triggerDownload(url, rec.file.name);
          setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
        } finally {
          state.chatRestorePending.delete(transferId);
        }
      }

      // Purge a replaced failed/metadata-only history transfer without
      // touching the card that now points at its replacement. The seq mapping
      // and inactivity timer live on the old session/transfer; deleting only
      // the state.transfers row would leave a zombie file-meta mapping.
      function bindChatRecordTransferId(rec, tid) {
        if (!rec || !rec.file) return;
        rec.file.transferId = tid;
        const node = els.chatList ? els.chatList.querySelector('[data-chat-id="' + CSS.escape(rec.id) + '"]') : null;
        if (!node) return;
        const row = node.querySelector('.chat-file');
        if (row) row.dataset.chatTransferId = tid;
        const status = node.querySelector('[data-chat-file-status]');
        if (status) status.dataset.chatFileStatus = tid;
        const btn = node.querySelector('[data-chat-dl]');
        if (btn) btn.dataset.chatDl = tid;
      }

      function cleanupReplacedHistoryTransfer(old) {
        if (!old) return;
        clearReceiveInactivity(old);
        for (const se of state.peers.values()) {
          if (se.incomingFiles && se.incomingFiles.get(old.seq) === old) se.incomingFiles.delete(old.seq);
        }
        if (old.blobUrl) {
          try { URL.revokeObjectURL(old.blobUrl); } catch (_) {}
          old.blobUrl = null;
        }
        old.chunks = [];
        old.file = null;
        old.histBlob = null;
        state.transfers.delete(old.id);
        if (state.chatSyncIn && state.chatSyncIn.pendingHistIds) {
          state.chatSyncIn.pendingHistIds = state.chatSyncIn.pendingHistIds.filter((tid) => tid !== old.id);
        }
      }

      // Replay bytes arrive on filePc while their card comes from the ctrl
      // history batch; both are keyed by the durable aid, so the card gets
      // pointed at whichever receiver-local transfer carried the bytes.
      function linkHistoryBytesToRecord(tObj, attempt) {
        try {
          if (!tObj || !tObj.chatAid || state.transfers.get(tObj.id) !== tObj || tObj.failed) return;
          if (tObj.chatCtx !== state.chatRoomCtx) return;
          const rec = state.chatRecords.find((r) => r.kind === 'file' && r.file && r.file.aid === tObj.chatAid);
          if (!rec) {
            // The replayed file card normally arrives in the ctrl batch just
            // before the donor opens the file transfer; retry is bounded so
            // a donor that drops mid-replay cannot pin a timer loop here.
            if (!state.chatRoomCtx || state.chatRoomCtx !== tObj.chatCtx) return;
            const n = (attempt || 0) + 1;
            if (n > 40) { tObj.linkFailed = true; return; }
            setTimeout(() => { try { linkHistoryBytesToRecord(tObj, n); } catch (_) {} }, 300);
            return;
          }
          // Remember the placeholder id being replaced, then drop it from
          // the replay-settle watch list and WATCH THE REPLACEMENT: the
          // in-flight bytes transfer that just arrived is now the record's
          // settle evidence (done/failed on it settles or fails the replay
          // session), so a donor that drops mid-transfer is detected.
          const placeholderTid = rec.file.transferId;
          bindChatRecordTransferId(rec, tObj.id);
          if (state.chatSyncIn && state.chatSyncIn.pendingHistIds) {
            state.chatSyncIn.pendingHistIds = state.chatSyncIn.pendingHistIds.filter((tid) => tid !== placeholderTid);
            state.chatSyncIn.pendingHistIds.push(tObj.id);
          }
          if (state.chatSyncIn) armChatSyncSilence(state.chatSyncIn);
          // Drop the orphan placeholder row from the transfer list. A
          // placeholder the PREVIOUS donor left FAILED (endChatSyncIn marks
          // unresolved placeholders failed before the failover retry) goes
          // too — its replacement carries the real bytes under the same aid.
          const ph = placeholderTid && state.transfers.get(placeholderTid);
          if (ph && (ph.histAwait || (ph.failed && ph.histAid))) {
            cleanupReplacedHistoryTransfer(ph);
            renderTransfers();
          }
          refreshChatFileCards();
          if (tObj.bytesPersisted) releaseHistoricalTransferIfLinked(tObj);
        } catch (_) {}
      }

      // ---------- record intake (receipt order; durable-id dedup) ----------
      // Dedup key is the bare durable record id: the same chat message may
      // arrive twice via live fan-out AND history replay (different
      // transports/senders), and both copies must collapse to one. A record
      // is additionally excluded when its rid OR its durable attachment aid
      // is tombstoned (a donor may replay a locally deleted/cleared file
      // under a fresh record id — the durable aid is what still matches).
      function appendChatRecord(rec) {
        if (!rec || typeof rec.id !== 'string' || !rec.id) return false;
        if (chatRecordExcluded(rec)) return false;
        if (state.chatSeen.has(rec.id)) return false;
        state.chatSeen.add(rec.id);
        const prevRec = state.chatRecords[state.chatRecords.length - 1] || null;
        state.chatRecords.push(rec);
        state.chatPendingInserts.add(rec);
        if (state.chatRoomCtx) state.chatRoomCtx.pendingPersistMode = 'append';
        // Embed frames: a peer record appended while the room is hidden is
        // unread (badge + divider share this predicate). History replay on
        // join fills the same list, so only records arriving after the load
        // settles count; own messages and already-read replayed records
        // never count.
        const chatCtx = state.chatRoomCtx;
        const isLiveIncoming = !rec.mine && rec.from !== state.peerId && rec.read !== true;
        const isHiddenUnread = !rec.mine && rec.read !== true && embedMode
          && !state.roomUi.shellVisible && !(chatCtx && chatCtx.loading);
        if (isHiddenUnread) embedCountUnread();
        let unreadDividerNew = false;
        if (isHiddenUnread && !state.roomUi.chatUnreadPending) {
          state.roomUi.chatUnreadPending = { id: rec.id, ts: Number(rec.ts) || 0 };
          unreadDividerNew = true;
        }
        const list = els.chatList;
        if (list) {
          // Keep the reusable placeholder attached; updateChatEmptyState()
          // only hides it while records exist.
          const nearBottom = chatNearBottom();
          const newDay = !prevRec || chatDateKey(prevRec.ts) !== chatDateKey(rec.ts);
          if (newDay) list.appendChild(chatDateDividerElement(rec.ts));
          if (unreadDividerNew) list.appendChild(chatUnreadDividerElement());
          list.appendChild(chatRecordElement(rec, !newDay && !unreadDividerNew && chatCanGroup(prevRec, rec)));
          if (nearBottom) {
            list.scrollTop = list.scrollHeight;
            state.roomUi.unread = 0;
            updateChatJump(true);
            hideChatScrollDate();
          } else if (isLiveIncoming && state.roomUi.shellVisible) {
            // Count only distinct real-time peer arrivals while the reader
            // is above the bottom; replay is read:true and edits never append.
            state.roomUi.unread++;
            updateChatJump();
          }
        }
        // Trim oldest beyond cap: evict the SAME DOM node.
        let pinnedEvicted = false;
        while (state.chatRecords.length > CHAT_RETENTION_MAX_RECORDS) {
          const dropped = state.chatRecords.shift();
          if (!dropped) break;
          state.chatSeen.delete(dropped.id);
          untrackChatReadRecord(dropped);
          if (dropped.id === state.roomUi.chatPinnedId) pinnedEvicted = true;
          if (els.chatReceiptDetails.dataset.recordId === dropped.id) els.chatReceiptDetails.close();
          const node = list ? list.querySelector('[data-chat-id="' + CSS.escape(dropped.id) + '"]') : null;
          if (node) {
            const orphanDivider = node.previousElementSibling && node.previousElementSibling.classList.contains('chat-date-divider')
              ? node.previousElementSibling : null;
            node.remove();
            if (orphanDivider) orphanDivider.remove();
            const firstMsg = list ? list.querySelector('.chat-msg') : null;
            const firstRec = state.chatRecords[0];
            if (firstMsg && firstRec && !(firstMsg.previousElementSibling && firstMsg.previousElementSibling.classList.contains('chat-date-divider'))) {
              firstMsg.before(chatDateDividerElement(firstRec.ts));
            }
          }
          // Only the first survivor changes: it can no longer be a
          // continuation of the evicted record.
          const firstSurvivor = list ? list.querySelector('.chat-msg') : null;
          if (firstSurvivor) firstSurvivor.classList.remove('chat-grouped');
          // The record is gone and its card is gone; if its attachment bytes
          // are already durable, the transient Blob/transfer is no longer a
          // download source. Only an exactly-matching durable historical
          // receive qualifies (never a live, failed, incomplete or histAwait
          // transfer); non-durable rows keep their page-only download.
          releaseEvictedChatAttachmentTransfer(dropped);
        }
        if (pinnedEvicted) unpinChatMessage(true);
        updateChatEmptyState();
        refreshChatFileCards();
        applyChatPinnedUI();
        syncChatSelectionUI();
        notifyRoomSharedChanged();
        scheduleChatPersist();
        return true;
      }
      // Release a page-only replay transfer ONLY after its record was evicted
      // from the in-memory/DOM retention window AND its durable bytes row is
      // verifiably committed. IndexedDB remains the download source; a live,
      // failed, incomplete, non-durable or still-awaiting transfer is kept.
      function releaseEvictedChatAttachmentTransfer(rec) {
        if (!rec || rec.kind !== 'file' || !rec.file || !rec.file.aid) return false;
        const tid = rec.file.transferId;
        if (!tid) return false;
        // The caller trims state.chatRecords BEFORE calling this: a record
        // still present (or re-added under the same id) must keep its bytes.
        if (state.chatRecords.some((r) => r && r.id === rec.id)) return false;
        const tObj = state.transfers.get(tid);
        if (!tObj) return false;
        if (tObj.failed === true || tObj.done !== true) return false;
        if (tObj.bytesPersisted !== true || tObj.hist !== true) return false;
        if (tObj.histAwait === true) return false;
        if (tObj.chatAid !== rec.file.aid) return false;
        if (tObj.blobUrl) {
          try { URL.revokeObjectURL(tObj.blobUrl); } catch (_) {}
          tObj.blobUrl = null;
        }
        tObj.chunks = [];
        tObj.file = null;
        tObj.histBlob = null;
        clearReceiveInactivity(tObj);
        if (state.transfers.get(tObj.id) === tObj) state.transfers.delete(tObj.id);
        if (state.chatSyncIn && Array.isArray(state.chatSyncIn.pendingHistIds)) {
          state.chatSyncIn.pendingHistIds = state.chatSyncIn.pendingHistIds.filter((id) => id !== tObj.id);
        }
        renderTransfers();
        refreshChatFileCards();
        return true;
      }
      // Delete ONE record locally only: removes the row, the durable record,
      // any retained attachment bytes and records a tombstone (rid AND the
      // attachment's durable aid, so replay under a donor-generated record id
      // is excluded too) so history replay cannot resurrect it. Remote copies
      // are never touched and no deletion message is ever sent. Local tasks
      // are canceled even without storage; a failed durable tombstone/byte
      // deletion is surfaced separately as a storage failure.
      function forgetChatTransfer(item) {
        if (!item) return;
        item.failed = true;
        // Remove the exact queued task, not just its visible card. The
        // dequeue/meta gates also reject stale identities and cleared bytes.
        const queued = state.sendQueue.indexOf(item);
        if (queued !== -1) state.sendQueue.splice(queued, 1);
        if (item.cancelSend) item.cancelSend();
        item.file = item.histBlob = null;
        item.chunks = [];
        if (item.blobUrl) URL.revokeObjectURL(item.blobUrl);
        item.blobUrl = null;
        for (const se of state.peers.values()) {
          if (se.incomingFiles.get(item.seq) === item) { clearReceiveInactivity(item); se.incomingFiles.delete(item.seq); }
          if (item.dir === 'send') {
            const receipt = se.fileReceipts?.get(item.seq);
            if (receipt) cancelFileReceipt(se, receipt);
          }
        }
        state.transfers.delete(item.id);
      }
      // Local-only delete (single or batch): same tombstones, byte cleanup
      // and pin/edit cleanup, coalesced into ONE durable record write for the
      // whole batch. Remote copies are untouched. Callers pass a Set of ids.
      async function deleteChatRecords(idList) {
        const want = idList instanceof Set ? idList : new Set(idList || []);
        const recs = state.chatRecords.filter((r) => r && want.has(r.id));
        if (!recs.length) return 'chat.history.unavailable';
        state.chatRecords = state.chatRecords.filter((r) => r && !want.has(r.id));
        if (state.chatSeen) for (const id of want) state.chatSeen.delete(id);
        if (state.roomUi.chatPinnedId && want.has(state.roomUi.chatPinnedId)) unpinChatMessage(true);
        if (state.roomUi.chatEditing && want.has(state.roomUi.chatEditing.id)) cancelChatEdit(true);
        if (state.roomUi.chatSelection instanceof Set) {
          for (const id of want) state.roomUi.chatSelection.delete(id);
          if (!state.roomUi.chatSelection.size) state.roomUi.chatSelection = null;
        }
        const ctx = state.chatRoomCtx;
        if (!state.chatExclusions) state.chatExclusions = new Map();
        const ts = Date.now();
        let hadTransfer = false;
        for (const rec of recs) {
          const tomb = { ts };
          if (rec.file) {
            // Cancel/release page-owned work before any storage-dependent
            // return. A queued file must never dispatch after its card was
            // deleted, including while IndexedDB is opening or unavailable.
            if (rec.file.transferId) {
              state.chatRestoreFailed.delete(rec.file.transferId);
              forgetChatTransfer(state.transfers.get(rec.file.transferId));
              hadTransfer = true;
            }
            if (rec.file.aid) {
              tomb.aid = rec.file.aid;
              if (ctx) (ctx.deletedAids ??= new Set()).add(rec.file.aid);
            }
          }
          state.chatExclusions.set(rec.id, tomb);
        }
        if (hadTransfer) renderTransfers();
        renderChatMessages();
        if (!ctx) return 'chat.history.unavailable';
        // One snapshot write carries every removed id/aid + surviving records.
        const recordWrite = flushChatHistory('delete');
        let bytesDirty = false;
        for (const rec of recs) {
          if (!rec.file || !rec.file.aid) continue;
          const ok = await removeChatAttachment(ctx, rec.file.aid);
          if (!ok) bytesDirty = true;
        }
        const saved = await recordWrite;
        const status = !saved ? 'chat.history.unavailable' : bytesDirty ? 'chat.storage.deleted.dirty' : 'chat.deleted';
        if (state.chatRoomCtx === ctx) setChatStatus(status);
        return status;
      }

      // ---------- receiving (live fan-out; peer-scoped, never throws) ----------
      // Chat files never arrive here: they ride file-meta/tObjForChatFile on
      // the same seq-keyed transfer, so kind must be exactly 'text'.
      function handleChatMessage(session, msg) {
        try {
          if (!session || !msg || !isCurrentPeerSession(session)) return;
          if (msg.from !== session.remotePeerId || msg.from === state.peerId) return;
          const rec = {
            id: msg.id, from: msg.from, fromShort: chatPeerShort(msg.from),
            name: sanitizeChatName(msg.name), text: sanitizeChatText(msg.text),
            ts: msg.ts, kind: 'text', file: null, replyTo: sanitizeChatReplyTo(msg.replyTo),
            mine: false, read: false, readReceipt: 'pending',
          };
          appendChatRecord(rec);
          // ACK the LIVE text only (history replay never reaches this handler;
          // own messages were rejected above). Pure control traffic: no
          // record, badge, divider or unread state is created by this frame.
          if (session.dcCtrl && session.dcCtrl.readyState === 'open') {
            try { session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-delivery-ack', v: 1, id: msg.id })); } catch (_) {}
          }
        } catch (_) {}
      }

      // Reconcile on a new channel or recovery of an existing one, not on
      // every hello (voice changes also send hello). Never broadcast a list.
      function resetReadSync(session) {
        session.readSyncRequested = false;
        // Records already sent live or acknowledged on this reliable channel
        // need no catch-up. Do not retain evicted records or persist this state.
        session.readSyncCovered = null;
      }
      function resumeChatReads(session) {
        if (!session.readSyncInterrupted || session.dcCtrl?.readyState !== 'open') return false;
        session.readSyncInterrupted = false;
        resetReadSync(session);
        sendChatHello(session, true);
        requestMissingReads(session);
        return true;
      }
      function requestMissingReads(session) {
        if (!session.readSyncReady || session.readSyncRequested || state.chatLoadStatusId ||
            !chatEnhancementFrameCurrent(session) || session.dcCtrl?.readyState !== 'open') return;
        const ids = [];
        for (const rec of state.chatRecords) {
          if (rec.pendingReaders?.includes(session.remotePeerId) && !session.readSyncCovered?.has(rec)) ids.push(rec.id);
        }
        if (ids.length) {
          try { session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-read-request', v: 1, ids })); }
          catch (_) { return; }
        }
        session.readSyncRequested = true;
      }
      function sendChatReadAck(rec) {
        const session = state.peers.get(rec.from);
        if (!chatEnhancementFrameCurrent(session) || session.dcCtrl?.readyState !== 'open') return;
        if (session.readSyncCovered?.has(rec)) return;
        try {
          session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-read-ack', v: 1, id: rec.id }));
          (session.readSyncCovered ??= new WeakSet()).add(rec);
        } catch (_) {}
      }
      function handleChatReadRequest(session, msg) {
        if (!chatEnhancementFrameCurrent(session)) return;
        const ids = new Set(msg.ids);
        for (const rec of state.chatRecords) {
          if (rec.readReceipt === 'read' && rec.from === session.remotePeerId && ids.has(rec.id)) sendChatReadAck(rec);
        }
      }

      // Pending reads belong to the live message, not to a transient connection.
      const chatReadPending = new Map();
      let chatReadShellCovered = false;
      let chatReadRefreshRaf = 0;
      const chatReadObserver = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) scheduleChatReadRefresh();
      }, { threshold: [0, 0.5] });

      function untrackChatReadRecord(rec) {
        const entry = chatReadPending.get(rec.id);
        if (!entry) return;
        chatReadObserver.unobserve(entry.node);
        chatReadPending.delete(rec.id);
      }
      function resetChatReadTracking() {
        chatReadObserver.disconnect();
        chatReadPending.clear();
        cancelAnimationFrame(chatReadRefreshRaf);
        chatReadRefreshRaf = 0;
        chatReadShellCovered = false;
      }
      function scheduleChatReadRefresh() {
        if (!chatReadPending.size || chatReadRefreshRaf) return;
        chatReadRefreshRaf = requestAnimationFrame(() => {
          chatReadRefreshRaf = 0;
          flushChatRead(false);
        });
      }
      function flushChatRead(explicit) {
        if (!chatReadPending.size) return;
        let top, bottom;
        if (!explicit) {
          if (document.visibilityState !== 'visible' || !state.roomUi.shellVisible || chatReadShellCovered ||
              els.chatColumn.inert || !els.chatSearchResults.classList.contains('hidden') ||
              document.querySelector('dialog[open]') || document.body.classList.contains('obs-clean')) return;
          // The actual frame can be hidden before its visibility message arrives.
          if (embedFramed && window.frameElement?.matches('[aria-hidden="true"], [data-covered]')) return;
          const list = els.chatList.getBoundingClientRect();
          top = Math.max(0, list.top);
          bottom = Math.min(innerHeight, list.bottom);
          if (bottom <= top) return;
        }
        let markedRead = false;
        for (const { rec, node } of chatReadPending.values()) {
          if (!explicit) {
            if (!node || !node.isConnected) continue;
            const rect = node.getBoundingClientRect();
            const start = Math.max(top, rect.top), end = Math.min(bottom, rect.bottom);
            // Half of the text, or half of the viewport for very tall messages.
            if (!rect.height || end - start < Math.min(rect.height, bottom - top) / 2) continue;
            const x = rect.left + rect.width / 2, y = (start + end) / 2;
            if (!node.contains(document.elementFromPoint(x, y))) continue;
          }
          untrackChatReadRecord(rec);
          rec.readReceipt = 'read';
          markedRead = true;
          sendChatReadAck(rec);
        }
        if (markedRead) scheduleChatPersist();
      }
      document.addEventListener('visibilitychange', scheduleChatReadRefresh);
      document.addEventListener('fullscreenchange', scheduleChatReadRefresh);
      document.addEventListener('close', scheduleChatReadRefresh, true);
      window.addEventListener('pageshow', scheduleChatReadRefresh);
      window.addEventListener('resize', scheduleChatReadRefresh, { passive: true });

      // ---------- history replay to a newly connected peer ----------
      // Existing members hold a durable 48h local copy (IndexedDB). A
      // newcomer asks every ready peer, collects offers for a bounded
      // window, then pulls from exactly ONE deterministic donor (smallest
      // peerId) — no storms, no duplicates from simultaneous donors. If the
      // donor vanishes mid-replay, the next offer is tried (bounded). If NO
      // old member is online, there is simply no source and nothing loads.
      // Replayed records are appended LOCALLY ONLY: the receiver never
      // re-broadcasts them, so history cannot loop around the room.
      // Cursor limits apply to valid, canonical, unique identities, never to
      // raw positions. Record ids remain case-sensitive; attachment ids use
      // the same alphabet as file-meta and are compared in lowercase.
      function normalizeChatSyncAid(value) {
        return typeof value === 'string' && /^[a-z0-9_]{8,48}$/i.test(value) ? value.toLowerCase() : null;
      }
      function normalizeChatSyncCursor(msg) {
        const collect = (values, limit, normalize) => {
          const ids = new Set();
          if (Array.isArray(values)) for (const value of values) {
            const id = normalize(value);
            if (id) ids.add(id);
            if (ids.size === limit) break;
          }
          return ids;
        };
        return {
          known: collect(msg.known, CHAT_SYNC_MAX_RECORDS * 4,
            (id) => typeof id === 'string' && id && id.length <= 80 ? id : null),
          knownAids: collect(msg.knownAids, CHAT_SYNC_MAX_RECORDS * 4, normalizeChatSyncAid),
          wantAids: collect(msg.wantAids, CHAT_SYNC_MAX_RECORDS * 2, normalizeChatSyncAid),
        };
      }
      // Pure replay plan shared by quotation and delivery. A fixed snapshot
      // and cursor must quote exactly the cards/attachments in these batches.
      function chatSyncReplayPlan(stored, cursor, localExclusions, deletedAids) {
        const excludedIds = new Set(), excludedAids = new Set();
        for (const exclusions of [chatExclusionsFromRoom(stored && stored.exclusions), localExclusions]) {
          if (!exclusions) continue;
          for (const [id, value] of exclusions) {
            excludedIds.add(id);
            const aid = normalizeChatSyncAid(value && value.aid);
            if (aid) excludedAids.add(aid);
          }
        }
        for (const value of deletedAids || []) {
          const aid = normalizeChatSyncAid(value);
          if (aid) excludedAids.add(aid);
        }
        const eligible = (stored && Array.isArray(stored.records) ? stored.records : []).filter((r) => {
          if (!r || typeof r.id !== 'string' || !r.id || r.id.length > 80 || excludedIds.has(r.id)) return false;
          const aid = r.kind === 'file' && r.file ? normalizeChatSyncAid(r.file.aid) : null;
          if (r.kind === 'file' && !aid) return false;
          // Tombstones win before wanted bytes override either known cursor.
          if (aid && excludedAids.has(aid)) return false;
          if (aid && cursor.wantAids.has(aid)) return true;
          return !(aid && cursor.knownAids.has(aid)) && !cursor.known.has(r.id);
        }).sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
        const encoder = new TextEncoder(), records = [], sizes = [];
        for (const { id, from, fromShort, name, text, ts, kind, file, replyTo, reactions, edited } of eligible) {
          // Keep the donor's private receipts out of both sizing and replay.
          const r = { id, from, fromShort, name, text, ts, kind, file, replyTo, reactions, edited };
          const size = encoder.encode(JSON.stringify(r)).length;
          if (size > CHAT_SYNC_BATCH_MAX_BYTES) continue;
          records.push(r); sizes.push(size);
        }
        const start = Math.max(0, records.length - CHAT_SYNC_MAX_RECORDS);
        const retained = start ? records.slice(start) : records;
        const batches = [], fileRecords = [];
        let batch = [], bytes = 0;
        for (let i = 0; i < retained.length; i++) {
          const r = retained[i], size = sizes[start + i];
          if (batch.length && (batch.length === CHAT_SYNC_BATCH_MAX_RECORDS || bytes + size > CHAT_SYNC_BATCH_MAX_BYTES)) {
            batches.push(batch); batch = []; bytes = 0;
          }
          batch.push(r); bytes += size;
          if (r.kind === 'file' && r.file) fileRecords.push(r);
        }
        if (batch.length) batches.push(batch);
        return { records: retained, batches, fileRecords };
      }
      function handleChatSyncRequest(session, msg) {
        try {
          if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          const cursor = normalizeChatSyncCursor(msg);
          const ctx = state.chatRoomCtx;
          if (!ctx) { // nothing retained (fresh profile): an explicit empty offer
            try { session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-sync-offer', rid: msg.rid, count: 0 })); } catch (_) {}
            return;
          }
          // Lock ONCE for the read; the offer send happens after the lock
          // resolves (no nested withChatPersistLock — that deadlocks).
          withChatPersistLock(async () => {
            const db = await openChatDb();
            if (!db) return null;
            const tx = db.transaction(CHAT_IDB_MSGS, 'readonly');
            const bytes = await idbRequest(tx.objectStore(CHAT_IDB_MSGS).get(ctx.fp));
            return bytes ? await decryptChatRecords(ctx, bytes) : null;
          }).then((stored) => {
            const count = chatSyncReplayPlan(stored, cursor, state.chatExclusions, ctx.deletedAids).records.length;
            try { session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-sync-offer', rid: msg.rid, count })); } catch (_) {}
          }).catch(() => {});
        } catch (_) {}
      }
      function handleChatSyncOffer(session, msg) {
        try {
          const syncIn = state.chatSyncIn;
          if (!syncIn || !msg || msg.rid !== syncIn.rid) return;
          if (!session || !isCurrentPeerSession(session)) return;
          if (typeof msg.count !== 'number' || !(msg.count > 0)) {
            if (msg.count === 0) {
              syncIn.offerZero.add(session.remotePeerId); // answered, but not a donor this round
              syncIn.offers.delete(session.remotePeerId);
            }
            return;
          }
          syncIn.offerZero.delete(session.remotePeerId);
          syncIn.offers.set(session.remotePeerId, msg.count);
        } catch (_) {}
      }
      function chatSyncReplayError(stage, cause) {
        const error = new Error('chat history replay failed at ' + stage);
        error.chatSyncStage = stage;
        error.cause = cause;
        return error;
      }
      function chatSyncReplayStop(replay, send) {
        if (send && send.canceled) return 'canceled';
        if (!replay) return 'canceled';
        const session = replay.session;
        if (!session || state.chatSyncOut.get(session.remotePeerId) !== replay) return 'canceled';
        if (state.chatRoomCtx !== replay.ctx || session.detached || !isCurrentPeerSession(session)
          || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return 'disconnected';
        if (Date.now() >= replay.hardDeadline) return 'deadline';
        return null;
      }
      function chatSyncReplayRetryable(stage) {
        return stage !== 'pack';
      }
      function logChatSyncReplayFailure(replay, error) {
        const stage = error && error.chatSyncStage || 'replay';
        const stop = chatSyncReplayStop(replay);
        if (stop === 'canceled' || stop === 'disconnected') return;
        const detail = error && error.cause || error;
        console.warn('chat history replay failed', {
          rid: replay && replay.rid || '',
          peerId: replay && replay.session && replay.session.remotePeerId || '',
          stage,
          retryable: chatSyncReplayRetryable(stage),
          error: detail && { name: detail.name || 'Error', message: detail.message || String(detail) },
        });
      }
      function handleChatSyncPull(session, msg) {
        let replay = null;
        try {
          if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          const ctx = state.chatRoomCtx;
          if (!ctx) return;
          const cursor = normalizeChatSyncCursor(msg);
          const sessionKey = session.remotePeerId;
          if (state.chatSyncOut.has(sessionKey)) return; // one replay per requester
          replay = { session, ctx, rid: msg.rid, hardDeadline: Date.now() + 5 * 60 * 1000 };
          state.chatSyncOut.set(sessionKey, replay);
          // IMPORTANT: the read below takes the persist chain lock ONCE and
          // the replay sends happen AFTER it resolves. Never await a nested
          // withChatPersistLock inside the locked task (the lock is a promise
          // chain; nesting deadlocks).
          withChatPersistLock(async () => {
            try {
              const db = await openChatDb();
              if (!db) throw new Error('chat database unavailable');
              const tx = db.transaction(CHAT_IDB_MSGS, 'readonly');
              const bytes = await idbRequest(tx.objectStore(CHAT_IDB_MSGS).get(ctx.fp));
              return bytes ? await decryptChatRecords(ctx, bytes) : null;
            } catch (error) {
              throw chatSyncReplayError('storage-read', error);
            }
          }).then(async (stored) => {
            if (!stored || !Array.isArray(stored.records)) return;
            if (state.chatSyncOut.get(sessionKey) !== replay) return;
            // The lock chain is ASYNC: a rebind between pull arrival and
            // this resolution replaces the binding in state.peers, and the
            // batch-send guards below would fail silently on the stale
            // closure (proven by the frame trace: the pull arrived, no
            // batch left). Re-resolve to the live binding — the ctrl
            // CHANNEL (dc) is the transport and still open; the replay
            // must continue on it regardless of which session object owns
            // it. Re-check liveness by channel, not by session identity.
            if (!isCurrentPeerSession(session)) {
              const live = !session.detached && state.peers.get(session.remotePeerId);
              if (live && live.dcCtrl === session.dcCtrl && live.dcCtrl && live.dcCtrl.readyState === 'open') {
                session = live;
                replay.session = live;
              } else if (live && live.dcCtrl && live.dcCtrl.readyState === 'open') {
                // The live binding adopted a DIFFERENT channel: the old one
                // is a zombie — the replay cannot continue on it.
                return;
              } else {
                // No live binding with an open channel: the transport died.
                return;
              }
            }
            // Qualification, retention and byte-batching are identical to the
            // offer plan; files are sent only for cards actually in a batch.
            let plan;
            try {
              plan = chatSyncReplayPlan(stored, cursor, state.chatExclusions, ctx.deletedAids);
            } catch (error) {
              throw chatSyncReplayError('pack', error);
            }
            const { batches, fileRecords: fileRecs } = plan;
            // Empty plan (known increased between offer and pull): without
            // this the requester would sit in its replay session until the
            // watchdog — an explicit empty done frame settles it instantly.
            if (!batches.length && !fileRecs.length) {
              if (state.chatSyncOut.get(sessionKey) !== replay) return;
              try {
                session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-history', rid: msg.rid, batch: [], done: true }));
              } catch (error) {
                throw chatSyncReplayError('send-history', error);
              }
              return;
            }
            for (let i = 0; i < batches.length; i++) {
              if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open'
                || state.chatSyncOut.get(sessionKey) !== replay) return;
              try {
                session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-history', rid: msg.rid, batch: batches[i], done: i === batches.length - 1 && fileRecs.length === 0 }));
              } catch (error) {
                throw chatSyncReplayError('send-history', error);
              }
            }
            await sendChatHistoryAttachments(session, ctx, fileRecs, msg.rid);
            if (fileRecs.length && isCurrentPeerSession(session) && session.dcCtrl && session.dcCtrl.readyState === 'open'
              && state.chatSyncOut.get(sessionKey) === replay) {
              try {
                session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-history', rid: msg.rid, batch: [], done: true }));
              } catch (error) {
                throw chatSyncReplayError('send-history', error);
              }
            }
          }).catch((error) => {
            logChatSyncReplayFailure(replay, error);
          }).finally(() => {
            if (state.chatSyncOut.get(sessionKey) === replay) state.chatSyncOut.delete(sessionKey);
          });
        } catch (error) {
          if (replay) {
            logChatSyncReplayFailure(replay, error);
            if (state.chatSyncOut.get(replay.session.remotePeerId) === replay) state.chatSyncOut.delete(replay.session.remotePeerId);
          } else console.warn('chat history replay failed', {
            rid: msg && msg.rid || '', peerId: session && session.remotePeerId || '',
            stage: 'setup', retryable: true,
            error: error && { name: error.name || 'Error', message: error.message || String(error) },
          });
        }
      }
      function handleChatHistoryBatch(session, msg) {
        try {
          const syncIn = state.chatSyncIn;
          if (!syncIn || !msg || msg.rid !== syncIn.rid || !session || session.remotePeerId !== syncIn.donorPeerId) return;
          // Only the donor's CURRENT live session may replay: a stale or
          // rebound ctrl channel must not push history into this member.
          if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          if (syncIn.doneReceived) return;
          const batchBytes = new TextEncoder().encode(JSON.stringify(msg.batch)).length;
          if (batchBytes > CHAT_SYNC_BATCH_MAX_BYTES + CHAT_SYNC_BATCH_MAX_RECORDS + 2 ||
              syncIn.recordCount + msg.batch.length > CHAT_SYNC_MAX_RECORDS ||
              syncIn.batchBytes + batchBytes > CHAT_SYNC_MAX_RECORDS * CHAT_SYNC_BATCH_MAX_BYTES) return;
          syncIn.recordCount += msg.batch.length;
          syncIn.batchBytes += batchBytes;
          if (Date.now() > syncIn.hardDeadline) { endChatSyncIn('expired'); return; } // bounded replay window
          // Bounded ingestion: at most CHAT_SYNC_BATCH_MAX_RECORDS new
          // records per batch, and the live set stays capped by the same
          // retention ceiling appendChatRecord already enforces.
          let batchPersisted = false;
          for (const raw of msg.batch) {
            const rec = sanitizeStoredChatRecord(raw, false);
            if (!rec || chatRecordExcluded(rec) || syncIn.seen.has(rec.id)) continue;
            // A first request may want evicted bytes AND unseen history.
            // wantAids overrides known identities; it is not an allowlist.
            // Two donors replaying the same attachment produce DIFFERENT
            // local record ids but the SAME durable aid; dedup file records
            // by aid so the newcomer keeps exactly one card per file.
            if (rec.kind === 'file' && rec.file && rec.file.aid) {
              // Dedup across replay sessions AND against this member's own
              // live card: a live-received file card carries a receiver-local
              // record id the donor cannot know, so the durable aid is the
              // only global key. Skip the record entirely — UNLESS this is a
              // wantAids retry for THAT aid: the existing card may point at
              // a FAILED/missing-bytes transfer (donor died mid-send), and
              // the retried record + bytes must flow so the card can be
              // repointed to fresh, complete bytes. (The seenAid guard only
              // protects against a second FULL copy inside one round.)
              const wanted = syncIn.wantAids && syncIn.wantAids.has(rec.file.aid);
              const existingCard = state.chatRecords.find((r) => r.kind === 'file' && r.file && r.file.aid === rec.file.aid);
              if (existingCard) {
                const prevT = existingCard.file.transferId && state.transfers.get(existingCard.file.transferId);
                if (!prevT || !prevT.done || (wanted && !chatAttachmentTransferHasBytes(prevT))) {
                  if (!wanted) continue; // no retry requested: keep the existing card
                  // Wanted retry with missing bytes: reuse the ONE existing
                  // card and track a fresh unresolved placeholder (or the
                  // already-active replacement transfer). Never append a
                  // second card for the same durable aid.
                  syncIn.seen.add(rec.id);
                  const holder = ensureHistoryRetryPlaceholder(existingCard, rec);
                  if (holder) {
                    batchPersisted = true;
                    renderTransfers();
                    refreshChatFileCards();
                  }
                  continue;
                }
                continue; // genuinely complete: never re-replay
              }
              if (!wanted && syncIn.seenAid.has(rec.file.aid)) continue;
              syncIn.seenAid.add(rec.file.aid);
            }
            syncIn.seen.add(rec.id);
            const restored = restoreChatRecordForLocal(rec);
            if (restored) {
              // The placeholder is the ONLY settle watch item a failover
              // retry tracks; drop it silently when the card cannot exist
              // locally (tombstoned / already known / over cap) — never let
              // a dead placeholder pin the replay session or a retry.
              if (chatRecordExcluded(restored) || state.chatSeen.has(restored.id)) {
                const phTid = restored.file && restored.file.transferId;
                if (phTid && state.transfers.get(phTid) && state.transfers.get(phTid).histAwait) state.transfers.delete(phTid);
                if (syncIn.pendingHistIds) syncIn.pendingHistIds = syncIn.pendingHistIds.filter((tid) => tid !== phTid);
              }
              if (!appendChatRecord(restored)) {
                // Record rejected at intake (excluded/seen): the placeholder
                // it was created for must go too — it will never settle.
                const phTid = restored.file && restored.file.transferId;
                if (phTid && state.transfers.get(phTid) && state.transfers.get(phTid).histAwait) state.transfers.delete(phTid);
                if (syncIn.pendingHistIds) syncIn.pendingHistIds = syncIn.pendingHistIds.filter((tid) => tid !== phTid);
              }
              else batchPersisted = true;
            }
          }
          // ONE persist per batch (not per record): the loop above only
          // mutates in-memory state; a single coalesced write commits it.
          if (batchPersisted) scheduleChatPersist();
          if (msg.done === true) {
            // Text/meta replay complete — but historical attachment BYTES may
            // still be in flight over filePc. The replay session stays open
            // (blocking further sync requests) until every expected history
            // attachment is done/failed locally; see historySyncBytesSettled.
            syncIn.doneReceived = true;
            setChatStatus('chat.sync.done');
          }
          // The donor proved liveness with this batch; restart the silence
          // measurement so a slow donor is not cut off mid-replay.
          if (historySyncBytesSettled(syncIn)) endChatSyncIn('settled');
          else if (batchPersisted || msg.done === true) armChatSyncSilence(syncIn);
        } catch (_) {}
      }
      // A replay session ends only when its donor's text/meta replay is done
      // AND every historical attachment transfer it registered has settled
      // (done or failed) locally. Until then further chat-sync-requests are
      // suppressed (the per-room guard state.chatSyncIn), so a second peer's
      // ctrl-open callback cannot start a duplicate replay.
      function historySyncBytesSettled(syncIn) {
        if (!syncIn || !syncIn.doneReceived || (syncIn.persistPending || 0) > 0) return false;
        for (const tid of syncIn.pendingHistIds || []) {
          const t = state.transfers.get(tid);
          if (t && !t.done && !t.failed) return false;
        }
        return true;
      }
      // A completed replay that LEFT an unresolved histAwait placeholder
      // behind (its donor's done arrived before any transfer settled).
      // Such a placeholder keeps a once-per-session-pair sync guard closed
      // forever — treat an end on this condition as an expiry so the
      // honest-failed + bounded-retry path in endChatSyncIn applies.
      function historySyncPlaceholderUnresolved(syncIn) {
        if (!syncIn || !syncIn.doneReceived) return false;
        for (const tid of syncIn.pendingHistIds || []) {
          const t = state.transfers.get(tid);
          if (t && !t.done && !t.failed && t.histAwait) return true;
        }
        return false;
      }
      // Explicit clear only: ask the selected donor to stop the exact replay
      // it is currently serving us, and wait for its exact-rid ACK briefly.
      // Non-clear termination never waits. A send failure resolves at once.
      function sendChatSyncCancel(syncIn) {
        if (!syncIn || !syncIn.donorPeerId || typeof syncIn.rid !== 'string' || syncIn.rid.length !== 32) return null;
        const se = state.peers.get(syncIn.donorPeerId);
        if (!se || !se.dcCtrl || se.dcCtrl.readyState !== 'open') return null;
        const rid = syncIn.rid;
        return new Promise((resolve) => {
          const entry = { rid, peerId: se.remotePeerId, timer: null, resolve };
          state.chatSyncCancelAcks.set(rid, entry);
          entry.timer = setTimeout(() => {
            if (state.chatSyncCancelAcks.get(rid) === entry) state.chatSyncCancelAcks.delete(rid);
            resolve(false);
          }, CHAT_SYNC_CANCEL_ACK_MS);
          try {
            se.dcCtrl.send(encodeCtrlFrame({ type: 'chat-sync-cancel', rid }));
          } catch (_) {
            clearTimeout(entry.timer);
            if (state.chatSyncCancelAcks.get(rid) === entry) state.chatSyncCancelAcks.delete(rid);
            resolve(false);
          }
        });
      }
      function handleChatSyncCancel(session, msg) {
        try {
          if (!isCurrentPeerSession(session) || !msg || typeof msg.rid !== 'string' || msg.rid.length !== 32) return;
          if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          const replay = state.chatSyncOut.get(session.remotePeerId);
          if (!replay || replay.rid !== msg.rid) return;
          if (!replay.session || replay.session.remotePeerId !== session.remotePeerId
            || replay.session.dcCtrl !== session.dcCtrl) return;
          cancelChatSyncReplay(replay);
          try { session.dcCtrl.send(encodeCtrlFrame({ type: 'chat-sync-cancel-ack', rid: msg.rid })); } catch (_) {}
        } catch (_) {}
      }
      function abortChatSyncCancelWaits() {
        for (const [rid, entry] of state.chatSyncCancelAcks) {
          clearTimeout(entry.timer);
          state.chatSyncCancelAcks.delete(rid);
          try { entry.resolve(false); } catch (_) {}
        }
      }
      function handleChatSyncCancelAck(session, msg) {
        try {
          if (!isCurrentPeerSession(session) || !msg || typeof msg.rid !== 'string') return;
          const entry = state.chatSyncCancelAcks.get(msg.rid);
          if (!entry || entry.peerId !== session.remotePeerId) return;
          clearTimeout(entry.timer);
          state.chatSyncCancelAcks.delete(msg.rid);
          entry.resolve(true);
        } catch (_) {}
      }
      function retireReplayReceive(tObj) {
        if (!tObj) return;
        clearReceiveInactivity(tObj);
        tObj.chunks = [];
        for (const se of state.peers.values()) {
          if (se.incomingFiles && se.incomingFiles.get(tObj.seq) === tObj) se.incomingFiles.delete(tObj.seq);
        }
      }
      // Single close point for an incoming replay session. `reason` is
      // 'expired' (donor's bounded window passed with unresolved
      // placeholders), 'settled' (every expected attachment done/failed),
      // or 'clear' (room leave / history clear / session teardown —
      // no retry there: the records are going away anyway).
      function endChatSyncIn(reason, opts) {
        const syncIn = state.chatSyncIn;
        if (!syncIn) return;
        const cancelWait = reason === 'clear' && (!opts || opts.notifyCancel !== false)
          ? sendChatSyncCancel(syncIn) : null;
        state.chatSyncIn = null;
        if (syncIn.timer) { clearTimeout(syncIn.timer); }
        if (syncIn.silenceTimer) { clearTimeout(syncIn.silenceTimer); syncIn.silenceTimer = null; }
        // A replay that ended settled BUT left an unresolved histAwait
        // placeholder behaves exactly like an expiry: mark it failed
        // honestly and retry with the next donor once. The same applies
        // when every pending item IS settled but one or more settled as
        // FAILED (bytes never existed locally): without this the session
        // closes 'settled' with failed attachments and no failover.
        if (reason === 'settled' && (historySyncPlaceholderUnresolved(syncIn) || (syncIn.pendingHistIds || []).some((tid) => (state.transfers.get(tid) || {}).failed))) reason = 'expired';
        // Expiry (or a donor that finished its META replay while one or more
        // attachment placeholders stayed unresolved): mark each unresolved
        // placeholder honestly FAILED (its bytes never existed locally — no
        // fake Done), refresh the affected cards, then allow ONE bounded
        // retry with a NEW donor. triedDonors makes the deterministic donor
        // pick skip the peer that already failed this record set.
        if (reason === 'expired') {
          const unresolved = [];
          for (const tid of syncIn.pendingHistIds || []) {
            const t = state.transfers.get(tid);
            if (!t || t.done) continue;
            // Collect BOTH orders: not-yet-failed placeholders are marked
            // failed here; ALREADY-failed ones (failIncomingFiles ran
            // first — the ctrl-onclose path ends the session before
            // settling) still carry histAid and MUST join needsBytes,
            // otherwise unresolved.length === 0 and the wantAids retry
            // never fires. A completed transfer is never re-collected.
            if (!t.failed) {
              t.failed = true;
              t.histAwait = false;
            }
            retireReplayReceive(t);
            if (t.histAid) unresolved.push(t);
          }
          // The donor's OWN transfer row (dir recv, real byte transfer) also
          // goes with its session: without this the failed row lingers as a
          // stuck percentage in the transfer list.
          for (const t of state.transfers.values()) {
            if (t.dir === 'recv' && t.histAid && !t.done && !t.failed && !t.histAwait) {
              t.failed = true;
              retireReplayReceive(t);
              unresolved.push(t);
            }
          }
          if (unresolved.length) renderTransfers();
          refreshChatFileCards();
          if (unresolved.length && state.chatRoomCtx && (syncIn.attempt || 0) + 1 < CHAT_SYNC_MAX_ATTEMPTS) {
            const tried = new Set(syncIn.triedDonors || []);
            if (syncIn.donorPeerId) tried.add(syncIn.donorPeerId);
            // Failover re-runs the full offer round: only peers still in the
            // room can answer, and a fresh offer proves a candidate holds
            // retained history (a prior zero offer is never re-tried; a peer
            // who left is gone). The retry carries the missing aids so the
            // next donor replays ONLY those records, card + bytes.
            const needsBytes = new Set(unresolved.map((t) => t.histAid).filter(Boolean));
            const ctx = state.chatRoomCtx, generation = ctx.clearGeneration;
            setTimeout(() => {
              if (state.chatSyncIn || state.chatRoomCtx !== ctx || generation !== ctx.clearGeneration) return;
              try {
                requestChatHistoryFromPeers({
                  attempt: (syncIn.attempt || 0) + 1,
                  known: syncIn.known,
                  knownAids: syncIn.knownAids,
                  triedDonors: tried,
                  wantAids: needsBytes,
                });
              } catch (_) {}
            }, CHAT_SYNC_RETRY_DELAY_MS);
          }
        }
        return cancelWait;
      }
      // Ingest one replayed record: keep the donor's durable identity
      // (senderPeerId, aid) and adopt the transfer-local id only for DOM.
      // A wanted failover retry must reuse the existing card, not append a
      // second card for the same durable aid. Reuse an active bytes transfer
      // when one exists; otherwise replace a failed/metadata-only placeholder
      // with a fresh histAwait placeholder and move the pending watch to it.
      function ensureHistoryRetryPlaceholder(existingCard, rec) {
        try {
          if (!existingCard || !rec || rec.kind !== 'file' || !rec.file) return null;
          const aid = typeof rec.file.aid === 'string' ? rec.file.aid : '';
          if (!aid) return null;
          const prevTid = existingCard.file.transferId;
          const prev = prevTid && state.transfers.get(prevTid);
          if (prev && !prev.done && !prev.failed && !prev.histAwait) {
            if (state.chatSyncIn) {
              const pend = (state.chatSyncIn.pendingHistIds = state.chatSyncIn.pendingHistIds || []);
              if (!pend.includes(prev.id)) pend.push(prev.id);
            }
            return prev;
          }
          const name = sanitizeIncomingFileName(rec.file.name);
          const size = Number(rec.file.size);
          const mime = sanitizeIncomingMime(rec.file.mime);
          if (!name || !Number.isSafeInteger(size) || size < 0) return null;
          const tObj = {
            id: 'h_' + randomString(12),
            seq: 0,
            name,
            size,
            mime,
            totalChunks: 0,
            dir: 'recv',
            received: 0,
            chunks: [],
            startedAt: performance.now(),
            done: false,
            blobUrl: null,
            histAid: aid,
            histFrom: rec.from || '',
            histRecId: rec.id,
            histAwait: true
          };
          state.transfers.set(tObj.id, tObj);
          if (state.chatSyncIn) {
            const pend = (state.chatSyncIn.pendingHistIds = state.chatSyncIn.pendingHistIds || []);
            if (prevTid) {
              const at = pend.indexOf(prevTid);
              if (at >= 0) pend.splice(at, 1);
            }
            if (!pend.includes(tObj.id)) pend.push(tObj.id);
          }
          bindChatRecordTransferId(existingCard, tObj.id);
          existingCard.file.name = name;
          existingCard.file.size = size;
          existingCard.file.mime = mime;
          if (prev && prev.id !== tObj.id && (prev.histAwait || (prev.failed && prev.histAid)
            || (prev.done && !chatAttachmentTransferHasBytes(prev)))) {
            cleanupReplacedHistoryTransfer(prev);
          }
          return tObj;
        } catch (_) { return null; }
      }
      function restoreChatRecordForLocal(rec) {
        try {
          if (rec.kind !== 'file' || !rec.file) {
            return {
              id: rec.id, from: rec.from, fromShort: rec.fromShort || chatPeerShort(rec.from),
              name: rec.name, text: rec.text, ts: rec.ts, kind: 'text',
              file: null, replyTo: sanitizeChatReplyTo(rec.replyTo),
              mine: false, read: true, // replayed records are never the local user's own messages
            };
          }
          const aid = rec.file.aid || '';
          if (!aid) return null;
          const meta = {
            aid,
            name: sanitizeIncomingFileName(rec.file.name),
            size: Number(rec.file.size),
            mime: sanitizeIncomingMime(rec.file.mime),
          };
          if (!meta.name || !Number.isSafeInteger(meta.size) || meta.size < 0) return null;
          const tObj = {
            id: 'h_' + randomString(12),
            seq: 0,
            name: meta.name,
            size: meta.size,
            mime: meta.mime,
            totalChunks: 0,
            dir: 'recv',
            received: 0,
            chunks: [],
            startedAt: performance.now(),
            done: false,
            blobUrl: null,
            histAid: aid, // durable attachment id; donor re-sends bytes over filePc
            histFrom: rec.from || '',
            histRecId: rec.id, // durable record id; cleanup key for a failed placeholder
            histAwait: true // placeholder: bytes still expected from a donor
          };
          state.transfers.set(tObj.id, tObj);
          if (state.chatSyncIn) {
            const pend = (state.chatSyncIn.pendingHistIds = state.chatSyncIn.pendingHistIds || []);
            if (!pend.includes(tObj.id)) pend.push(tObj.id);
          }
          return {
            id: rec.id, from: rec.from, fromShort: rec.fromShort || chatPeerShort(rec.from),
            name: rec.name, text: rec.text || '', ts: rec.ts, kind: 'file',
            file: { transferId: tObj.id, aid, name: meta.name, size: meta.size, mime: meta.mime },
            replyTo: sanitizeChatReplyTo(rec.replyTo),
            mine: false, read: true, // replayed records are never the local user's own messages
          };
        } catch (_) { return null; }
      }
      // Ask every ready chat peer for retained history. A member with partial
      // history also asks: the request carries a cursor (known record ids +
      // local exclusions, capped) so the donor only sends what is missing —
      // this is how records missed while offline get backfilled. `retry`
      // carries the bounded attempt counter and cursor across retries; a
      // fresh request starts at attempt 0.
      // Idempotent history-request trigger. The ctrl-open and chat-hello
      // paths only fire when state.chatRoomCtx is already set, but the ctx
      // is assigned at the END of loadChatForRoom (startup prune + IDB
      // decrypt + legacy migration) — a peer's ctrl can beat it, in which
      // case BOTH paths silently skipped and nothing ever re-fires (the
      // observed late-joiner hole). Call this once the room load has
      // completed: it fires exactly when the run/room still matches, at
      // least one open chat-capable peer has not yet been asked, and no
      // replay session is in flight — then marks the eligible peers asked
      // so concurrent ctrl-open callbacks cannot start duplicate rounds.
      function maybeRequestChatHistory() {
        const ctx = state.chatRoomCtx;
        if (state.mode === 'home' || !state.roomId || !ctx || ctx.loading) return;
        if (state.chatSyncIn && !historySyncBytesSettled(state.chatSyncIn)) return;
        let eligible = false;
        state.peers.forEach((session) => {
          if (session.dcCtrl && session.dcCtrl.readyState === 'open' && session.chatCapable === true
            && !session.chatSyncRequested) {
            session.chatSyncRequested = true;
            eligible = true;
          }
        });
        if (eligible) requestChatHistoryFromPeers();
      }
      async function requestChatHistoryFromPeers(retry) {
        if (state.mode === 'home' || !state.roomId) return;
        const ctx = state.chatRoomCtx;
        if (!ctx || ctx.loading) return;
        const rid = randomString(32);
        const attempt = (retry && Number.isSafeInteger(retry.attempt)) ? retry.attempt : 0;
        if (attempt >= CHAT_SYNC_MAX_ATTEMPTS) { setChatStatus('chat.sync.none'); return; }
        // Reserve this round before probing IDB so concurrent ctrl-open /
        // hello callbacks cannot launch overlapping requests. A clear, leave
        // or replacement round invalidates the probe before it sends frames.
        const syncIn = {
          rid, attempt, known: [], knownAids: [], triedDonors: (retry && retry.triedDonors) || new Set(), offers: new Map(),
          recordCount: 0, batchBytes: 0, seen: new Set(), seenAid: new Set(), donorPeerId: null, offerZero: new Set(),
          timer: null, silenceTimer: null, pickExt: 0, wantAids: null,
        };
        state.chatSyncIn = syncIn;
        const aids = Array.from(new Set(state.chatRecords.slice(-CHAT_SYNC_MAX_RECORDS)
          .filter((r) => r.kind === 'file' && r.file?.aid && !chatRecordExcluded(r))
          .map((r) => r.file.aid)));
        const durableAids = await chatAttachmentByteAids(ctx, aids);
        if (state.chatSyncIn !== syncIn || state.chatRoomCtx !== ctx) return;
        // Cursor: the accepted durable record ids (text AND completed file
        // meta — the donor replays a file's card from the ctrl batch, so its
        // record id is what `known` must cover) plus the local tombstone ids.
        // Recomputed on every retry: a failover request must carry everything
        // this member has since accepted, not the first attempt's snapshot —
        // a stale cursor would re-send already-replayed records and duplicate
        // cards under a second donor's local ids (dedup is by OUR ids only).
        const excl = state.chatExclusions;
        const known = Array.from(new Set([
          ...state.chatRecords.slice(-CHAT_SYNC_MAX_RECORDS).map((r) => r.id),
          ...(excl ? Array.from(excl.keys()).slice(-CHAT_SYNC_MAX_RECORDS) : []),
        ])).slice(0, CHAT_SYNC_MAX_RECORDS * 2);
        // Bytes can be evicted independently of cards (including by another
        // room). Recompute from the download probe, not transfer-table absence
        // or record identity. Missing aids override BOTH cursors on the first
        // request as well as failover, preserving the original card id.
        const held = new Set();
        const wanted = new Set();
        for (const value of retry && retry.wantAids || []) {
          const aid = normalizeChatSyncAid(value);
          if (aid) wanted.add(aid);
        }
        for (const rec of state.chatRecords.slice(-CHAT_SYNC_MAX_RECORDS)) {
          if (rec.kind !== 'file' || !rec.file?.aid || chatRecordExcluded(rec)) continue;
          const aid = normalizeChatSyncAid(rec.file.aid);
          if (!aid) continue;
          if (chatAttachmentLocallyOwned(ctx, rec, durableAids)) {
            held.add(aid);
            wanted.delete(aid);
          } else {
            wanted.add(aid);
          }
        }
        // Deletion wins even over explicitly carried retry targets. These
        // aids remain exclusions in knownAids, never recovery requests.
        for (const value of excl?.values() || []) {
          const aid = normalizeChatSyncAid(value && value.aid);
          if (aid) held.add(aid);
        }
        for (const aid of held) wanted.delete(aid);
        for (const value of ctx.deletedAids || []) wanted.delete(normalizeChatSyncAid(value));
        const cursor = normalizeChatSyncCursor({ knownAids: Array.from(held), wantAids: Array.from(wanted) });
        const knownAids = Array.from(cursor.knownAids).slice(0, CHAT_SYNC_MAX_RECORDS * 2);
        const wantAids = cursor.wantAids.size ? cursor.wantAids : null;
        Object.assign(syncIn, { known, knownAids, wantAids });
        syncIn.timer = setTimeout(() => pickChatSyncDonor(), CHAT_SYNC_OFFER_WINDOW_MS);
        for (const se of openCtrlSessions()) {
          try { se.dcCtrl.send(encodeCtrlFrame({ type: 'chat-sync-request', v: 1, rid, known, knownAids, wantAids: wantAids ? Array.from(wantAids) : undefined })); } catch (_) {}
        }
      }
      function pickChatSyncDonor() {
        const syncIn = state.chatSyncIn;
        if (!syncIn) return;
        clearTimeout(syncIn.timer);
        syncIn.timer = null;
        const candidates = Array.from(syncIn.offers.entries())
          .filter(([pid]) => state.peers.has(pid) && !(syncIn.triedDonors && syncIn.triedDonors.has(pid)))
          .sort((a, b) => a[0] < b[0] ? -1 : 1);
        // One-shot pick extension: the deterministic choice is the smallest
        // peerId among eligible donors, but a candidate whose offer is stuck
        // behind the shared persist lock (IDB read + room decrypt + prune)
        // can miss the fixed window — picking a larger peerId that answered
        // early would silently break the documented ordering. If some
        // currently-open, untried ctrl session has answered NEITHER with an
        // offer NOR an explicit zero, wait ONE more window (total pick ≤ 2×
        // CHAT_SYNC_OFFER_WINDOW_MS, bounded) before falling back to the
        // candidates that did answer. After the extension the visible
        // candidates win as before (an answer that never comes must not
        // block the pull indefinitely).
        if (candidates.length && !syncIn.pickExt) {
          const answered = new Set([...syncIn.offers.keys(), ...syncIn.offerZero.keys()]);
          const silent = openCtrlSessions()
            .map((se) => se.remotePeerId)
            .filter((pid) => state.peers.has(pid)
              && !(syncIn.triedDonors && syncIn.triedDonors.has(pid))
              && !answered.has(pid));
          if (silent.length) {
            syncIn.pickExt = 1;
            syncIn.timer = setTimeout(() => pickChatSyncDonor(), CHAT_SYNC_OFFER_WINDOW_MS);
            return;
          }
        }
        if (!candidates.length) {
          // No positive source is usable this round. Explicit zeros are
          // answered/empty (never pull them); silence is not an empty offer;
          // a positive provider that left is no longer a candidate. All can
          // change on reconnect or a pending local write, so re-request only
          // within the existing three-attempt budget, including empty rooms.
          endChatSyncIn('expired');
          if ((syncIn.attempt || 0) + 1 >= CHAT_SYNC_MAX_ATTEMPTS) {
            setChatStatus('chat.sync.none');
            return;
          }
          // Retry with a carried, bounded attempt counter: a donor may have
          // left between offer and pull; each retry re-requests once. This
          // loop is strictly finite (attempt increments per retry).
          requestChatHistoryFromPeers({ attempt: (syncIn.attempt || 0) + 1, known: syncIn.known, knownAids: syncIn.knownAids, wantAids: syncIn.wantAids });
          return;
        }
        const [donor] = candidates[0];
        syncIn.donorPeerId = donor;
        syncIn.hardDeadline = Date.now() + 5 * 60 * 1000;
        const se = state.peers.get(donor);
        if (!se || !se.dcCtrl || se.dcCtrl.readyState !== 'open') {
          syncIn.offers.delete(donor);
          pickChatSyncDonor();
          return;
        }
        // Progress-aware silence watchdog: expiresAt only bounds the window
        // and is checked when a batch ARRIVES — a donor that vanished silently
        // after the pull (no further packets) would otherwise leave the replay
        // session open until every attachment timer fired, or forever when no
        // attachment is in flight. Armed when the pull goes out; every
        // accepted record, every arriving chunk and every donor-side settle
        // (done/failed/abort) re-arms it. Large transfers keep re-arming by
        // streaming, so genuinely progressing replays are never cut off.
        try { se.dcCtrl.send(encodeCtrlFrame({ type: 'chat-sync-pull', v: 1, rid: syncIn.rid, known: syncIn.known, knownAids: syncIn.knownAids, wantAids: syncIn.wantAids ? Array.from(syncIn.wantAids) : undefined })); } catch (_) {}
        armChatSyncSilence(syncIn);
      }
      // Progress-aware replay watchdog. Fires only when the CURRENT donor
      // sent NOTHING for CHAT_SYNC_EXPIRY_MS — no batches, no chunks, no
      // settle. Every packet re-arms it, so genuinely streaming replays are
      // never cut off; a donor that went silent with an open channel (hung
      // tab, dead process ICE has not yet noticed) is bounded here, and a
      // donor whose session died outright is bounded faster via cleanupPeer.
      function armChatSyncSilence(syncIn) {
        if (!syncIn || syncIn !== state.chatSyncIn || !syncIn.donorPeerId) return;
        syncIn.silenceDeadline = Math.min(syncIn.hardDeadline, Date.now() + CHAT_SYNC_EXPIRY_MS);
        if (syncIn.silenceTimer) return;
        const check = () => {
          if (state.chatSyncIn !== syncIn) return;
          let remaining = syncIn.silenceDeadline - Date.now();
          // A historical attachment may spend time committing its bytes
          // before it can ACK. Hold the replay open within its hard bound
          // while that persistence is pending; normal progress tracking
          // resumes when settlement re-arms the timer.
          if (remaining <= 0 && (syncIn.persistPending || 0) > 0 && Date.now() < syncIn.hardDeadline) {
            syncIn.silenceDeadline = Math.min(syncIn.hardDeadline, Date.now() + CHAT_SYNC_EXPIRY_MS);
            remaining = syncIn.silenceDeadline - Date.now();
          }
          if (remaining > 0) syncIn.silenceTimer = setTimeout(check, remaining);
          else endChatSyncIn('expired');
        };
        syncIn.silenceTimer = setTimeout(check, Math.max(0, syncIn.silenceDeadline - Date.now()));
      }
      // Probe every card once before waiting: a pruned row must not delay a
      // later retained file. Only active transfers/writes enter the deferred
      // queue, whose polling budget is shared by the WHOLE batch (not per aid).
      async function sendChatHistoryAttachments(session, ctx, records, rid) {
        const replay = state.chatSyncOut.get(session.remotePeerId);
        if (!replay || replay.rid !== rid || replay.session !== session) return;
        return enqueueChatHistSend(async (send) => {
          const live = () => state.chatSyncOut.get(session.remotePeerId) === replay
            && state.chatRoomCtx === ctx && isCurrentPeerSession(session)
            && session.dcCtrl && session.dcCtrl.readyState === 'open'
            && Date.now() < replay.hardDeadline;
          const pending = [];
          for (const rec of records) {
            if (!live()) return;
            let stored;
            try {
              stored = await waitChatAttachmentBytes(ctx, rec.file.aid, session, live, replay.hardDeadline, send);
            } catch (error) {
              throw chatSyncReplayError('attachment-read', error);
            }
            if (!live()) return;
            if (stored) await sendChatHistoryAttachment(session, ctx, rec, rid, stored, send);
            else if (chatAttachmentBytesPending(ctx, rec.file.aid)) pending.push(rec);
          }
          const deadline = Math.min(replay.hardDeadline, Date.now() + CHAT_BYTES_WAIT_MS);
          while (pending.length && live() && Date.now() < deadline) {
            await waitChatHistSend(send, Math.min(CHAT_BYTES_POLL_MS, deadline - Date.now()));
            for (let i = 0; i < pending.length;) {
              if (!live()) return;
              const rec = pending[i];
              // Read once more even when the writer just settled: its row may
              // have committed since the previous probe cleared the write flag.
              let stored;
              try {
                stored = await waitChatAttachmentBytes(ctx, rec.file.aid, session, live, deadline, send);
              } catch (error) {
                throw chatSyncReplayError('attachment-read', error);
              }
              if (!live()) return;
              if (stored) await sendChatHistoryAttachment(session, ctx, rec, rid, stored, send);
              else if (chatAttachmentBytesPending(ctx, rec.file.aid) && Date.now() < deadline) { i++; continue; }
              pending.splice(i, 1);
            }
          }
        }, replay);
      }
      function chatAttachmentBytesPending(ctx, aid) {
        if (ctx.pendingAttachmentWrites?.has(aid)) return true;
        for (const item of state.transfers.values()) {
          if (item.chatCtx === ctx && (item.chatAid === aid || item.histAid === aid)
            && !item.failed && !item.done && !item.histAwait) return true;
        }
        return false;
      }
      // Donor: replay one retained attachment through the established filePc
      // machinery (same accept/assemble path as a live chat file — never
      // JSON/base64 on ctrl). The donor's file-meta carries the durable aid
      // so the newcomer links the bytes to the replayed card.
      async function sendChatHistoryAttachment(session, ctx, storedRec, rid, stored, send) {
        let replay = null;
        try {
          // Only the CURRENT, live requesting session may receive replay
          // bytes: a stale or rebound peer session must never be addressed.
          if (!session || !isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
          const sessionKey = session.remotePeerId;
          replay = state.chatSyncOut.get(sessionKey);
          if (!replay || replay.rid !== rid) return;
          const replayLive = () => state.chatSyncOut.get(sessionKey) === replay && replay.rid === rid
            && isCurrentPeerSession(session) && session.dcCtrl && session.dcCtrl.readyState === 'open'
            && state.chatRoomCtx === ctx && Date.now() < replay.hardDeadline;
          if (!stored || !replayLive()) return;
          if (chatAidExcluded(storedRec.file.aid)) return;
          const meta = {
            name: sanitizeIncomingFileName(storedRec.file.name),
            size: Number(storedRec.file.size),
            mime: sanitizeIncomingMime(storedRec.file.mime),
            ts: Number(storedRec.ts) || Date.now(),
          };
          if (!meta.name || !Number.isSafeInteger(meta.size) || meta.size < 0) return;
          if (meta.size > CHAT_SYNC_ATTACHMENT_MAX) return;
          const senderName = sanitizeChatName(storedRec.name);
          const caption = sanitizeChatText(storedRec.text || '');
          const seq = state.nextFileSeq++;
          const totalChunks = Math.ceil(meta.size / FILE_CHUNK_SIZE);
          const tObj = {
            id: 'h_' + randomString(12),
            seq,
            name: meta.name,
            size: meta.size,
            mime: meta.mime,
            totalChunks,
            dir: 'send',
            sent: 0,
            startedAt: performance.now(),
            done: false,
            histBlob: stored.blob,
            histAid: storedRec.file.aid,
            epoch: state.roomEpoch,
            chat: false // replayed bytes: NOT a new live chat card on the donor
          };
          send.transfer = tObj;
          state.transfers.set(tObj.id, tObj);
          renderTransfers();
          await sendHistFileParallel(session, tObj, {
            caption, senderName, ts: meta.ts,
            chatCaption: caption, chatSenderName: senderName, chatTs: meta.ts
          }, replayLive, replay.hardDeadline, send);
        } catch (error) {
          if (!chatSyncReplayStop(replay, send)) {
            throw error && error.chatSyncStage ? error : chatSyncReplayError('send-file', error);
          }
        } finally {
          releaseChatHistTransfer(send);
        }
      }
      // History replays are serialized ONE transfer at a time and paced:
      // they share the SAME 4 filePc lanes as any concurrent live send, so an
      // unbounded replay burst starves a live attachment's chunk loop
      // (waitForBufferDrain inside the shared per-chunk fan-out) and delays
      // the live receiver's finalize past every acceptance timeout. One
      // replay at a time + a small per-chunk gap keeps live transfers live.
      let chatHistSendChain = Promise.resolve();
      function releaseChatHistTransfer(send) {
        const transfer = send.transfer;
        const receipt = send.receipt;
        if (receipt && transfer && receipt.seq === transfer.seq) {
          cancelFileReceipt(send.session, receipt);
          deleteFileReceipt(send.session, transfer.seq, receipt);
        }
        send.receipt = null;
        if (transfer) {
          transfer.histBlob = null;
          if (state.transfers.get(transfer.id) === transfer) state.transfers.delete(transfer.id);
          send.transfer = null;
          renderTransfers();
        }
      }
      function cancelChatSyncReplay(replay) {
        if (state.chatSyncOut.get(replay.session.remotePeerId) === replay) state.chatSyncOut.delete(replay.session.remotePeerId);
        const send = replay.pendingSend;
        if (!send || send.replay !== replay || send.session !== replay.session || send.rid !== replay.rid) return;
        send.canceled = true;
        releaseChatHistTransfer(send);
        for (const cancel of send.waits) cancel();
        send.waits.clear();
        send.stop();
        replay.pendingSend = null;
      }
      function waitChatHistSend(send, ms) {
        if (send.canceled) return Promise.resolve(false);
        return new Promise((resolve) => {
          const cancel = () => { clearTimeout(timer); send.waits.delete(cancel); resolve(false); };
          const timer = setTimeout(() => { send.waits.delete(cancel); resolve(true); }, ms);
          send.waits.add(cancel);
        });
      }
      function enqueueChatHistSend(task, replay) {
        const send = { replay, session: replay.session, rid: replay.rid, waits: new Set(), transfer: null, receipt: null, canceled: false };
        send.stopped = new Promise((resolve) => { send.stop = resolve; });
        replay.pendingSend = send;
        const execute = async () => {
          if (send.canceled || state.chatSyncOut.get(send.session.remotePeerId) !== replay) return;
          // Storage/Blob reads begin only after this replay owns the slot.
          // Cancellation releases the queue even if an unabortable read is
          // still pending; the old task's identity guards discard its result.
          await Promise.race([task(send), send.stopped]);
        };
        const run = chatHistSendChain.then(execute, execute).finally(() => {
          releaseChatHistTransfer(send);
          for (const cancel of send.waits) cancel();
          send.waits.clear();
          if (replay.pendingSend === send) replay.pendingSend = null;
        });
        chatHistSendChain = run.catch(() => {});
        return run;
      }
      // Replay variant of the ordinary file sender: identical wire shape to
      // sendSingleFileParallel but SINGLE-RECIPIENT (the requesting newcomer
      // only) and sourced from a stored Blob instead of a File. Reuses the
      // receiver's normal file-meta/accept/assemble path unchanged.
      async function sendHistFileParallel(session, tObj, chatMeta, replayLive, replayDeadline, send) {
        const replayStillLive = typeof replayLive === 'function' ? replayLive : () => true;
        const myEpoch = state.roomEpoch;
        if (tObj.failed || !tObj.histBlob || state.transfers.get(tObj.id) !== tObj) return;
        const deadline = Math.min(replayDeadline, Date.now() + 5 * 60 * 1000);
        const metaMsg = encodeCtrlFrame({
          type: 'file-meta', seq: tObj.seq, id: tObj.id,
          name: tObj.name, size: tObj.size, mime: tObj.mime, totalChunks: tObj.totalChunks,
          chat: true, hist: true, aid: tObj.histAid,
          caption: chatMeta.caption, senderName: chatMeta.senderName, ts: chatMeta.ts
        });
        if (!session || !isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open' || myEpoch !== state.roomEpoch) { state.transfers.delete(tObj.id); return; }
        if (!replayStillLive()) { state.transfers.delete(tObj.id); renderTransfers(); return; }
        // fa1 is negotiated on the filePc handshake: the initiator starts
        // false and only file-pc-answer flips it, while the answerer sets it
        // before SRD. An OPEN lane proves that handshake finished (lanes open
        // only after SRD/DTLS), so wait for one before deciding. Without this
        // a replay enqueued right after ctrl-open is dropped as if the peer
        // were legacy. Bounded by the same 10s lane window used below; a
        // detached or rebuilt session exits and cleans its stale row.
        if (!session.fileAckCapable) {
          const readyDeadline = Math.min(deadline, Date.now() + 10000);
          while (Date.now() < readyDeadline
            && !Array.from(session.fileChannels.values()).some((dc) => dc.readyState === 'open')) {
            if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open' || myEpoch !== state.roomEpoch || !replayStillLive()) break;
            await waitChatHistSend(send, Math.min(200, readyDeadline - Date.now()));
          }
          // Re-check the call after the wait: a detached, room-switched or
          // closed-ctrl call must not continue even if capability flipped.
          if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open' || myEpoch !== state.roomEpoch || !replayStillLive()) { state.transfers.delete(tObj.id); renderTransfers(); return; }
        }
        if (!replayStillLive()) { state.transfers.delete(tObj.id); renderTransfers(); return; }
        if (!session.fileAckCapable) { state.transfers.delete(tObj.id); renderTransfers(); return; }
        if (!session.fileReceipts) session.fileReceipts = new Map();
        const receipt = { seq: tObj.seq, stage: 'accept', accepted: false, confirmed: false, canceled: false, waiter: null, timer: null, epoch: myEpoch };
        send.receipt = receipt;
        session.fileReceipts.set(tObj.seq, receipt);
        const acceptPromise = installFileWaiter(session, receipt, Math.min(FILE_ACCEPT_TIMEOUT_MS, Math.max(1, deadline - Date.now())));
        try { session.dcCtrl.send(metaMsg); } catch (error) {
          deleteFileReceipt(session, tObj.seq, receipt);
          state.transfers.delete(tObj.id);
          if (replayStillLive()) throw chatSyncReplayError('send-file-meta', error);
          return;
        }
        const accepted = await acceptPromise;
        if (!replayStillLive()) {
          deleteFileReceipt(session, tObj.seq, receipt);
          state.transfers.delete(tObj.id);
          renderTransfers();
          return;
        }
        if ((!accepted && !receipt.accepted && !receipt.confirmed) || receipt.canceled || myEpoch !== state.roomEpoch) {
          deleteFileReceipt(session, tObj.seq, receipt);
          state.transfers.delete(tObj.id);
          return;
        }
        const blob = tObj.histBlob;
        let lanes = [];
        if (tObj.totalChunks > 0 && tObj.size > 0) {
          const laneDeadline = Math.min(deadline, Date.now() + 10000);
          while (Date.now() < laneDeadline) {
            lanes = Array.from(session.fileChannels.values()).filter((dc) => dc.readyState === 'open');
            if (lanes.length > 0) break;
            if (!isCurrentPeerSession(session) || !session.dcCtrl || session.dcCtrl.readyState !== 'open' || myEpoch !== state.roomEpoch || !replayStillLive()) break;
            await waitChatHistSend(send, Math.min(200, laneDeadline - Date.now()));
          }
          if (!replayStillLive()) {
            deleteFileReceipt(session, tObj.seq, receipt);
            state.transfers.delete(tObj.id);
            renderTransfers();
            return;
          }
          if (!lanes.length) {
            try { if (session.dcCtrl.readyState === 'open') session.dcCtrl.send(encodeCtrlFrame({ type: 'file-abort', seq: tObj.seq, id: tObj.id })); } catch (_) {}
            deleteFileReceipt(session, tObj.seq, receipt);
            state.transfers.delete(tObj.id);
            return;
          }
        }
        const laneCount = tObj.size > 0 ? (Math.min(lanes.length, tObj.totalChunks) || 1) : 0;
        let nextChunk = 0;
        let interrupted = false;
        const worker = async (laneIdx) => {
          while (nextChunk < tObj.totalChunks && !tObj.failed && !interrupted && replayStillLive()) {
            if (Date.now() >= deadline || myEpoch !== state.roomEpoch || !isCurrentPeerSession(session)
              || !session.dcCtrl || session.dcCtrl.readyState !== 'open' || !replayStillLive()) { interrupted = true; break; }
            const idx = nextChunk++;
            const start = idx * FILE_CHUNK_SIZE;
            const end = Math.min(start + FILE_CHUNK_SIZE, tObj.size);
            let buf;
            try { buf = await blob.slice(start, end).arrayBuffer(); } catch (error) {
              interrupted = true;
              if (replayStillLive()) throw chatSyncReplayError('attachment-read', error);
              break;
            }
            if (buf.byteLength !== end - start || !replayStillLive()) { interrupted = true; break; }
            // A sibling worker, room change or replay cancellation may have
            // latched during the awaited read: never build/send another chunk.
            if (interrupted || myEpoch !== state.roomEpoch || !replayStillLive()) { interrupted = true; break; }
            let packet;
            try {
              packet = encodeFilePacket(tObj.seq, idx, buf);
            } catch (error) {
              interrupted = true;
              if (replayStillLive()) throw chatSyncReplayError('pack', error);
              break;
            }
            const dc = lanes[laneIdx];
            if (!dc || dc.readyState !== 'open') { interrupted = true; break; }
            if (dc.bufferedAmount > FILE_HIGH_WATERMARK && !await waitForBufferDrain(dc, deadline, () => interrupted || tObj.failed || receipt.canceled || !isCurrentPeerSession(session) || myEpoch !== state.roomEpoch || !replayStillLive())) { interrupted = true; break; }
            if (interrupted || Date.now() >= deadline || myEpoch !== state.roomEpoch || !isCurrentPeerSession(session) || dc.readyState !== 'open' || !replayStillLive()) { interrupted = true; break; }
            try { dc.send(packet); } catch (error) {
              interrupted = true;
              if (replayStillLive()) throw chatSyncReplayError('send-file-chunk', error);
              break;
            }
            tObj.sent += buf.byteLength;
            scheduleTransferProgress(tObj);
            await waitChatHistSend(send, 15);
          }
        };
        await Promise.all(Array.from({ length: laneCount }, (_, i) => worker(i)));
        if (!replayStillLive()) {
          deleteFileReceipt(session, tObj.seq, receipt);
          state.transfers.delete(tObj.id);
          renderTransfers();
          return;
        }
        // Used-lane sweep BEFORE completion: a lane closed after its final
        // send check would otherwise be followed by file-done although the
        // receiver can no longer assemble from that lane's data. Only lanes
        // this replay actually used are checked; a sticky early ACK is
        // terminal receiver evidence and skips the sweep.
        if (!interrupted && !tObj.failed && !receipt.confirmed) {
          for (let i = 0; i < laneCount; i++) {
            if (!lanes[i] || lanes[i].readyState !== 'open') { interrupted = true; break; }
          }
        }
        if (tObj.failed || interrupted || Date.now() >= deadline || myEpoch !== state.roomEpoch || !isCurrentPeerSession(session)
          || !session.dcCtrl || session.dcCtrl.readyState !== 'open') {
          try { if (session.dcCtrl && session.dcCtrl.readyState === 'open') session.dcCtrl.send(encodeCtrlFrame({ type: 'file-abort', seq: tObj.seq, id: tObj.id })); } catch (_) {}
          tObj.failed = true;
          deleteFileReceipt(session, tObj.seq, receipt);
          state.transfers.delete(tObj.id);
          renderTransfers();
          return;
        }
        if (!replayStillLive()) {
          deleteFileReceipt(session, tObj.seq, receipt);
          state.transfers.delete(tObj.id);
          renderTransfers();
          return;
        }
        receipt.stage = 'done';
        tObj.confirming = true;
        scheduleTransferProgress(tObj);
        // Historical replay may wait for the receiver's bounded IDB commit
        // before it ACKs; the live 30-second confirmation bound is too short
        // for a large retained attachment. The replay deadline still bounds it.
        const donePromise = receipt.confirmed ? Promise.resolve(true)
          : installFileWaiter(session, receipt, Math.max(1, deadline - Date.now()));
        let doneSendError = null;
        try { session.dcCtrl.send(encodeCtrlFrame({ type: 'file-done', seq: tObj.seq, id: tObj.id })); } catch (error) {
          doneSendError = error;
          cancelFileReceipt(session, receipt);
        }
        if (doneSendError) {
          deleteFileReceipt(session, tObj.seq, receipt);
          state.transfers.delete(tObj.id);
          if (replayStillLive()) throw chatSyncReplayError('send-file-done', doneSendError);
          return;
        }
        const doneOk = await donePromise;
        deleteFileReceipt(session, tObj.seq, receipt);
        state.transfers.delete(tObj.id);
        if (!replayStillLive()) { renderTransfers(); return; }
        if (doneOk || receipt.confirmed) {
          tObj.done = true;
          renderTransfers();
        } else {
          try { if (session.dcCtrl && session.dcCtrl.readyState === 'open') session.dcCtrl.send(encodeCtrlFrame({ type: 'file-abort', seq: tObj.seq, id: tObj.id })); } catch (_) {}
          tObj.failed = true;
          renderTransfers();
        }
      }

      // ---------- sending ----------
      // A receipt belongs to the author's local copy. Keep the original audience
      // fixed: peers arriving later cannot claim to have read a replayed copy.
      function chatReceiptEligible(rec) {
        return rec.mine && rec.kind === 'text' && (rec.delivery === 'sent' || rec.delivery === 'delivered');
      }
      function readCountLabel(rec) {
        return t('chat.receipt.read', { n: rec.readers.length, total: rec.recipientCount });
      }
      function renderChatReceipt(msg, rec) {
        let stamp = msg.querySelector('.chat-stamp');
        if (!stamp) {
          stamp = document.createElement('div');
          stamp.className = 'chat-stamp';
          const timeEl = msg.querySelector('.chat-time');
          if (timeEl) stamp.appendChild(timeEl);
          msg.appendChild(stamp);
        }
        let button = stamp.querySelector('.chat-receipt');
        if (!button) {
          button = document.createElement('button');
          button.type = 'button';
          button.className = 'chat-receipt';
          stamp.appendChild(button);
        }
        const read = !!rec.readers?.length;
        button.dataset.state = read ? 'read' : rec.delivery;
        button.disabled = !read;
        const label = read ? readCountLabel(rec) : t('chat.receipt.' + rec.delivery);
        button.textContent = (rec.delivery === 'sent' ? '✓ ' : '✓✓ ') + label;
        button.title = read ? t('chat.receipt.details') : label;
        if (read) {
          button.setAttribute('aria-haspopup', 'dialog');
          button.setAttribute('aria-label', label + ' · ' + button.title);
        }
      }
      function renderReceiptDetails(rec) {
        const dialog = els.chatReceiptDetails;
        dialog.querySelector('h2').textContent = readCountLabel(rec);
        const list = dialog.querySelector('ul');
        list.replaceChildren();
        for (const reader of rec.readers) {
          const row = document.createElement('li');
          const name = document.createElement('strong');
          const id = shortPeerId(reader.id);
          const currentName = chatPeerName(reader.id, reader.name);
          name.textContent = currentName || id;
          const detail = document.createElement('small');
          detail.textContent = (currentName ? id + ' · ' : '') + formatSavedRoomTime(reader.at);
          row.append(name, detail);
          list.appendChild(row);
        }
      }
      function refreshChatReceipt(rec) {
        const msg = els.chatList.querySelector(`[data-chat-id="${CSS.escape(rec.id)}"]`);
        if (msg) renderChatReceipt(msg, rec);
        const dialog = els.chatReceiptDetails;
        if (dialog.open && dialog.dataset.recordId === rec.id) renderReceiptDetails(rec);
      }
      function handleChatReceipt(session, msg) {
        if (!chatEnhancementFrameCurrent(session)) return;
        const rec = chatRecordById(msg.id);
        const id = session.remotePeerId;
        if (!rec?.pendingReaders?.includes(id) || !chatReceiptEligible(rec)) return;
        if (msg.type === 'chat-read-ack') {
          // A read implies delivery, even if the earlier ACK was lost. Replace
          // the array immutably so in-flight persistence snapshots stay intact.
          const remaining = rec.pendingReaders.filter((peerId) => peerId !== id);
          if (remaining.length) rec.pendingReaders = remaining;
          else delete rec.pendingReaders;
          const reader = { id, name: sanitizeChatName(session.remoteDisplayName), at: Date.now() };
          rec.readers = rec.readers ? [...rec.readers, reader] : [reader];
        } else if (rec.delivery !== 'sent') return;
        rec.delivery = 'delivered';
        refreshChatReceipt(rec);
        // Several read receipts can arrive together when a room is opened.
        scheduleChatPersist();
      }
      function markChatDeliverySent(rec, peerIds) {
        rec.delivery = 'sent';
        rec.recipientCount = peerIds.length;
        rec.pendingReaders = peerIds;
        refreshChatReceipt(rec);
      }

      // ---------- chat enhancements: reactions, edits, local pin, typing ----------
      let chatEmojiPickerId = null;
      function chatEnhancementFrameCurrent(session) {
        return !!(session && isCurrentPeerSession(session) &&
          session.boundEpoch === state.roomEpoch && state.mode !== 'home' && !!state.roomId);
      }
      function sanitizeChatReactions(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const out = {};
        for (const emoji of CHAT_REACTION_EMOJI) {
          const list = raw[emoji];
          if (!Array.isArray(list)) continue;
          const seen = new Set();
          const peers = [];
          const scanLimit = Math.min(list.length, CHAT_REACTION_MAX_PEERS * 2);
          for (let i = 0; i < scanLimit && peers.length < CHAT_REACTION_MAX_PEERS; i++) {
            const peerId = list[i];
            if (typeof peerId !== 'string' || !peerId || peerId.length > 64 || seen.has(peerId)) continue;
            seen.add(peerId);
            peers.push(peerId);
          }
          if (peers.length) out[emoji] = peers;
        }
        return Object.keys(out).length ? out : null;
      }
      // Encrypted local persistence only, never wire fields. A fresh actor on
      // every page distinguishes tabs even when they share the stable peerId.
      const chatEnhancementActor = crypto.randomUUID();
      function chatEnhancementRevision(rec) {
        return Number.isSafeInteger(rec.enhancementRev) && rec.enhancementRev > 0 ? rec.enhancementRev : 0;
      }
      function sanitizeChatEnhancementClock(raw) {
        return Array.isArray(raw) && raw.length === 2 && Number.isSafeInteger(raw[0]) && raw[0] >= 0 &&
          typeof raw[1] === 'string' && raw[1].length <= 64 ? [raw[0], raw[1]] : null;
      }
      function compareChatEnhancementClocks(a, b) {
        if (!a) return b ? -1 : 0;
        if (!b) return 1;
        // Synthetic legacy clocks never outrank an actual field operation,
        // even if an old whole-record revision was inflated by other fields.
        const aVersioned = a[1] !== '' && a[1] !== '\uffff';
        const bVersioned = b[1] !== '' && b[1] !== '\uffff';
        return Number(aVersioned) - Number(bVersioned) || a[0] - b[0] ||
          (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
      }
      function compactChatReactionState(entries, floor = null) {
        entries.sort((a, b) => compareChatEnhancementClocks(b.clock, a.clock) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const peers = [];
        let adds = 0, removes = 0;
        for (const entry of entries) {
          // At most 64 live peers AND 64 explicit removals per emoji. The
          // frontier prevents evicted old operations (including legacy adds)
          // from resurfacing from a stale tab after tombstone compaction.
          if (entry.present ? adds < CHAT_REACTION_MAX_PEERS : removes < CHAT_REACTION_MAX_PEERS) {
            peers.push(entry);
            if (entry.present) adds++; else removes++;
          } else if (compareChatEnhancementClocks(entry.clock, floor) > 0) floor = entry.clock;
        }
        // The floor summarizes forgotten peers, not retained ones. Only use
        // it when a peer is absent on that side of a merge. An older explicit
        // add can still be live after many unrelated peers have withdrawn.
        return { ...(floor ? { floor } : {}), peers };
      }
      function chatEnhancementState(rec) {
        const raw = rec.enhancementState;
        const out = {};
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const edit = sanitizeChatEnhancementClock(raw.edit);
          if (edit) out.edit = edit;
          if (raw.reactions && typeof raw.reactions === 'object') {
            const reactions = {};
            for (const emoji of CHAT_REACTION_EMOJI) {
              const value = raw.reactions[emoji];
              if (!value || typeof value !== 'object') continue;
              const floor = sanitizeChatEnhancementClock(value.floor);
              const entries = new Map();
              if (Array.isArray(value.peers)) {
                for (const entry of value.peers.slice(0, CHAT_REACTION_MAX_PEERS * 4)) {
                  if (!entry || typeof entry.id !== 'string' || !entry.id || entry.id.length > 64 ||
                      typeof entry.present !== 'boolean') continue;
                  const clock = sanitizeChatEnhancementClock(entry.clock);
                  if (!clock) continue;
                  const old = entries.get(entry.id);
                  const order = old ? compareChatEnhancementClocks(clock, old.clock) : 1;
                  if (order > 0 || (order === 0 && !entry.present)) {
                    entries.set(entry.id, { id: entry.id, clock, present: entry.present });
                  }
                }
              }
              if (floor || entries.size) reactions[emoji] = compactChatReactionState(Array.from(entries.values()), floor);
            }
            if (Object.keys(reactions).length) out.reactions = reactions;
          }
        } else {
          // Upgrade old whole-record revisions once. Their original snapshots
          // cannot reveal which field changed, but new operations never share
          // a revision, and all later merges use independent operation clocks.
          const rev = chatEnhancementRevision(rec);
          if (rev) {
            const clock = [rev, ''];
            if (rec.edited === true) out.edit = clock;
            const visible = sanitizeChatReactions(rec.reactions);
            out.reactions = {};
            for (const emoji of CHAT_REACTION_EMOJI) {
              out.reactions[emoji] = { floor: [rev - 1, '\uffff'],
                peers: (visible?.[emoji] || []).map((id) => ({ id, clock, present: true })) };
            }
          }
        }
        return Object.keys(out).length ? out : null;
      }
      function nextChatEnhancementClock(enhancements) {
        let counter = enhancements?.edit?.[0] || 0;
        for (const value of Object.values(enhancements?.reactions || {})) {
          counter = Math.max(counter, value.floor?.[0] || 0);
          for (const entry of value.peers) counter = Math.max(counter, entry.clock[0]);
        }
        return [counter + 1, chatEnhancementActor];
      }
      function advanceChatEditClock(rec) {
        const enhancements = chatEnhancementState(rec) || {};
        enhancements.edit = nextChatEnhancementClock(enhancements);
        rec.enhancementState = enhancements;
      }
      function chatReactionSnapshot(rec, emoji, enhancements) {
        const value = enhancements?.reactions?.[emoji];
        const peers = new Map((value?.peers || []).map((entry) => [entry.id, entry]));
        if (!value?.floor) {
          for (const id of rec.reactions?.[emoji] || []) {
            if (!peers.has(id)) peers.set(id, { id, clock: [0, ''], present: true });
          }
        }
        return { peers, floor: value?.floor || null };
      }
      function chatVisibleReactionPeers(entries) {
        return entries.filter((entry) => entry.present).map((entry) => entry.id).sort();
      }
      function applyChatReaction(rec, emoji, peerId, op) {
        if (!rec || typeof emoji !== 'string' || !CHAT_REACTION_EMOJI_SET.has(emoji)) return false;
        if (typeof peerId !== 'string' || !peerId || peerId.length > 64) return false;
        if (op !== 'add' && op !== 'remove') return false;
        const enhancements = chatEnhancementState(rec) || {};
        const snapshot = chatReactionSnapshot(rec, emoji, enhancements);
        const previous = snapshot.peers.get(peerId);
        const present = op === 'add';
        if (previous?.present === present) return false;
        if (present && (rec.reactions?.[emoji]?.length || 0) >= CHAT_REACTION_MAX_PEERS) return false;
        // An unseen remove still records a tombstone: this tab may not have
        // seen the add that another tab has already persisted.
        snapshot.peers.set(peerId, { id: peerId, clock: nextChatEnhancementClock(enhancements), present });
        const value = compactChatReactionState(Array.from(snapshot.peers.values()), snapshot.floor);
        if (!enhancements.reactions) enhancements.reactions = {};
        enhancements.reactions[emoji] = value;
        rec.enhancementState = enhancements;
        const peers = chatVisibleReactionPeers(value.peers);
        if (!rec.reactions) rec.reactions = {};
        if (peers.length) rec.reactions[emoji] = peers;
        else delete rec.reactions[emoji];
        if (!Object.keys(rec.reactions).length) delete rec.reactions;
        return true;
      }
      // Existing stable per-browser identity UUID (persisted under
      // PEER_UUID_STORAGE_KEY; state.peerId is initialized from it). Reactions
      // store this opaque id — never a session/connection handle — so own
      // chips stay .mine and toggle without duplicates after reload.
      function chatSelfIdentity() {
        try {
          const stored = String(localStorage.getItem(PEER_UUID_STORAGE_KEY) || '').trim().toLowerCase();
          if (PEER_UUID_RE.test(stored)) return stored;
        } catch (_) {}
        return state.peerId;
      }
      function renderChatReactionsInto(host, rec) {
        if (!host) return;
        host.replaceChildren();
        const selfId = chatSelfIdentity();
        const reactions = rec && rec.reactions && typeof rec.reactions === 'object' ? rec.reactions : null;
        let shown = 0;
        if (reactions) {
          for (const emoji of CHAT_REACTION_EMOJI) {
            const peers = Array.isArray(reactions[emoji]) ? reactions[emoji] : null;
            if (!peers || !peers.length) continue;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chat-reaction' + (peers.includes(selfId) ? ' mine' : '');
            btn.dataset.emoji = emoji;
            btn.dataset.count = String(peers.length);
            btn.setAttribute('aria-label', emoji + ' ' + peers.length);
            btn.textContent = emoji + ' ' + peers.length;
            host.appendChild(btn);
            shown++;
          }
        }
        host.hidden = shown === 0;
      }
      function refreshChatReactionsNode(rec) {
        if (!rec || typeof rec.id !== 'string' || !els.chatList) return;
        const msg = els.chatList.querySelector('[data-chat-id="' + CSS.escape(rec.id) + '"]');
        const host = msg ? msg.querySelector('.chat-reactions') : null;
        if (host) renderChatReactionsInto(host, rec);
        // Newly rendered reaction chips must also be inert/tabindex=-1 while
        // selection mode is active (sync is a no-op when inactive).
        syncChatSelectionUI();
      }
      function toggleChatReaction(rec, emoji) {
        if (!rec || typeof emoji !== 'string' || !CHAT_REACTION_EMOJI_SET.has(emoji)) return false;
        const selfId = chatSelfIdentity();
        const current = rec.reactions && Array.isArray(rec.reactions[emoji]) ? rec.reactions[emoji] : [];
        const op = current.includes(selfId) ? 'remove' : 'add';
        if (!applyChatReaction(rec, emoji, selfId, op)) return false;
        refreshChatReactionsNode(rec);
        persistChatRecordForSend();
        const payload = encodeCtrlFrame({
          type: 'chat-reaction', v: 1, from: selfId, id: rec.id, emoji, op,
        });
        for (const se of openCtrlSessions()) {
          try { se.dcCtrl.send(payload); } catch (_) {}
        }
        return true;
      }
      function handleChatReaction(session, msg) {
        try {
          if (!chatEnhancementFrameCurrent(session)) return;
          if (msg.from !== session.remotePeerId || msg.from === state.peerId) return;
          if (!CHAT_REACTION_EMOJI_SET.has(msg.emoji)) return;
          const rec = state.chatRecords.find((r) => r && r.id === msg.id);
          if (!rec) return;
          if (!applyChatReaction(rec, msg.emoji, msg.from, msg.op)) return;
          refreshChatReactionsNode(rec);
          scheduleChatPersist();
        } catch (_) {}
      }
      function ensureChatEmojiPicker() {
        let picker = document.querySelector('.chat-emoji-picker');
        if (picker) return picker;
        picker = document.createElement('div');
        picker.className = 'chat-emoji-picker hidden';
        picker.setAttribute('role', 'menu');
        for (const emoji of CHAT_REACTION_EMOJI) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'chat-emoji-option';
          btn.dataset.emoji = emoji;
          btn.setAttribute('aria-label', emoji);
          btn.textContent = emoji;
          picker.appendChild(btn);
        }
        picker.addEventListener('click', (ev) => {
          const option = ev.target.closest ? ev.target.closest('.chat-emoji-option[data-emoji]') : null;
          if (!option) return;
          const id = chatEmojiPickerId;
          hideChatEmojiPicker();
          const rec = chatRecordById(id);
          if (rec) toggleChatReaction(rec, option.getAttribute('data-emoji'));
        });
        document.body.appendChild(picker);
        return picker;
      }
      function hideChatEmojiPicker() {
        const picker = document.querySelector('.chat-emoji-picker');
        if (picker) {
          picker.classList.add('hidden');
          scheduleChatReadRefresh();
        }
        chatEmojiPickerId = null;
      }
      function openChatEmojiPicker(id, anchor) {
        const rec = chatRecordById(id);
        if (!rec) return false;
        const picker = ensureChatEmojiPicker();
        if (chatEmojiPickerId === id && !picker.classList.contains('hidden')) {
          hideChatEmojiPicker();
          return true;
        }
        chatEmojiPickerId = id;
        picker.classList.remove('hidden');
        let rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
        if (!rect) {
          const msg = els.chatList ? els.chatList.querySelector('[data-chat-id="' + CSS.escape(id) + '"]') : null;
          const reactBtn = msg ? msg.querySelector('.chat-react-btn') : null;
          if (reactBtn) rect = reactBtn.getBoundingClientRect();
          else if (msg) rect = msg.getBoundingClientRect();
        }
        const vw = window.innerWidth || document.documentElement.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement.clientHeight || 0;
        const pr = picker.getBoundingClientRect();
        const w = pr.width || 236;
        const h = pr.height || 44;
        let x = rect ? rect.left : 8;
        let y = rect ? rect.bottom + 4 : 8;
        if (y + h > vh - 4) y = Math.max(4, (rect ? rect.top : 8) - h - 4);
        x = Math.max(4, Math.min(x, Math.max(4, vw - w - 4)));
        y = Math.max(4, Math.min(y, Math.max(4, vh - h - 4)));
        picker.style.left = x + 'px';
        picker.style.top = y + 'px';
        const first = picker.querySelector('.chat-emoji-option');
        if (first) first.focus({ preventScroll: true });
        return true;
      }
      function chatEditedMarker() {
        const marker = document.createElement('span');
        marker.className = 'chat-edited';
        marker.setAttribute('data-i18n-title', 'chat.edited');
        marker.title = t('chat.edited');
        marker.textContent = t('chat.edited');
        return marker;
      }
      function refreshChatEditedNode(rec) {
        if (!rec || typeof rec.id !== 'string' || !els.chatList) return;
        const msg = els.chatList.querySelector('[data-chat-id="' + CSS.escape(rec.id) + '"]');
        if (!msg) return;
        const textEl = msg.querySelector('.chat-text');
        if (textEl) textEl.textContent = rec.text || '';
        const stamp = msg.querySelector('.chat-stamp');
        if (!stamp) return;
        let marker = stamp.querySelector('.chat-edited');
        if (rec.edited === true) {
          if (!marker) {
            marker = chatEditedMarker();
            const timeEl = stamp.querySelector('.chat-time');
            if (timeEl) stamp.insertBefore(marker, timeEl); else stamp.appendChild(marker);
          } else {
            marker.setAttribute('data-i18n-title', 'chat.edited');
            marker.title = t('chat.edited');
            marker.textContent = t('chat.edited');
          }
        } else if (marker) {
          marker.remove();
        }
      }
      // A message's text is referenced by other bubbles' reply quotes; refresh
      // those excerpts in place (and the reply bar / pin banner) when edited.
      function refreshChatQuotesForRecord(rec) {
        if (!rec || typeof rec.id !== 'string' || !els.chatList) return;
        const excerpt = truncateText(rec.kind === 'file' && rec.file
          ? t('conversation.preview.file', { name: rec.file.name })
          : (rec.text || ''), 60);
        els.chatList.querySelectorAll('[data-chat-quote]').forEach((quote) => {
          if (quote.getAttribute('data-chat-quote') !== rec.id) return;
          let qExcerpt = quote.querySelector('.chat-quote-excerpt');
          if (!qExcerpt) {
            if (!excerpt) return;
            qExcerpt = document.createElement('span');
            qExcerpt.className = 'chat-quote-excerpt';
            quote.appendChild(qExcerpt);
          }
          qExcerpt.textContent = excerpt;
        });
      }
      function beginChatEdit(id) {
        const rec = chatRecordById(id);
        if (!rec || rec.mine !== true || rec.kind !== 'text') return false;
        cancelChatReply();
        state.roomUi.chatEditing = {
          id: rec.id,
          previousDraft: els.chatInput ? els.chatInput.value : '',
        };
        if (els.chatInput) {
          els.chatInput.value = rec.text || '';
          els.chatInput.focus();
          autoGrowChatInput();
          embedSyncDraft();
        }
        hideChatEmojiPicker();
        renderChatReplyBar();
        return true;
      }
      function cancelChatEdit(restoreDraft = true) {
        const editing = state.roomUi.chatEditing;
        if (!editing) return false;
        state.roomUi.chatEditing = null;
        if (restoreDraft && els.chatInput) {
          els.chatInput.value = typeof editing.previousDraft === 'string' ? editing.previousDraft : '';
          autoGrowChatInput();
          embedSyncDraft();
        }
        renderChatReplyBar();
        if (restoreDraft && els.chatInput) els.chatInput.focus();
        return true;
      }
      function commitChatEdit() {
        const editing = state.roomUi.chatEditing;
        if (!editing) return false;
        const rec = chatRecordById(editing.id);
        if (!rec || rec.mine !== true || rec.kind !== 'text') { cancelChatEdit(true); return false; }
        const raw = els.chatInput ? els.chatInput.value : '';
        if (Array.from(raw).length > CHAT_TEXT_MAX_CODEPOINTS) {
          setChatStatus('chat.too.long', { max: CHAT_TEXT_MAX_CODEPOINTS });
          return false;
        }
        const text = sanitizeChatText(raw);
        if (!text) return false;
        const ts = Date.now();
        rec.text = text;
        rec.edited = true;
        rec.editTs = ts;
        advanceChatEditClock(rec);
        state.roomUi.chatEditing = null;
        state.roomUi.chatReply = null;
        refreshChatEditedNode(rec);
        refreshChatQuotesForRecord(rec);
        updateChatEmptyState();
        notifyRoomSharedChanged();
        if (state.roomUi.chatPinnedId === rec.id) applyChatPinnedUI();
        persistChatRecordForSend();
        stopChatTypingOutgoing();
        const payload = encodeCtrlFrame({
          type: 'chat-edit', v: 1, from: state.peerId, id: rec.id, text, ts,
        });
        for (const se of openCtrlSessions()) {
          try { se.dcCtrl.send(payload); } catch (_) {}
        }
        // Restore the draft that was in the composer before edit mode began.
        if (els.chatInput) {
          els.chatInput.value = typeof editing.previousDraft === 'string' ? editing.previousDraft : '';
          autoGrowChatInput();
          embedSyncDraft();
        }
        renderChatReplyBar();
        scrollChatToLatest();
        return true;
      }
      function handleChatEdit(session, msg) {
        try {
          if (!chatEnhancementFrameCurrent(session)) return;
          if (msg.from !== session.remotePeerId || msg.from === state.peerId) return;
          const text = sanitizeChatText(msg.text);
          if (!text) return;
          const rec = state.chatRecords.find((r) => r && r.id === msg.id);
          if (!rec || rec.mine === true || rec.kind !== 'text') return;
          // Only the record's author peer (stable peer id, never a display name)
          // may edit; stale or other-peer frames are ignored.
          if (typeof rec.from !== 'string' || !rec.from || rec.from !== msg.from) return;
          rec.text = text;
          rec.edited = true;
          rec.editTs = msg.ts;
          advanceChatEditClock(rec);
          refreshChatEditedNode(rec);
          refreshChatQuotesForRecord(rec);
          updateChatEmptyState();
          notifyRoomSharedChanged();
          renderChatReplyBar();
          if (state.roomUi.chatPinnedId === rec.id) applyChatPinnedUI();
          scheduleChatPersist();
        } catch (_) {}
      }
      // Local-only pin map keyed by the room fingerprint (never the room token).
      function chatPinStoreRead() {
        try {
          const raw = localStorage.getItem(CHAT_PIN_STORAGE_KEY);
          if (!raw) return {};
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
          const out = {};
          for (const key of Object.keys(parsed)) {
            if (!/^[0-9a-f]{24}$/.test(key)) continue;
            const value = parsed[key];
            if (typeof value === 'string' && value && value.length <= 80) out[key] = value;
          }
          return out;
        } catch (_) { return {}; }
      }
      function chatPinStoreWrite(map) {
        try {
          const keys = Object.keys(map);
          if (keys.length > CHAT_PIN_MAX_ROOMS) {
            for (const k of keys.slice(0, keys.length - CHAT_PIN_MAX_ROOMS)) delete map[k];
          }
          if (!Object.keys(map).length) localStorage.removeItem(CHAT_PIN_STORAGE_KEY);
          else localStorage.setItem(CHAT_PIN_STORAGE_KEY, JSON.stringify(map));
        } catch (_) {}
      }
      function readStoredChatPin(fp) {
        if (typeof fp !== 'string' || !/^[0-9a-f]{24}$/.test(fp)) return null;
        return chatPinStoreRead()[fp] || null;
      }
      function writeStoredChatPin(fp, id) {
        if (typeof fp !== 'string' || !/^[0-9a-f]{24}$/.test(fp)) return;
        const map = chatPinStoreRead();
        if (typeof id === 'string' && id && id.length <= 80) map[fp] = id;
        else delete map[fp];
        chatPinStoreWrite(map);
      }
      function chatPinPreview(rec) {
        if (!rec) return '';
        const raw = rec.kind === 'file' && rec.file
          ? [rec.text || '', rec.file.name || ''].filter(Boolean).join(' · ')
          : (rec.text || '');
        return truncateText(String(raw).replace(/\s+/g, ' ').trim(), 80);
      }
      function ensureChatPinnedBanner() {
        let banner = document.getElementById('chatPinnedBanner');
        if (!banner) {
          banner = document.createElement('div');
          banner.id = 'chatPinnedBanner';
          banner.className = 'chat-pinned-banner hidden';
          const card = els.chatCard;
          const list = els.chatList;
          const scrollArea = list && list.closest ? list.closest('.chat-scroll-area') : null;
          if (card && scrollArea && scrollArea.parentElement === card) card.insertBefore(banner, scrollArea);
          else if (card && list && list.parentElement === card) card.insertBefore(banner, list);
          else if (card) card.appendChild(banner);
          else document.body.appendChild(banner);
        }
        if (!banner.querySelector('.chat-pinned-text')) {
          const textEl = document.createElement('span');
          textEl.className = 'chat-pinned-text';
          banner.insertBefore(textEl, banner.firstChild);
        }
        let btn = banner.querySelector('#chatUnpinBtn');
        if (!btn) {
          btn = document.createElement('button');
          btn.type = 'button';
          btn.id = 'chatUnpinBtn';
          btn.className = 'btn btn-sm';
          banner.appendChild(btn);
        }
        if (!btn.hasAttribute('data-i18n')) btn.setAttribute('data-i18n', 'chat.unpin');
        btn.textContent = t('chat.unpin');
        if (!btn.__chatUnpinBound) {
          btn.__chatUnpinBound = true;
          btn.addEventListener('click', (ev) => { ev.stopPropagation(); unpinChatMessage(true); });
        }
        if (!banner.__chatPinJumpBound) {
          banner.__chatPinJumpBound = true;
          banner.addEventListener('click', (ev) => {
            if (ev.target && ev.target.closest && ev.target.closest('#chatUnpinBtn')) return;
            if (state.roomUi.chatPinnedId) revealChatRecord(state.roomUi.chatPinnedId);
          });
        }
        return banner;
      }
      function applyChatPinnedUI() {
        const banner = ensureChatPinnedBanner();
        const id = state.roomUi.chatPinnedId;
        const rec = id ? chatRecordById(id) : null;
        if (!rec) {
          if (id) state.roomUi.chatPinnedId = null;
          if (banner) {
            banner.classList.add('hidden');
            const textEl = banner.querySelector('.chat-pinned-text');
            if (textEl) textEl.textContent = '';
          }
        } else if (banner) {
          const textEl = banner.querySelector('.chat-pinned-text');
          if (textEl) textEl.textContent = chatPinPreview(rec);
          banner.classList.remove('hidden');
        }
        const list = els.chatList;
        if (list) {
          list.querySelectorAll('.chat-msg[data-chat-id]').forEach((node) => {
            node.classList.toggle('chat-pinned', !!rec && node.dataset.chatId === rec.id);
          });
        }
      }
      function pinChatMessage(id) {
        const rec = chatRecordById(id);
        if (!rec) return false;
        const fp = state.chatRoomCtx && typeof state.chatRoomCtx.fp === 'string' ? state.chatRoomCtx.fp : null;
        state.roomUi.chatPinnedId = rec.id;
        state.roomUi.chatPinnedFp = fp;
        if (fp) writeStoredChatPin(fp, rec.id);
        applyChatPinnedUI();
        return true;
      }
      function unpinChatMessage(persist = true) {
        const fp = state.roomUi.chatPinnedFp || (state.chatRoomCtx && state.chatRoomCtx.fp) || null;
        state.roomUi.chatPinnedId = null;
        state.roomUi.chatPinnedFp = null;
        if (persist && fp) writeStoredChatPin(fp, null);
        applyChatPinnedUI();
      }
      function restoreChatPinForRoom(fp) {
        const validFp = typeof fp === 'string' && /^[0-9a-f]{24}$/.test(fp);
        const saved = validFp ? readStoredChatPin(fp) : null;
        if (validFp && saved && state.chatRecords.some((r) => r && r.id === saved)) {
          state.roomUi.chatPinnedId = saved;
          state.roomUi.chatPinnedFp = fp;
        } else {
          state.roomUi.chatPinnedId = null;
          state.roomUi.chatPinnedFp = validFp ? fp : null;
          if (validFp && saved) writeStoredChatPin(fp, null);
        }
        applyChatPinnedUI();
      }
      function ensureChatTypingIndicator() {
        let el = document.getElementById('chatTypingIndicator');
        if (!el) {
          el = document.createElement('div');
          el.id = 'chatTypingIndicator';
          el.className = 'chat-typing hidden';
          el.setAttribute('role', 'status');
          el.setAttribute('aria-live', 'polite');
          const card = els.chatCard;
          const reply = els.chatReplyBar;
          if (card && reply && reply.parentElement === card) card.insertBefore(el, reply);
          else if (card && els.chatComposer && els.chatComposer.parentElement === card) card.insertBefore(el, els.chatComposer);
          else if (card) card.appendChild(el);
          else document.body.appendChild(el);
        }
        return el;
      }
      function renderChatTypingIndicator() {
        const el = ensureChatTypingIndicator();
        if (!el) return;
        const map = state.roomUi.typingPeers;
        if (!(map instanceof Map) || !map.size) {
          el.classList.add('hidden');
          el.textContent = '';
          return;
        }
        const peerId = map.keys().next().value;
        const name = chatPeerName(peerId) || shortPeerId(peerId);
        el.textContent = t('chat.typing', { name: name || '…' });
        el.classList.remove('hidden');
      }
      function broadcastChatTyping(on) {
        const payload = encodeCtrlFrame({
          type: 'chat-typing', v: 1, from: state.peerId, on: !!on,
        });
        for (const se of openCtrlSessions()) {
          try { se.dcCtrl.send(payload); } catch (_) {}
        }
      }
      function signalChatTypingFromInput() {
        const hasText = !!(els.chatInput && els.chatInput.value);
        if (!hasText) { stopChatTypingOutgoing(); return; }
        const now = Date.now();
        if (now - state.roomUi.typingSentAt >= CHAT_TYPING_THROTTLE_MS) {
          state.roomUi.typingOutgoing = true;
          state.roomUi.typingSentAt = now;
          broadcastChatTyping(true);
        }
      }
      function stopChatTypingOutgoing() {
        if (!state.roomUi.typingOutgoing) return;
        state.roomUi.typingOutgoing = false;
        broadcastChatTyping(false);
      }
      function clearChatTypingPeer(peerId) {
        const map = state.roomUi.typingPeers;
        if (!(map instanceof Map)) return;
        const entry = map.get(peerId);
        if (!entry) return;
        clearTimeout(entry.timer);
        map.delete(peerId);
        renderChatTypingIndicator();
      }
      function clearChatTypingState() {
        const map = state.roomUi.typingPeers;
        if (map instanceof Map) {
          for (const entry of map.values()) clearTimeout(entry && entry.timer);
          map.clear();
        }
        state.roomUi.typingOutgoing = false;
        state.roomUi.typingSentAt = 0;
        renderChatTypingIndicator();
      }
      function handleChatTyping(session, msg) {
        try {
          if (!chatEnhancementFrameCurrent(session)) return;
          if (msg.from !== session.remotePeerId || msg.from === state.peerId) return;
          const peerId = session.remotePeerId;
          const map = state.roomUi.typingPeers;
          if (!(map instanceof Map)) return;
          const existing = map.get(peerId);
          if (existing) { clearTimeout(existing.timer); existing.timer = null; }
          if (!msg.on) {
            if (existing) { map.delete(peerId); renderChatTypingIndicator(); }
            return;
          }
          if (!existing && map.size >= CHAT_TYPING_MAX_PEERS) return;
          const entry = { timer: null };
          entry.timer = setTimeout(() => {
            const current = map.get(peerId);
            if (current === entry) { map.delete(peerId); renderChatTypingIndicator(); }
          }, CHAT_TYPING_AUTO_OFF_MS);
          map.set(peerId, entry);
          renderChatTypingIndicator();
        } catch (_) {}
      }
      function ensureChatContextActions() {
        const menu = els.chatContextMenu;
        if (!menu) return;
        const deleteBtn = menu.querySelector('[data-chat-action="delete"]');
        for (const [action, key] of [['react', 'chat.react'], ['edit', 'chat.edit'], ['pin', 'chat.pin']]) {
          if (menu.querySelector('[data-chat-action="' + action + '"]')) continue;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('role', 'menuitem');
          btn.className = 'chat-context-item';
          btn.dataset.chatAction = action;
          btn.setAttribute('data-i18n', key);
          btn.textContent = t(key);
          if (deleteBtn) menu.insertBefore(btn, deleteBtn); else menu.appendChild(btn);
        }
      }

      // ---------- message multi-select (per-frame transient; no persistence) ----------
      function chatSelectionSet() {
        return state.roomUi.chatSelection instanceof Set ? state.roomUi.chatSelection : null;
      }
      // Keep selection DOM/bar/composer exactly in step with state. Selected
      // ids absent from the bounded records are dropped (eviction/delete/clear
      // can never leave stale selection) and an empty set exits the mode.
      function syncChatSelectionUI() {
        const list = els.chatList;
        let sel = chatSelectionSet();
        // Inactive and already clean: nothing to scan or mutate.
        if (!sel && !(list && list.classList.contains('chat-selecting'))) return false;
        if (sel) {
          // state.chatSeen is the bounded record-id index (kept in step by
          // append/trim/delete/load/clear); drop any stale selected id.
          for (const id of Array.from(sel)) if (!state.chatSeen.has(id)) sel.delete(id);
          if (!sel.size) { state.roomUi.chatSelection = null; sel = null; }
        }
        const active = !!sel;
        if (list) {
          list.classList.toggle('chat-selecting', active);
          if (active) {
            list.setAttribute('role', 'listbox');
            list.setAttribute('aria-multiselectable', 'true');
          } else {
            list.setAttribute('role', 'log');
            list.removeAttribute('aria-multiselectable');
          }
          list.querySelectorAll('.chat-msg[data-chat-id]').forEach((node) => {
            const selected = active && sel.has(node.dataset.chatId);
            node.classList.toggle('chat-selected', selected);
            if (active) {
              node.setAttribute('role', 'option');
              node.setAttribute('aria-selected', selected ? 'true' : 'false');
              node.setAttribute('tabindex', '0');
            } else {
              node.removeAttribute('role');
              node.removeAttribute('aria-selected');
              node.removeAttribute('tabindex');
            }
            node.querySelectorAll('button, a, input, textarea, select, summary').forEach((ctrl) => {
              if (active) {
                ctrl.setAttribute('inert', '');
                ctrl.setAttribute('tabindex', '-1');
              } else {
                ctrl.removeAttribute('inert');
                ctrl.removeAttribute('tabindex');
              }
            });
          });
        }
        if (els.chatSelectionBar) els.chatSelectionBar.classList.toggle('hidden', !active);
        if (els.chatComposer) els.chatComposer.classList.toggle('hidden', active);
        const n = active ? sel.size : 0;
        if (els.chatSelectionCount) els.chatSelectionCount.textContent = active ? t('chat.selection.count', { n }) : '';
        if (els.chatSelectionCopy) els.chatSelectionCopy.disabled = !active || n === 0;
        if (els.chatSelectionDelete) els.chatSelectionDelete.disabled = !active || n === 0;
        return active;
      }
      function exitChatSelection({ focus = true } = {}) {
        const active = state.roomUi.chatSelection instanceof Set;
        state.roomUi.chatSelection = null;
        syncChatSelectionUI();
        if (active && focus && els.chatInput) {
          autoGrowChatInput();
          els.chatInput.focus({ preventScroll: true });
        }
        return active;
      }
      // Context-menu Select enters with THAT message selected; bubble clicks/
      // taps toggle (children included, their controls never fire).
      function enterChatSelection(id) {
        const rec = chatRecordById(id);
        if (!rec) return false;
        if (state.roomUi.chatEditing) cancelChatEdit(true);
        cancelChatReply();
        hideChatEmojiPicker();
        resetChatSwipe();
        cancelChatLongPress();
        state.roomUi.chatSelection = new Set([rec.id]);
        syncChatSelectionUI();
        const node = els.chatList && els.chatList.querySelector('[data-chat-id="' + CSS.escape(rec.id) + '"]');
        if (node) node.focus({ preventScroll: true });
        return true;
      }
      function toggleChatSelection(id) {
        const sel = chatSelectionSet();
        const rec = chatRecordById(id);
        if (!sel || !rec) return false;
        if (sel.has(rec.id)) sel.delete(rec.id);
        else sel.add(rec.id);
        if (!sel.size) { exitChatSelection({ focus: true }); return true; }
        syncChatSelectionUI();
        const node = els.chatList && els.chatList.querySelector('[data-chat-id="' + CSS.escape(rec.id) + '"]');
        if (node) node.focus({ preventScroll: true });
        return true;
      }
      async function copySelectedChatMessages() {
        const sel = chatSelectionSet();
        if (!sel || !sel.size) return;
        const parts = [];
        for (const rec of state.chatRecords) {
          if (!rec || !sel.has(rec.id)) continue;
          const part = rec.kind === 'file' && rec.file
            ? [rec.text || '', rec.file.name || ''].filter(Boolean).join('\n')
            : (rec.text || '');
          if (part) parts.push(part);
        }
        await copyText(parts.join('\n'), t('chat.selection.copied', { n: sel.size }));
      }
      async function confirmDeleteSelectedChat() {
        const sel = chatSelectionSet();
        if (!sel || !sel.size) return;
        if (!window.confirm(t('chat.selection.delete.confirm', { n: sel.size }))) return;
        const ctx = state.chatRoomCtx;
        exitChatSelection({ focus: false });
        const status = await deleteChatRecords(sel);
        if (state.chatRoomCtx === ctx) {
          showToast(t(status), status === 'chat.deleted' ? 'ok' : 'err');
          if (els.chatInput) els.chatInput.focus({ preventScroll: true });
        }
      }
      function buildChatRecord(text, kind, file) {
        const replyTo = sanitizeChatReplyTo(state.roomUi.chatReply && state.roomUi.chatReply.id);
        return {
          id: 'c_' + randomString(20), from: state.peerId, fromShort: chatPeerShort(state.peerId),
          name: sanitizeChatName(state.displayName), text: sanitizeChatText(text),
          ts: Date.now(), kind: kind || 'text', file: file || null, replyTo, mine: true, read: true,
        };
      }
      function fanOutChatRecord(rec) {
        const sentTo = [];
        const payload = encodeCtrlFrame({
          type: 'chat-message', v: 1, id: rec.id, from: state.peerId,
          name: rec.name || '', text: rec.text || '', ts: rec.ts, kind: rec.kind,
          file: rec.file ? { name: rec.file.name, size: rec.file.size, mime: rec.file.mime } : null,
          ...(rec.replyTo ? { replyTo: rec.replyTo } : {}),
        });
        for (const se of openCtrlSessions()) {
          try {
            se.dcCtrl.send(payload);
            // readSync may arrive after the first live text (e.g. slow IDB).
            if (!se.readSyncRequested) (se.readSyncCovered ??= new WeakSet()).add(rec);
            if (typeof se.remotePeerId === 'string' && se.remotePeerId) sentTo.push(se.remotePeerId);
          } catch (_) {}
        }
        return sentTo;
      }
      // Telegram-style growth: the textarea starts single-line, grows with
      // content (native field-sizing, JS fallback), caps with scroll, and
      // resets after send/clear. Enter/Shift-Enter/IME handling is untouched.
      function autoGrowChatInput() {
        const ta = els.chatInput;
        if (!ta) return;
        if (window.CSS && CSS.supports && CSS.supports('field-sizing: content')) return;
        ta.style.height = 'auto';
        ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
      }
      function resetChatInput() {
        if (!els.chatInput) return;
        els.chatInput.value = '';
        els.chatInput.style.height = '';
        autoGrowChatInput();
        embedSyncDraft();
        stopChatTypingOutgoing();
      }
      function sendChatText() {
        if (state.roomUi.chatEditing) { commitChatEdit(); return; }
        const raw = els.chatInput ? els.chatInput.value : '';
        const text = sanitizeChatText(raw);
        if (!text) return;
        if (Array.from(raw).length > CHAT_TEXT_MAX_CODEPOINTS) { setChatStatus('chat.too.long', { max: CHAT_TEXT_MAX_CODEPOINTS }); return; }
        const rec = buildChatRecord(text, 'text', null);
        if (!appendChatRecord(rec)) return;
        cancelChatReply();
        resetChatInput();
        const sentPeers = fanOutChatRecord(rec);
        if (sentPeers.length) markChatDeliverySent(rec, sentPeers);
        persistChatRecordForSend('append');
        setChatStatus(sentPeers.length ? null : 'chat.no.peers');
        // Sending always brings the sender back to the latest message.
        scrollChatToLatest();
      }
      function sendChatFiles(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return;
        // Sender-side mirror of the receiver's per-file cap: a file above
        // FILE_RECEIVE_MAX_SIZE can never be accepted, so reject it up front
        // (one toast for the batch, no File reads) and keep sending the rest.
        let oversize = 0;
        const sendable = files.filter((file) => {
          if (!(file && Number.isFinite(file.size) && file.size > FILE_RECEIVE_MAX_SIZE)) return true;
          oversize++;
          return false;
        });
        if (oversize) showToast(t('file.too.large'), 'err');
        if (!sendable.length) return;
        const ready = getFileSendTargets(true);
        if (!ready.length) { setChatStatus('chat.file.unavailable'); showToast(t('file.not.ready'), 'err'); return; }
        const caption = sanitizeChatText(els.chatInput ? els.chatInput.value : '');
        resetChatInput();
        createChatFileTransfers(sendable, caption);
      }
      function createChatFileTransfers(files, caption) {
        const senderName = sanitizeChatName(state.displayName);
        // Tag BEFORE enqueue/end-to-end: enqueue creates the only tObj (single
        // validated path) with chat fields set at construction, so the first
        // file-meta already carries them. Receiver keys its single chat card
        // by that tObj's receiver-local id.
        // One durable aid per attachment, generated BEFORE enqueue so the
        // first file-meta already carries it (lowercase: must pass the
        // ^[a-z0-9_]{8,48}$ receiver validation).
        const replyTo = sanitizeChatReplyTo(state.roomUi.chatReply && state.roomUi.chatReply.id);
        const created = enqueueFilesForSend(files, {
          chat: true,
          caption, senderName,
          replyTo,
          aidList: files.map(() => ('a_' + randomString(20)).toLowerCase()),
        });
        (created || []).forEach((tObj) => {
          const aid = tObj.chatAid;
          const rec = buildChatRecord(caption, 'file', { transferId: tObj.id, aid, name: tObj.name, size: tObj.size, mime: tObj.mime });
          appendChatRecord(rec);
          persistChatRecordForSend('append');
        });
        if (created && created.length) { cancelChatReply(); renderTransfers(); }
        return created;
      }

      // ---------- durable local history (IndexedDB; encrypted at rest) ----------
      // Why NOT cookies: a cookie is capped at ~4 KiB per entry, so neither
      // arbitrary chat text nor attachment bytes fit; cookies also accompany
      // EVERY same-origin request, sending retained content to the static
      // host. IndexedDB is partitioned per origin, never auto-attached to
      // requests, and holds megabytes. Retention: each ROOM's records+blobs
      // share one 48h deadline, refreshed on every persist and on
      // leave/pagehide (so leaving starts a fresh 48h); pruned on app
      // startup, on room access and after every store write; per-room 200
      // records and a 512 MB aggregate attachment ceiling.
      // At-rest encryption: records AES-GCM under the same per-room HKDF
      // key flow as the old cookie entries (domain-separated), attachment
      // bytes AES-GCM in 1 MiB chunks. Nothing plaintext (room token,
      // messages, names, file bytes) ever reaches disk. Everything here is
      // identity-guarded: a queued write for a room the user already left
      // still commits THAT room's synchronous snapshot, never another
      // room's live state.
      function openChatDbConnection(version) {
        return new Promise((resolve, reject) => {
          let blocked = false;
          const req = version ? indexedDB.open(CHAT_IDB_NAME, version) : indexedDB.open(CHAT_IDB_NAME);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(CHAT_IDB_MSGS)) db.createObjectStore(CHAT_IDB_MSGS);
            const files = db.objectStoreNames.contains(CHAT_IDB_FILES)
              ? req.transaction.objectStore(CHAT_IDB_FILES)
              : db.createObjectStore(CHAT_IDB_FILES);
            if (!files.indexNames.contains('atTotal')) files.createIndex('atTotal', ['at', 'total']);
          };
          req.onsuccess = () => {
            // A blocked request can still complete after we gave up waiting;
            // close that late handle instead of leaking an unreferenced one.
            if (blocked) { try { req.result.close(); } catch (_) {} return; }
            resolve(req.result);
          };
          req.onerror = () => reject(req.error || new Error('idb open failed'));
          req.onblocked = () => {
            blocked = true;
            reject(Object.assign(new Error('idb blocked'), { name: 'BlockedError' }));
          };
        });
      }
      async function openChatDb() {
        if (state.chatDb) return state.chatDb;
        if (!('indexedDB' in window)) { state.chatStorageOk = false; updateChatStatus(); return null; }
        // ONE attempt per null handle: concurrent operations and a burst of
        // reopen calls share it, so two local opens can never race to adopt
        // (and close) each other's connection.
        if (state.chatDbOpening) return state.chatDbOpening;
        const opening = (async () => {
          let db;
          try {
            db = await openChatDbConnection(CHAT_IDB_VERSION);
          } catch (err) {
            // Another same-origin tab may already have upgraded the schema.
            // Adopt the CURRENT version instead of wedging storage until a
            // reload; only VersionError takes this fallback.
            if (!err || err.name !== 'VersionError') throw err;
            db = await openChatDbConnection();
          }
          // A newer tab upgrading the schema invalidates THIS connection;
          // close immediately so its versionchange is not blocked, and null
          // the cached handle. Later operations call openChatDb() again and
          // reopen at the then-current version.
          db.onversionchange = () => {
            try { db.close(); } catch (_) {}
            if (state.chatDb === db) state.chatDb = null;
          };
          db.onclose = () => { if (state.chatDb === db) state.chatDb = null; };
          if (state.chatDb && state.chatDb !== db) {
            try { db.close(); } catch (_) {}
            return state.chatDb;
          }
          state.chatDb = db;
          return db;
        })().catch((err) => {
          // A blocked upgrade (an older tab still holds its connection) is
          // surfaced as storage unavailable, never as a silent success. The
          // next operation retries, so a later close/reopen recovers.
          state.chatStorageOk = false;
          updateChatStatus();
          console.warn('chat db open failed:', err && err.name);
          return null;
        }).finally(() => {
          if (state.chatDbOpening === opening) state.chatDbOpening = null;
        });
        state.chatDbOpening = opening;
        return opening;
      }
      // Room key material for the durable store: same derivation flow as the
      // legacy cookie entries, but info domain-separated for the IDB entry
      // format. fp is a truncated SHA-256 of the room token (lookup only).
      async function deriveChatRoomFingerprint(roomToken) {
        const token = normalizeRoomToken(roomToken);
        if (!token) return null;
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('v-donz-si/chat-fp/v3:' + token));
        return Array.from(new Uint8Array(digest)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
      }
      async function deriveChatRoomMaterial(roomToken, fingerprint = null) {
        const token = normalizeRoomToken(roomToken);
        if (!token) return null;
        const fp = await (fingerprint || deriveChatRoomFingerprint(token));
        if (!fp) return null;
        const prk = await crypto.subtle.importKey('raw', new TextEncoder().encode('v-donz-si/chat-seed/v2:' + token), 'HKDF', false, ['deriveKey']);
        const key = await crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('v-donz-si/chat-salt/v2'), info: new TextEncoder().encode('v-donz-si/chat-idb-entry/v3') },
          prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        // Attachment bytes use their OWN AEAD key, domain-separated from the
        // record-entry key: compromising/handling one purpose never weakens
        // the other, and a byte row can never be decrypted as a record entry.
        const attachmentKey = await crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('v-donz-si/chat-salt/v2'), info: new TextEncoder().encode('v-donz-si/chat-idb-attachment/v4') },
          prk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        return { key, attachmentKey, fp };
      }
      // Room-level retention: the WHOLE room's records+blobs share one
      // `expiresAt` deadline, refreshed to now+48h on every persist (i.e.
      // every local chat activity and each flush) and critically on
      // leave/pagehide — so leaving the conversation starts a FRESH 48h
      // window for everything in that room, and old messages in a
      // long-running conversation are not dropped while it is active.
      async function encryptChatRecords(material, data) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const plain = new TextEncoder().encode(JSON.stringify({
          v: 3, revision: Number.isSafeInteger(data.revision) && data.revision > 0 ? data.revision : 0,
          expiresAt: data.expiresAt || 0, records: data.records, exclusions: data.exclusions || [],
        }));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, material.key, plain));
        const merged = new Uint8Array(12 + ct.length);
        merged.set(iv, 0); merged.set(ct, 12);
        return merged;
      }
      async function decryptChatRecords(material, bytes) {
        if (!bytes || !material || !bytes.length || bytes.length < 13) return null;
        try {
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, material.key, bytes.slice(12));
          const obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
          // Stored shape: { v:3, expiresAt, records:[...], exclusions:[...] }
          // (the room's shared 48h deadline rides along for the pruner).
          // A legacy nested shape { records: { records, exclusions } } is
          // normalized so both eras decrypt.
          let inner = null;
          if (obj && Array.isArray(obj.records)) inner = { records: obj.records, exclusions: obj.exclusions || [], expiresAt: Number(obj.expiresAt) || 0, revision: Number(obj.revision) || 0 };
          else if (obj && obj.records && Array.isArray(obj.records.records)) inner = { ...obj.records, expiresAt: Number(obj.expiresAt) || 0, revision: Number(obj.revision) || 0 };
          return inner;
        } catch (_) { return null; }
      }
      function withChatPersistLock(task) {
        const run = state.chatPersistChain.then(task, task);
        state.chatPersistChain = run.catch(() => {});
        return run;
      }
      function idbRequest(request) {
        return new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error || new Error('idb request failed'));
        });
      }
      function idbTxComplete(tx) {
        return new Promise((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('idb tx failed'));
          tx.onabort = () => reject(tx.error || new Error('idb tx aborted'));
        });
      }
      function chatRecordAid(rec) {
        return rec && rec.kind === 'file' && rec.file && typeof rec.file.aid === 'string' ? rec.file.aid : '';
      }
      function chatRecordSuppressedByExclusions(rec, exclusions) {
        if (!rec || !rec.id || !(exclusions instanceof Map)) return false;
        if (exclusions.has(rec.id)) return true;
        const aid = chatRecordAid(rec);
        if (!aid) return false;
        for (const value of exclusions.values()) {
          if (value && typeof value === 'object' && value.aid === aid) return true;
        }
        return false;
      }
      function mergeChatPersistReceiptState(latest, page) {
        const merged = { ...latest };
        if (page.read === true) merged.read = true;
        // Keep the identity attached to the winning incoming read receipt.
        if (latest.readReceipt !== 'read' && (page.readReceipt === 'read' ||
            (!latest.readReceipt && page.readReceipt === 'pending'))) {
          merged.readReceipt = page.readReceipt;
          merged.readerId = page.readerId;
        }
        if (latest.recipientCount || page.recipientCount || latest.readers || page.readers ||
            latest.pendingReaders || page.pendingReaders) {
          const readers = new Map();
          const pending = new Set();
          for (const rec of [latest, page]) {
            for (const reader of rec.readers || []) {
              const previous = readers.get(reader.id);
              if (!previous || reader.at > previous.at) readers.set(reader.id, reader);
            }
            for (const id of rec.pendingReaders || []) pending.add(id);
          }
          for (const id of readers.keys()) pending.delete(id);
          merged.recipientCount = Math.max(latest.recipientCount || 0, page.recipientCount || 0,
            readers.size + pending.size);
          merged.readers = Array.from(readers.values());
          if (pending.size) merged.pendingReaders = Array.from(pending);
          else delete merged.pendingReaders;
          // A read ACK also implies delivery if the delivery ACK was lost.
          if (readers.size) merged.delivery = 'delivered';
        }
        if (page.delivery === 'delivered' || latest.delivery === 'delivered') merged.delivery = 'delivered';
        else if (!merged.delivery && page.delivery === 'sent') merged.delivery = 'sent';
        return merged;
      }
      function mergeChatPersistContentState(latest, page) {
        const merged = mergeChatPersistReceiptState(latest, page);
        const a = chatEnhancementState(latest), b = chatEnhancementState(page);
        const enhancements = {};
        const editOrder = compareChatEnhancementClocks(a?.edit, b?.edit);
        // Legacy edits have no operation identity. Use text as the final
        // deterministic fallback, never snapshot/array arrival order.
        const edit = latest.edited !== true ? page : page.edited !== true ? latest :
          editOrder > 0 ? latest : editOrder < 0 ? page : latest.text >= page.text ? latest : page;
        if (edit.edited === true) {
          merged.text = edit.text;
          merged.edited = true;
          const clock = edit === latest ? a?.edit : b?.edit;
          if (clock) enhancements.edit = clock;
        }
        const reactions = {}, reactionState = {};
        for (const emoji of CHAT_REACTION_EMOJI) {
          const left = chatReactionSnapshot(latest, emoji, a), right = chatReactionSnapshot(page, emoji, b);
          const entries = [];
          for (const id of new Set([...left.peers.keys(), ...right.peers.keys()])) {
            const x = left.peers.get(id), y = right.peers.get(id);
            if (!x && compareChatEnhancementClocks(y.clock, left.floor) <= 0) continue;
            if (!y && compareChatEnhancementClocks(x.clock, right.floor) <= 0) continue;
            const order = compareChatEnhancementClocks(x?.clock, y?.clock);
            // Removes win an identical clock (legacy or malformed duplicate),
            // while distinct actors totally order genuine concurrent ops.
            entries.push(order > 0 ? x : order < 0 ? y : !x.present ? x : y);
          }
          const floor = compareChatEnhancementClocks(left.floor, right.floor) >= 0 ? left.floor : right.floor;
          const value = compactChatReactionState(entries, floor);
          const peers = chatVisibleReactionPeers(value.peers);
          if (peers.length) reactions[emoji] = peers;
          if (a?.reactions?.[emoji] || b?.reactions?.[emoji] || value.floor) reactionState[emoji] = value;
        }
        if (Object.keys(reactions).length) merged.reactions = reactions;
        else delete merged.reactions;
        if (Object.keys(reactionState).length) enhancements.reactions = reactionState;
        if (Object.keys(enhancements).length) merged.enhancementState = enhancements;
        else delete merged.enhancementState;
        delete merged.enhancementRev;
        return merged;
      }
      // Cross-tab writes join receipt progress and logical enhancement state,
      // retaining other durable fields. Tombstones are applied last so an old
      // tab can never resurrect a delete or clear, even with a newer revision.
      function mergeChatPersistRecords(latest, page, exclusions, mode, clearAt, insertIds = new Set(), clearIds = null) {
        const out = [];
        const positions = new Map();
        const add = (rec) => {
          if (!rec || typeof rec.id !== 'string' || !rec.id) return;
          if (mode === 'clear' && (clearIds ? clearIds.has(rec.id) : Number(rec.ts) <= clearAt)) return;
          const index = positions.get(rec.id);
          if (index !== undefined) out[index] = mergeChatPersistContentState(out[index], rec);
          else { positions.set(rec.id, out.length); out.push(rec); }
        };
        for (const rec of Array.isArray(latest) ? latest : []) add(rec);
        // Absence from the retained window is not insertion intent: a stale
        // loaded record may already have been evicted by another tab. Still
        // merge edits/reactions/receipts for every id that remains durable.
        for (const rec of Array.isArray(page) ? page : []) {
          if (rec && (positions.has(rec.id) || insertIds.has(rec.id))) add(rec);
        }
        return out.filter((rec) => !chatRecordSuppressedByExclusions(rec, exclusions))
          .slice(-CHAT_RETENTION_MAX_RECORDS);
      }
      async function persistChatRoom(ctx, records, exclusions, options = null) {
        if (!ctx || !ctx.key || !ctx.fp) return;
        // Capture the clear generation BEFORE any await: a clear that lands
        // while this call reopens the DB must still invalidate the caller's
        // pre-clear snapshot.
        const generationAtCall = ctx.clearGeneration || 0;
        const migrationSnapshot = records === undefined;
        const snapshot = migrationSnapshot ? null : records.map(persistedChatRecord);
        const pendingInserts = (source) => new Map(source
          .filter((rec) => state.chatPendingInserts.has(rec)).map((rec) => [rec.id, rec]));
        let inserts = migrationSnapshot ? null : pendingInserts(records);
        const mode = options && options.mode || 'merge';
        const clearAt = options && Number.isFinite(options.clearAt) ? options.clearAt : 0;
        const clearIds = options && options.clearIds || null;
        if (!await openChatDb()) return;
        const expiresAt = Date.now() + CHAT_RETENTION_MS;
        const exclusionList = (map) => map
          ? Array.from(map.entries()).map(([id, value]) => {
            const ts = chatExclusionTimestamp(value);
            if (!Number.isFinite(ts)) return null;
            const entry = { id, ts };
            if (value && typeof value === 'object' && value.aid) entry.aid = value.aid;
            return entry;
          }).filter(Boolean)
          : [];
        try {
          const written = await withChatPersistLock(async () => {
            const db = await openChatDb();
            if (!db) return false;
            const active = state.chatRoomCtx === ctx;
            if (migrationSnapshot && !active) return false;
            let generation = active ? (ctx.clearGeneration || 0) : generationAtCall;
            let current = active ? state.chatExclusions : exclusions;
            const useLive = migrationSnapshot || (active && generation !== generationAtCall);
            let currentRecords = useLive ? state.chatRecords.map(persistedChatRecord) : snapshot;
            if (useLive) inserts = pendingInserts(state.chatRecords);
            for (let attempt = 0; attempt < 3; attempt++) {
              // Read and decrypt the newest entry before constructing the
              // payload. This is deliberately repeated after a compare failure:
              // another tab may have committed between our read and put.
              const readTx = db.transaction(CHAT_IDB_MSGS, 'readonly');
              const latestBytes = await idbRequest(readTx.objectStore(CHAT_IDB_MSGS).get(ctx.fp));
              const latest = latestBytes ? await decryptChatRecords(ctx, latestBytes) : null;
              const mergedExclusions = mergeChatExclusions(
                chatExclusionsFromRoom(latest && latest.exclusions), current);
              const insertIds = new Set(Array.from(inserts || [])
                .filter(([, rec]) => state.chatPendingInserts.has(rec)).map(([id]) => id));
              const mergedRecords = mergeChatPersistRecords(
                latest && latest.records, currentRecords, mergedExclusions, mode, clearAt, insertIds, clearIds);
              // A clear tombstones every durable record it removes, including
              // records unknown to this stale page. Keep records created after
              // the clear and never let their ids enter the tombstone set.
              if (mode === 'clear' && latest && Array.isArray(latest.records)) {
                for (const rec of latest.records) {
                  if (rec && rec.id && (clearIds ? clearIds.has(rec.id) : Number(rec.ts) <= clearAt)
                    && !mergedRecords.some((r) => r.id === rec.id)) {
                    const tomb = { ts: clearAt || Date.now() };
                    const aid = chatRecordAid(rec);
                    if (aid) tomb.aid = aid;
                    mergedExclusions.set(rec.id, tomb);
                  }
                }
              }
              const revision = Math.max(Number(latest && latest.revision) || 0, Number(ctx.revision) || 0) + 1;
              const payload = await encryptChatRecords(ctx, {
                records: mergedRecords, exclusions: exclusionList(mergedExclusions), expiresAt, revision,
              });
              if (active && (ctx.clearGeneration || 0) !== generation) {
                generation = ctx.clearGeneration || 0;
                current = state.chatExclusions;
                currentRecords = state.chatRecords.map(persistedChatRecord);
                inserts = pendingInserts(state.chatRecords);
                continue;
              }
              // Optimistic compare inside the mutation transaction prevents a
              // stale page from replacing a newer cross-tab commit. The entry
              // ciphertext is the conflict token; random AES-GCM IVs make each
              // successful write distinct, including equal plaintext.
              const tx = db.transaction(CHAT_IDB_MSGS, 'readwrite');
              const store = tx.objectStore(CHAT_IDB_MSGS);
              const observed = await idbRequest(store.get(ctx.fp));
              if (!sameChatCiphertext(latestBytes, observed)) { try { tx.abort(); } catch (_) {} continue; }
              store.put(payload, ctx.fp);
              store.put({ expiresAt }, chatExpirySidecarKey(ctx.fp));
              await idbTxComplete(tx);
              ctx.revision = revision;
              // A queued snapshot must stop treating these ids as inserts as
              // soon as an earlier write acknowledges them (even if retention
              // or a tombstone omitted them from that write's final window).
              for (const rec of (inserts || new Map()).values()) state.chatPendingInserts.delete(rec);
              return true;
            }
            return false;
          });
          if (written) state.chatStorageOk = true;
          return !!written;
        } catch (err) {
          state.chatStorageOk = false;
          updateChatStatus();
          console.warn('chat history persist failed:', err && err.name);
          return false;
        }
      }
      function chatExclusionTimestamp(value) {
        return value && typeof value === 'object' ? value.ts : value;
      }
      // Merge tombstone sources by newest timestamp, keeping an attachment
      // id when the newer copy omits it, and cap the result to the newest set.
      function mergeChatExclusions(...sources) {
        const merged = new Map();
        for (const source of sources) {
          const entries = source instanceof Map ? source.entries()
            : Array.isArray(source) ? source.map((e) => [e && e.id, e]) : [];
          for (const [id, value] of entries) {
            if (typeof id !== 'string' || !id || id.length > 80) continue;
            const ts = chatExclusionTimestamp(value);
            const aid = value && typeof value === 'object' ? value.aid : undefined;
            if (!Number.isFinite(ts) || (aid !== undefined && (typeof aid !== 'string' || aid.length > 48))) continue;
            const previous = merged.get(id);
            if (previous && previous.ts > ts) continue;
            const tomb = { ts };
            if (aid) tomb.aid = aid;
            else if (previous && previous.aid) tomb.aid = previous.aid;
            merged.set(id, tomb);
          }
        }
        if (merged.size <= CHAT_EXCLUSIONS_MAX) return merged;
        return new Map(Array.from(merged.entries())
          .sort((a, b) => b[1].ts - a[1].ts)
          .slice(0, CHAT_EXCLUSIONS_MAX));
      }
      // Attachment rows are versioned PER ROW: v4 binds every sealed chunk
      // (including the single empty record of a zero-byte file) to the room
      // fingerprint, durable aid, exact total/chunk geometry and the trust
      // bit. Rows persisted before this version have no `v` and stay
      // readable with the legacy record key during their normal retention.
      const CHAT_ATTACHMENT_ROW_VERSION = 4;
      function chatAttachmentAad(ctx, aid, total, chunkIdx, totalChunks, senderAttested) {
        // JSON array of fixed-typed fields (numbers/strings/boolean): an
        // unambiguous encoding, no separator-collision ambiguity.
        return new TextEncoder().encode(JSON.stringify([
          CHAT_ATTACHMENT_ROW_VERSION, ctx.fp, aid, total, chunkIdx, totalChunks, senderAttested === true
        ]));
      }
      // Attachment bytes: AES-GCM sealed per 1 MiB chunk. Stored under
      // roomFp|aid so records and blobs share one room scope. Quota failures
      // (QuotaExceededError) surface as chatStorageOk=false, never as a
      // silent fake "persisted".
      async function persistChatAttachmentBytes(ctx, aid, blob, senderAttested) {
        if (!ctx || !ctx.key || !ctx.attachmentKey) return false;
        const generation = ctx.clearGeneration;
        const excluded = () => generation !== ctx.clearGeneration || ctx.deletedAids?.has(aid)
          || (ctx === state.chatRoomCtx && chatAidExcluded(aid));
        if (excluded() || blob.size > CHAT_RETENTION_MAX_FILE_BYTES) return false;
        const writes = ctx.pendingAttachmentWrites || (ctx.pendingAttachmentWrites = new Map());
        writes.set(aid, (writes.get(aid) || 0) + 1);
        try {
          const total = blob.size;
          const totalChunks = Math.ceil(total / CHAT_FILE_ENCRYPT_CHUNK);
          const attested = senderAttested === true;
          // Keep ciphertext in immutable Blob backing, not one file-sized JS
          // array of Uint8Arrays. Each plaintext/encryption buffer dies after
          // its bounded slice has been sealed.
          const encryptedParts = [];
          const sealAttachmentPart = async (offset, chunkIdx) => {
            const plainSize = Math.min(CHAT_FILE_ENCRYPT_CHUNK, total - offset);
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const plain = await blob.slice(offset, offset + plainSize).arrayBuffer();
            const aad = chatAttachmentAad(ctx, aid, total, chunkIdx, totalChunks, attested);
            const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, ctx.attachmentKey, plain);
            return new Blob([iv, cipher]);
          };
          if (total === 0) {
            // Zero bytes still seal ONE authenticated record so the row's
            // existence and its (fp, aid, 0, 0) geometry are verified; an
            // empty packed Blob would carry no authentication at all.
            encryptedParts.push(await sealAttachmentPart(0, 0));
          } else {
            for (let offset = 0, chunkIdx = 0; offset < total; offset += CHAT_FILE_ENCRYPT_CHUNK, chunkIdx++) {
              encryptedParts.push(await sealAttachmentPart(offset, chunkIdx));
            }
          }
          const packed = new Blob(encryptedParts);
          let stored = false;
          await withChatPersistLock(async () => {
            const db = await openChatDb();
            if (!db || excluded()) return;
            const tx = db.transaction(CHAT_IDB_FILES, 'readwrite');
            const store = tx.objectStore(CHAT_IDB_FILES);
            const txDone = idbTxComplete(tx);
            const rows = [];
            const req = store.index('atTotal').openKeyCursor();
            req.onerror = () => { try { tx.abort(); } catch (_) {} };
            req.onsuccess = () => {
              const cursor = req.result;
              if (cursor) {
                const key = cursor.key;
                if (Array.isArray(key) && Number.isSafeInteger(key[1]) && key[1] >= 0) {
                  rows.push({ key: cursor.primaryKey, at: key[0], total: key[1] });
                }
                cursor.continue();
                return;
              }
              if (excluded()) return;
              const targetKey = ctx.fp + '|' + aid;
              const previous = rows.find((row) => row.key === targetKey);
              let aggregate = rows.reduce((sum, row) => sum + row.total, 0) - (previous ? previous.total : 0);
              const victims = [];
              for (const row of rows) {
                if (row.key === targetKey) continue;
                if (aggregate + total <= CHAT_RETENTION_MAX_FILE_BYTES) break;
                victims.push(row.key);
                aggregate -= row.total;
              }
              if (aggregate + total > CHAT_RETENTION_MAX_FILE_BYTES) return;
              victims.forEach((key) => store.delete(key));
              store.put({ v: CHAT_ATTACHMENT_ROW_VERSION, at: Date.now(), total, senderAttested: attested, packed }, targetKey);
              stored = true;
            };
            await txDone;
          });
          if (!stored) return false;
          state.chatStorageOk = true;
          return true;
        } catch (err) {
          state.chatStorageOk = false;
          updateChatStatus();
          console.warn('chat attachment persist failed:', err && err.name);
          return false;
        } finally {
          const remaining = writes.get(aid) - 1;
          if (remaining) writes.set(aid, remaining);
          else writes.delete(aid);
        }
      }
      async function loadChatAttachmentBytes(ctx, aid, throwOnError = false) {
        if (!ctx || !ctx.key) return null;
        try {
          const row = await withChatPersistLock(async () => {
            const db = await openChatDb();
            if (!db) {
              if (throwOnError) throw new Error('chat database unavailable');
              return null;
            }
            const tx = db.transaction(CHAT_IDB_FILES, 'readonly');
            return idbRequest(tx.objectStore(CHAT_IDB_FILES).get(ctx.fp + '|' + aid));
          });
          if (!row || !Number.isSafeInteger(row.total) || row.total < 0 || row.total > CHAT_SYNC_ATTACHMENT_MAX) return null;
          if (row.v === CHAT_ATTACHMENT_ROW_VERSION) {
            // v4: packed-only, own attachment key, AAD-bound geometry. A v4
            // row NEVER falls back to the legacy key/layout or to `chunks`:
            // a decryption/geometry mismatch is corruption, reported as such.
            if (!ctx.attachmentKey || !(row.packed instanceof Blob)) return null;
            const total = row.total;
            const totalChunks = Math.ceil(total / CHAT_FILE_ENCRYPT_CHUNK);
            const recordCount = total === 0 ? 1 : totalChunks;
            const attested = row.senderAttested === true;
            const plainParts = [];
            let packedOffset = 0;
            for (let chunkIdx = 0; chunkIdx < recordCount; chunkIdx++) {
              const plainSize = total === 0 ? 0 : Math.min(CHAT_FILE_ENCRYPT_CHUNK, total - chunkIdx * CHAT_FILE_ENCRYPT_CHUNK);
              const encrypted = new Uint8Array(await row.packed.slice(packedOffset, packedOffset + plainSize + 28).arrayBuffer());
              if (encrypted.byteLength !== plainSize + 28) return null;
              const aad = chatAttachmentAad(ctx, aid, total, chunkIdx, totalChunks, attested);
              plainParts.push(new Blob([await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: encrypted.subarray(0, 12), additionalData: aad }, ctx.attachmentKey, encrypted.subarray(12))]));
              packedOffset += plainSize + 28;
            }
            if (row.packed.size !== packedOffset) return null; // exact total record set, no trailing bytes
            const blob = new Blob(plainParts, { type: 'application/octet-stream' });
            if (blob.size !== total) return null;
            return { meta: { total, senderAttested: attested }, blob };
          }
          if (row.v !== undefined && row.v !== null) return null; // unknown version: fail closed
          // Legacy rows (no `v`): old record-entry key, no AAD, both the
          // packed layout and the older chunks layout remain readable.
          const plainParts = [];
          if (row.packed instanceof Blob) {
            let packedOffset = 0;
            for (let offset = 0; offset < row.total; offset += CHAT_FILE_ENCRYPT_CHUNK) {
              const plainSize = Math.min(CHAT_FILE_ENCRYPT_CHUNK, row.total - offset);
              const encrypted = new Uint8Array(await row.packed.slice(packedOffset, packedOffset + plainSize + 28).arrayBuffer());
              if (encrypted.byteLength !== plainSize + 28) return null;
              plainParts.push(new Blob([await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: encrypted.subarray(0, 12) }, ctx.key, encrypted.subarray(12))]));
              packedOffset += plainSize + 28;
            }
            // Exact payload geometry for legacy packed rows: an old zero-byte
            // attachment legitimately has an EMPTY packed Blob (0 === 0), while
            // a v4 zero-byte row with its version stripped carries one 28-byte
            // record and must not be accepted here; trailing bytes likewise
            // mean the row is not the layout this reader claims.
            if (row.packed.size !== packedOffset) return null;
          } else if (Array.isArray(row.chunks)) {
            // Read legacy v1 {chunks: Uint8Array[]} rows until normal expiry.
            for (const chunk of row.chunks) {
              if (!chunk || chunk.length < 13) return null;
              plainParts.push(new Blob([await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: chunk.subarray(0, 12) }, ctx.key, chunk.subarray(12))]));
            }
          } else return null;
          const blob = new Blob(plainParts, { type: 'application/octet-stream' });
          if (blob.size !== row.total) return null;
          return { meta: { total: row.total, senderAttested: row.senderAttested === true }, blob };
        } catch (error) {
          if (throwOnError) throw error;
          return null;
        }
      }
      // One guarded async read. Waiting for in-flight bytes belongs to the
      // batch scheduler, never to an individual missing/evicted attachment.
      async function waitChatAttachmentBytes(ctx, aid, session, replayLive, deadline, send) {
        const live = () => state.chatRoomCtx === ctx && Date.now() < deadline
          && isCurrentPeerSession(session) && session.dcCtrl && session.dcCtrl.readyState === 'open'
          && replayLive();
        if (!live()) return null;
        // A storage read can itself be queued behind a commit. Retire this
        // caller on cancellation/deadline without waiting for that IO; the
        // underlying read has no mutation and its late result is discarded.
        let timer, cancel;
        const stopped = new Promise((resolve) => {
          cancel = () => { clearTimeout(timer); resolve(null); };
          if (send) send.waits.add(cancel);
          const check = () => {
            if (!live()) { resolve(null); return; }
            timer = setTimeout(check, Math.min(CHAT_BYTES_POLL_MS, deadline - Date.now()));
          };
          check();
        });
        try {
          const stored = await Promise.race([loadChatAttachmentBytes(ctx, aid, true), stopped]);
          return live() ? stored : null;
        } finally {
          clearTimeout(timer);
          if (send) send.waits.delete(cancel);
        }
      }
      // Deletes THIS room's retained bytes row for one attachment id and
      // reports whether the durable row is actually gone: true when the
      // committed transaction left no row under this key (deleted, or none
      // was ever stored), false when the deletion could not complete —
      // callers surface that instead of claiming success. Success is
      // verified POST-commit (re-read), never inferred from pre-delete key
      // existence.
      async function removeChatAttachment(ctx, aid) {
        if (!ctx || !ctx.fp) return false;
        try {
          await withChatPersistLock(async () => {
            const db = await openChatDb();
            if (!db) return;
            const tx = db.transaction(CHAT_IDB_FILES, 'readwrite');
            tx.objectStore(CHAT_IDB_FILES).delete(ctx.fp + '|' + aid);
            await idbTxComplete(tx);
          });
          // Verify after the delete tx committed: a competing write may have
          // recreated the row; only an actually-absent row counts as gone.
          const remaining = await withChatPersistLock(async () => {
            const db = await openChatDb();
            if (!db) return null; // cannot verify: never claim the row is gone
            const tx = db.transaction(CHAT_IDB_FILES, 'readonly');
            const had = await idbRequest(tx.objectStore(CHAT_IDB_FILES).getKey(ctx.fp + '|' + aid));
            return !!had;
          });
          if (remaining === null) return false;
          return !remaining;
        } catch (err) {
          try {
            state.chatStorageOk = false;
            updateChatStatus();
            console.warn('chat attachment delete failed:', err && err.name);
          } catch (_) {}
          return false;
        }
      }
      // Local deletion tombstones: removing a record locally must not be
      // undone by history replay re-offering it. A donor stores replayed
      // copies under ITS OWN record ids, so the deleted rid alone cannot
      // match — a tombstone therefore also carries the record's durable
      // attachment id (aid) when it has one, and exclusion checks match
      // BOTH identities (legacy rid-only entries still exclude their rid).
      // Exclusions live with the room entry and are pruned with the same
      // 48h horizon. Shape: Map(rid -> { ts, aid? }); persisted as
      // [{ id, ts, aid? }].
      function chatExclusionsFromRoom(roomExclusions) {
        const list = (roomExclusions || []).filter((e) => e && typeof e.id === 'string' && e.id && e.id.length <= 80
          && Number.isFinite(e.ts)
          && (e.aid === undefined || (typeof e.aid === 'string' && e.aid.length <= 48)));
        return mergeChatExclusions(list);
      }
      // True when a record's durable attachment aid was locally deleted or
      // cleared: ANY incoming copy carrying that aid — whatever record id a
      // donor generated — is the same attachment resurrecting.
      function chatAidExcluded(aid) {
        const excl = state.chatExclusions;
        if (!excl || !aid) return false;
        for (const v of excl.values()) {
          if (v && typeof v === 'object' && v.aid === aid) return true;
        }
        return false;
      }
      // Inbound/store gate for ONE record: suppressed when its own rid is
      // tombstoned, or its durable aid was (covers donor-generated record
      // ids). Only matches this room's map — never another room's records.
      function chatRecordExcluded(rec) {
        const excl = state.chatExclusions;
        if (!excl || !rec || !rec.id) return false;
        if (excl.has(rec.id)) return true;
        return !!(rec.file && rec.file.aid && chatAidExcluded(rec.file.aid));
      }
      // Tombstones for the CURRENT records (ids + durable aids) — used by
      // clearChatHistory so replay cannot resurrect exactly what was
      // cleared, while other rooms' records stay untouched.
      function chatTombstonesFromRecords(records) {
        const list = [];
        for (const rec of records) {
          if (!rec || typeof rec.id !== 'string' || !rec.id) continue;
          const t = { id: rec.id, ts: Date.now() };
          if (rec.kind === 'file' && rec.file && rec.file.aid) t.aid = rec.file.aid;
          list.push(t);
        }
        return list;
      }
      function sameChatCiphertext(a, b) {
        if (!a || !b) return !a && !b;
        return a.length === b.length && a.every((byte, index) => byte === b[index]);
      }
      async function pruneChatRetention(ctx) {
        if (!ctx) return;
        await withChatPersistLock(async () => {
          const db = await openChatDb();
          if (!db) return;
          const fp = ctx.fp, sideKey = chatExpirySidecarKey(fp);
          const read = db.transaction(CHAT_IDB_MSGS).objectStore(CHAT_IDB_MSGS);
          const [bytes, side] = await Promise.all([idbRequest(read.get(fp)), idbRequest(read.get(sideKey))]);
          if (!bytes) return;
          const stored = await decryptChatRecords(ctx, bytes);
          const expired = !stored || (stored.expiresAt > 0 && stored.expiresAt <= Date.now());
          if (!expired && stored.records.length <= CHAT_RETENTION_MAX_RECORDS) return;
          const kept = expired ? [] : stored.records.slice(-CHAT_RETENTION_MAX_RECORDS);
          const dropped = new Set();
          if (!expired) {
            for (const rec of stored.records) if (rec.file?.aid) dropped.add(rec.file.aid);
            for (const rec of kept) dropped.delete(rec.file?.aid);
          }
          const replacement = expired ? null : await encryptChatRecords(ctx, { ...stored, records: kept });
          const tx = db.transaction([CHAT_IDB_MSGS, CHAT_IDB_FILES], 'readwrite');
          const msgs = tx.objectStore(CHAT_IDB_MSGS), files = tx.objectStore(CHAT_IDB_FILES);
          const [latest, deadline] = await Promise.all([idbRequest(msgs.get(fp)), idbRequest(msgs.get(sideKey))]);
          // Compare inside the mutation transaction: another tab may refresh,
          // clear, or recreate the room while crypto runs outside IndexedDB.
          if (!sameChatCiphertext(bytes, latest) || deadline?.expiresAt !== side?.expiresAt) return;
          if (expired) {
            msgs.delete(fp); msgs.delete(sideKey);
            files.delete(IDBKeyRange.bound(fp + '|', fp + '}', false, true));
          } else {
            msgs.put(replacement, fp);
            for (const aid of dropped) files.delete(fp + '|' + aid);
          }
          await idbTxComplete(tx);
        });
      }
      // ---- Expiry sidecar (plaintext, fingerprint-keyed) ----
      // The room's 48h deadline normally rides INSIDE the AES-GCM sealed
      // entry, so a fresh app start can only expire the room whose key it
      // holds (the active one). `persistChatRoom` also writes a tiny
      // plaintext sidecar under `expiry|<fp>` — a key no 24-hex-char
      // fingerprint can collide with — carrying just `{ expiresAt }` in the
      // SAME transaction. The startup pruner below then expires other
      // rooms WITHOUT their keys (the ciphertext stays unreadable and
      // untouched until it is dropped wholesale). Rooms persisted before
      // this mechanism have no sidecar: they are left alone here and keep
      // expiring on their next room access.
      const CHAT_EXPIRY_SIDECAR_PREFIX = 'expiry|';
      function chatExpirySidecarKey(fp) { return CHAT_EXPIRY_SIDECAR_PREFIX + fp; }
      async function syncChatExpirySidecar(fp, expiresAt, snapshot) {
        if (!fp || !Number.isFinite(expiresAt) || expiresAt <= 0) return;
        const db = await openChatDb();
        if (!db) return;
        try {
          await withChatPersistLock(async () => {
            const db2 = await openChatDb();
            if (!db2) return;
            const tx = db2.transaction(CHAT_IDB_MSGS, 'readwrite');
            const store = tx.objectStore(CHAT_IDB_MSGS);
            const current = await idbRequest(store.get(fp));
            if (!sameChatCiphertext(snapshot, current)) return;
            store.put({ expiresAt }, chatExpirySidecarKey(fp));
            await idbTxComplete(tx);
          });
        } catch (_) {}
      }
      async function pruneExpiredRoomsAtStartup() {
        const db = await openChatDb();
        if (!db) return;
        try {
          await withChatPersistLock(async () => {
            const db2 = await openChatDb();
            if (!db2) return;
            const now = Date.now();
            const tx = db2.transaction([CHAT_IDB_MSGS, CHAT_IDB_FILES], 'readwrite');
            const msgStore = tx.objectStore(CHAT_IDB_MSGS);
            const keys = await idbRequest(msgStore.getAllKeys());
            const expired = new Set();
            for (const k of keys) {
              const key = String(k);
              // Fingerprint rows are exactly 24 hex chars; sidecar rows ride
              // under the `expiry|` prefix and can never collide.
              if (!/^[0-9a-f]{24}$/.test(key)) continue;
              const side = await idbRequest(msgStore.get(chatExpirySidecarKey(key)));
              if (!side || !side.expiresAt || now < Number(side.expiresAt)) continue;
              msgStore.delete(key);
              msgStore.delete(chatExpirySidecarKey(key));
              expired.add(key);
            }
            if (expired.size) {
              const fileStore = tx.objectStore(CHAT_IDB_FILES);
              const fileKeys = await idbRequest(fileStore.getAllKeys());
              for (const k of fileKeys) {
                const key = String(k);
                const rowFp = key.includes('|') ? key.slice(0, key.indexOf('|')) : '';
                if (rowFp && expired.has(rowFp)) fileStore.delete(k);
              }
            }
            await idbTxComplete(tx);
          });
        } catch (_) {}
      }
      async function loadChatForRoom() {
        // Snapshot identity first; incoming live records during decrypt are
        // preserved by merging (never wholesale replace after adoption).
        // A signaling restart can invalidate every PC without leaving the
        // room. Only leaving or starting another load revokes the load token.
        const myRoom = state.roomId;
        const myMode = state.mode;
        // Clear-before-context marker: a clear can run while this load is
        // still before its ctx adoption (openChatDb / derive / prune awaits),
        // when material.clearGeneration does not exist yet. Snapshot the
        // room's clear counter NOW (before any await) and re-check it after
        // the stored read: a change means those records were cleared and
        // must never be merged back.
        const clearGenAtLoadStart = state.chatClearGenerations.get(myRoom) || 0;
        const previousCtx = state.chatRoomCtx;
        if (previousCtx && previousCtx.loading) {
          // A superseded load must never leave a deferred flush waiter (or its
          // context) hanging; its own guards also fail after every await.
          previousCtx.loading = false;
          previousCtx.loadAborted = true;
          if (previousCtx.loadDoneResolve) previousCtx.loadDoneResolve(false);
        }
        state.chatRoomCtx = null;
        if (myMode === 'home' || !myRoom) { renderChatMessages(); updateChatStatus(); return; }
        const loadStatusId = beginChatLoadStatus();
        // Resolve the lookup-only fingerprint independently of the DB/key
        // awaits, so an early clear can already read only this room.
        const lookup = { roomId: myRoom, fp: null, ready: null };
        lookup.ready = deriveChatRoomFingerprint(myRoom).then((fp) => (lookup.fp = fp), () => null);
        state.chatRoomLookup = lookup;
        const currentLoad = () => state.chatLoadStatusId === loadStatusId && state.roomId === myRoom && state.mode === myMode;
        const finishLoadStatus = () => {
          finishChatLoadStatus(loadStatusId);
          const boundary = state.chatClearBoundaries.get(myRoom);
          if (boundary && boundary.loadId === loadStatusId) state.chatClearBoundaries.delete(myRoom);
        };
        const db = await openChatDb();
        if (!db) { renderChatMessages(); updateChatStatus(); finishLoadStatus(); return; }
        let material = null;
        try { material = await deriveChatRoomMaterial(myRoom, lookup.ready); } catch (_) { material = null; }
        if (!material || !currentLoad()) { finishLoadStatus(); return; }
        try { await pruneChatRetention(material); } catch (_) {}
        if (!currentLoad()) { finishLoadStatus(); return; }
        // Adopt the durable-store context BEFORE the read/decrypt so live
        // attachments arriving during the load still target this room's
        // store — but mark it LOADING: record/exclusion flushes are deferred
        // until the stored snapshot has been merged, so a live message can
        // never replace durable history with a partial snapshot.
        material.loading = true;
        material.loadDone = new Promise((resolve) => { material.loadDoneResolve = resolve; });
        const abandonLoad = () => {
          material.loading = false;
          material.loadAborted = true;
          if (state.chatRoomCtx === material) state.chatRoomCtx = null;
          if (material.loadDoneResolve) material.loadDoneResolve(false);
          finishLoadStatus();
        };
        state.chatRoomCtx = material;
        // A clear that lands during the read/decrypt below increments this
        // generation. The stored snapshot in flight is then exactly what the
        // user cleared and must never be merged back.
        const loadGeneration = material.clearGeneration || 0;
        const entryBytes = await withChatPersistLock(async () => {
          const db3 = await openChatDb();
          if (!db3) return null;
          const tx = db3.transaction(CHAT_IDB_MSGS, 'readonly');
          return idbRequest(tx.objectStore(CHAT_IDB_MSGS).get(material.fp));
        }).catch(() => null);
        if (state.chatRoomCtx !== material || !currentLoad()) { abandonLoad(); return; }
        let stored = entryBytes ? await decryptChatRecords(material, entryBytes) : null;
        if (state.chatRoomCtx !== material || !currentLoad()) { abandonLoad(); return; }
        // A clear that landed BEFORE this load's context adoption signals via
        // the room counter; an ADOPTED-context clear signals via the material
        // generation. Either way the stored snapshot is exactly what the user
        // cleared — regardless of entry format (zero-deadline legacy entries
        // included) — and must never be merged back.
        const clearedDuringLoad = (material.clearGeneration || 0) !== loadGeneration
          || (state.chatClearGenerations.get(myRoom) || 0) !== clearGenAtLoadStart;
        if (clearedDuringLoad) {
          // The user cleared while this load's read/decrypt was suspended.
          // Tombstone the stored records about to be discarded (rid + durable
          // aid) so donor replay cannot resurrect them under another record
          // id, then merge ONLY records that were received after the clear.
          const boundary = state.chatClearBoundaries.get(myRoom);
          const captured = boundary ? await boundary.consume(material, entryBytes, stored) : null;
          if (state.chatRoomCtx !== material || !currentLoad()) { abandonLoad(); return; }
          if (captured) {
            let liveExclusions = state.chatExclusions;
            if (!(liveExclusions instanceof Map)) {
              liveExclusions = new Map();
              state.chatExclusions = liveExclusions;
            }
            const mergedTombstones = mergeChatExclusions(
              captured.tombstones,
              liveExclusions);
            liveExclusions.clear();
            for (const [id, tomb] of mergedTombstones) liveExclusions.set(id, tomb);
          }
          // Keep post-click cross-tab arrivals already present in the read;
          // exclusions remove exactly the click's durable/UI snapshot.
        }
        // Merge exclusions first so a stale durable or live copy cannot
        // resurrect a locally deleted record.
        state.chatExclusions = mergeChatExclusions(
          chatExclusionsFromRoom(stored && stored.exclusions), state.chatExclusions);
        // No await or mutation occurs during this synchronous merge.
        const live = state.chatRecords;
        const merged = [];
        const seen = new Map();
        const seenAids = new Map();
        const attachmentAid = (rec) => rec && rec.kind === 'file' && rec.file
          && typeof rec.file.aid === 'string' && rec.file.aid ? rec.file.aid : '';
        const addMergedRecord = (rec) => {
          if (!rec || chatRecordExcluded(rec)) return;
          if (seen.has(rec.id)) {
            const index = seen.get(rec.id);
            // Live same-id changes made during loading are real intent too.
            Object.assign(rec, mergeChatPersistContentState(merged[index], rec));
            merged[index] = rec;
            return;
          }
          const aid = attachmentAid(rec);
          if (aid && seenAids.has(aid)) {
            const index = seenAids.get(aid);
            seen.set(rec.id, index);
            merged[index] = rec;
            return;
          }
          seen.set(rec.id, merged.length);
          if (aid) seenAids.set(aid, merged.length);
          merged.push(rec);
        };
        for (const raw of (stored && Array.isArray(stored.records) ? stored.records : [])) {
          const rec = sanitizeStoredChatRecord(raw, false);
          if (rec && rec.kind === 'file' && rec.file) {
            // The durable record stores the durable attachment id but NOT a
            // per-session transferId (that dies with the page). Give every
            // restored file record a fresh session-local id so the card's
            // download button and the IDB restore path bind to it.
            rec.file.transferId = 'h_' + randomString(12);
          }
          addMergedRecord(rec);
        }
        for (const rec of live) addMergedRecord(rec);
        state.chatRecords = merged.slice(-CHAT_RETENTION_MAX_RECORDS);
        state.chatSeen = new Set(state.chatRecords.map((r) => r.id));
        restoreChatPinForRoom(material.fp);
        syncChatSelectionUI();
        state.chatStorageOk = true;
        const hadLive = live.length > 0;
        // Sidecar reconciliation: the decrypted entry's deadline is
        // authoritative — repair a missing or stale sidecar row so the
        // STARTUP pruner keeps expiring this room from the homepage.
        // LEGACY migration: an entry with NO expiresAt (or 0) is an
        // UNMIGRATED room, not an expired one — treating it as expired
        // would wipe valid history (and its retained attachment bytes)
        // on first access. Migrate instead: refresh the deadline to
        // now + retention and atomically update the encrypted entry AND
        // the expiry sidecar. A deadline that EXISTS and is past is a
        // genuine expiry and is still cleared normally.
        let persisted = false;
        if (stored) {
          const legacyDeadline = !(Number(stored.expiresAt) > 0);
          if (legacyDeadline) {
            // Migration writes the COMPLETE merged snapshot (records are
            // already merged above), never a pre-merge partial view.
            persisted = await persistChatRoom(material);
            if (state.chatRoomCtx !== material) { abandonLoad(); return; }
          } else {
            syncChatExpirySidecar(material.fp, stored.expiresAt, entryBytes);
          }
        }
        // Deferred flush: messages/exclusions received during the load (or a
        // send/delete that asked to persist while loading) are written once
        // now, with the merged record set + merged tombstones.
        if (material.flushAfterLoad || hadLive || clearedDuringLoad) {
          material.flushAfterLoad = false;
          const ok = await persistChatRoom(material, state.chatRecords, state.chatExclusions);
          if (state.chatRoomCtx !== material) { abandonLoad(); return; }
          persisted = persisted || ok;
        }
        // Loading window closed: subsequent mutations flush normally.
        material.loading = false;
        // A mutation that landed while the post-merge write was in flight
        // asked for one more write; persist the final merged snapshot now.
        if (material.flushAfterLoad) {
          material.flushAfterLoad = false;
          const ok = await flushChatHistory();
          persisted = persisted || !!ok;
        }
        renderChatMessages();
        updateChatStatus();
        // Migration: bring this room's legacy 90-day cookie entry into the
        // durable store once. Never touch another room's cookie entry here —
        // each room migrates its own on access. A clear during this load
        // (generation changed) must not re-introduce cookie-era records.
        if ((material.clearGeneration || 0) === loadGeneration
          && (state.chatClearGenerations.get(myRoom) || 0) === clearGenAtLoadStart) {
          try { await migrateLegacyCookieRoom(myRoom, material, loadGeneration); } catch (_) {}
        }
        // The ctx load is complete: fire the history request that a ctrl-open /
        // chat-hello callback had to skip while loading.
        if (currentLoad()
          && state.chatRoomCtx === material
          && (material.clearGeneration || 0) === loadGeneration
          && (state.chatClearGenerations.get(myRoom) || 0) === clearGenAtLoadStart) {
          maybeRequestChatHistory();
        }
        finishLoadStatus();
        if (material.loadDoneResolve) material.loadDoneResolve(persisted);
      }
      async function migrateLegacyCookieRoom(roomToken, material, expectedGeneration) {
        const raw = chatCookieReadRaw();
        if (!raw) return;
        const entries = parseChatCookieEntries(raw);
        if (!entries.size) return;
        const legacyFp = await deriveChatLegacyFp(roomToken);
        const legacyEntry = entries.get(legacyFp);
        if (!legacyEntry) return;
        const legacy = await decryptChatEntry(roomToken, legacyEntry, legacyFp);
        if (!legacy || !Array.isArray(legacy.records) || state.chatRoomCtx !== material) return;
        // A clear during the cookie-entry decrypt supersedes this migration
        // (the user cleared before these records were ever shown).
        if (expectedGeneration !== undefined && (material.clearGeneration || 0) !== expectedGeneration) return;
        const existing = new Set(state.chatRecords.map((r) => r.id));
        let migrated = 0;
        for (const rawRec of legacy.records) {
          const rec = sanitizeStoredChatRecord(rawRec, false);
          if (!rec || chatRecordExcluded(rec) || existing.has(rec.id)) continue;
          rec._migrated = true;
          state.chatRecords.push(rec);
          state.chatPendingInserts.add(rec);
          state.chatSeen.add(rec.id);
          migrated++;
        }
        if (migrated > 0) {
          // Deliberate migration policy: legacy cookie records were already
          // per-message aged (90-day cookie), so carrying them across the
          // room-level deadline unchanged would resurrect stale text; keep
          // only non-expired records and let the ROOM deadline govern from
          // here on (refreshed by the persist below).
          const retained = state.chatRecords.filter((r) => Date.now() - (r.ts || 0) < CHAT_RETENTION_MS);
          state.chatRecords = retained.slice(-CHAT_RETENTION_MAX_RECORDS);
          state.chatSeen = new Set(state.chatRecords.map((r) => r.id));
          state.chatRecords.sort((a, b) => (a.ts || 0) - (b.ts || 0));
          await persistChatRoom(material, state.chatRecords, state.chatExclusions);
          renderChatMessages();
          updateChatStatus();
        }
        // Drop only THIS room's entry from the cookie (other rooms keep
        // theirs for their own access).
        entries.delete(legacyFp);
        writeChatCookieRaw(chatCookieValueFromEntries(entries));
      }
      function scheduleChatPersist() {
        const ctx = state.chatRoomCtx;
        if (!ctx) return;
        if (ctx.loading) { ctx.flushAfterLoad = true; return; }
        clearTimeout(state.chatPersistTimer);
        state.chatPersistTimer = setTimeout(() => {
          state.chatPersistTimer = null;
          flushChatHistory();
        }, 250);
      }
      function flushChatHistory(mode = null) {
        const ctx = state.chatRoomCtx;
        if (!ctx) return Promise.resolve();
        if (ctx.loading) {
          // A pre-merge snapshot would replace stored records/exclusions with
          // an incomplete view. Request the post-merge write instead and make
          // the caller's promise settle when that write completes.
          ctx.flushAfterLoad = true;
          return (ctx.loadDone || Promise.resolve(false)).then((ok) => ok === true);
        }
        // Snapshot now, synchronously, before queueing. The write is async
        // (encrypt + IDB transaction) and may complete after a room switch;
        // committing this old-room snapshot then is safe and needed, while
        // live state by then belongs to the new room and must never be
        // serialized into it. There is deliberately no late ctx-identity
        // guard on the queued write (same contract as the old cookie flow).
        const exclusions = state.chatExclusions;
        const snapshot = state.chatRecords;
        const persistMode = mode || ctx.pendingPersistMode || 'merge';
        ctx.pendingPersistMode = null;
        return persistChatRoom(ctx, snapshot, exclusions, { mode: persistMode });
      }
      // Clear THIS room's local copy: drop all records/rows in the UI and
      // tombstone exactly what is being cleared (each record's own rid plus
      // every file record's durable aid), so a donor cannot replay the
      // cleared content back under new record ids. Prior exclusions stay;
      // other rooms' entries and attachment rows are never touched; remote
      // copies are never touched. The durable delete must actually complete
      // — if the persist cannot write, the UI reports a storage failure
      // instead of a fake "cleared" success. Returns the chat-status i18n
      // key it applied: 'chat.cleared' only when the durable copy (records
      // + bytes) is verifiably cleared, otherwise the failure status key.
      async function clearChatHistory() {
        const clearAt = Date.now();
        const myEpoch = state.roomEpoch;
        const myRoom = state.roomId;
        const myMode = state.mode;
        // A clear can land while this room's load is still before its context
        // adoption (openChatDb / key derivation / retention prune): the store
        // context does not exist yet but the ROOM does. Bump the room's clear
        // counter FIRST, synchronously, so that in-flight load observes it
        // after its stored read and drops (never merges) the pre-clear
        // snapshot instead of reviving the cleared records.
        if (myMode !== 'home' && myRoom) {
          state.chatClearGenerations.set(myRoom, (state.chatClearGenerations.get(myRoom) || 0) + 1);
        }
        // Snapshot BEFORE wiping in-memory state: these records are what the
        // tombstones must cover.
        const clearedRecords = state.chatRecords.slice();
        // Room-scoped snapshots for a durable clear that must survive the
        // user leaving/switching before it commits: after a switch
        // state.chatRecords/state.chatExclusions belong to ANOTHER room and
        // must never feed this room's persistence.
        let roomLiveRecords = null;
        let roomExclusions = null;
        const ctxAtStart = state.chatRoomCtx;
        // Issue the IndexedDB read before the first await. Transaction order,
        // not a sender's wall clock or this page's incomplete list, defines
        // which durable ids the click clears. A later cross-tab commit must
        // never be added to this boundary's tombstones.
        const lookup = state.chatRoomLookup && state.chatRoomLookup.roomId === myRoom ? state.chatRoomLookup : null;
        const fpAtClick = ctxAtStart?.fp || lookup?.fp;
        const readBoundary = async (db) => {
          if (!db) return null;
          const tx = db.transaction([CHAT_IDB_MSGS, CHAT_IDB_FILES], 'readonly');
          const store = tx.objectStore(CHAT_IDB_MSGS);
          const fileKeys = idbRequest(tx.objectStore(CHAT_IDB_FILES).getAllKeys(fpAtClick
            ? IDBKeyRange.bound(fpAtClick + '|', fpAtClick + '}', false, true) : undefined));
          const entries = fpAtClick ? idbRequest(store.get(fpAtClick))
            .then((bytes) => new Map([[fpAtClick, bytes]]))
            : Promise.all([idbRequest(store.getAllKeys()), idbRequest(store.getAll())])
              .then(([keys, values]) => new Map(keys.map((key, index) => [key, values[index]])));
          const [capturedEntries, capturedKeys] = await Promise.all([entries, fileKeys]);
          // Only the immediate pre-fingerprint interval needs the wider read.
          // Drop its unrelated ciphertext/keys as soon as the lookup resolves.
          const fp = fpAtClick || (lookup && await lookup.ready);
          const bytes = fp && capturedEntries.get(fp);
          if (fp) capturedEntries.clear();
          return { entries: fp ? new Map([[fp, bytes]]) : capturedEntries,
            fileKeys: fp ? capturedKeys.filter((key) => typeof key === 'string' && key.startsWith(fp + '|')) : capturedKeys };
        };
        const boundary = {
          loadId: state.chatLoadStatusId,
          pending: (state.chatDb ? readBoundary(state.chatDb) : openChatDb().then(readBoundary)).catch(() => null),
          consumed: null,
          consume(material, entryBytes = null, stored = null) {
            if (!this.consumed) this.consumed = this.pending.then(async (captured) => {
              this.pending = null;
              if (!captured) return { ok: false, tombstones: [], exclusions: [], fileKeys: [] };
              const bytes = captured.entries.get(material.fp);
              captured.entries.clear();
              const fileKeys = captured.fileKeys.filter((key) => typeof key === 'string' && key.startsWith(material.fp + '|'));
              captured.fileKeys = [];
              const prior = bytes && sameChatCiphertext(bytes, entryBytes) ? stored
                : bytes ? await decryptChatRecords(material, bytes) : null;
              // Retain identities only, never message text, keys or ciphertext.
              return { ok: !bytes || !!prior, tombstones: chatTombstonesFromRecords(prior?.records || []),
                exclusions: prior?.exclusions || [], fileKeys };
            });
            return this.consumed;
          },
        };
        if (myRoom) state.chatClearBoundaries.set(myRoom, boundary);
        if (ctxAtStart) ctxAtStart.clearGeneration = (ctxAtStart.clearGeneration || 0) + 1;
        // EVERYTHING up to the first await below must stay synchronous: the
        // caller of the clear click observes an immediately emptied list
        // (only the durable half may wait for an in-flight room load).
        const cancelWait = endChatSyncIn('clear');
        for (const item of state.transfers.values()) {
          if (item.chat || item.histAid || item.histAwait) forgetChatTransfer(item);
        }
        renderTransfers();
        if (!ctxAtStart || state.chatRoomCtx === ctxAtStart) {
          clearTimeout(state.chatPersistTimer);
          state.chatPersistTimer = null;
          const exclusions = new Map(state.chatExclusions || []);
          for (const t of chatTombstonesFromRecords(clearedRecords)) {
            exclusions.set(t.id, t.aid ? { ts: t.ts, aid: t.aid } : { ts: t.ts });
          }
          state.chatExclusions = mergeChatExclusions(exclusions);
          roomExclusions = state.chatExclusions;
        }
        state.chatRecords = [];
        roomLiveRecords = state.chatRecords;
        state.chatSeen = new Set();
        exitChatSelection({ focus: false });
        cancelChatEdit(false);
        clearChatTypingState();
        hideChatEmojiPicker();
        unpinChatMessage(true);
        state.roomUi.chatUnreadPending = null;
        state.roomUi.chatUnreadShown = null;
        resetChatScrollUI();
        state.chatRestoreFailed.clear();
        state.chatRestorePending.clear();
        for (const replay of state.chatSyncOut.values()) cancelChatSyncReplay(replay);
        renderChatMessages();
        clearRoomSharedRows();
        setRoomSharedCount(0);
        // ---- first await: the durable half ----
        try {
        let ctx = ctxAtStart;
        let ctxDerived = false;
        if (cancelWait) await cancelWait;
        // A load suspended on its IDB read/decrypt must settle before the
        // tombstone snapshot is committed. The generation bump above makes it
        // drop the stale stored records, tombstone them, and merge only live
        // post-clear records; waiting keeps this clear's durable write complete.
        if (ctx && ctx.loading && ctx.loadDone) {
          await ctx.loadDone;
          if (state.chatRoomCtx !== ctx) return 'chat.history.unavailable';
        }
        // Late context: derive the CURRENT room's material instead of giving
        // up with 'chat.history.unavailable'. The durable entry and its
        // attachment bytes are keyed by the room fingerprint, which needs no
        // context adoption. Room identity is re-checked after the await; a
        // context the load adopted meanwhile (same room) stays authoritative.
        if (!ctx && myMode !== 'home' && myRoom) {
          let material = null;
          try { material = await deriveChatRoomMaterial(myRoom); } catch (_) { material = null; }
          // The clear is ALREADY AUTHORIZED for the captured room: material is
          // derived from the myRoom/myMode snapshots, so a leave/switch during
          // the derivation must not cancel the durable clear for that room.
          // Never adopt another room's live context — only a context that
          // still belongs to the captured room.
          const roomActive = state.roomEpoch === myEpoch && state.roomId === myRoom && state.mode === myMode;
          ctx = (roomActive && state.chatRoomCtx) || material;
          ctxDerived = !!ctx && state.chatRoomCtx !== ctx;
        }
        const roomActiveNow = () => state.roomEpoch === myEpoch && state.roomId === myRoom && state.mode === myMode;
        // Exclusions/tombstones survive the clear: peers must not resurrect
        // records the user cleared within the 48h sync window.
        if (ctx) {
          // Byte cleanup before the tombstone persist (commit ordering): a
          // completed persist with no surviving replay source and a failed
          // byte cleanup leaves exactly the residual-byte state; the reverse
          // order would leave a cleared tombstone set that a failed record
          // write could still resurrect from. Report failure honestly —
          // the local UI copy is cleared either way, but the durable copy is
          // only "cleared" when both steps succeeded.
          // The same click boundary covers byte rows, including old orphans.
          // Rows created after it (and all other rooms' rows) survive.
          const captured = await boundary.consume(ctx);
          if (!ctxDerived && state.chatRoomCtx !== ctx) return 'chat.history.unavailable';
          const removedBytes = captured.ok && await removeChatAttachmentsForRoom(ctx, captured.fileKeys);
          captured.fileKeys = [];
          if (!ctxDerived && state.chatRoomCtx !== ctx) return 'chat.history.unavailable';
          // Room-scoped persistence snapshot. While the captured room is
          // still active its live map/records are authoritative (the load may
          // merge them later); after a leave/switch they belong to another
          // room and must never be read or mutated — the clear commits the
          // captured room's own post-clear snapshot instead.
          const roomActive = roomActiveNow();
          const targetExclusions = roomActive && state.chatExclusions instanceof Map
            ? state.chatExclusions : new Map(roomExclusions || []);
          const keptRecords = roomActive ? state.chatRecords : (roomLiveRecords || []);
          const mergedExclusions = mergeChatExclusions(
            chatExclusionsFromRoom(captured.exclusions), targetExclusions);
          // Tombstone only the durable records this clear actually removes: a
          // message sent while the clear/load window was open is a post-clear
          // arrival and MUST NOT be tombstoned (it must survive the next load).
          const clearIds = new Set(clearedRecords.map((r) => r.id));
          for (const t of captured.tombstones) {
            clearIds.add(t.id);
            mergedExclusions.set(t.id, t.aid ? { ts: t.ts, aid: t.aid } : { ts: t.ts });
          }
          if (roomActive && state.chatExclusions instanceof Map) {
            state.chatExclusions.clear();
            for (const [id, tomb] of mergedExclusions) state.chatExclusions.set(id, tomb);
          }
          try {
            // Preserve any messages received during the clear window; the
            // clear's record wipe happens only once, before the first await.
            const saved = await persistChatRoom(ctx, keptRecords.slice(),
              roomActive && state.chatExclusions instanceof Map ? state.chatExclusions : mergedExclusions,
              { mode: 'clear', clearAt, clearIds });
            if (!ctxDerived && state.chatRoomCtx !== ctx) return 'chat.history.unavailable';
            if (!saved || !removedBytes) {
              const key = removedBytes ? 'chat.history.unavailable' : 'chat.storage.deleted.dirty';
              setChatStatus(key);
              renderChatMessages();
              return key;
            }
          } catch (_) {
            if (!ctxDerived && state.chatRoomCtx !== ctx) return 'chat.history.unavailable';
            const key = removedBytes ? 'chat.history.unavailable' : 'chat.storage.deleted.dirty';
            setChatStatus(key);
            renderChatMessages();
            return key;
          }
        }
        renderChatMessages();
        const key = ctx ? 'chat.cleared' : 'chat.history.unavailable';
        setChatStatus(key);
        return key;
        } finally {
          if ((!boundary.loadId || state.chatLoadStatusId !== boundary.loadId)
            && state.chatClearBoundaries.get(myRoom) === boundary) state.chatClearBoundaries.delete(myRoom);
        }
      }
      // Delete only byte rows present at the clear boundary, including
      // orphan rows. New post-click attachments and other rooms survive.
      async function removeChatAttachmentsForRoom(ctx, keys) {
        if (!ctx?.fp) return false;
        return withChatPersistLock(async () => {
          const db = await openChatDb();
          if (!db) return false;
          const tx = db.transaction(CHAT_IDB_FILES, 'readwrite');
          const store = tx.objectStore(CHAT_IDB_FILES);
          const targets = keys.filter((key) => typeof key === 'string' && key.startsWith(ctx.fp + '|'));
          for (const key of targets) store.delete(key);
          const remaining = await Promise.all(targets.map((key) => idbRequest(store.count(key))));
          await idbTxComplete(tx);
          return remaining.every((count) => count === 0);
        }).catch(() => false);
      }
      // Fire-and-forget persistence of the current room snapshot (records +
      // exclusions). Live sends and replayed records both funnel here.
      function persistChatRecordForSend(mode = 'merge') {
        if (!state.chatRoomCtx) return;
        const ctx = state.chatRoomCtx;
        if (ctx.loading) { ctx.flushAfterLoad = true; return; }
        const exclusions = state.chatExclusions;
        const snapshot = state.chatRecords;
        persistChatRoom(ctx, snapshot, exclusions, { mode }).catch(() => {});
      }
      // The old 3 KiB cookie kept ~90 days of ciphertext per room. Its
      // entries are never deleted wholesale: each room migrates ONLY its own
      // entry into the durable store on room access, and other rooms keep
      // theirs untouched for their own next access.
      function b64urlDecode(str) {
        const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
        return Uint8Array.from(bin, (c) => c.charCodeAt(0));
      }
      function parseChatCookieEntries(raw) {
        const map = new Map();
        if (!raw) return map;
        for (const part of String(raw).split('.')) {
          const dot = part.indexOf('.');
          if (dot <= 0) continue;
          const fp = part.slice(0, dot);
          const entry = part.slice(dot + 1);
          if (/^[0-9a-f]{16}$/.test(fp) && entry) map.set(fp, fp + '.' + entry);
        }
        if (map.size) return map;
        const re = /([0-9a-f]{16})\.([A-Za-z0-9_-]+)/g;
        let m;
        while ((m = re.exec(String(raw))) !== null) map.set(m[1], m[1] + '.' + m[2]);
        return map;
      }
      function chatCookieValueFromEntries(entriesMap) {
        return Array.from(entriesMap.values()).join('.');
      }
      function chatCookieReadRaw() {
        try {
          const m = document.cookie.match(new RegExp('(?:^|; )' + CHAT_COOKIE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
          return m ? decodeURIComponent(m[1]) : '';
        } catch (_) { return ''; }
      }
      function writeChatCookieRaw(value) {
        const str = CHAT_COOKIE_NAME + '=' + value;
        if (!value) {
          document.cookie = str + '; Path=/; Max-Age=0; SameSite=Strict';
          return;
        }
        // Legacy entries keep the old 90-day Max-Age so un-migrated rooms do
        // not silently shorten their own retention on a mere visit.
        document.cookie = str + '; Path=/; Max-Age=' + (90 * 24 * 60 * 60) + '; SameSite=Strict' +
          (window.location.protocol === 'https:' || window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost' ? '; Secure' : '');
      }
      // Legacy (v2) fingerprints used a different hash label and a 16-hex
      // truncation; compute it independently of the v3 room fp.
      async function deriveChatLegacyFp(roomToken) {
        const token = normalizeRoomToken(roomToken);
        if (!token) return '';
        const fpDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('v-donz-si/chat-fp/v2:' + token));
        return Array.from(new Uint8Array(fpDigest)).slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
      }
      async function decryptChatEntry(roomToken, entryString, legacyFp) {
        if (!entryString || !roomToken || !legacyFp) return null;
        const dot = entryString.indexOf('.');
        if (dot < 0 || entryString.slice(0, dot) !== legacyFp) return null;
        try {
          const bytes = b64urlDecode(entryString.slice(dot + 1));
          if (!bytes || bytes.length < 13) return null;
          const prk = await crypto.subtle.importKey('raw', new TextEncoder().encode('v-donz-si/chat-seed/v2:' + normalizeRoomToken(roomToken)), 'HKDF', false, ['deriveKey']);
          const legacyKey = await crypto.subtle.deriveKey(
            { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('v-donz-si/chat-salt/v2'), info: new TextEncoder().encode('v-donz-si/chat-cookie-entry/v2') },
            prk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, legacyKey, bytes.slice(12));
          const obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
          return obj && Array.isArray(obj.records) ? obj : null;
        } catch (_) { return null; }
      }
      // Synchronous persisted shape of one record (durable ids only — the
      // per-page transferId is transport-local and never serialized).
      function persistedChatRecord(rec) {
        const mine = !!rec.mine;
        const delivery = chatReceiptEligible(rec) ? rec.delivery : null;
        const reactions = sanitizeChatReactions(rec.reactions);
        const edited = rec.edited === true;
        const enhancementState = chatEnhancementState(rec);
        return {
          id: rec.id, from: rec.from, fromShort: rec.fromShort, name: rec.name,
          text: rec.text, ts: rec.ts, kind: rec.kind,
          file: rec.file ? { aid: rec.file.aid || '', name: rec.file.name, size: rec.file.size, mime: rec.file.mime } : null,
          replyTo: sanitizeChatReplyTo(rec.replyTo),
          mine, read: !!rec.read,
          ...(delivery ? { delivery } : {}),
          ...(delivery && rec.recipientCount ? { recipientCount: rec.recipientCount, readers: rec.readers } : {}),
          ...(delivery && rec.pendingReaders ? { pendingReaders: rec.pendingReaders } : {}),
          ...(rec.readReceipt ? { readReceipt: rec.readReceipt, readerId: state.peerId } : {}),
          ...(reactions ? { reactions } : {}),
          ...(edited ? { edited: true } : {}),
          ...(enhancementState ? { enhancementState } : {}),
        };
      }
      function sanitizeStoredChatRecord(raw, fallbackMine) {
        if (!raw || typeof raw !== 'object') return null;
        if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 80) return null;
        const ts = Number.isFinite(raw.ts) ? raw.ts : 0;
        const kind = raw.kind === 'file' ? 'file' : 'text';
        let file = null;
        if (kind === 'file' && raw.file && typeof raw.file === 'object') {
          const fname = sanitizeIncomingFileName(raw.file.name);
          const fsize = raw.file.size;
          const aid = typeof raw.file.aid === 'string' ? raw.file.aid.slice(0, 48) :
            (typeof raw.file.transferId === 'string' ? raw.file.transferId.slice(0, 48) : '');
          if (!fname || !Number.isSafeInteger(fsize) || fsize < 0 || fsize > CHAT_SYNC_ATTACHMENT_MAX || !aid) return null;
          file = { aid, name: fname, size: fsize, mime: sanitizeIncomingMime(raw.file.mime) };
        }
        const mine = raw.mine === true || fallbackMine === true;
        const delivery = mine && kind === 'text' && (raw.delivery === 'sent' || raw.delivery === 'delivered')
          ? raw.delivery : null;
        const recipientCount = delivery && Number.isSafeInteger(raw.recipientCount) &&
          raw.recipientCount > 0 && raw.recipientCount <= MAX_BASE_PCS ? raw.recipientCount : 0;
        let readers;
        if (delivery === 'delivered' && recipientCount && Array.isArray(raw.readers)) {
          readers = [];
          for (let i = 0; i < Math.min(raw.readers.length, recipientCount); i++) {
            const r = raw.readers[i];
            if (!r || !validPeerId(r.id) || readers.some((reader) => reader.id === r.id)) continue;
            if (!Number.isSafeInteger(r.at) || r.at <= 0 || r.at > 8640000000000000) continue;
            readers.push({ id: r.id, name: sanitizeChatName(r.name), at: r.at });
          }
        }
        // Only a retained live record from this same local identity can
        // participate. Do not infer eligibility from mine/read or a headcount.
        const outstanding = recipientCount - (readers?.length || 0);
        let pendingReaders;
        if (outstanding > 0 && raw.from === state.peerId && Array.isArray(raw.pendingReaders) &&
            raw.pendingReaders.length === outstanding && new Set(raw.pendingReaders).size === outstanding &&
            raw.pendingReaders.every((id) => validPeerId(id) && id !== state.peerId && !readers?.some((r) => r.id === id))) {
          pendingReaders = raw.pendingReaders;
        }
        const readReceipt = !mine && kind === 'text' && raw.readerId === state.peerId &&
          validPeerId(raw.from) && raw.from !== state.peerId && (raw.readReceipt === 'read' || raw.readReceipt === 'pending')
          ? raw.readReceipt : null;
        const reactions = sanitizeChatReactions(raw.reactions);
        const edited = raw.edited === true;
        const enhancementState = chatEnhancementState(raw);
        return {
          id: raw.id,
          from: typeof raw.from === 'string' ? raw.from.slice(0, 64) : '',
          fromShort: typeof raw.fromShort === 'string' ? raw.fromShort.slice(0, 12) : chatPeerShort(raw.from),
          name: sanitizeChatName(raw.name),
          text: sanitizeChatText(raw.text),
          ts, kind, file,
          replyTo: sanitizeChatReplyTo(raw.replyTo),
          mine,
          read: raw.mine === true ? true : raw.read === true,
          ...(delivery ? { delivery } : {}),
          ...(recipientCount ? { recipientCount, readers } : {}),
          ...(pendingReaders ? { pendingReaders } : {}),
          ...(readReceipt ? { readReceipt } : {}),
          ...(reactions ? { reactions } : {}),
          ...(edited ? { edited: true } : {}),
          ...(enhancementState ? { enhancementState } : {}),
        };
      }

      // ---------- voice (lazy per-pair voicePc; BOTH sides must opt in) ----------
      // Full-SDP handshake (no trickle races): initiator waits for ICE
      // gathering complete (bounded) then sends one voice-offer carrying an
      // attempt id; answerer echoes it. A voicePc is constructed only when
      // local joined AND remote state is live/muted.
      function voiceStateValue() {
        return state.voiceJoined ? (state.voiceMuted ? 'muted' : 'live') : 'off';
      }
      const VOICE_RETRY_DELAYS = [600, 1200, 2400];
      const VOICE_CONNECT_TIMEOUT = 12000;
      function bothVoiceOptedIn(session) {
        return !!session && state.voiceJoined && session.voiceCapable === true &&
          (session.remoteVoiceState === 'live' || session.remoteVoiceState === 'muted');
      }
      function setRemoteVoiceState(session, next) {
        if (next === 'off' || session.remoteVoiceState === 'off') teardownVoicePeer(session);
        session.remoteVoiceState = next;
      }
      function isCurrentVoiceAttempt(session, pc) {
        return isCurrentPeerSession(session) && session.voicePc === pc && bothVoiceOptedIn(session);
      }
      function armVoiceTimeout(session, pc, delay = VOICE_CONNECT_TIMEOUT) {
        clearTimeout(session.voiceConnectTimer);
        session.voiceConnectTimer = setTimeout(() => {
          if (isCurrentVoiceAttempt(session, pc)) failVoicePeer(session, pc);
        }, delay);
      }
      function failVoicePeer(session, pc) {
        if (!isCurrentVoiceAttempt(session, pc)) return;
        const attemptId = session.voiceAttemptId;
        teardownVoicePeer(session, true);
        session.voicePhase = 'interrupted';
        updateVoiceUI();
        if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        if (state.peerId > session.remotePeerId) {
          // The answerer never offers. Tell the offerer WHICH connection
          // failed so a delayed request cannot kill an already recovered PC.
          if (attemptId) {
            try { session.dcCtrl.send(encodeCtrlFrame({ type: 'voice-state', state: voiceStateValue(), retryAttemptId: attemptId })); } catch (_) {}
          }
          return;
        }
        if (session.voiceRetryCount >= VOICE_RETRY_DELAYS.length) return;
        const generation = session.voiceGeneration;
        const delay = VOICE_RETRY_DELAYS[session.voiceRetryCount++];
        session.voiceRetryTimer = setTimeout(() => {
          session.voiceRetryTimer = null;
          if (generation !== session.voiceGeneration || !isCurrentPeerSession(session) ||
              !bothVoiceOptedIn(session) || session.dcCtrl?.readyState !== 'open') return;
          initVoicePeerConnection(session, true);
        }, delay);
      }
      function voiceSenderTrack(session) {
        const pc = session && session.voicePc;
        if (!pc) return null;
        // Prefer a sender already carrying the mic track.
        const withTrack = pc.getSenders().find((sn) => sn.track && sn.track.kind === 'audio');
        if (withTrack) return withTrack;
        // A freshly negotiated sendrecv audio transceiver has sender.track
        // null until replaceTrack binds the mic; return its sender anyway so
        // callers attach onto the existing m-line instead of adding tracks.
        const tr = pc.getTransceivers().find((t) =>
          (t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') ||
          (t.sender && t.sender.track && t.sender.track.kind === 'audio'));
        return tr && tr.sender ? tr.sender : null;
      }
      async function applyVoiceTrackToSession(session) {
        const sender = voiceSenderTrack(session);
        if (!sender) return;
        const track = state.voiceStream ? state.voiceStream.getAudioTracks()[0] || null : null;
        try { await sender.replaceTrack(track); } catch (_) {}
      }
      function primeVoiceTransceivers(pc) {
        try {
          pc.getTransceivers().forEach((tr) => {
            const kind = (tr.receiver && tr.receiver.track && tr.receiver.track.kind) || (tr.sender && tr.sender.track && tr.sender.track.kind);
            if (kind !== 'audio') return;
            try { tr.direction = 'sendrecv'; } catch (_) {}
          });
        } catch (_) {}
      }
      async function waitVoiceIceComplete(pc) {
        if (!pc || pc.iceGatheringState === 'complete') return;
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (done) return; done = true; clearTimeout(timer); try { pc.removeEventListener('icegatheringstatechange', onState); } catch (_) {} resolve(); };
          const onState = () => { if (pc.iceGatheringState === 'complete') finish(); };
          const timer = setTimeout(finish, 2800);
          pc.addEventListener('icegatheringstatechange', onState);
        });
      }
      function maybeInitVoice(session) {
        if (!isCurrentPeerSession(session) || !bothVoiceOptedIn(session)) return;
        if (!session.dcCtrl || session.dcCtrl.readyState !== 'open') return;
        if (!session.voicePc) {
          // Hello/mute frames must not bypass backoff or replenish the budget.
          if (session.voicePhase === 'interrupted' || session.voiceRetryTimer) return;
          const initiator = state.peerId < session.remotePeerId;
          initVoicePeerConnection(session, initiator);
        } else {
          applyVoiceTrackToSession(session);
        }
      }
      async function initVoicePeerConnection(session, isInitiator) {
        if (!isCurrentPeerSession(session) || !bothVoiceOptedIn(session)) return;
        if (session.voicePc) return;
        const vpc = new RTCPeerConnection({ ...PC_SECURITY_OPTIONS, iceServers: ICE_SERVERS, iceCandidatePoolSize: 0 });
        session.voicePc = vpc;
        session.voicePhase = 'connecting';
        session.voiceAttemptId = isInitiator ? ('v_' + randomString(12)) : null;
        armVoiceTimeout(session, vpc);
        updateVoiceUI();
        vpc.addEventListener('track', (ev) => {
          if (!isCurrentPeerSession(session) || session.voicePc !== vpc) return;
          if (!bothVoiceOptedIn(session)) return;
          if (!session.remoteVoiceStream) session.remoteVoiceStream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream();
          if (ev.track && !session.remoteVoiceStream.getTracks().includes(ev.track)) session.remoteVoiceStream.addTrack(ev.track);
          attachRemoteVoiceAudio(session);
        });
        const updateConnection = () => {
          if (!isCurrentVoiceAttempt(session, vpc)) return;
          const ice = vpc.iceConnectionState, connection = vpc.connectionState;
          if (ice === 'failed' || ice === 'closed' || connection === 'failed' || connection === 'closed') {
            failVoicePeer(session, vpc);
            return;
          }
          if ((ice === 'connected' || ice === 'completed') && connection === 'connected') {
            clearTimeout(session.voiceConnectTimer);
            session.voiceConnectTimer = null;
            session.voicePhase = 'connected';
          } else if (ice === 'disconnected' || connection === 'disconnected') {
            if (session.voicePhase !== 'interrupted') armVoiceTimeout(session, vpc, 5000);
            session.voicePhase = 'interrupted';
          }
          updateVoiceUI();
        };
        vpc.addEventListener('iceconnectionstatechange', updateConnection);
        vpc.addEventListener('connectionstatechange', updateConnection);
        if (isInitiator) {
          try { vpc.addTransceiver('audio', { direction: 'sendrecv' }); } catch (_) {}
          const track = state.voiceStream ? state.voiceStream.getAudioTracks()[0] || null : null;
          const sender = voiceSenderTrack(session);
          try {
            if (sender && track) await sender.replaceTrack(track);
            if (!isCurrentVoiceAttempt(session, vpc)) return;
            const offer = await vpc.createOffer();
            if (!isCurrentVoiceAttempt(session, vpc)) return;
            await vpc.setLocalDescription(offer);
            if (!isCurrentVoiceAttempt(session, vpc)) return;
            await waitVoiceIceComplete(vpc);
            if (!isCurrentVoiceAttempt(session, vpc)) return;
            if (session.dcCtrl && session.dcCtrl.readyState === 'open') {
              session.dcCtrl.send(encodeCtrlFrame({ type: 'voice-offer', attemptId: session.voiceAttemptId, sdp: vpc.localDescription.sdp }));
            }
          } catch (_) { failVoicePeer(session, vpc); }
        }
      }
      async function handleVoiceOffer(session, msg) {
        if (!session) return;
        // Reconnect can deliver a new attempt while the previous teardown/
        // init is still awaiting. Serialize per session so two offers never
        // interleave SRD/answer calls on one voicePc.
        const generation = session.voiceGeneration;
        const run = Promise.resolve(session.voiceOfferChain).catch(() => {})
          .then(() => {
            if (generation === session.voiceGeneration && isCurrentPeerSession(session)) return applyVoiceOffer(session, msg);
          }).catch(() => {});
        session.voiceOfferChain = run;
        return run;
      }
      async function applyVoiceOffer(session, msg) {
        const sdp = msg && msg.sdp;
        const attemptId = msg && typeof msg.attemptId === 'string' ? msg.attemptId : '';
        if (!session || typeof sdp !== 'string' || !sdp || !attemptId) return;
        if (!isCurrentPeerSession(session) || !bothVoiceOptedIn(session)) return;
        if (state.peerId < session.remotePeerId) return; // deterministic initiator offers; we only answer its attempt
        // A newer attempt, a failed/closed PC, or a half-negotiated PC is
        // stale by definition. Close it before answering so reconnect never
        // reuses the dead connection's transceivers/signaling state.
        if (session.voicePc) {
          const vpc = session.voicePc;
          const unusable = vpc.signalingState === 'closed' ||
            vpc.signalingState === 'have-remote-offer' || vpc.signalingState === 'have-local-offer' ||
            vpc.connectionState === 'failed' || vpc.connectionState === 'closed' ||
            vpc.iceConnectionState === 'failed' || vpc.iceConnectionState === 'closed';
          const staleAttempt = !!session.voiceAttemptId && session.voiceAttemptId !== attemptId;
          if (unusable || staleAttempt) teardownVoicePeer(session, true);
        }
        if (!session.voicePc) await initVoicePeerConnection(session, false);
        const vpc = session.voicePc;
        if (!vpc || !isCurrentPeerSession(session) || !bothVoiceOptedIn(session)) return;
        session.voiceAttemptId = attemptId;
        try {
          await vpc.setRemoteDescription({ type: 'offer', sdp });
          if (!isCurrentVoiceAttempt(session, vpc)) return;
          primeVoiceTransceivers(vpc);
          const track = state.voiceStream ? state.voiceStream.getAudioTracks()[0] || null : null;
          const sender = voiceSenderTrack(session);
          if (sender && track) await sender.replaceTrack(track);
          if (!isCurrentVoiceAttempt(session, vpc)) return;
          const answer = await vpc.createAnswer();
          if (!isCurrentVoiceAttempt(session, vpc)) return;
          await vpc.setLocalDescription(answer);
          if (!isCurrentVoiceAttempt(session, vpc)) return;
          await waitVoiceIceComplete(vpc);
          if (!isCurrentVoiceAttempt(session, vpc)) return;
          if (session.dcCtrl && session.dcCtrl.readyState === 'open') {
            session.dcCtrl.send(encodeCtrlFrame({ type: 'voice-answer', attemptId, sdp: vpc.localDescription.sdp }));
          }
        } catch (_) { failVoicePeer(session, vpc); }
      }
      async function handleVoiceAnswer(session, msg) {
        const vpc = session && session.voicePc;
        const sdp = msg && msg.sdp;
        const attemptId = msg && typeof msg.attemptId === 'string' ? msg.attemptId : '';
        if (!vpc || typeof sdp !== 'string' || !sdp || !attemptId || !isCurrentPeerSession(session)) return;
        if (attemptId !== session.voiceAttemptId || !bothVoiceOptedIn(session)) return;
        try { await vpc.setRemoteDescription({ type: 'answer', sdp }); } catch (_) { failVoicePeer(session, vpc); }
      }
      function attachRemoteVoiceAudio(session) {
        const wrap = els.voiceAudioWrap;
        if (!wrap || !session.remoteVoiceStream) return;
        let el = session.voiceAudioEl || null;
        if (!el || !wrap.contains(el)) {
          el = document.createElement('audio');
          el.autoplay = true;
          el.playsInline = true;
          session.voiceAudioEl = el;
          wrap.appendChild(el);
        }
        if (el.srcObject !== session.remoteVoiceStream) el.srcObject = session.remoteVoiceStream;
        // Background shell rooms keep the voice PC but stay silent.
        el.muted = embedMode && !state.roomUi.shellVisible;
        el.play().catch(() => {
          el.play().catch(() => showToast(t('voice.error.failed'), 'warn'));
        });
      }
      function teardownVoicePeer(session, recovering = false) {
        if (!session) return;
        clearTimeout(session.voiceRetryTimer);
        clearTimeout(session.voiceConnectTimer);
        session.voiceRetryTimer = session.voiceConnectTimer = null;
        session.voiceGeneration++;
        if (!recovering) session.voiceRetryCount = 0;
        session.voicePhase = 'off';
        const vpc = session.voicePc;
        session.voicePc = null;
        session.voiceAttemptId = null;
        try { vpc && vpc.close(); } catch (_) {}
        if (session.voiceAudioEl) {
          try { session.voiceAudioEl.pause(); } catch (_) {}
          try { session.voiceAudioEl.srcObject = null; } catch (_) {}
          try { session.voiceAudioEl.remove(); } catch (_) {}
          session.voiceAudioEl = null;
        }
        if (session.remoteVoiceStream) {
          session.remoteVoiceStream.getTracks().forEach((tr) => { try { tr.stop(); } catch (_) {} });
          session.remoteVoiceStream = null;
        }
        // NOTE: remoteVoiceState is intentionally preserved across our own
        // voice leave/rejoin and ctrl rebinds; only voice-stop / peer-leave /
        // new hello state updates change it.
      }
      async function joinVoiceChat() {
        if (state.voiceJoining || state.voiceJoined) return;
        // Mic is a shared device: only the visible shell room may acquire it.
        if (embedMode && !captureVisibleNow()) {
          showToast(t('shell.hiddenCapture'), 'warn');
          return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { updateVoiceUI('voice.status.unsupported'); return; }
        const gen = state.roomEpoch;
        const roomAtStart = state.roomId;
        const requestId = ++voiceCapture.seq;
        const startedVisible = captureVisibleNow();
        const startedVisibilityGeneration = captureVisibilityGeneration();
        state.voiceJoining = true;
        updateVoiceUI('voice.status.requesting');
        let stream = null;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
        } catch (e) {
          // A superseded request owns neither the current busy state nor UI.
          if (requestId !== voiceCapture.seq) return;
          state.voiceJoining = false;
          if (gen !== state.roomEpoch || roomAtStart !== state.roomId ||
            !startedVisible || !captureVisibleNow() ||
            startedVisibilityGeneration !== captureVisibilityGeneration()) {
            updateVoiceUI();
            return;
          }
          const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
          updateVoiceUI(denied ? 'voice.status.denied' : 'voice.status.failed');
          showToast(denied ? t('voice.error.denied') : t('voice.error.failed'), 'err');
          return;
        }
        // Room/visibility changed while permission was pending: never start mic here.
        if (requestId !== voiceCapture.seq || gen !== state.roomEpoch ||
          roomAtStart !== state.roomId || !startedVisible || !captureVisibleNow() ||
          startedVisibilityGeneration !== captureVisibilityGeneration() || state.mode === 'home') {
          if (stream) stream.getTracks().forEach((tr) => { try { tr.stop(); } catch (_) {} });
          if (requestId === voiceCapture.seq) {
            state.voiceJoining = false;
            updateVoiceUI();
          }
          return;
        }
        state.voiceJoining = false;
        if (!stream || !stream.getAudioTracks().length) {
          if (stream) stream.getTracks().forEach((tr) => { try { tr.stop(); } catch (_) {} });
          updateVoiceUI('voice.status.unavailable');
          showToast(t('voice.error.unavailable'), 'err');
          return;
        }
        state.voiceStream = stream;
        state.voiceJoined = true;
        state.voiceMuted = false;
        stream.getAudioTracks()[0].addEventListener('ended', () => {
          if (state.voiceStream === stream) stopVoiceChat(true);
        });
        // Per-peer announcements above already reached every current session;
        // a second broadcast would duplicate the initial voice-state frame.
        state.peers.forEach((se) => { sendChatHello(se); sendVoiceState(se); maybeInitVoice(se); });
        updateVoiceUI();
      }
      function stopVoiceChat(announce) {
        voiceCapture.seq++;
        const wasJoined = state.voiceJoined;
        if (state.voiceStream) {
          state.voiceStream.getTracks().forEach((tr) => { try { tr.stop(); } catch (_) {} });
          state.voiceStream = null;
        }
        state.voiceJoined = false;
        state.voiceMuted = false;
        state.voiceJoining = false;
        state.peers.forEach((se) => {
          teardownVoicePeer(se);
          if (announce && wasJoined && se.dcCtrl && se.dcCtrl.readyState === 'open') {
            try { se.dcCtrl.send(encodeCtrlFrame({ type: 'voice-stop' })); } catch (_) {}
          }
          // Preserve remoteVoiceState across our own leave (rejoin reuses it).
        });
        updateVoiceUI();
      }
      function toggleVoiceMute() {
        if (!state.voiceJoined || !state.voiceStream) return;
        state.voiceMuted = !state.voiceMuted;
        state.voiceStream.getAudioTracks().forEach((tr) => { tr.enabled = !state.voiceMuted; });
        broadcastVoiceState();
        updateVoiceUI();
      }
      function voiceConnectionState() {
        if (state.voiceJoining) return 'requesting';
        if (!state.voiceJoined) return 'off';
        let connected = false, connecting = false;
        for (const session of state.peers.values()) {
          if (!bothVoiceOptedIn(session)) continue;
          if (session.voicePhase === 'interrupted') return 'interrupted';
          if (session.voicePhase === 'connected') connected = true;
          else connecting = true;
        }
        return connecting ? 'connecting' : connected ? 'connected' : 'waiting';
      }
      function voiceStatusKey(phase) {
        if (phase === 'requesting') return 'voice.status.requesting';
        if (phase === 'connected') return state.voiceMuted ? 'voice.status.muted' : 'voice.status.live';
        if (phase === 'interrupted') return 'voice.status.failed';
        if (phase === 'connecting' || phase === 'waiting') return 'voice.status.connecting';
        return openCtrlSessions().length ? 'voice.status.off' : 'voice.status.no-peers';
      }
      function updateVoiceUI(statusKey) {
        const joinBtn = els.btnVoiceJoin, muteBtn = els.btnVoiceMute, leaveBtn = els.btnVoiceLeave, status = els.voiceStatus;
        if (!joinBtn || !muteBtn || !leaveBtn || !status) return;
        const phase = voiceConnectionState();
        let voicePartnerCount = 0;
        for (const session of state.peers.values()) {
          if (bothVoiceOptedIn(session) && session.voicePhase === 'connected') voicePartnerCount++;
        }
        status.dataset.state = phase;
        status.dataset.wanted = String(state.voiceJoined);
        joinBtn.classList.toggle('hidden', state.voiceJoined || state.voiceJoining);
        joinBtn.disabled = state.voiceJoining;
        muteBtn.classList.toggle('hidden', !state.voiceJoined);
        leaveBtn.classList.toggle('hidden', !state.voiceJoined);
        if (muteBtn) muteBtn.textContent = t(state.voiceMuted ? 'voice.unmute' : 'voice.mute');
        status.textContent = t(statusKey || voiceStatusKey(phase));
        if (!statusKey && voicePartnerCount) status.textContent += ' · ' + voicePartnerCount;
        renderRoomMembers();
      }

      // Shared transfer presentation state: active bytes, sender awaiting the
      // receiver's done-ack, history placeholder awaiting bytes, or terminal
      // done/failed. Both the transfer panel and chat card read this one source.
      function transferDoneBytes(tObj) {
        const value = tObj.dir === 'send' ? tObj.sent : tObj.received;
        return Number.isFinite(value) && value > 0 ? value : 0;
      }
      function transferTotalBytes(tObj) {
        return Number.isFinite(tObj.size) && tObj.size > 0 ? tObj.size : 0;
      }
      function transferPct(tObj) {
        if (tObj.histAwait) return 0;
        const size = transferTotalBytes(tObj);
        if (size === 0) return tObj.done ? 100 : 0;
        return Math.min(100, Math.floor(transferDoneBytes(tObj) * 100 / size));
      }
      function transferSpeed(tObj) {
        const done = transferDoneBytes(tObj);
        const started = Number.isFinite(tObj.startedAt) ? tObj.startedAt : performance.now();
        const elapsed = Math.max(0.05, (performance.now() - started) / 1000);
        return formatBytes(done / elapsed) + '/s';
      }
      function transferState(tObj) {
        if (!tObj) return 'none';
        if (tObj.failed) return 'failed';
        if (tObj.done) return 'done';
        if (tObj.confirming) return 'confirming';
        if (tObj.histAwait) return 'waiting';
        return 'active';
      }
      function fileSendFailureMembers(tObj) {
        const failed = tObj.recipientResults && tObj.recipientResults.filter((r) => r.failed);
        return failed && failed.length ? ' · ' + failed.map((r) => r.name).join(', ') : '';
      }
      function transferStateText(tObj) {
        const st = transferState(tObj);
        if (st === 'confirming') return t('file.tx.confirming');
        if (st === 'waiting') return t('file.tx.waiting');
        if (st === 'failed') return t('file.tx.failed') + fileSendFailureMembers(tObj);
        if (st === 'done') return t('file.tx.done');
        if (st === 'active') return transferSpeed(tObj);
        return '';
      }
      function chatFileActiveText(tObj, pct) {
        return t('chat.file.progress', {
          pct,
          done: formatBytes(transferDoneBytes(tObj)),
          total: formatBytes(transferTotalBytes(tObj)),
          speed: transferSpeed(tObj)
        });
      }
      function setChatFileProgressBar(row, active, pct) {
        const progress = row && row.querySelector('progress.chat-file-progress');
        if (!progress) return;
        if (active && progress.value !== pct) progress.value = pct;
        if (progress.hidden === active) progress.hidden = !active;
      }
      function paintChatFileRow(row, tObj) {
        if (!row || !tObj) return;
        const status = row.querySelector('[data-chat-file-status]');
        if (!status) return;
        const st = transferState(tObj);
        status.dataset.state = st;
        row.dataset.transferState = st;
        if (st === 'active') {
          const pct = transferPct(tObj);
          setChatFileProgressBar(row, true, pct);
          status.textContent = chatFileActiveText(tObj, pct);
          return;
        }
        setChatFileProgressBar(row, false, 0);
        if (st !== 'done') status.textContent = transferStateText(tObj);
        // done: refreshChatFileCards owns the Done / durable-probe wording.
      }

      function renderTransfers() {
        els.transferList.innerHTML = '';
        const items = Array.from(state.transfers.values()).reverse();
        items.forEach((item) => {
          const div = document.createElement('div');
          div.className = 'transfer-item';
          div.id = 'tx_' + item.id;
          div.dataset.transferState = transferState(item);

          const doneBytes = transferDoneBytes(item);
          const pct = transferPct(item);
          const stateText = transferStateText(item);
          const dirTag = item.dir === 'send' ? t('file.tx.send') : t('file.tx.recv');

          div.innerHTML = `
            <div class="transfer-top">
              <span class="transfer-name" title="${escapeHtml(item.name)}">${dirTag} · ${escapeHtml(item.name)}</span>
              ${item.done && item.blobUrl ? `<button class="btn btn-sm" data-dl="${item.id}">${escapeHtml(t('file.tx.save'))}</button>` : `<span style="font-family:var(--mono);font-size:11px;color:var(--accent);" data-pct="${item.id}">${pct}%</span>`}
            </div>
            <div class="progress-bar"><div class="progress-fill" data-bar="${item.id}" style="width:${pct}%"></div></div>
            <div class="transfer-meta">
              <span data-bytes="${item.id}">${formatBytes(doneBytes)} / ${formatBytes(transferTotalBytes(item))}</span>
              <span data-speed="${item.id}">${escapeHtml(stateText)}</span>
            </div>
          `;
          els.transferList.appendChild(div);
        });
        refreshChatFileCards();
      }

      // Chunk loops touch progress many times per file; coalesce DOM writes
      // to at most one paint per animation frame. The frame callback re-checks
      // liveness, so a queued paint can never touch a finalized/failed row or
      // draw across a room change (leave clears state.transfers).
      const transferProgressQueued = new WeakSet();
      function scheduleTransferProgress(tObj) {
        if (!tObj || transferProgressQueued.has(tObj)) return;
        transferProgressQueued.add(tObj);
        requestAnimationFrame(() => {
          transferProgressQueued.delete(tObj);
          if (tObj.done || tObj.failed) return;
          if (state.transfers.get(tObj.id) !== tObj) return;
          renderTransferProgress(tObj);
        });
      }

      function renderTransferProgress(tObj) {
        const st = transferState(tObj);
        const doneBytes = transferDoneBytes(tObj);
        const pct = transferPct(tObj);
        const stateText = transferStateText(tObj);

        const bar = els.transferList.querySelector(`[data-bar="${tObj.id}"]`);
        const pctEl = els.transferList.querySelector(`[data-pct="${tObj.id}"]`);
        const bytesEl = els.transferList.querySelector(`[data-bytes="${tObj.id}"]`);
        const speedEl = els.transferList.querySelector(`[data-speed="${tObj.id}"]`);
        if (bar) bar.style.width = pct + '%';
        const panelRow = bar && bar.closest ? bar.closest('.transfer-item') : null;
        if (panelRow) panelRow.dataset.transferState = st;
        if (pctEl) pctEl.textContent = pct + '%';
        if (bytesEl) bytesEl.textContent = `${formatBytes(doneBytes)} / ${formatBytes(transferTotalBytes(tObj))}`;
        if (speedEl) speedEl.textContent = stateText;

        // Targeted card paint: no whole-chat scan per frame.
        if (els.chatList) {
          const cardRow = els.chatList.querySelector(`.chat-file[data-chat-transfer-id="${CSS.escape(tObj.id)}"]`);
          if (cardRow) paintChatFileRow(cardRow, tObj);
        }
      }

      function escapeHtml(str) {
        return String(str).replace(/[&<>"']/g, (c) => ({
          '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
      }

      // ============================================================
      // 8. Multi-Tracker WebTorrent WebSocket Signaling
      //    Active-room reconnect (bounded deadline, backoff+jitter,
      //    one pending retry per node) + room lookup timeout notice.
      // ============================================================
      function isCurrentRun(runId) {
        return state.mode !== 'home' && runId === state.runId;
      }

      // Room token captured by the last run bump; async handlers verify BOTH
      // identity and room so a stale hash assignment can never land in a
      // newer room that reused the counter identity.
      let runRoomToken = '';
      function roomTokenForRun(runId) {
        return runId === state.runId ? runRoomToken : '';
      }

      async function createOfferBatch(count = 2, runId = state.runId) {
        const offers = [];
        const route = state.trackerRoute;
        for (let i = 0; i < count; i++) {
          if (!route || route !== state.trackerRoute || !isCurrentRun(runId) || !hasBaseSlot() || state.pendingOffers.size >= 2) break;
          const offerId = randomString(20);
          const pc = createPeerConnection();
          const reservation = { pc, dcCtrl: null, offer: null, createdAt: Date.now() };
          state.pendingOffers.set(offerId, reservation);
          try {
            reservation.dcCtrl = pc.createDataChannel('ctrl', { ordered: true });

            if (state.localStream) attachStreamToPc(pc, state.localStream);
            const offer = await pc.createOffer({
              offerToReceiveAudio: true,
              offerToReceiveVideo: true
            });
            offer.sdp = mungeSdpForHighBitrate(offer.sdp, 0, els.chkProAudio.checked);
            await pc.setLocalDescription(offer);
            await waitForIceGathering(pc);
            if (state.pendingOffers.get(offerId) !== reservation) return null;
            const payload = {
              offer_id: offerId,
              offer: {
                type: 'offer',
                sdp: finalOutboundSdp(pc.localDescription.sdp)
              }
            };
            reservation.offer = payload;
            offers.push(payload);
          } catch (err) {
            if (state.pendingOffers.get(offerId) === reservation) state.pendingOffers.delete(offerId);
            console.warn('createOfferBatch error:', err);
            try { pc.close(); } catch (_) {}
          }
        }
        return offers;
      }

      // Fill the pool back to 2 usable pending offers and hand back their payloads.
      async function refreshPendingOffers(runId) {
        pruneOldOffers();
        if (!isCurrentRun(runId)) return [];
        const needed = Math.max(0, 2 - state.pendingOffers.size);
        if (needed > 0) {
          const fresh = await createOfferBatch(needed, runId);
          if (!fresh) return [];
        }
        return newestOfferPayloads(2);
      }

      function pruneOldOffers() {
        const now = Date.now();
        for (const [id, item] of state.pendingOffers.entries()) {
          if (now - item.createdAt > 90000) {
            try { item.pc.close(); } catch (_) {}
            state.pendingOffers.delete(id);
          }
        }
      }

      // Room lookup timeout: no connected peer yet and no signaling progress.
      // Distinguishes "no tracker at all" from "tracker online but no peer".
      function armDiscoveryNotice(runId) {
        stopDiscoveryNotice();
        state.discoveryFired = false;
        state.discoveryHadProgress = false;
        state.discoveryTimer = setTimeout(() => {
          if (!isCurrentRun(runId)) return;
          state.discoveryFired = true;
          renderDiscoveryNotice(runId);
        }, DISCOVERY_TIMEOUT_MS);
      }

      function stopDiscoveryNotice() {
        clearTimeout(state.discoveryTimer);
        state.discoveryTimer = null;
        state.discoveryFired = false;
        state.discoveryHadProgress = false;
      }

      function renderDiscoveryNotice(runId) {
        if (!state.discoveryFired || !isCurrentRun(runId)) return;
        if (state.discoveryHadProgress || state.peers.size > 0) return;
        if (state.signalMethod === AUTO_METHOD) {
          // Auto: one honest overall status over the three families.
          const groups = [];
          let okTotal = 0, listedTotal = 0;
          state.sockets.forEach((entry) => { if (entry.runId === runId) { listedTotal++; if (entry.status === 'ok') okTotal++; } });
          if (listedTotal) groups.push(`Tracker ${okTotal}/${listedTotal}`);
          AUTO_ENCRYPTED_METHODS.forEach((m) => {
            const label = m === 'mqtt' ? 'MQTT' : 'Nostr';
            const map = state.signalEntries.get(m);
            if (!map || !map.size) return;
            let ok = 0, total = 0;
            map.forEach((entry) => { if (entry.runId === runId) { total++; if (entry.status === 'ok') ok++; } });
            if (total) { groups.push(`${label} ${ok}/${total}`); okTotal += ok; listedTotal += total; }
          });
          if (okTotal === 0) {
            setGlobalStatus('status.auto.all.offline', 'error', { groups: groups.join(' · ') });
          } else {
            setGlobalStatus('status.auto.waiting', 'warn', { groups: groups.join(' · ') });
          }
          return;
        }
        const methodKey = state.signalMethod === 'mqtt' ? 'method.mqtt'
          : state.signalMethod === 'nostr' ? 'method.nostr' : 'method.tracker';
        const { ok } = state.signalMethod === 'tracker' ? countTrackerStatus() : countEncryptedStatus(state.signalMethod);
        if (ok === 0) {
          setGlobalStatus('status.method.offline', 'error', { nameKey: methodKey });
        } else {
          setGlobalStatus('status.method.waiting', 'warn', { nameKey: methodKey });
        }
      }

      function countEncryptedStatus(method) {
        const map = state.signalEntries.get(method);
        let ok = 0;
        if (map) map.forEach((entry) => {
          if (entry.runId === state.runId && entry.status === 'ok') ok++;
        });
        return { ok };
      }

      function countTrackerStatus() {
        let ok = 0;
        state.sockets.forEach((entry) => {
          if (entry.status === 'ok') ok++;
        });
        return { ok };
      }

      // Signaling progress (Offer/Answer arrived) clears the lookup notice;
      // it re-arms only via armDiscoveryNotice on room entry / restart / retry.
      function noteSignalingProgress(runId) {
        if (runId !== state.runId) return;
        state.discoveryHadProgress = true;
        clearTimeout(state.discoveryTimer);
        state.discoveryTimer = null;
        if (state.discoveryFired) {
          state.discoveryFired = false;
          if (!hasConnectedPeer()) setGlobalStatus('status.signaling.progress', 'warn');
        }
      }

      function hasConnectedPeer() {
        return Array.from(state.peers.values()).some((s) => s.connected);
      }

      // Only validated encrypted-room envelopes count as evidence against
      // Tracker fallback. Generic signaling progress is also raised by Tracker.
      function noteEncryptedDiscoveryEvidence(runId) {
        const auto = state.autoRun;
        if (runId !== state.runId || !auto || auto.id !== runId || state.signalMethod !== AUTO_METHOD) return;
        // Fresh-until deadline lives on the active auto run, and its own
        // expiry reevaluation fires even in a quiet room: stale evidence on
        // its own must trigger the Tracker fallback after the normal grace.
        auto.encryptedEvidenceDeadline = Date.now() + ENCRYPTED_PRESENCE_FRESH_MS;
        clearTimeout(auto.evidenceTimer);
        auto.evidenceTimer = setTimeout(() => {
          if (state.autoRun !== auto || auto.id !== runId || !isCurrentRun(runId)) return;
          auto.evidenceTimer = null;
          updateAutoFallback(runId);
        }, ENCRYPTED_PRESENCE_FRESH_MS);
        updateAutoFallback(runId);
      }

      // Encrypted-freshness window: a valid same-room offer/answer envelope
      // counts as usable discovery evidence for 30s — comfortably longer than
      // the 25s hello cadence, so presence is never treated as stale between
      // beats. A socket that is merely OPEN is NOT evidence (a healthy idle
      // MQTT/Nostr subscription must never suppress the Tracker fallback).
      const ENCRYPTED_PRESENCE_FRESH_MS = 30000;
      // Usable encrypted discovery = fresh valid same-room envelope evidence
      // this run, or an established negotiated encrypted peer.
      function encryptedDiscoveryUsable() {
        const auto = state.autoRun;
        const deadline = auto && auto.id === state.runId ? Number(auto.encryptedEvidenceDeadline) || 0 : 0;
        if (deadline > Date.now()) return true;
        for (const peer of state.peers.values()) {
          if (peer.negotiated && !peer.manual && isPeerSessionEstablished(peer)) return true;
        }
        return false;
      }
      // Fallback re-arms when evidence goes stale or an established peer is
      // lost: called from cleanupPeer and on any watchdog eviction, not only
      // at room start. An already-fired fallback that is now needed again
      // restarts Trackers.
      function updateAutoFallback(runId) {
        const auto = state.autoRun;
        if (!auto || auto.id !== runId || !isCurrentRun(runId)) return;
        if (encryptedDiscoveryUsable()) {
          clearTimeout(auto.timer);
          auto.timer = null;
          // Keep the evidence expiry armed even while established: it must
          // wake fallback if the peer leaves while evidence is still fresh.
          if (state.trackerRoute) { stopTrackers(); renderTrackerList(); }
          return;
        }
        if (state.trackerRoute) return; // fallback already active
        if (auto.timer !== null) return; // already pending
        auto.timer = setTimeout(() => {
          auto.timer = null;
          if (state.autoRun === auto && isCurrentRun(runId) && !encryptedDiscoveryUsable()) startTrackers(runId);
        }, AUTO_FALLBACK_MS);
      }
      function startAutoSignaling(runId) {
        const initialized = (async () => {
          const mod = await ensureSignalModule();
          if (!isCurrentRun(runId) || roomTokenForRun(runId) !== state.roomId) return;
          const room = await mod.createSignalRoom(state.roomId);
          if (!isCurrentRun(runId) || roomTokenForRun(runId) !== state.roomId) return;
          state.signalRoom = room;
          AUTO_ENCRYPTED_METHODS.forEach((m) => startSignalEndpoints(m, runId, room));
          return true;
        })().catch((err) => {
          console.warn('auto encrypted signaling start failed:', err);
          if (isCurrentRun(runId)) {
            AUTO_ENCRYPTED_METHODS.forEach((m) => {
              markGroupUnavailable(m, t('group.unavailable.module'));
              renderSignalList(m);
            });
          }
          return false;
        });
        state.autoRun = { id: runId, timer: null, evidenceTimer: null, encryptedEvidenceDeadline: 0 };
        updateAutoFallback(runId);
        startHelloKeepalive();
        return initialized;
      }

      // Pure closer for both socket families (no run bump; caller owns it).
      function stopAllSignalFamilies() {
        clearP2pFastRepair();
        if (state.autoRun) {
          clearTimeout(state.autoRun.timer);
          clearTimeout(state.autoRun.evidenceTimer);
        }
        state.autoRun = null;
        stopDiscoveryNotice();
        stopTrackers();
        AUTO_ENCRYPTED_METHODS.forEach((method) => stopSignalSockets(method));
        if (state.helloTimer) { clearInterval(state.helloTimer); state.helloTimer = null; }
        state.signalRoom = null;
        state.runEncryptedUrls = null;
        state.signalHellosSeen.clear();
        state.seenOfferIds.clear();
        state.pendingSignalOffers.forEach((entry, remoteId) => discardPendingSignalOffer(remoteId, entry));
        // Run change with surviving established peers (keepEstablished
        // reapply): bound trickle owners of the OLD run stop scheduled flushes
        // and queued applies WITHOUT closing their live PCs — the post-seal
        // room guards already block cross-room sends; this disposes timers.
        state.peers.forEach((session) => {
          if (session.runId !== state.runId && session.pc && session.pc._trickle) {
            teardownTrickle(session.pc);
          }
        });
      }

      async function startTrackers(runId) {
        // runId is owned by the caller (enterMode / restartSelectedSignaling /
        // startAutoSignaling); the shared stop ran once before this call, so no
        // redundant close and no bump here.
        runId = runId ?? state.runId;
        const route = state.trackerRoute = { runId };
        const hash = await computeInfoHash(state.roomId);
        // Room may have switched during the async hash: never overwrite a newer
        // room's infoHash / never start sockets for a dead run.
        if (route !== state.trackerRoute || !isCurrentRun(runId) || state.roomId !== roomTokenForRun(runId)) return;
        state.infoHash = hash;
        renderTrackerList();

        await createOfferBatch(2, runId);
        if (route !== state.trackerRoute || !isCurrentRun(runId)) return;

        // Tracker list is read from storage at route start (custom list wins,
        // defaults after a restore-override-removal) and SNAPSHOT for this
        // run: status rows render the active run's list until the next
        // explicit apply/reconnect — editing/saving alone never touches it.
        const trackerUrls = loadTrackers();
        state.runTrackerUrls = trackerUrls;
        trackerUrls.forEach((url) => {
          connectSingleTracker(url, runId);
        });

        // Periodic re-announce every 25s for late joiners: top the pool back
        // up to 2 usable offers, then send the newest batch to open sockets.
        state.announceTimer = setInterval(async () => {
          if (route !== state.trackerRoute) return;
          await refreshPendingOffers(runId);
          if (route !== state.trackerRoute || !isCurrentRun(runId)) return;
          announcePayloads(runId, newestOfferPayloads(2));
        }, 25000);
      }

      function scheduleTrackerRetry(url, runId) {
        const entry = state.sockets.get(url);
        if (!entry || entry.runId !== runId) return;
        if (entry.retryTimer || state.mode === 'home') return;

        entry.status = 'retry';
        entry.consecutiveFailures = (entry.consecutiveFailures || 0) + 1;
        const attempt = Math.max(0, entry.consecutiveFailures - 1);
        const backoff = Math.min(TRACKER_RETRY_MAX_MS, TRACKER_RETRY_BASE_MS * Math.pow(2, attempt));
        const delay = Math.round(backoff * (1 + Math.random() * 0.5));
        renderTrackerList();

        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = null;
          if (!isCurrentRun(runId)) return;
          connectSingleTracker(url, runId);
        }, delay);
      }

      function connectSingleTracker(url, runId) {
        // Reconnect lands here; the entry keeps its backoff counter.
        const existing = state.sockets.get(url);
        const entry = existing || { ws: null, status: 'wait', timer: null, retryTimer: null, consecutiveFailures: 0, runId };
        if (!existing) state.sockets.set(url, entry);
        entry.runId = runId;
        renderTrackerList();

        if (entry.ws) {
          try { entry.ws.onclose = null; entry.ws.onerror = null; entry.ws.onmessage = null; entry.ws.onopen = null; entry.ws.close(); } catch (_) {}
        }

        let ws;
        try {
          ws = new WebSocket(url);
        } catch (_) {
          entry.status = 'err';
          renderTrackerList();
          scheduleTrackerRetry(url, runId);
          return;
        }
        entry.ws = ws;
        entry.status = 'wait';
        entry.openedAt = 0;

        // Bounded CONNECTING deadline: never wait on a hung socket forever.
        entry.timer = setTimeout(() => {
          if (entry.ws === ws && ws.readyState !== WebSocket.OPEN) {
            entry.status = 'err';
            try { ws.onopen = null; ws.onerror = null; ws.close(); } catch (_) {}
            renderTrackerList();
            scheduleTrackerRetry(url, runId);
          }
        }, TRACKER_CONNECT_TIMEOUT_MS);

        ws.onopen = () => {
          if (entry.ws !== ws || entry.runId !== runId) return;
          clearTimeout(entry.timer);
          entry.status = 'ok';
          entry.openedAt = Date.now();
          renderTrackerList();
          renderDiscoveryNotice(runId);
          ensureOffersAndAnnounce(runId).catch(() => {});
        };

        ws.onmessage = async (ev) => {
          if (!isCurrentRun(runId) || entry.ws !== ws || !state.trackerRoute ||
              typeof ev.data !== 'string' || ev.data.length > MAX_SIGNAL_FRAME_CHARS) return;
          let msg;
          try { msg = JSON.parse(ev.data); } catch (_) { return; }
          if (!msg || msg.info_hash !== state.infoHash) return;
          // Tracker wire peer_id stays strict legacy 20-char format; map the
          // inbound alias back to the authoritative UUID before any routing.
          if (typeof msg.peer_id !== 'string' || !TRACKER_PEER_RE.test(msg.peer_id) ||
              msg.peer_id === trackerPeerIdForUuid(state.peerId) || !validOfferId(msg.offer_id)) return;
          const remoteId = trackerIdentityFromPeerId(msg.peer_id);
          if (!remoteId || remoteId === state.peerId) return;

          // Incoming Offer from remote peer
          if (msg.offer && msg.offer.type === 'offer' && validSdp(msg.offer.sdp)) {
            await handleIncomingOffer(ws, msg, entry, remoteId);
          }
          // Incoming Answer to one of our pending offers
          else if (msg.answer && msg.answer.type === 'answer' && validSdp(msg.answer.sdp)) {
            await handleIncomingAnswer(msg, remoteId);
          }
        };

        ws.onerror = () => {
          if (entry.ws !== ws || entry.runId !== runId) return;
          entry.status = 'err';
          renderTrackerList();
        };

        ws.onclose = () => {
          if (entry.ws !== ws || entry.runId !== runId) return;
          clearTimeout(entry.timer);
          if (entry.status !== 'err') entry.status = 'err';
          // A connection held >=8s resets the backoff ladder; instant
          // open-then-close does not (no hot loop for flapping hosts).
          if (entry.openedAt && Date.now() - entry.openedAt >= TRACKER_STABLE_MS) {
            entry.consecutiveFailures = 0;
          }
          entry.openedAt = 0;
          renderTrackerList();
          renderDiscoveryNotice(runId);
          // Only retry while this run is still active; the per-run stop path
          // closes the socket with handlers nulled so this never fires stale.
          if (state.mode !== 'home' && entry.runId === state.runId) {
            scheduleTrackerRetry(url, runId);
          }
        };
      }

      function newestOfferPayloads(count) {
        return Array.from(state.pendingOffers.values()).filter((entry) => entry.offer)
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, count)
          .map((p) => p.offer);
      }

      function announcePayloads(runId, payloads) {
        if (!payloads.length) return;
        state.sockets.forEach((entry) => {
          if (entry.runId === runId && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
            sendAnnounce(entry.ws, payloads);
          }
        });
      }

      // Announce the newest usable pending offers (max 2). If the pool ran dry
      // (all consumed/expired), coalesce ONE fresh batch across sockets and
      // announce promptly instead of waiting for the next 25s tick.
      async function ensureOffersAndAnnounce(runId) {
        pruneOldOffers();
        let payloads = newestOfferPayloads(2);
        if (!payloads.length) {
          if (!isCurrentRun(runId)) return;
          if (!state.offerBatchPromise) {
            state.offerBatchPromise = createOfferBatch(2, runId).finally(() => {
              state.offerBatchPromise = null;
            });
          }
          await state.offerBatchPromise;
          if (!isCurrentRun(runId)) return;
          payloads = newestOfferPayloads(2);
        }
        announcePayloads(runId, payloads);
      }

      function sendAnnounce(ws, offers) {
        if (!ws || ws.readyState !== WebSocket.OPEN || !state.trackerRoute || (state.autoRun && encryptedDiscoveryUsable())) return;
        const payload = {
          action: 'announce',
          info_hash: state.infoHash,
          peer_id: trackerPeerIdForUuid(state.peerId),
          numwant: 10,
          uploaded: 0,
          downloaded: 0,
          left: 1,
          offers
        };
        try {
          ws.send(JSON.stringify(payload));
        } catch (_) {}
      }

      async function handleIncomingOffer(ws, msg, entry, remoteId) {
        if (!remoteId || remoteId === state.peerId) return;
        const runId = state.runId;
        // Shared arbitration across ALL routes (tracker + encrypted envelopes):
        // duplicate offers ignored, established sessions never replaced.
        if (!glareAcceptInboundOffer(remoteId, msg.offer_id)) return;
        noteSignalingProgress(runId);
        const pc = createPeerConnection(remoteId);
        const session = bindPeerSession(remoteId, pc, null, 'inbound', false);

        try {
          const remoteSdp = mungeSdpForHighBitrate(msg.offer.sdp, 0, els.chkProAudio.checked);
          await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
          if (!isCurrentPeerSession(session)) return;

          if (state.localStream) {
            attachStreamToPc(pc, state.localStream);
          }

          const revAtAnswer = session.renegotiationRev || 0;
          const answer = await pc.createAnswer();
          if (!isCurrentPeerSession(session)) return;
          answer.sdp = mungeSdpForHighBitrate(answer.sdp, 0, els.chkProAudio.checked);
          await pc.setLocalDescription(answer);
          if (!isCurrentPeerSession(session)) return;
          await waitForIceGathering(pc);
          if (!isCurrentPeerSession(session)) return;

          // The tracker socket may have died while we waited for SDP/ICE:
          // WebSocket.send on CLOSING/CLOSED silently drops. Only declare
          // handshake progress over a socket that is still ours and OPEN.
          // Identity by entry reference, not ws.url (browsers normalize it).
          if (!isCurrentRun(runId) || !entry || entry.ws !== ws || !state.trackerRoute ||
            (state.autoRun && encryptedDiscoveryUsable()) || ws.readyState !== WebSocket.OPEN) {
            if (!session.connected) {
              // Handshake never completed: free only this provisional session
              // so a fresh offer after reconnect is not deduped forever.
              forgetSeenOfferId(remoteId, msg.offer_id);
              cleanupPeer(remoteId, session);
            }
            return;
          }

          ws.send(JSON.stringify({
            action: 'announce',
            info_hash: state.infoHash,
            peer_id: trackerPeerIdForUuid(state.peerId),
            to_peer_id: msg.peer_id,
            offer_id: msg.offer_id,
            answer: {
              type: 'answer',
              sdp: finalOutboundSdp(pc.localDescription.sdp)
            }
          }));
          if ((session.renegotiationRev || 0) === revAtAnswer) session.renegotiationPending = false;
          else resumeLegacyRenegotiation(session);
          if (!session.connected && !hasConnectedPeer()) setGlobalStatus('status.signaling.progress', 'warn');
        } catch (err) {
          if (isCurrentPeerSession(session)) {
            console.warn('handleIncomingOffer error:', err);
            cleanupPeer(remoteId, session);
          }
        }
      }

      async function handleIncomingAnswer(msg, remoteId) {
        if (!remoteId || remoteId === state.peerId) return;
        const pending = state.pendingOffers.get(msg.offer_id);
        if (!pending || !pending.offer) return;
        const answerRunId = state.runId;
        noteSignalingProgress(answerRunId);

        const existing = state.peers.get(remoteId);
        // Baseline reciprocal glare: the lower peerId may replace its own
        // not-yet-established INBOUND reservation with the correctly matched
        // outbound attempt. Established sessions are never replaced.
        const replaceInbound = existing && existing.direction === 'inbound' &&
          !isPeerSessionEstablished(existing) && state.peerId < remoteId;
        if (existing && !replaceInbound) {
          try { pending.pc.close(); } catch (_) {}
          state.pendingOffers.delete(msg.offer_id);
          return;
        }

        const encryptedAttempt = state.pendingSignalOffers.get(remoteId);
        if (encryptedAttempt) discardPendingSignalOffer(remoteId, encryptedAttempt);
        state.pendingOffers.delete(msg.offer_id);
        const { pc, dcCtrl } = pending;
        const session = bindPeerSession(remoteId, pc, dcCtrl, 'outbound', false);

        try {
          const answerSdp = mungeSdpForHighBitrate(msg.answer.sdp, 0, els.chkProAudio.checked);
          await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
          if (!isCurrentPeerSession(session)) return;
          resumeLegacyRenegotiation(session);
          if (!session.connected && !isCurrentRun(answerRunId)) {
            // Room switched mid-handshake: this provisional outbound session can
            // never send an announce again; free it so the new room is clean.
            cleanupPeer(remoteId, session);
            return;
          }
          if (!session.connected && !hasConnectedPeer()) setGlobalStatus('status.signaling.progress', 'warn');
        } catch (err) {
          if (isCurrentPeerSession(session)) {
            console.warn('handleIncomingAnswer error:', err);
            cleanupPeer(remoteId, session);
          }
        }
      }

      function stopTrackers() {
        // Pure closer: NO run bump here. Callers (leaveCurrentRoom,
        // restartSelectedSignaling, startAutoSignaling family starts) bump once
        // so BOTH socket families are invalidated together — a bump inside a
        // single-family stop would strand the other family's sockets.
        clearInterval(state.announceTimer);
        state.announceTimer = null;
        state.trackerRoute = null;
        state.offerBatchPromise = null;
        state.sockets.forEach((entry) => {
          clearTimeout(entry.timer);
          clearTimeout(entry.retryTimer);
          const ws = entry.ws;
          if (ws) {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            try { ws.close(); } catch (_) {}
          }
        });
        state.sockets.clear();
        state.runTrackerUrls = [];
        state.pendingOffers.forEach((p) => {
          try { p.pc.close(); } catch (_) {}
        });
        state.pendingOffers.clear();
      }

      function renderTrackerList() {
        els.trackerStatusList.innerHTML = '';
        let okCount = 0;
        // Rows are the ACTIVE RUN's tracker snapshot only (set at route start,
        // cleared on stop) — never a live storage fetch during redraws.
        const urls = state.runTrackerUrls;
        urls.forEach((url) => {
          const entry = state.sockets.get(url);
          const st = entry && entry.runId === state.runId ? entry.status : 'wait';
          if (st === 'ok') okCount++;
          const label = t(st === 'ok' ? 'status.ok' : st === 'err' ? 'status.err' : st === 'retry' ? 'status.retry' : 'status.wait');
          const shortUrl = url.replace(/^wss?:\/\//, '');
          const div = document.createElement('div');
          div.className = 'tracker-item';
          div.innerHTML = `
            <span class="tracker-url" title="${escapeHtml(url)}">${escapeHtml(shortUrl)}</span>
            <span class="badge ${st}">${label}</span>
          `;
          els.trackerStatusList.appendChild(div);
        });
        els.trackerSummary.textContent = `${okCount}/${urls.length}`;
      }

      // ============================================================
      // 9. Media Capture (Camera / Screen / Pro Audio)
      // ============================================================
      function getAudioConstraints() {
        if (els.chkProAudio.checked) {
          return {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 2,
            sampleRate: 48000
          };
        }
        return {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        };
      }

      // Attach a freshly captured stream to a PC whose sendrecv transceivers
      // were negotiated at offer time (alternate modes): replaceTrack per slot,
      // never addTrack/renegotiate — slots already exist, no new m-lines.
      function replaceTracksOnNegotiatedPc(pc, stream) {
        let videoDone = false;
        let audioDone = false;
        const replacements = [];
        pc.getTransceivers().forEach((tr) => {
          const kind = (tr.receiver && tr.receiver.track && tr.receiver.track.kind) ||
            (tr.sender && tr.sender.track && tr.sender.track.kind);
          if (kind === 'video' && !videoDone) {
            videoDone = true;
            const track = stream.getVideoTracks()[0];
            applyTrackContentHint(track);
            try {
              replacements.push({ kind: 'video', promise: Promise.resolve(tr.sender.replaceTrack(track || null)) });
            } catch (err) {
              replacements.push({ kind: 'video', promise: Promise.reject(err) });
            }
          } else if (kind === 'audio' && !audioDone) {
            audioDone = true;
            const track = stream.getAudioTracks()[0];
            try {
              replacements.push({ kind: 'audio', promise: Promise.resolve(tr.sender.replaceTrack(track || null)) });
            } catch (err) {
              replacements.push({ kind: 'audio', promise: Promise.reject(err) });
            }
          }
        });
        applyCodecPreference(pc);
        // A pre-negotiated sender may have no track until replaceTrack settles.
        // Apply caps only after replacement, covering initial, late, and
        // camera ↔ screen swaps without racing sender.track or setParameters.
        return Promise.allSettled(replacements.map((replacement) => replacement.promise)).then((results) => {
          let videoAttached = false;
          let audioAttached = false;
          results.forEach((result, index) => {
            if (result.status === 'fulfilled') {
              if (replacements[index].kind === 'video') videoAttached = true;
              if (replacements[index].kind === 'audio') audioAttached = true;
            } else {
              console.warn('Failed to replace peer track:', result.reason);
            }
          });
          if (videoAttached || audioAttached) {
            return applyLiveSenderBitrate(pc, { video: videoAttached, audio: audioAttached });
          }
          return null;
        });
      }

      function captureVisibleNow() {
        return document.visibilityState === 'visible' && (!embedMode || state.roomUi.shellVisible) &&
          (!embedFramed || window.frameElement?.getAttribute('aria-hidden') === 'false');
      }

      function captureVisibilityGeneration() {
        // Same-origin parent marks transitions synchronously, before its
        // postMessage reaches this frame. A -> B -> A is still a new turn.
        return embedFramed ? window.frameElement?.getAttribute('data-capture-generation') : null;
      }

      // Visibility and room transitions invalidate only pending permission
      // prompts. Established meeting/voice streams remain untouched.
      function invalidatePendingCaptureRequests() {
        mediaCapture.seq++;
        voiceCapture.seq++;
        if (state.voiceJoining) {
          state.voiceJoining = false;
          updateVoiceUI();
        }
      }

      async function startMedia(sourceType) {
        // Hidden shell rooms stay connected but never capture: the camera and
        // microphone are shared devices and a background room must not grab
        // them from the visible one. Switch to the room to start capture.
        if (embedMode && !captureVisibleNow()) {
          showToast(t('shell.hiddenCapture'), 'warn');
          return;
        }
        const startedRunId = state.runId;
        const startedRoomId = state.roomId;
        const startedEpoch = state.roomEpoch;
        const startedVisible = captureVisibleNow();
        const startedVisibilityGeneration = captureVisibilityGeneration();
        const requestId = ++mediaCapture.seq;
        const [w, h] = els.selResolution.value.split('x').map(Number);
        const fps = parseInt(els.selFps.value, 10) || 60;

        try {
          let stream;
          if (sourceType === 'screen') {
            els.selHint.value = 'detail';
            stream = await navigator.mediaDevices.getDisplayMedia({
              video: { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: fps } },
              audio: getAudioConstraints()
            });
          } else {
            els.selHint.value = 'motion';
            stream = await navigator.mediaDevices.getUserMedia({
              video: { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: fps } },
              audio: getAudioConstraints()
            });
          }

          // Capture resolved after the user left / room switched, or a newer
          // concurrent capture superseded this request: stop ONLY the new
          // stream and leave the active stream and its ended handlers alone.
          if (startedRunId !== state.runId || startedRoomId !== state.roomId ||
            startedEpoch !== state.roomEpoch || !startedVisible || !captureVisibleNow() ||
            startedVisibilityGeneration !== captureVisibilityGeneration() ||
            state.mode === 'home' || requestId !== mediaCapture.seq) {
            stream.getTracks().forEach((track) => { try { track.stop(); } catch (_) {} });
            return;
          }

          // Accepted capture: supersede the active stream only now, so a
          // canceled/failed permission prompt above never detached its ended
          // handlers and a superseded concurrent result never becomes active.
          const prevStream = state.localStream;
          if (prevStream) {
            prevStream.getTracks().forEach((track) => {
              track.onended = null;
              try { track.stop(); } catch (_) {}
            });
            state.localStream = null;
          }
          clearPeerMonitorStats();
          state.localStream = stream;
          state.isMuted = false;
          state.isCamOff = false;

          state.localSourceType = sourceType;
          upsertVideoTile('local', stream, getLocalTileLabel(), true);
          if (!prevStream) state.peers.forEach(sendMediaState);
          applyLocalStreamHint();
          renderCaptureReadout();
          setMediaButtonStates();
          els.btnToggleMute.textContent = t('btn.mute');
          els.btnToggleCam.textContent = t('btn.cam.pause');

          stream.getVideoTracks().forEach((track) => {
            track.onended = () => stopLocalMedia();
            track.addEventListener('configurationchange', () => {
              renderCaptureReadout();
              state.peers.forEach((session) => applyLiveSenderBitrate(session.pc, { video: true, audio: false }));
            });
          });

          // Attach to connected peers by per-session negotiation shape, never
          // by room-global method: in auto a peer may have connected via
          // Tracker (legacy SDP → addTrack + renegotiate) while another came
          // via the pre-negotiated sendrecv envelope slots (replaceTrack).
          state.peers.forEach((session) => {
            if (session.negotiated) {
              replaceTracksOnNegotiatedPc(session.pc, stream);
            } else if (attachStreamToPc(session.pc, stream)) {
              queueLegacyRenegotiation(session);
            }
          });

          // Tracker family: refill the ready pool up to its cap so new
          // joiners always have offers to answer (explicit tracker rooms AND
          // auto). In-flight announced offers MUST NOT be closed or replaced
          // here: a peer may be answering one right now, and a closed PC
          // turns that answer into a pendingOffers miss (proven: PC closed
          // 39ms before the held answer arrived; recovery then waited for
          // the next announce cycle). This is a TOP-UP ONLY — it never
          // announces: the periodic 25s tick and per-socket open already
          // re-announce the current pool, and re-forwarding the same ready
          // offers on every capture only adds glare surface. New joiners
          // still get the fresh capture: top-up offers are created with
          // state.localStream attached, and a joiner answering a preserved
          // recv-only offer gets the stream via the ctrl-open attach +
          // legacy renegotiation path (startMedia's connected-peers loop
          // above covers the reverse order).
          if (state.trackerRoute) {
            await refreshPendingOffers(state.runId);
          }

          showToast(sourceType === 'screen' ? t('capture.started.screen') : t('capture.started.cam'), 'ok');
        } catch (err) {
          // A superseded/abandoned attempt owns neither the active stream nor
          // the UI; only the newest request in the same room reports failure.
          if (requestId !== mediaCapture.seq || startedRunId !== state.runId ||
            startedRoomId !== state.roomId || startedEpoch !== state.roomEpoch ||
            !startedVisible || !captureVisibleNow() ||
            startedVisibilityGeneration !== captureVisibilityGeneration() || state.mode === 'home') return;
          showToast(t('capture.failed', { msg: err.message || t('capture.failed.default') }), 'err');
        }
      }

      function stopLocalMedia(cancelPending = false) {
        // Explicit stop/leave must invalidate an in-flight capture so its
        // resolution cannot revive local media. A source-ended event is not
        // an explicit stop: a newer pending capture may still become active.
        if (cancelPending) mediaCapture.seq++;
        const stream = state.localStream;
        state.localStream = null;
        if (stream) {
          state.peers.forEach(sendMediaState);
          stream.getTracks().forEach((track) => {
            track.onended = null;
            try { track.stop(); } catch (_) {}
          });
        }
        clearPeerMonitorStats();
        removeVideoTile('local');
        els.captureStatus.textContent = '';
        els.btnToggleMute.disabled = true;
        els.btnToggleCam.disabled = true;
        els.btnStopMedia.disabled = true;
        setMediaButtonStates();
      }

      // ============================================================
      // 10. Real-time WebRTC Stats Polling
      // ============================================================
      function parsePeerStats(report, isPush, captureTrack) {
        let videoBytes = 0;
        let width = 0, height = 0, fps = 0;
        let packetsLost = 0;
        let codecName = '';
        let rttMs = null;
        let pairDesc = '';
        let selectedPair = null;
        let fallbackPair = null;
        let localAddress = null;
        let remoteAddress = null;
        const codecs = new Map();
        const candidates = new Map();
        const mediaSources = new Map();

        report.forEach((r) => {
          if (r.type === 'codec') codecs.set(r.id, r.mimeType || '');
          if (r.type === 'local-candidate' || r.type === 'remote-candidate') candidates.set(r.id, r);
          if (r.type === 'media-source') mediaSources.set(r.id, r);
          if (r.type === 'candidate-pair') {
            if (r.selected === true) selectedPair = r;
            else if (!fallbackPair && (r.state === 'succeeded' || r.nominated)) fallbackPair = r;
          }
        });

        report.forEach((r) => {
          const videoStats = isPush
            ? r.type === 'outbound-rtp' && r.kind === 'video'
            : r.type === 'inbound-rtp' && r.kind === 'video';
          if (!videoStats) return;
          if (isPush && captureTrack) {
            const source = r.trackIdentifier || (r.mediaSourceId && mediaSources.get(r.mediaSourceId)?.trackIdentifier);
            if (source && source !== captureTrack.id) return;
          }
          videoBytes = isPush ? (r.bytesSent || 0) : (r.bytesReceived || 0);
          width = r.frameWidth || 0;
          height = r.frameHeight || 0;
          fps = Math.round(r.framesPerSecond || 0);
          if (!isPush) packetsLost = r.packetsLost || 0;
          if (r.codecId && codecs.has(r.codecId)) codecName = codecs.get(r.codecId).replace('video/', '');
        });

        const pair = selectedPair && typeof selectedPair.currentRoundTripTime === 'number'
          ? selectedPair : (fallbackPair || selectedPair);
        if (pair) {
          if (typeof pair.currentRoundTripTime === 'number') {
            rttMs = Math.round(pair.currentRoundTripTime * 1000);
          }
          const loc = candidates.get(pair.localCandidateId);
          const rem = candidates.get(pair.remoteCandidateId);
          if (loc && rem) pairDesc = `${loc.candidateType}↔${rem.candidateType}`;
          if (loc) localAddress = formatCandidateAddress(loc);
          if (rem) remoteAddress = formatCandidateAddress(rem);
        }
        return { videoBytes, width, height, fps, packetsLost, codecName, rttMs, pairDesc, localAddress, remoteAddress };
      }

      function samplePeerBitrate(session, bytes, mode, captureTrack, now) {
        const previous = session.statsSample;
        const elapsedSeconds = previous ? (now - previous.time) / 1000 : 0;
        let mbps = null;
        if (previous && previous.mode === mode && previous.track === captureTrack &&
          elapsedSeconds > 0.2 && bytes >= previous.bytes) {
          mbps = ((bytes - previous.bytes) * 8) / (elapsedSeconds * 1_000_000);
        }
        session.statsSample = { mode, track: captureTrack, bytes, time: now };
        return mbps;
      }

      function resetStatsReadout() {
        els.statBitrate.textContent = '0.00 Mbps';
        els.statRes.textContent = '--';
        els.statRtt.textContent = '-- ms';
        els.statLoss.textContent = '--';
        els.icePairType.textContent = 'ICE: --';
        els.hudStreamChip.textContent = t(hasConnectedPeer() ? 'hud.connected' : 'hud.stream.wait');
      }

      function startStatsLoop() {
        stopStatsLoop();
        let tickRunning = false;
        // Inspect current bindings even while a previous getStats is hung.
        // The global sweep also restores a missing per-session heartbeat.
        sweepPeerLiveness();
        state.statsTimer = setInterval(async () => {
          sweepPeerLiveness();
          if (tickRunning) return;
          tickRunning = true;
          const epoch = state.roomEpoch;
          const roomId = state.roomId;
          const mode = state.mode;
          const capture = state.localStream;
          const isPush = mode === 'push' || (mode === 'file' && !!capture);
          const connectedSessions = Array.from(state.peers.values()).filter(isPeerTransportConnected);
          const connectedSet = new Set(connectedSessions);
          try {
            if (isPush) {
              state.peers.forEach((session) => {
                if (!connectedSet.has(session)) {
                  session.monitor = null;
                  session.statsSample = null;
                }
              });
            }
            const firstSession = mode === 'view'
              ? connectedSessions.find((session) => session.remotePeerId === state.selectedViewPeerId) || null
              : connectedSessions[0] || null;
            const captureTrack = isPush && capture ? capture.getVideoTracks()[0] || null : null;
            if (!firstSession || (isPush && (!captureTrack || captureTrack.readyState !== 'live'))) {
              if (isPush) {
                connectedSessions.forEach((session) => {
                  session.monitor = null;
                  session.statsSample = null;
                });
                renderReceiverMonitors();
              }
              if (!firstSession) state.localAddress = null;
              renderSelfInfoLine();
              resetStatsReadout();
              return;
            }

            if (isPush) {
              connectedSessions.forEach((session) => {
                const attached = session.pc.getSenders().some((sender) => sender.track === captureTrack);
                if (!attached) {
                  session.monitor = null;
                  session.statsSample = null;
                }
              });
            }
            const sessionsToPoll = isPush ? connectedSessions : [firstSession];
            const reports = await Promise.all(sessionsToPoll.map(async (session) => {
              try {
                return { session, report: await session.pc.getStats() };
              } catch (error) {
                return { session, error };
              }
            }));

            if (state.roomEpoch !== epoch || state.roomId !== roomId || state.mode !== mode ||
              state.localStream !== capture) return;

            let firstUpdated = false;
            for (const result of reports) {
              const { session, report, error } = result;
              if (state.peers.get(session.remotePeerId) !== session || !isPeerTransportConnected(session) || error) continue;
              if (isPush && (state.localStream !== capture || !captureTrack || captureTrack.readyState !== 'live' ||
                !session.pc.getSenders().some((sender) => sender.track === captureTrack))) {
                session.monitor = null;
                session.statsSample = null;
                continue;
              }

              const metrics = parsePeerStats(report, isPush, captureTrack);
              session.remoteAddress = metrics.remoteAddress || null;
              session.localAddress = metrics.localAddress || null;
              if (metrics.localAddress) state.localAddress = metrics.localAddress;
              updateRemoteTileLabel(session);
              const now = performance.now();
              const mbps = samplePeerBitrate(session, metrics.videoBytes, mode, captureTrack, now);
              if (isPush) {
                session.monitor = {
                  res: metrics.width && metrics.height ? `${metrics.width}×${metrics.height}` : null,
                  fps: metrics.fps || null,
                  mbps: mbps == null ? null : Number(mbps.toFixed(1)),
                  rtt: metrics.rttMs,
                  codec: metrics.codecName || null
                };
              }
              if (session === firstSession) {
                firstUpdated = true;
                const displayMbps = mbps ?? 0;
                els.statBitrate.textContent = displayMbps.toFixed(2) + ' Mbps';
                els.statRes.textContent = metrics.width && metrics.height ? `${metrics.width}×${metrics.height} @${metrics.fps}` : '--';
                els.statRtt.textContent = metrics.rttMs !== null ? `${metrics.rttMs} ms` : '-- ms';
                els.statLoss.textContent = `${metrics.packetsLost} / ${metrics.codecName || '--'}`;
                els.icePairType.textContent = session.bridge
                  ? t('peer.bridge', { id: shortPeerId(session.bridge.via) }) + ' · ICE: ' + (metrics.pairDesc || 'P2P')
                  : 'ICE: ' + (metrics.pairDesc || 'P2P');
                els.hudStreamChip.textContent = metrics.width && metrics.height
                  ? t('hud.stream', { res: metrics.width + '×' + metrics.height, fps: metrics.fps, mbps: displayMbps.toFixed(1), ms: metrics.rttMs ?? '--' })
                  : t('hud.stream.rtt', { ms: metrics.rttMs ?? '--' });
              }
            }

            if (isPush) {
              state.peers.forEach((session) => {
                const attached = connectedSet.has(session) && captureTrack && captureTrack.readyState === 'live' &&
                  session.pc.getSenders().some((sender) => sender.track === captureTrack);
                if (!attached) {
                  session.monitor = null;
                  session.statsSample = null;
                  session.remoteAddress = null;
                  session.localAddress = null;
                }
              });
              renderReceiverMonitors();
            }
            renderSelfInfoLine();
            if (!firstUpdated) resetStatsReadout();
          } finally {
            tickRunning = false;
          }
        }, 1000);
      }

      function stopStatsLoop() {
        clearInterval(state.statsTimer);
        state.statsTimer = null;
      }

      function updatePeerCount() {
        els.peerCountLabel.textContent = t('peers.count', { n: state.peers.size });
        updateChatStatus(); // also refreshes the conversation identity/list
        updateVoiceUI();
        renderRoomMembers();
      }

      function updateFileChannelBadge() {
        const ready = getReadyFileSessions();
        const totalLanes = ready.reduce((sum, r) => sum + r.lanes.length, 0);
        els.fileChannelStatus.textContent = totalLanes > 0
          ? t('file.status.ready', { n: totalLanes })
          : t('file.status.waiting');
        els.fileChannelStatus.style.color = totalLanes > 0 ? 'var(--accent)' : 'var(--text-muted)';
      }

      // ============================================================
      // 10a. Alternative Signaling: MQTT / Nostr / Manual Codes
      // ============================================================


      // QR is optional; writes land only if the owning operation is still the
      // live one after the async module round-trip.
      async function manualCodeQr(el, code, owner) {
        el.classList.add('hidden');
        el.removeAttribute('src');
        if (!code || !owner) return false;
        try {
          const url = await signalQrDataUrl(code);
          if (owner() !== true) return false; // Abandoned op / new invite / new room
          el.src = url;
          el.classList.remove('hidden');
          return true;
        } catch (_) {
          return false; // Text still works; QR is optional when it fits
        }
      }

      // Thin wrappers around the lazy module so app code stays boring.
      let signalModulePromise = null;
      function loadSignalModule() {
        if (!signalModulePromise) {
          signalModulePromise = import('./signaling.js').catch((err) => {
            signalModulePromise = null; // Retryable on next attempt
            throw new Error('signaling-module-load-failed: ' + (err && err.message || err));
          });
        }
        return signalModulePromise;
      }

      async function signalQrDataUrl(text) {
        const mod = await loadSignalModule();
        return mod.signalQrDataUrl(text);
      }

      function signalEndpointList(method, storedKey) {
        // Module defaults are the SOLE source; no in-app fallback list.
        let defaults = [];
        let list = [];
        const mod = signalModuleCache;
        if (mod && mod.SIGNAL_ENDPOINTS && Array.isArray(mod.SIGNAL_ENDPOINTS[method])) {
          defaults = mod.SIGNAL_ENDPOINTS[method].map(String);
        }
        try {
          const raw = localStorage.getItem(storedKey);
          if (raw) {
            list = usableStoredEndpoints(JSON.parse(raw));
          }
        } catch (_) {}
        if (!list.length && defaults.length) list = defaults;
        return { list, defaults };
      }

      let signalModuleCache = null;
      async function ensureSignalModule() {
        if (!signalModuleCache) signalModuleCache = await loadSignalModule();
        return signalModuleCache;
      }

      // --- Socket management for mqtt/nostr: mirrors the tracker entry pattern ---
      // Pure status renderer: shows/updates rows only. Card visibility is owned
      // solely by syncSignalCards() on room entry — async retry/status ticks
      // never toggle unrelated cards.
      function signalStatusRender(method, label) {
        const map = state.signalEntries.get(method);
        if (!map) return;
        const listEl = method === 'mqtt' ? els.mqttStatusList : els.nostrStatusList;
        if (!listEl) return;
        els.signalStatusTitle.textContent = t('signal.card.title.full');
        listEl.innerHTML = '';
        let ok = 0;
        // Active-run snapshot only: no live storage read during status redraws.
        const list = state.runEncryptedUrls ? (state.runEncryptedUrls[method] || []) : [];
        list.forEach((url) => {
          const entry = map.get(url);
          const st = entry && entry.runId === state.runId ? entry.status : 'wait';
          if (st === 'ok') ok++;
          const labelTxt = st === 'ok' ? t('status.ok')
            : st === 'err' ? (entry && entry.unavailable ? entry.unavailable : t('status.err'))
            : st === 'retry' ? t('status.retry') : t('status.wait');
          const div = document.createElement('div');
          div.className = 'tracker-item';
          div.innerHTML = `
            <span class="tracker-url" title="${escapeHtml(url)}">${escapeHtml(url.replace(/^wss?:\/\//, ''))}</span>
            <span class="badge ${st}">${escapeHtml(labelTxt)}</span>
          `;
          listEl.appendChild(div);
        });
        const group = { mqtt: 'M', nostr: 'N' }[method] || method;
        renderSignalSummary(group, ok, list.length);
      }

      function renderSignalSummary(group, ok, total) {
        if (!renderSignalSummary.parts) renderSignalSummary.parts = { M: null, N: null };
        renderSignalSummary.parts[group] = { ok, total };
        const m = renderSignalSummary.parts.M, n = renderSignalSummary.parts.N;
        if (!m && !n) { els.signalSummary.textContent = '0/0'; return; }
        if (!n) { els.signalSummary.textContent = `${m.ok}/${m.total}`; return; }
        if (!m) { els.signalSummary.textContent = `${n.ok}/${n.total}`; return; }
        els.signalSummary.textContent = `M ${m.ok}/${m.total} · N ${n.ok}/${n.total}`;
      }

      // Single owner of the signaling-related card visibilities on room entry:
      // auto → tracker card AND grouped signal card; tracker → tracker card;
      // mqtt/nostr → signal card with the inactive group hidden; manual →
      // manual panel only (tracker card hidden). Any room/route change resets
      // the memoized per-group counts so stale totals never persist.
      function syncSignalCards() {
        const method = state.signalMethod || 'tracker';
        els.trackerStatusCard.classList.toggle('hidden', method !== 'tracker' && method !== AUTO_METHOD);
        els.signalStatusCard.classList.toggle('hidden', method !== 'mqtt' && method !== 'nostr' && method !== AUTO_METHOD);
        els.manualPanel.classList.toggle('hidden', method !== 'manual');
        els.mqttStatusList.classList.toggle('hidden', method === 'nostr');
        els.nostrStatusList.classList.toggle('hidden', method === 'mqtt');
        if (method !== 'mqtt' && method !== 'nostr' && method !== AUTO_METHOD) {
          renderSignalSummary.parts = { M: null, N: null };
          els.signalSummary.textContent = '0/0';
          els.mqttStatusList.innerHTML = '';
          els.nostrStatusList.innerHTML = '';
        }
      }

      function scheduleSignalRetry(method, url, runId, base, max, room) {
        const map = state.signalEntries.get(method);
        const entry = map && map.get(url);
        if (!entry || entry.runId !== runId || entry.retryTimer || state.mode === 'home') return;
        entry.status = 'retry';
        entry.consecutiveFailures = (entry.consecutiveFailures || 0) + 1;
        const attempt = Math.max(0, entry.consecutiveFailures - 1);
        const backoff = Math.min(max, base * Math.pow(2, attempt));
        const delay = Math.round(backoff * (1 + Math.random() * 0.5));
        renderSignalList(method);
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = null;
          if (!isCurrentRun(runId)) return;
          openSignalEndpoint(method, url, runId, room);
        }, delay);
      }

      function renderSignalList(method) {
        if (method === 'mqtt') signalStatusRender('mqtt', 'MQTT');
        else if (method === 'nostr') signalStatusRender('nostr', 'Nostr');
      }

      // One socket per endpoint URL (like trackers); the module does NOT retry,
      // the app owns the deadline/backoff. Envelope dedup handles cross-endpoint
      // hello/offer duplication.
      function openSignalEndpoint(method, url, runId, room) {
        if (!isCurrentRun(runId)) return; // Entry run guard at callback start
        const map = state.signalEntries.get(method);
        if (!map) return;
        const activeRoom = room || state.signalRoom;
        if (!activeRoom) return;
        const entry = map.get(url) || { socket: null, status: 'wait', timer: null, retryTimer: null, consecutiveFailures: 0, runId };
        map.set(url, entry);
        entry.runId = runId;
        entry.status = 'wait';
        renderSignalList(method);

        if (entry.socket) {
          try { entry.socket.close(); } catch (_) {}
          entry.socket = null;
        }

        // Attempt ownership: every callback is bound to the attempt object
        // that opened it, not just to the entry/run. A superseded socket's
        // late ready/message/close (same room and even the same run) is
        // ignored, so it can neither clobber the replacement's status nor
        // schedule a competing retry. The module may call onClose
        // SYNCHRONOUSLY during openSignalSocket (e.g. WebSocket constructor
        // throw): `attempt.closed` records that before the handle is assigned.
        const attempt = {};
        entry.attempt = attempt;
        let opened = false;
        let socket;
        try {
          const mod = signalModuleCache;
          if (!mod) throw new Error('signaling module not loaded');
          socket = mod.openSignalSocket(method, {
            url,
            topic: activeRoom.topic,
            onReady: () => {
              if (entry.attempt !== attempt || entry.runId !== runId || entry.socket !== socket) return;
              opened = true;
              clearTimeout(entry.timer);
              entry.status = 'ok';
              entry.openedAt = Date.now();
              updateAutoFallback(runId);
              renderSignalList(method);
              publishHello(runId);
              renderDiscoveryNotice(runId);
            },
            onMessage: (raw) => {
              if (entry.attempt !== attempt || entry.runId !== runId || !isCurrentRun(runId)) return;
              // The decrypt path may outlive this attempt: re-check ownership
              // after each await via the same token.
              const owns = () => entry.attempt === attempt && entry.runId === runId && isCurrentRun(runId);
              handleSignalMessage(runId, raw, owns).catch(() => {});
            },
            onClose: () => {
              if (entry.attempt !== attempt || entry.runId !== runId) return;
              attempt.closed = true;
              clearTimeout(entry.timer);
              if (entry.status !== 'err') entry.status = 'err';
              // Connected-duration-based backoff reset (same rule as trackers).
              if (entry.openedAt && Date.now() - entry.openedAt >= TRACKER_STABLE_MS) {
                entry.consecutiveFailures = 0;
              }
              entry.openedAt = 0;
              updateAutoFallback(runId);
              renderSignalList(method);
              renderDiscoveryNotice(runId);
              if (state.mode !== 'home' && entry.runId === state.runId) {
                scheduleSignalRetry(method, url, runId, TRACKER_RETRY_BASE_MS, TRACKER_RETRY_MAX_MS);
              }
            }
          });
        } catch (err) {
          console.warn('openSignalEndpoint error:', method, url, err);
          if (entry.attempt === attempt) {
            entry.status = 'err';
            renderSignalList(method);
            scheduleSignalRetry(method, url, runId, TRACKER_RETRY_BASE_MS, TRACKER_RETRY_MAX_MS);
          }
          return;
        }
        entry.socket = socket;

        // Bounded CONNECTING deadline, same rationale as tracker sockets.
        // A synchronous close already settled this attempt: do not arm a
        // deadline that would later try to close the handle again.
        if (attempt.closed) return;
        entry.timer = setTimeout(() => {
          if (entry.attempt === attempt && entry.socket === socket && !opened) {
            entry.status = 'err';
            try { socket.close(); } catch (_) {}
            renderSignalList(method);
            scheduleSignalRetry(method, url, runId, TRACKER_RETRY_BASE_MS, TRACKER_RETRY_MAX_MS);
          }
        }, TRACKER_CONNECT_TIMEOUT_MS);
      }

      function stopSignalSockets(method) {
        const map = state.signalEntries.get(method);
        if (map) {
          map.forEach((entry) => {
            clearTimeout(entry.timer);
            clearTimeout(entry.retryTimer);
            entry.timer = null;
            entry.retryTimer = null;
            // Closing may synchronously report onClose. Relinquish this
            // attempt first so teardown cannot enqueue another retry.
            entry.attempt = null;
            if (entry.socket) {
              try { entry.socket.close(); } catch (_) {}
            }
          });
          state.signalEntries.delete(method);
        }
        // Auto keeps the shared presence/discovery bookkeeping alive: the other
        // encrypted family and the tracker family still serve the same run.
        // Pending discovery offers are NOT discarded here — a remote reached
        // over this method may still complete over a live one.
        signalModuleCache && signalModuleCache.resetEphemeral && signalModuleCache.resetEphemeral();
      }

      // --- Envelope layer (all payloads sealed via module room crypto) ---
      // Deterministic discovery: on hello, exactly ONE of the two peers (lower
      // peerId lexicographically) creates a dedicated addressed offer PC for the
      // other; the higher peer only answers. Presence replays coalesce.
      const SIGNAL_OFFER_TTL_MS = 30000; // Bounded pending offer expiry for recovery

      // --- Trickle ICE over the shared encrypted envelope engine ---
      // Negotiated per pair via one additive capability bit: hello/offer/answer
      // carry sup:'ti' only when BOTH ends advertised it. A trickle pair sends
      // a candidate-free initial SDP and exchanges candidates as cumulative
      // monotonic prefixes in a single 'ice' envelope type; legacy peers never
      // see the bit and keep full-SDP handshakes with the existing gather wait.
      // Initial SDP for a trickle pair must not embed candidates or EOC: the
      // sender was attached before setLocalDescription, so every candidate
      // arrives via 'ice' envelopes exactly once. One precise strip; legacy
      // envelopes keep their SDP verbatim.
      function stripIceForTrickleSdp(sdp) {
        return sdp.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)(?:\r?\n|$)/gm, '');
      }

      // Per-attempt trickle state lives ON the PC: the SAME object flows from
      // pending (state.pendingSignalOffers) to bound (state.peers) through the
      // synchronous keepPc handoff — no state copying between owners.
      function attachTrickleSender(pc, remoteId, offerId) {
        if (pc._trickle) return pc._trickle;
        const st = {
          pc, remoteId, offerId,         // addressing of THIS exchange
          cands: [],                     // accepted local candidates: stable monotonic prefix
          budgetUsed: 0,                 // append-time plaintext budget accounting
          sentLen: 0,                    // prefix length covered by the last emitted snapshot
          sentComplete: false,           // complete already emitted
          gatherComplete: false,         // local candidate === null seen
          gateOpen: false,               // both roles: flush allowed (offerer: answer
                                         // applied; answerer: offer SRD done)
          srdDone: false,                // remote description of this exchange resolved
          flushTimer: null,
          dead: false,                   // teardown/glare/cleanup/run-change marker
          // receiver side
          remoteCandidates: [],          // longest RECEIVED prefix (records only)
          remoteDrained: 0,              // count applied through addIceCandidate
          remoteComplete: false,
          eocSent: false,
          draining: false              // re-entrant guard for drainTrickleRemote
        };
        pc._trickle = st;

        // SENDER: createPeerConnection's listener forwards every event here;
        // wired BEFORE setLocalDescription, so nothing lives only in the SDP.
        pc._candSink = (ev) => {
          if (st.dead) return;
          if (ev.candidate && ev.candidate.candidate) {
            if (st.cands.length >= TRICKLE_MAX_CANDS) return;
            const cand = ev.candidate.toJSON();
            if (typeof cand.candidate !== 'string' || !cand.candidate ||
                cand.candidate.length > MAX_CANDIDATE_CHARS) return;
            // Budget each record once: ~2x its JSON UTF-8 bytes + separator
            // (JSON-in-JSON escaping headroom). Never rewrite earlier records:
            // the accepted list stays a stable monotonic prefix.
            const cost = 2 * new TextEncoder().encode(JSON.stringify(cand)).length + 1;
            if (st.budgetUsed + cost > TRICKLE_CAND_BUDGET_CHARS) return;
            st.budgetUsed += cost;
            st.cands.push(cand);
            scheduleTrickleFlush(st);
          } else if (!ev.candidate) {
            // candidate === null: GLOBAL end-of-candidates for all m-lines.
            st.gatherComplete = true;
            flushTrickle(st);            // final complete snapshot, immediate
          }
          // Per-mline empty candidate events carry no global EOC and are
          // intentionally ignored.
        };
        return st;
      }

      // SENDER flush: coalesced snapshots; signalSend serializes each
      // emitted snapshot exactly once (no double stringify here).
      function scheduleTrickleFlush(st) {
        if (st.dead || st.flushTimer || st.sentComplete) return;
        st.flushTimer = setTimeout(() => {
          st.flushTimer = null;
          flushTrickle(st);
        }, TRICKLE_FLUSH_MS);
      }

      function flushTrickle(st) {
        if (st.dead || st.sentComplete) return;
        if (!st.gateOpen) return; // gated: offerer needs the trickle answer,
                                  // answerer its matching SRD (see call sites)
        const total = st.cands.length;
        if (total === st.sentLen && !st.gatherComplete) return; // nothing new
        if (total === st.sentLen && st.sentComplete) return;
        const complete = st.gatherComplete;
        // Live cumulative prefix: signalSend stringifies synchronously, so no
        // copy is needed; later appends ride the next flush.
        sendTrickleIce(st, st.cands, complete);
        st.sentLen = total;
        if (complete) st.sentComplete = true;
      }

      // Send one 'ice' envelope through the shared engine. Both roles are
      // gated (offerer: matching trickle answer applied; answerer: matching
      // SRD done), so every snapshot here is sent by the BOUND owner —
      // signalSend re-checks the peers identity after sealing.
      function sendTrickleIce(st, candidates, complete) {
        const session = state.peers.get(st.remoteId);
        if (!session || session.pc !== st.pc) return; // no longer the bound owner
        signalSend(AUTO_METHOD, {
          v: 1, type: 'ice', to: st.remoteId, from: state.peerId,
          offerId: st.offerId, candidates, complete
        }, session);
      }

      // RECEIVER: route one 'ice' envelope to THIS run's matching exchange by
      // owner lookup only — candidates never create a PC and never touch
      // tracker/manual/filePc paths. Without a live owner the payload is
      // staged bounded (the offer may still be in flight on another
      // transport) and replayed on bind.
      function applyTrickleIce(env, objectWire) {
        if (env.to !== state.peerId || typeof env.offerId !== 'string' || !env.offerId) return;
        let pc = null;
        const pending = state.pendingSignalOffers.get(env.from);
        if (pending && pending.offerId === env.offerId && pending.objectWire === objectWire && pending.pc && pending.pc._trickle) {
          pc = pending.pc;
        } else {
          const session = state.peers.get(env.from);
          if (session && session.offerId === env.offerId && session.objectWire === objectWire && session.pc && session.pc._trickle) {
            pc = session.pc;
          }
        }
        // Unmatched / stale exchange (attempt expired, replaced, or unknown):
        // silently out of scope. Honest senders never emit candidates before
        // their exchange exists on the receiver (see gate below), so a
        // strictly-bounded, no-store drop cannot strand a live pair.
        if (pc) applyTrickleRecords(pc, pc._trickle, env.candidates, env.complete === true);
      }

      // Longest-RECEIVED-prefix discipline: compare against
      // remoteCandidates.length (records), never remoteDrained (which lags
      // while SRD/addIceCandidate is pending). Late duplicates, reordered
      // shorter snapshots and post-EOC reports cannot regress or double-apply.
      function applyTrickleRecords(pc, st, candidates, complete) {
        if (!st || st.dead || st.eocSent) return;
        if (!Array.isArray(candidates) || candidates.length > TRICKLE_MAX_CANDS) return;
        if (candidates.length < st.remoteCandidates.length) return;
        if (candidates.length === st.remoteCandidates.length &&
            (st.remoteComplete || !complete)) return;
        // A complete prefix is terminal: no longer prefix can arrive after
        // the remote's global end-of-candidates.
        if (st.remoteComplete) return;
        // Validate the whole unseen suffix first, then append (reject the
        // batch atomically on any malformed item). CandidateInit permits
        // null sdpMid / sdpMLineIndex / usernameFragment; at least one
        // mid-or-mline anchor must be present.
        for (let i = st.remoteCandidates.length; i < candidates.length; i++) {
          const c = candidates[i];
          if (!c || typeof c.candidate !== 'string' || !c.candidate ||
              c.candidate.length > MAX_CANDIDATE_CHARS) return;
          if (c.sdpMid != null && (typeof c.sdpMid !== 'string' || c.sdpMid.length > 8)) return;
          if (c.sdpMLineIndex != null && (!Number.isInteger(c.sdpMLineIndex) ||
              c.sdpMLineIndex < 0 || c.sdpMLineIndex > 63)) return;
          if (c.usernameFragment != null &&
              (typeof c.usernameFragment !== 'string' || c.usernameFragment.length > 256)) return;
          if ((c.sdpMid == null || c.sdpMid === '') && c.sdpMLineIndex == null) return;
        }
        for (let i = st.remoteCandidates.length; i < candidates.length; i++) {
          st.remoteCandidates.push(candidates[i]);
        }
        if (complete) st.remoteComplete = true;
        drainTrickleRemote(pc, st);
      }

      // Apply the unseen suffix sequentially once this exchange's remote
      // description is in; EOC exactly once, after the whole prefix drained.
      // One re-entrant guard serializes overlapping snapshots (no promise
      // chain per snapshot); unexpected PC errors surface to the console
      // instead of being swallowed.
      function drainTrickleRemote(pc, st) {
        if (st.dead || st.draining) return;
        st.draining = true;
        (async () => {
          while (!st.dead && st.srdDone && st.remoteDrained < st.remoteCandidates.length) {
            try {
              await pc.addIceCandidate(st.remoteCandidates[st.remoteDrained]);
            } catch (err) {
              // Malformed/inapplicable candidate is never fatal: the drain
              // proceeds and a later prefix re-delivers the remainder.
            }
            st.remoteDrained++;
          }
          if (!st.dead && st.srdDone && st.remoteComplete &&
              st.remoteDrained >= st.remoteCandidates.length && !st.eocSent) {
            st.eocSent = true;
            try { await pc.addIceCandidate(null); } catch (_) {}
          }
        })().catch((err) => { console.warn('trickle drain error:', err); })
          .finally(() => { st.draining = false; });
      }


      // Cancel all trickle work for a PC (attempt expiry, glare, reapply,
      // cleanup, run change): no further sends, no queued applies, no timers.
      function teardownTrickle(pc) {
        const st = pc._trickle;
        if (!st) return;
        st.dead = true;
        if (st.flushTimer) { clearTimeout(st.flushTimer); st.flushTimer = null; }
        pc._candSink = null;
        pc._trickle = null;
      }

      function isOffererForPair(remoteId) {
        return state.peerId < remoteId;
      }

      // Shared arbitration for inbound offers from ALL routes (tracker announce
      // payloads and sealed envelopes). Decides which inbound attempt to accept
      // for a remote peer, so Tracker / MQTT / Nostr offers for the same peer
      // never create duplicate PCs.
      //   duplicate offerId (remote-scoped key) → retransmit/replay: ignore,
      //     WITHOUT recording it again and without touching any session — the
      //     same sealed offer can land twice via MQTT + Nostr while the first
      //     SRD is still pending; closing on the replay would strand the pair.
      //   existing session → first same-direction reservation wins until
      //     definite failed-send cleanup or the 15s watchdog frees it; late
      //     offers then recover against the freed slot (a freed slot also
      //     forgets its seen ID so a replay after cleanup re-accepts).
      //   a pending addressed offer already owns the pair: do not allocate a
      //     second PC while its answer or expiry is outstanding.
      function glareAcceptInboundOffer(remoteId, offerId) {
        if (state.peers.has(remoteId) || state.pendingSignalOffers.has(remoteId) || !hasBaseSlot()) return false;
        if (offerId) {
          const key = remoteId + ':' + offerId;
          const seen = state.seenOfferIds.get(key);
          if (seen && Date.now() - seen < 120000) return false;
          rememberDiscovery(state.seenOfferIds, key, Date.now(), MAX_SEEN_OFFERS);
        }
        return true;
      }

      function forgetSeenOfferId(remoteId, offerId) {
        if (offerId) state.seenOfferIds.delete(remoteId + ':' + offerId);
      }

      function rememberDiscovery(map, key, now, limit) {
        // Maintain oldest-first ordering and evict before insertion.
        map.delete(key);
        if (map.size >= limit) map.delete(map.keys().next().value);
        map.set(key, now);
      }

      // Seals once and fans the SAME sealed envelope out over every ready
      // encrypted socket of the given method group(s). Post-seal guards:
      // identity, room handle and — for per-session answers — owning session.
      async function signalSend(methods, envelope, owningSession = null) {
        const runId = state.runId; // captured once; post-seal test uses it
        const room = state.signalRoom;
        if (!room || !isCurrentRun(state.runId)) return;
        // Accepted groups: 'auto' (both encrypted families) or one of them.
        if (methods !== AUTO_METHOD && !AUTO_ENCRYPTED_METHODS.includes(methods)) return;
        let sealed;
        try {
          sealed = await room.seal(owningSession?.objectWire ? envelope : JSON.stringify(envelope));
        } catch (err) {
          console.warn('signal seal error:', err);
          return;
        }
        // Re-check AFTER sealing: room entry may have changed while we waited.
        if (state.signalRoom !== room || !isCurrentRun(runId)) return;
        // Owner liveness, dual-kind: a bound session must still own its peer
        // slot; a pending discovery attempt (pendingSignal) must still be the
        // resident attempt for its remote. One post-seal guard covers BOTH —
        // an async caller's pre-seal check alone cannot see expiry/glare.
        if (owningSession && (owningSession.pendingSignal
          ? state.pendingSignalOffers.get(owningSession.remoteId) !== owningSession
          : state.peers.get(owningSession.remotePeerId) !== owningSession)) return;
        const groups = methods === AUTO_METHOD ? AUTO_ENCRYPTED_METHODS : [methods];
        groups.forEach((method) => {
          state.signalEntries.get(method)?.forEach((entry) => {
            if (entry.runId === runId && entry.status === 'ok' && entry.socket) {
              const sent = entry.socket.send(sealed);
              if (!sent) console.warn('signal send dropped:', envelope.type);
            }
          });
        });
      }

      // Alternate-mode media slots: sendrecv transceivers from the start so a
      // later camera/screen start works via replaceTrack without renegotiation.
      // Offerer adds them BEFORE createOffer (m-lines exist in the offer);
      // the answerer MUST NOT add more before setRemoteDescription — it tunes
      // the transceivers the offer created, avoiding unassociated m-lines.
      function addAlternateSendrecvTransceivers(pc) {
        if (typeof pc.addTransceiver !== 'function') return;
        try {
          pc.addTransceiver('video', { direction: 'sendrecv' });
          pc.addTransceiver('audio', { direction: 'sendrecv' });
        } catch (_) {}
      }

      function primeAnswererTransceivers(pc, stream) {
        try {
          pc.getTransceivers().forEach((tr) => {
            const kind = (tr.receiver && tr.receiver.track && tr.receiver.track.kind) ||
              (tr.sender && tr.sender.track && tr.sender.track.kind);
            if (kind !== 'video' && kind !== 'audio') return;
            try { tr.direction = 'sendrecv'; } catch (_) {}
            if (!stream) return;
            const track = stream.getTracks().find((cand) => cand.kind === kind);
            if (track) {
              try { tr.sender.replaceTrack(track).catch(() => {}); } catch (_) {}
            }
          });
        } catch (_) {}
      }

      function helloEnvelope() {
        // Bounded echo for presence: no gen, no raw fingerprint inside the
        // sealed room payload (AES-authenticated topic already proves the
        // room). `from` is the stable opaque identity UUID.
        // sup:'ti' advertises early-SDP (send + receive) support; a build
        // without it omits the bit, so a mixed pair always falls back to the
        // legacy full-SDP handshake.
        return { v: 1, type: 'hello', from: state.peerId, sup: TRICKLE_SUP, objectWire: true };
      }

      async function publishHello(runId) {
        if (!isCurrentRun(runId) || !state.signalRoom) return;
        await signalSend(AUTO_METHOD, helloEnvelope());
      }

      // --- Fast rediscovery after an established edge dies ---
      // No polling: only a real failure schedules work. Failures inside one
      // room coalesce into a single 0.6-1s jittered round (one hello + one
      // tracker announce cover every still-missing member); each remaining
      // member gets at most one bounded follow-up past the 15s hello dedup.
      function clearP2pFastRepair() {
        const repair = state.p2pRepair;
        if (!repair) return;
        clearTimeout(repair.fastTimer);
        clearTimeout(repair.retryTimer);
        state.p2pRepair = null;
      }

      function p2pRepairAlive(repair) {
        return state.p2pRepair === repair &&
          repair.runId === state.runId &&
          repair.roomId === state.roomId &&
          isCurrentRun(repair.runId) &&
          roomTokenForRun(repair.runId) === state.roomId;
      }

      // Only announce over routes that are actually live right now: existing
      // auto-fallback policy stays authoritative (encrypted fresh ⇒ tracker
      // muted), and a dead/restarting socket is left to its own onReady path.
      function p2pRepairLiveRoutes(runId) {
        const encrypted = !!(state.signalRoom && countLiveEncryptedSockets() > 0);
        let tracker = false;
        if (state.trackerRoute && state.trackerRoute.runId === runId &&
            !(state.autoRun && encryptedDiscoveryUsable())) {
          for (const entry of state.sockets.values()) {
            if (entry.runId === runId && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
              tracker = true;
              break;
            }
          }
        }
        return { encrypted, tracker };
      }

      function armP2pRepairRetry(repair) {
        if (repair.retryTimer !== null || !repair.retryDue.size || !p2pRepairAlive(repair)) return;
        let nextDue = Infinity;
        repair.retryDue.forEach((due) => { if (due < nextDue) nextDue = due; });
        repair.retryTimer = setTimeout(() => {
          repair.retryTimer = null;
          runP2pFastRepair(repair, true);
        }, Math.max(1, nextDue - Date.now()));
      }

      function runP2pFastRepair(repair, retry = false) {
        if (!p2pRepairAlive(repair)) return;
        const targets = new Set();
        if (retry) {
          const now = Date.now();
          repair.retryDue.forEach((due, remoteId) => {
            if (due <= now) { repair.retryDue.delete(remoteId); targets.add(remoteId); }
          });
        } else {
          repair.pending.forEach((remoteId) => targets.add(remoteId));
          repair.pending.clear();
        }
        // A peer that re-bound or already has a pending offer needs nothing.
        targets.forEach((remoteId) => {
          if (state.peers.has(remoteId) || state.pendingSignalOffers.has(remoteId)) targets.delete(remoteId);
        });
        const routes = p2pRepairLiveRoutes(repair.runId);
        if (targets.size && (routes.encrypted || routes.tracker)) {
          const now = Date.now();
          targets.forEach((remoteId) => {
            // Drop our stale reception dedup so the lost peer's hello is
            // accepted immediately instead of waiting out the 15s window.
            state.signalHellosSeen.delete(remoteId);
            if (!retry) repair.retryDue.set(remoteId, now + P2P_REPAIR_RETRY_MS);
          });
          if (routes.encrypted) publishHello(repair.runId).catch(() => {});
          if (routes.tracker) ensureOffersAndAnnounce(repair.runId).catch(() => {});
        }
        if (retry || repair.retryDue.size) armP2pRepairRetry(repair);
      }

      function scheduleP2pFastRepair(remoteId, runId) {
        if (!remoteId || state.signalMethod === 'manual' || state.mode === 'home') return;
        if (runId !== state.runId || !isCurrentRun(runId) || roomTokenForRun(runId) !== state.roomId) return;
        state.signalHellosSeen.delete(remoteId);
        if (!state.signalRoom && !state.trackerRoute) return;
        let repair = state.p2pRepair;
        if (!repair || repair.runId !== runId || repair.roomId !== state.roomId) {
          clearP2pFastRepair();
          repair = {
            runId,
            roomId: state.roomId,
            pending: new Set(),
            fastTimer: null,
            retryDue: new Map(),
            retryTimer: null
          };
          state.p2pRepair = repair;
        }
        repair.retryDue.delete(remoteId); // a fresh failure starts a new episode
        repair.pending.add(remoteId);
        if (repair.fastTimer === null) {
          repair.fastTimer = setTimeout(() => {
            repair.fastTimer = null;
            runP2pFastRepair(repair);
          }, P2P_REPAIR_DELAY_MIN_MS + Math.random() * P2P_REPAIR_DELAY_JITTER_MS);
        }
      }

      function discardPendingSignalOffer(remoteId, entry, { keepPc = false } = {}) {
        // A stale expiry must never delete a REPLACEMENT attempt for the same
        // remote (fresh hello after expiry): identity check first. This also
        // clears the expiry timer armed before the offer send.
        if (state.pendingSignalOffers.get(remoteId) !== entry) return;
        clearTimeout(entry.expiry);
        state.pendingSignalOffers.delete(remoteId);
        // Envelope discovery PCs are NOT tracker pendingOffers: only real
        // tracker announce payloads live in state.pendingOffers (no fake
        // .offer bookkeeping, so prune/announce never touch them).
        if (!keepPc) {
          teardownTrickle(entry.pc); // stops queued sends/applies; keepPc handoff keeps state
          try { entry.pc.close(); } catch (_) {}
        }
      }

      // Deterministic single-offerer discovery on hello (runs in auto AND
      // explicit mqtt/nostr rooms — the engine is method-agnostic).
      function onPeerDiscovered(runId, remoteId, remoteSupportsTrickle, objectWire) {
        if (!isCurrentRun(runId)) return;
        // Hello alone is not signaling progress; the discovery notice stays
        // armed until a valid offer or answer moves the needle.
        if (!isOffererForPair(remoteId)) return; // Higher peerId waits for the offer
        if (state.peers.has(remoteId)) return;   // Glare: session wins
        if (state.pendingSignalOffers.has(remoteId) || !hasBaseSlot()) return;
        const room = state.signalRoom;
        if (!room) return;
        const run = { runId, room };
        const trickle = remoteSupportsTrickle === true; // offer sup needs BOTH ends

        const offerId = randomString(20);
        const pc = createPeerConnection(remoteId);
        const dcCtrl = pc.createDataChannel('ctrl', { ordered: true });
        addAlternateSendrecvTransceivers(pc);
        if (state.localStream) attachStreamToPc(pc, state.localStream);

        const entry = { pc, dcCtrl, offerId, remoteId, createdAt: Date.now(), run, pendingSignal: true, trickle, objectWire };
        state.pendingSignalOffers.set(remoteId, entry);

        (async () => {
          try {
            if (trickle) attachTrickleSender(pc, remoteId, offerId); // BEFORE setLocalDescription
            const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
            offer.sdp = mungeSdpForHighBitrate(offer.sdp, 0, els.chkProAudio.checked);
            await pc.setLocalDescription(offer);
            if (!trickle) await waitForIceGathering(pc); // legacy: unchanged bounded pre-send wait
            if (!isCurrentRun(run.runId) || state.signalRoom !== run.room || roomTokenForRun(run.runId) !== state.roomId) {
              discardPendingSignalOffer(remoteId, entry);
              return;
            }
            // Owner passed so a fast trickle answer's keepPc handoff can
            // clear the post-seal guard; expiry is armed BEFORE the send so
            // the fastest possible answer cannot outlive it.
            entry.expiry = setTimeout(() => {
              if (state.pendingSignalOffers.get(remoteId) === entry) {
                discardPendingSignalOffer(remoteId, entry);
              }
            }, SIGNAL_OFFER_TTL_MS);
            await signalSend(AUTO_METHOD, {
              v: 1, type: 'offer', to: remoteId, from: state.peerId, offerId,
              offer: {
                type: 'offer',
                // Trickle pair: candidate-free initial SDP (sender attached
                // before setLocal; candidates follow via 'ice' envelopes).
                sdp: finalOutboundSdp(trickle ? stripIceForTrickleSdp(pc.localDescription.sdp) : pc.localDescription.sdp)
              },
              ...(trickle ? { sup: TRICKLE_SUP } : {})
            }, entry);
          } catch (err) {
            console.warn('offer generation error:', err);
            discardPendingSignalOffer(remoteId, entry);
          }
        })();
      }

      async function handleSignalMessage(runId, raw, owns = null) {
        const room = state.signalRoom;
        if (!isCurrentRun(runId) || !room || typeof raw !== 'string' || (owns && !owns())) return;
        let plain;
        try {
          plain = await room.open(raw);
        } catch (err) {
          // Real decode failures are visible, never swallowed as 'ok'.
          console.warn('signal open error:', err);
          return;
        }
        // The room or the receiving socket attempt may have changed while the
        // decrypt was pending.
        if (!isCurrentRun(runId) || state.signalRoom !== room || (owns && !owns())) return;
        let env;
        // The module decodes the outer JSON once. Legacy peers had a second
        // JSON string inside it; upgraded addressed exchanges contain the object.
        const objectWire = plain !== null && typeof plain === 'object' && !Array.isArray(plain);
        try { env = objectWire ? plain : typeof plain === 'string' ? JSON.parse(plain) : null; } catch (_) { return; }
        if (!env || env.v !== 1 || !validPeerId(env.from)) return;
        if (env.from === state.peerId) return;

        if (env.type === 'hello') {
          const seen = state.signalHellosSeen.get(env.from);
          const now = Date.now();
          if (seen && now - seen < 15000) return; // Cross-endpoint coalesced
          if (objectWire) return; // Broadcast presence is always legacy-readable.
          noteEncryptedDiscoveryEvidence(runId);
          rememberDiscovery(state.signalHellosSeen, env.from, now, MAX_HELLOS);
          // sup is evaluated per message (no cache): the 25s presence cadence
          // refreshes whatever capability the remote actually advertised.
          onPeerDiscovered(runId, env.from, env.sup === TRICKLE_SUP, env.objectWire === true);
          // Echo hello once so the other side learns us too (coalesced by its dedup).
          signalSend(AUTO_METHOD, helloEnvelope());
          return;
        }

        if (env.to !== state.peerId || !validOfferId(env.offerId)) return;
        if (env.type === 'offer') {
          if (env.offer?.type !== 'offer' || !validSdp(env.offer.sdp)) return;
          noteEncryptedDiscoveryEvidence(runId);
          noteSignalingProgress(runId);
          acceptSignaledOffer(runId, env, objectWire);
          return;
        }

        if (env.type === 'answer') {
          const pending = state.pendingSignalOffers.get(env.from);
          if (env.answer?.type !== 'answer' || !validSdp(env.answer.sdp) || !pending
              || pending.offerId !== env.offerId || pending.objectWire !== objectWire) return;
          noteEncryptedDiscoveryEvidence(runId);
          noteSignalingProgress(runId);
          applySignaledAnswer(runId, env);
          return;
        }

        if (env.type === 'ice') {
          // Candidate prefixes address ONE exchange; never create a PC here.
          applyTrickleIce(env, objectWire);
          return;
        }
      }

      // Explicit mqtt/nostr room entry: creates the room handle, then starts
      // one encrypted family (no tracker sockets).
      async function startEncryptedRoom(method, runId) {
        const mod = await ensureSignalModule();
        if (!isCurrentRun(runId) || roomTokenForRun(runId) !== state.roomId) return;
        const room = await mod.createSignalRoom(state.roomId);
        if (!isCurrentRun(runId) || roomTokenForRun(runId) !== state.roomId) return;
        state.signalRoom = room;
        startSignalEndpoints(method, runId, room);
        startHelloKeepalive();
      }
      function startHelloKeepalive() {
        // Presence keepalive so late joiners discover us (shared by explicit
        // mqtt/nostr rooms and the auto family; cleared by stopAllSignalFamilies).
        if (!state.helloTimer) {
          state.helloTimer = setInterval(() => {
            if (state.mode === 'home') return;
            publishHello(state.runId);
          }, 25000);
        }
      }

      // Endpoint entry point for explicit mqtt/nostr rooms AND the auto
      // encrypted family. Pure start (no close, no bump) — the caller owns the
      // room handle and the run identity. Initializes its method map here so
      // explicit rooms open sockets without a caller-side init. armDiscovery/
      // status live once at the common room-entry path, NOT per family.
      function startSignalEndpoints(method, runId, room) {
        const storedKey = method === 'mqtt' ? STORAGE_KEY_MQTT : STORAGE_KEY_NOSTR;
        const { list } = signalEndpointList(method, storedKey);
        // Active-run snapshot: status redraws render THIS list only (no live
        // storage fetch while retries/status ticks redraw).
        state.runEncryptedUrls = state.runEncryptedUrls || { mqtt: [], nostr: [] };
        state.runEncryptedUrls[method] = list;
        state.signalEntries.set(method, new Map());
        if (!list.length) {
          // Module is the sole default source; mark this group only, never kill
          // the other families in auto.
          markGroupUnavailable(method, t('group.unavailable.empty'));
          renderSignalList(method);
          return;
        }
        list.forEach((url) => openSignalEndpoint(method, url, runId, room));
      }

      // Known startup failure of one transport group (auto): mark its rows
      // only; the other families keep running.
      function markGroupUnavailable(method, reason) {
        const map = state.signalEntries.get(method);
        if (!map) return;
        const { list } = signalEndpointList(method, method === 'mqtt' ? STORAGE_KEY_MQTT : STORAGE_KEY_NOSTR);
        const label = reason || t('group.unavailable.default');
        const target = list.length ? list : ['local'];
        target.forEach((url) => {
          const entry = map.get(url) || { runId: state.runId };
          entry.runId = state.runId;
          entry.status = 'err';
          entry.unavailable = label;
          entry.socket = null;
          entry.timer = null;
          entry.retryTimer = null;
          map.set(url, entry);
        });
      }

      // --- Offer/Answer plumbing shared by tracker payloads, envelopes and manual codes ---
      async function acceptSignaledOffer(runId, env, objectWire) {
        const remoteId = env.from;
        // Glare + dedup arbitration across ALL routes (tracker + encrypted):
        // duplicates ignored, established sessions never replaced.
        if (!glareAcceptInboundOffer(remoteId, env.offerId)) return;
        const pc = createPeerConnection(remoteId);
        const session = bindPeerSession(remoteId, pc, null, 'inbound', true);
        // The offer speaks for the remote: 'sup' present ⇔ early-SDP both ends.
        const trickle = env.sup === TRICKLE_SUP;
        session.offerId = env.offerId;
        session.objectWire = objectWire;
        session.trickle = trickle;
        try {
          if (trickle) attachTrickleSender(pc, remoteId, env.offerId); // BEFORE setLocalDescription
          const remoteSdp = mungeSdpForHighBitrate(env.offer.sdp, 0, els.chkProAudio.checked);
          await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
          if (!isCurrentPeerSession(session)) return;
          // Trickle: inbound prefixes recorded during SRD drain now that this
          // exchange's remote description is in.
          if (trickle && pc._trickle) {
            pc._trickle.srdDone = true;
            pc._trickle.gateOpen = true; // answerer gate: offer SRD done
            flushTrickle(pc._trickle);
            drainTrickleRemote(pc, pc._trickle);
          }
          // Tune the transceivers the offer created (do NOT add new ones before
          // SRD — that would create unassociated m-lines), then replace tracks.
          primeAnswererTransceivers(pc, state.localStream);
          const answer = await pc.createAnswer();
          answer.sdp = mungeSdpForHighBitrate(answer.sdp, 0, els.chkProAudio.checked);
          await pc.setLocalDescription(answer);
          if (!isCurrentPeerSession(session)) return;
          if (!trickle) await waitForIceGathering(pc); // legacy: unchanged bounded pre-send wait
          if (!isCurrentPeerSession(session)) return;
          const room = state.signalRoom;
          if (!isCurrentRun(runId) || !room) {
            // Room/method/room handle changed while we waited: close this PC,
            // it can no longer answer through a valid room socket.
            cleanupPeer(remoteId, session);
            return;
          }
          // Session-owned send: signalSend re-checks ownership after sealing, so
          // an abandoned answer can never leak to a newer room / newer session.
          await signalSend(AUTO_METHOD, {
            v: 1, type: 'answer', to: remoteId, from: state.peerId,
            offerId: env.offerId,
            answer: {
              type: 'answer',
              // Trickle pair: candidate-free initial SDP (sender attached
              // before setLocal; candidates follow via 'ice' envelopes).
              sdp: finalOutboundSdp(trickle ? stripIceForTrickleSdp(pc.localDescription.sdp) : pc.localDescription.sdp)
            },
            ...(trickle ? { sup: TRICKLE_SUP } : {})
          }, session);
          if (!isCurrentPeerSession(session)) return;
          if (!session.connected) {
            // Definite send failure (no live encrypted socket carried it): the
            // attempt is dead — free it so a later offer (e.g. over Tracker)
            // can be accepted instead of a permanently stranded pair.
            if (!countLiveEncryptedSockets()) {
              forgetSeenOfferId(remoteId, env.offerId);
              cleanupPeer(remoteId, session);
              return;
            }
            if (!hasConnectedPeer()) setGlobalStatus('status.signaling.progress', 'warn');
          }
        } catch (err) {
          console.warn('acceptSignaledOffer error:', err);
          if (isCurrentPeerSession(session)) cleanupPeer(remoteId, session);
        }
      }

      function countLiveEncryptedSockets() {
        let live = 0;
        AUTO_ENCRYPTED_METHODS.forEach((m) => {
          state.signalEntries.get(m)?.forEach((entry) => {
            if (entry.runId === state.runId && entry.status === 'ok' && entry.socket) live++;
          });
        });
        return live;
      }

      function applySignaledAnswer(runId, env) {
        const remoteId = env.from;
        const pending = state.pendingSignalOffers.get(remoteId);
        if (!pending || pending.offerId !== env.offerId) return; // Expired/replaced offer
        const existing = state.peers.get(remoteId);
        // Baseline reciprocal glare (same rule as the tracker route).
        const replaceInbound = existing && existing.direction === 'inbound' &&
          !isPeerSessionEstablished(existing) && state.peerId < remoteId;
        if (existing && !replaceInbound) {
          discardPendingSignalOffer(remoteId, pending);
          return;
        }
        // Trickle agreement needs BOTH ends: A offered sup (its remote hello
        // had it) AND the answer echoes it. A non-trickle answer to an
        // advertised trickle offer is NOT accepted as a half-trickle pair:
        // the previous offer was candidate-free, so carrying candidates for
        // it would be fiction. Binding requires matching capability; the
        // pending attempt waits out its TTL and a legacy hello/offer cycle
        // follows (old peers never advertise sup and stay legacy in both
        // roles). If we learn the remote IS trickle-capable only after it
        // answered without sup, forget the seen-ID so its next legacy-shaped
        // full-SDP offer (via any route) is accepted.
        if (pending.trickle === true && env.sup !== TRICKLE_SUP) {
          discardPendingSignalOffer(remoteId, pending);
          forgetSeenOfferId(remoteId, env.offerId);
          return;
        }
        const trickle = pending.trickle === true;
        // keepPc: the SAME attempt object flows pending → bound; its
        // pc._trickle state (local prefix, received records, gate) survives
        // untouched — no owner-to-owner copying, no orphan staging.
        discardPendingSignalOffer(remoteId, pending, { keepPc: true });
        const { pc, dcCtrl } = pending;
        const session = bindPeerSession(remoteId, pc, dcCtrl, 'outbound', true);
        session.offerId = pending.offerId;
        session.objectWire = pending.objectWire;
        session.trickle = trickle;
        (async () => {
          try {
            const answerSdp = mungeSdpForHighBitrate(env.answer.sdp, 0, els.chkProAudio.checked);
            await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
            if (!isCurrentPeerSession(session)) return;
            if (trickle && pc._trickle) {
              // Gate opens: matching trickle answer accepted. The local
              // prefix flushes now (the offerer gate was closed until this
              // point — no orphan pre-answer candidate sends), and inbound
              // candidates recorded during the wait drain immediately.
              pc._trickle.srdDone = true;
              pc._trickle.gateOpen = true;
              flushTrickle(pc._trickle);
              drainTrickleRemote(pc, pc._trickle);
            }
            if (!session.connected && !hasConnectedPeer()) setGlobalStatus('status.signaling.progress', 'warn');
          } catch (err) {
            console.warn('applySignaledAnswer error:', err);
            if (isCurrentPeerSession(session)) cleanupPeer(remoteId, session);
          }
        })();
      }

      // --- Manual mode: no signaling sockets at all ---
      function manualShowHint(el, text, tone) {
        el.textContent = text || '';
        el.style.color = tone === 'err' ? 'var(--danger)' : 'var(--text-muted)';
      }

      function manualCodeErrorHint(msg) {
        return msg === 'manual-no-local-candidates' ? t('manual.error.ice.local')
          : msg === 'manual-no-remote-candidates' ? t('manual.error.ice.remote')
          : msg === 'corrupted' ? t('manual.error.corrupted')
          : msg === 'unsupported-version' ? t('manual.error.version')
          : msg === 'code-too-large' || msg === 'decompressed-too-large' ? t('manual.error.toolarge')
          : msg === 'bad-envelope' || msg === 'bad-kind' ? t('manual.error.invalid')
          : t('manual.error.parse', { msg });
      }

      function clearManualAnswerCode() {
        state.manualPublishedAnswer = null;
        els.manualAnswerCode.value = '';
        els.manualAnswerQr.classList.add('hidden');
        els.manualAnswerQr.removeAttribute('src');
        manualShowHint(els.manualAnswerHint, '');
      }

      function discardManualAnswer() {
        const answer = state.manualAnswer;
        if (!answer) return;
        state.manualAnswer = null;
        answer.gathering.abort();
        if (!answer.session.everOpenedCtrl) cleanupPeer(answer.session.remotePeerId, answer.session);
      }

      function discardManualPendingOffer() {
        const pending = state.manualPending;
        if (!pending) return;
        state.manualPending = null;
        pending.gathering.abort();
        try { pending.pc.close(); } catch (_) {}
      }

      function manualDiscardInvite() {
        state.manualInviteRev++;
        discardManualAnswer();
        discardManualPendingOffer();
        state.manualAppliedOffers.clear();
        els.manualOfferCode.value = '';
        els.manualOfferQr.classList.add('hidden');
        els.manualOfferQr.removeAttribute('src');
        manualShowHint(els.manualOfferHint, '');
        clearManualAnswerCode();
      }

      async function manualGenerateOfferCode() {
        // Identity captured at START: leaving to another room / resetting must
        // never publish this op's SDP there.
        const opRunId = state.runId;
        const opRoomId = state.roomId;
        // Ownership: after the pending invite is registered, ONLY the lifecycle
        // owner (discardManualPendingOffer via cancel/reset/new invite/leave) or
        // cleanupPeer (bound session) may close the PC. A late generator that
        // lost ownership simply returns — closing would kill an established
        // session another op already bound (root cause of the frozen-video
        // repro: generator's late close of a connected PC).
        const stillOwns = () => pending && state.manualPending === pending &&
          isCurrentRun(opRunId) && state.signalMethod === 'manual' &&
          state.roomId === opRoomId;
        let pending = null;
        let pc = null;
        try {
          manualDiscardInvite(); // Replace any old outstanding invite
          if (!hasBaseSlot()) { manualShowHint(els.manualOfferHint, t('manual.error.gen', { msg: 'peer limit' }), 'err'); return; }
          pc = createPeerConnection();
          const dcCtrl = pc.createDataChannel('ctrl', { ordered: true });
          addAlternateSendrecvTransceivers(pc);
          if (state.localStream) attachStreamToPc(pc, state.localStream);
          // Publish synchronously BEFORE the first await: any reset/leave/room
          // switch from here on closes this PC through the lifecycle owner.
          pending = { offerId: null, pc, dcCtrl, gathering: new AbortController() };
          state.manualPending = pending;
          const fingerprint = await roomFingerprint(opRoomId);
          if (!stillOwns()) return;
          const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
          if (!stillOwns()) return;
          offer.sdp = mungeSdpForHighBitrate(offer.sdp, 0, els.chkProAudio.checked);
          await pc.setLocalDescription(offer);
          if (!stillOwns()) return;
          const local = await gatherManualLocalSdp(pc, pending.gathering.signal);
          if (!stillOwns()) return; // Lost ownership: do NOT close; it may be bound
          const offerId = randomString(20);
          const code = await encodeManualCode({
            v: 1, kind: 'offer', room: fingerprint,
            from: state.peerId, offerId,
            offer: { type: 'offer', sdp: local.sdp }
          });
          if (!stillOwns()) return;
          pending.offerId = offerId;
          els.manualOfferCode.value = code;
          const stillDisplayed = () => stillOwns() && els.manualOfferCode.value === code;
          const fits = await manualCodeQr(els.manualOfferQr, code, stillDisplayed);
          if (!stillDisplayed()) return;
          const partial = local.complete ? '' : t('manual.partial.ice');
          manualShowHint(els.manualOfferHint,
            (fits ? t('manual.offer.qr.ok') : t('manual.offer.qr.big')) + partial);
          // Already-connected peers keep their 'P2P 已直连' status; the invite
          // state only describes the pending exchange for the next peer.
          if (!hasConnectedPeer()) setGlobalStatus('manual.offer.generated', 'warn');
        } catch (err) {
          if (stillOwns()) {
            discardManualPendingOffer();
            if (err?.message === 'manual-no-local-candidates') {
              manualShowHint(els.manualOfferHint, t('manual.error.ice.local'), 'err');
              if (!hasConnectedPeer() && !state.manualPublishedAnswer) setGlobalStatus('manual.wait.codes', 'warn');
            } else {
              console.warn('manualGenerateOfferCode error:', err);
              showToast(t('manual.error.gen', { msg: err.message || err }), 'err');
            }
          } else if (pc && !pending) {
            // Exception before/without registration: only the locally-owned
            // pre-registration PC is closed here.
            try { pc.close(); } catch (_) {}
          }
          // Lost ownership after registration: return, never close (may be bound).
        }
      }

      async function manualApplyOfferCode() {
        // Identity captured at START (before any await) so a leave/room switch
        // mid-op can never write into a newer room or session.
        const opRunId = state.runId;
        const opRoomId = state.roomId;
        const inviteRev = state.manualInviteRev;
        const owns = () => isCurrentRun(opRunId) && state.signalMethod === 'manual' &&
          state.roomId === opRoomId && state.manualInviteRev === inviteRev;
        let slot;
        const ownsAnswer = () => owns() && state.manualAnswer === slot && isCurrentPeerSession(slot.session);
        try {
          const obj = await decodeManualCode(els.manualOfferCode.value);
          if (!owns()) return;
          if (!obj || obj.kind !== 'offer' || obj.offer?.type !== 'offer' || !validSdp(obj.offer.sdp) || !validOfferId(obj.offerId) || !validPeerId(obj.from)) throw new Error('bad-kind');
          if (obj.from === state.peerId) {
            manualShowHint(els.manualAnswerHint, t('manual.error.own'), 'err');
            return;
          }
          const fingerprint = await roomFingerprint(opRoomId);
          if (!owns()) return;
          if (obj.room !== fingerprint) {
            manualShowHint(els.manualAnswerHint, t('manual.error.wrongroom'), 'err');
            return;
          }
          if (state.manualAnswer?.offerId === obj.offerId || state.manualAppliedOffers.has(obj.offerId)) {
            manualShowHint(els.manualAnswerHint, t('manual.error.applied'), 'err');
            return;
          }
          if (!hasManualIceDestination(obj.offer.sdp)) throw new Error('manual-no-remote-candidates');
          discardManualAnswer();
          clearManualAnswerCode();
          if (!hasBaseSlot()) throw new Error('peer limit');
          const pc = createPeerConnection(obj.from);
          // The manual offer's SDP pre-negotiates sendrecv audio/video slots
          // (same shape as envelope offers): primeAnswererTransceivers tunes
          // them, so this session must use existing-slot replacement, never
          // addTrack + renegotiation.
          const session = bindPeerSession(obj.from, pc, null, 'inbound', true);
          slot = { session, offerId: obj.offerId, gathering: new AbortController() };
          state.manualAnswer = slot;
          const remoteSdp = mungeSdpForHighBitrate(obj.offer.sdp, 0, els.chkProAudio.checked);
          await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
          if (!ownsAnswer()) return;
          // Tune the transceivers the offer created; no addTransceiver here.
          primeAnswererTransceivers(pc, state.localStream);
          const answer = await pc.createAnswer();
          if (!ownsAnswer()) return;
          answer.sdp = mungeSdpForHighBitrate(answer.sdp, 0, els.chkProAudio.checked);
          await pc.setLocalDescription(answer);
          if (!ownsAnswer()) return;
          const local = await gatherManualLocalSdp(pc, slot.gathering.signal);
          if (!ownsAnswer()) return;
          const code = await encodeManualCode({
            v: 1, kind: 'answer', room: fingerprint,
            from: state.peerId, to: obj.from, offerId: obj.offerId,
            answer: { type: 'answer', sdp: local.sdp }
          });
          if (!ownsAnswer()) return;
          state.manualAppliedOffers.add(obj.offerId);
          state.manualPublishedAnswer = { session, code };
          els.manualAnswerCode.value = code;
          const stillDisplayed = () => ownsAnswer() && els.manualAnswerCode.value === code;
          const fits = await manualCodeQr(els.manualAnswerQr, code, stillDisplayed);
          if (!stillDisplayed()) return;
          // Never overwrite an actually connected session's status.
          const partial = local.complete ? '' : t('manual.partial.ice');
          manualShowHint(els.manualAnswerHint,
            (fits ? t('manual.answer.qr.ok') : t('manual.answer.qr.big')) + partial);
          if (!session.connected && !hasConnectedPeer()) setGlobalStatus('manual.answer.generated', 'warn');
        } catch (err) {
          if (!owns() || (slot && !ownsAnswer())) return;
          if (slot) cleanupPeer(slot.session.remotePeerId, slot.session);
          manualShowHint(els.manualAnswerHint, manualCodeErrorHint(err?.message || String(err)), 'err');
        }
      }

      async function manualApplyAnswerCode() {
        // Capture the exact invite so a delayed decode cannot act on a reset,
        // a new invite in the same room, or a different room.
        const opRunId = state.runId;
        const opRoomId = state.roomId;
        const inviteRev = state.manualInviteRev;
        const pending = state.manualPending;
        const owns = () => isCurrentRun(opRunId) && state.signalMethod === 'manual' &&
          state.roomId === opRoomId && state.manualInviteRev === inviteRev && state.manualPending === pending;
        try {
          const obj = await decodeManualCode(els.manualAnswerCode.value);
          if (!owns()) return;
          if (!obj || obj.kind !== 'answer' || obj.answer?.type !== 'answer' || !validSdp(obj.answer.sdp) || !validOfferId(obj.offerId) || !validPeerId(obj.from)) throw new Error('bad-kind');
          const fingerprint = await roomFingerprint(opRoomId);
          if (!owns()) return;
          if (obj.room !== fingerprint) {
            manualShowHint(els.manualOfferHint, t('manual.error.answer.wrongroom'), 'err');
            return;
          }
          if (!pending || pending.offerId !== obj.offerId) {
            manualShowHint(els.manualOfferHint, t('manual.error.mismatch'), 'err');
            return;
          }
          if (obj.to !== state.peerId) {
            manualShowHint(els.manualOfferHint, t('manual.error.notforme'), 'err');
            return;
          }
          if (!hasManualIceDestination(obj.answer.sdp)) throw new Error('manual-no-remote-candidates');
          // One application at a time for THIS invite: overlapping clicks must
          // never race two setRemoteDescription calls (the second would throw
          // InvalidStateError) or bind the same PC twice.
          if (pending.answerApplying) return;
          pending.answerApplying = true;
          const answerSdp = mungeSdpForHighBitrate(obj.answer.sdp, 0, els.chkProAudio.checked);
          // The answer is applied BEFORE binding (a rejected SDP must never
          // half-bind), so incoming tracks may arrive before bindPeerSession
          // installs its 'track' handler — the answerer's camera would be
          // silently lost. Capture those events here and replay them through
          // the normal handler after binding; a receiver sweep covers a track
          // whose event was consumed while no listener was attached.
          const earlyTracks = [];
          const captureEarlyTrack = (ev) => { earlyTracks.push(ev); };
          pending.pc.addEventListener('track', captureEarlyTrack);
          try {
            // Validate the REAL answer SDP before touching lifecycle:
            // setRemoteDescription rejection is atomic for a parse error, so
            // a rejected/invalid answer leaves this pending invite (its PC,
            // timer and code) fully usable for the next attempt. Binding
            // first would leave a half-bound session behind and could let a
            // later attempt close/replace the still-valid offer.
            await pending.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
          } finally {
            pending.pc.removeEventListener('track', captureEarlyTrack);
            pending.answerApplying = false;
          }
          if (!owns()) return;
          // Applied answer: bind through the normal lifecycle — the ctrl channel
          // created at invite time now registers via bindPeerSession, so the
          // deterministic filePc and renegotiation path work. The offerer's
          // watchdog starts after applying the answer. The slotted bind
          // tail is the single attachment point: it replaces tracks onto the
          // offerer's sendrecv slots with the intended current stream
          // (replaceTrack only, no new m-lines), covering capture that
          // started/stopped while the invite was pending.
          const session = bindPeerSession(obj.from, pending.pc, pending.dcCtrl, 'outbound', true);
          if (!isCurrentPeerSession(session) || !owns()) return;
          armPeerConnectWatchdog(session);
          // The answer was applied BEFORE binding (so a rejected SDP could
          // never half-bind). ICE may have reached connected in that gap: a
          // real state transition would have no listener yet, so no
          // 'iceconnectionstatechange' would ever deliver "live". Re-emit the
          // ACTUAL current state once the binding owns handlers.
          if (session.pc.connectionState === 'connected' ||
            session.pc.iceConnectionState === 'connected' || session.pc.iceConnectionState === 'completed') {
            session.pc.dispatchEvent(new Event('iceconnectionstatechange'));
          }
          // Replay tracks captured during SRD through the SAME handler, then
          // reconcile any live receiver track the event path did not deliver.
          for (const ev of earlyTracks) {
            if (!isCurrentPeerSession(session)) break;
            handlePeerRemoteTrack(session, ev);
          }
          try {
            for (const receiver of session.pc.getReceivers()) {
              const track = receiver && receiver.track;
              if (!track || track.readyState !== 'live') continue;
              if (session.remoteStream && session.remoteStream.getTracks().includes(track)) continue;
              handlePeerRemoteTrack(session, { track, streams: [] });
            }
          } catch (_) {}
          state.manualPending = null;
          els.manualOfferCode.value = '';
          els.manualOfferQr.classList.add('hidden');
          els.manualOfferQr.removeAttribute('src');
          clearManualAnswerCode();
          // Connected peers must not see their status clobbered: only announce
          // the handover phase when this session is not already live.
          manualShowHint(els.manualOfferHint, session.connected ? '' : t('manual.answer.applying'));
          if (!session.connected && !hasConnectedPeer()) setGlobalStatus('manual.handover', 'warn');
        } catch (err) {
          if (!owns()) return;
          // Preserve the pending invite; only show the error.
          manualShowHint(els.manualOfferHint, manualCodeErrorHint(err?.message || String(err)), 'err');
        }
      }

      function manualReset() {
        // Cancel unfinished exchanges without interrupting working links.
        const hadPending = !!state.manualPending || !!state.manualAnswer && !state.manualAnswer.session.everOpenedCtrl;
        manualDiscardInvite();
        if (hadPending && !hasConnectedPeer()) {
          setGlobalStatus('manual.reset.status', 'warn');
        } else if (hadPending) {
          showToast(t('manual.reset.kept'), 'ok');
        } else {
          showToast(t('manual.reset.none'), 'warn');
        }
      }

      // ============================================================
      // 11. Routing & View Management
      // ============================================================
      // Mode texts (HUD chip, card title, placeholders) for the current mode;
      // also the re-render path on language change.
      function renderModeTexts(m) {
        els.receiverMonitorCard.classList.toggle('hidden', m !== 'push' && m !== 'file');
        els.meetingLinkWrap.classList.toggle('hidden', m !== 'push' && m !== 'file');
        if (m === 'push' || m === 'file') renderReceiverMonitors();
        if (m === 'home') {
          els.controlsCardTitle.textContent = t('controls.push');
          els.hudRoleChip.textContent = 'MODE';
          els.placeholderTitle.textContent = t('ph.default.title');
          els.placeholderSub.textContent = t('ph.default.sub');
        } else if (m === 'push') {
          els.hudRoleChip.textContent = t('hud.room');
          els.controlsCardTitle.textContent = t('controls.push');
          els.pushControlsWrap.classList.remove('hidden');
          els.viewControlsWrap.classList.add('hidden');
          els.placeholderTitle.textContent = t('ph.push.title');
          els.placeholderSub.textContent = t('ph.push.sub');
        } else if (m === 'view') {
          els.hudRoleChip.textContent = state.cleanMode ? t('hud.view.clean') : t('hud.view');
          els.controlsCardTitle.textContent = t('controls.view');
          els.pushControlsWrap.classList.add('hidden');
          els.viewControlsWrap.classList.remove('hidden');
          els.placeholderTitle.textContent = t('ph.view.title');
          if (state.signalMethod === 'manual') {
            els.placeholderSub.textContent = t('ph.view.sub.manual');
          } else if (state.signalMethod === AUTO_METHOD) {
            els.placeholderSub.textContent = t('ph.view.sub.auto');
          } else if (state.signalMethod === 'mqtt' || state.signalMethod === 'nostr') {
            els.placeholderSub.textContent = t('ph.view.sub.mqtt', { name: (state.signalMethod === 'mqtt' ? t('method.mqtt') : t('method.nostr')) });
          } else {
            els.placeholderSub.textContent = t('ph.view.sub.tracker');
          }
        } else if (m === 'file') {
          els.hudRoleChip.textContent = t('hud.file');
          els.controlsCardTitle.textContent = t('controls.file');
          els.pushControlsWrap.classList.remove('hidden');
          els.viewControlsWrap.classList.add('hidden');
          els.placeholderTitle.textContent = t('ph.file.title');
          els.placeholderSub.textContent = t('ph.file.sub');
        }
        if (m === 'view') renderViewQualityControls();
      }


      // ---------- conversation-first presentation (no protocol state) ----------
      // Everything here is derived from state.roomId/mode/peers and the
      // session-only recent list; it never feeds signaling, media or chat.
      function isMobileConversation() {
        try { return window.matchMedia('(max-width: 720px)').matches; } catch (_) { return false; }
      }
      // Compact but REAL room identity: a 10-word mnemonic shows its first two
      // words and last word; the full key is always in title/room identity.
      function shortRoomLabel(roomId) {
        const words = String(roomId || '').split('-').filter(Boolean);
        if (words.length <= 3) return String(roomId || '');
        return words.slice(0, 2).join('-') + '…-' + words[words.length - 1];
      }
      function modeLabel(mode) {
        return t(mode === 'push' ? 'conversation.mode.push'
          : mode === 'view' ? 'conversation.mode.view' : 'conversation.mode.file');
      }
      // Everyone in the room counts, including this tab, but only peers whose
      // ctrl channel is actually open (the established predicate); provisional
      // or half-bound sessions are not "online". #peerCountLabel keeps its
      // existing remote-peer meaning for the technical readout.
      function onlineMemberCount() { return openCtrlSessions().length + 1; }
      // ---------- saved rooms (localStorage; room IDs only, never synced) ----------
      // The persisted list IS the list the conversation nav renders: one entry
      // per room (latest mode/signal/time), newest first, capped. Only the room
      // ID and route metadata are stored — no messages, no invite URLs. One
      // room is active per tab; opening an entry runs the normal leave/enter
      // lifecycle, so there are never two live sessions.
      function sanitizeSavedRoom(entry) {
        if (!entry || typeof entry !== 'object') return null;
        const roomId = normalizeRoomToken(entry.roomId);
        if (!roomId) return null;
        const mode = ROOM_MODES.includes(entry.mode) ? entry.mode : 'file';
        const signal = SIGNAL_METHODS.includes(entry.signal) ? entry.signal : 'tracker';
        const ts = Number.isFinite(entry.ts) && entry.ts > 0 ? entry.ts : 0;
        // Optional `pinned` (local sidebar only, never synced): entries saved
        // before pinning existed sanitize to unpinned, so old stored lists
        // stay valid unchanged.
        return entry.pinned === true ? { roomId, mode, signal, ts, pinned: true } : { roomId, mode, signal, ts };
      }
      // Cap at SAVED_ROOMS_MAX while retaining pinned rooms: pinned entries
      // (in stored order) survive eviction ahead of unpinned ones.
      function capSavedRooms(list) {
        if (!Array.isArray(list) || list.length <= SAVED_ROOMS_MAX) return Array.isArray(list) ? list.slice() : [];
        const pinnedIdx = [];
        const restIdx = [];
        list.forEach((r, i) => (r && r.pinned === true ? pinnedIdx : restIdx).push(i));
        const keep = new Set(pinnedIdx.slice(0, SAVED_ROOMS_MAX));
        restIdx.slice(0, SAVED_ROOMS_MAX - keep.size).forEach((i) => keep.add(i));
        return list.filter((_, i) => keep.has(i));
      }
      // Stable pinned-first ordering for the sidebar: relative order inside
      // each group is the stored (newest-first) order, untouched.
      function orderPinnedFirst(entries) {
        return [...entries.filter((r) => r.pinned === true), ...entries.filter((r) => r.pinned !== true)];
      }
      function savedRoomsFromStorage() {
        let raw = null;
        try { raw = localStorage.getItem(SAVED_ROOMS_STORAGE_KEY); } catch (_) { return []; }
        if (!raw) return [];
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (_) { return []; }
        if (!Array.isArray(parsed)) return [];
        const seen = new Set();
        const out = [];
        for (const entry of parsed) {
          const clean = sanitizeSavedRoom(entry);
          if (!clean || seen.has(clean.roomId)) continue;
          seen.add(clean.roomId);
          out.push(clean);
        }
        // Read with the same pinned-retaining cap as writes, so a stored
        // list longer than the cap (written by a newer tab) still surfaces
        // its pinned rooms here.
        return capSavedRooms(out);
      }
      function savedRoomEntry(roomId) {
        const id = normalizeRoomToken(roomId);
        return state.roomUi.recentRooms.find((r) => r.roomId === id) || null;
      }
      // Persist, then adopt in memory. Returns false when the browser refuses
      // storage; the list still updates for this session (never fake success).
      function commitSavedRooms(list) {
        const capped = capSavedRooms(list);
        let stored = true;
        try { localStorage.setItem(SAVED_ROOMS_STORAGE_KEY, JSON.stringify(capped)); } catch (_) { stored = false; }
        state.roomUi.recentRooms = capped;
        pruneMutedRooms();
        renderSavedRooms();
        renderConversationList();
        return stored;
      }
      // Every mutation starts from the CURRENT stored list (another tab may
      // have added or removed entries since this tab last rendered), applies
      // the change, and only then commits. This never resurrects a room that
      // was removed elsewhere and never drops a room added elsewhere.
      function mutateSavedRooms(mutator) {
        const latest = savedRoomsFromStorage();
        const next = mutator(latest.map((r) => ({ ...r })));
        return commitSavedRooms(next);
      }
      // Cross-tab sync: another tab wrote/removed the list. Re-read and adopt
      // it; the ACTIVE room session in this tab is untouched (its hash,
      // signaling and peers do not depend on the saved list).
      function adoptStoredSavedRooms() {
        // Embed frames never own or react to the saved list.
        if (embedMode) return;
        const latest = savedRoomsFromStorage();
        const current = JSON.stringify(state.roomUi.recentRooms);
        if (JSON.stringify(latest) === current) return;
        state.roomUi.recentRooms = latest;
        pruneMutedRooms();
        renderSavedRooms();
        renderConversationList();
      }
      // Room mute is a local-only roomId set (same local-preference tier as
      // pins, stored separately so saved-room entries keep their shape).
      function mutedRoomsFromStorage() {
        let raw = null;
        try { raw = localStorage.getItem(MUTED_ROOMS_STORAGE_KEY); } catch (_) { return new Set(); }
        if (!raw) return new Set();
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (_) { return new Set(); }
        if (!Array.isArray(parsed)) return new Set();
        const set = new Set();
        for (const entry of parsed) {
          const id = normalizeRoomToken(entry);
          if (id) set.add(id);
        }
        return set;
      }
      function isRoomMuted(roomId) {
        const id = normalizeRoomToken(roomId);
        return !!id && state.roomUi.mutedRooms instanceof Set && state.roomUi.mutedRooms.has(id);
      }
      function writeMutedRooms(set) {
        const list = Array.from(set).slice(0, MUTED_ROOMS_MAX);
        let stored = true;
        try {
          if (list.length) localStorage.setItem(MUTED_ROOMS_STORAGE_KEY, JSON.stringify(list));
          else localStorage.removeItem(MUTED_ROOMS_STORAGE_KEY);
        } catch (_) { stored = false; }
        state.roomUi.mutedRooms = new Set(list);
        return stored;
      }
      function commitMutedRooms(set) {
        const stored = writeMutedRooms(set);
        renderConversationList();
        return stored;
      }
      function toggleRoomMuted(roomId) {
        const id = normalizeRoomToken(roomId);
        if (!id) return false;
        // In-memory state is the working source so toggles still work when
        // localStorage is denied or full; storage is synced when possible.
        const set = new Set(state.roomUi.mutedRooms instanceof Set ? state.roomUi.mutedRooms : mutedRoomsFromStorage());
        let muted = false;
        if (set.has(id)) set.delete(id);
        else { set.add(id); muted = true; }
        const stored = commitMutedRooms(set);
        if (!stored) showToast(t('saved.storage.failed'), 'err');
        return muted;
      }
      function removeMutedRoom(roomId) {
        const id = normalizeRoomToken(roomId);
        if (!id) return;
        const set = new Set(state.roomUi.mutedRooms instanceof Set ? state.roomUi.mutedRooms : mutedRoomsFromStorage());
        if (!set.has(id)) return;
        set.delete(id);
        writeMutedRooms(set);
      }
      function pruneMutedRooms() {
        // Embed frames do not own the parent saved/mute lists; pruning from
        // their partial view would drop live shell-room mute keys.
        if (embedMode) return;
        const valid = new Set((state.roomUi.recentRooms || []).map((entry) => entry && entry.roomId).filter(Boolean));
        if (shellActive()) {
          state.shell.rooms.forEach((room) => {
            if (room && !room.leaving) valid.add(room.roomId);
          });
        }
        const current = state.roomUi.mutedRooms instanceof Set ? state.roomUi.mutedRooms : mutedRoomsFromStorage();
        const next = new Set();
        for (const id of current) if (valid.has(id)) next.add(id);
        if (next.size !== current.size) writeMutedRooms(next);
      }
      function adoptStoredMutedRooms() {
        state.roomUi.mutedRooms = mutedRoomsFromStorage();
        pruneMutedRooms();
        renderConversationList();
      }
      function markConversationRead(roomId) {
        const id = normalizeRoomToken(roomId);
        const room = shellActive() ? shellRoomOf(id) : null;
        if (!room) return false;
        room.unread = 0;
        shellPost(room, { type: SHELL_MSG.READ });
        renderConversationList();
        return true;
      }
      function formatSavedRoomTime(ts) {
        if (!ts) return '';
        try {
          return new Intl.DateTimeFormat(window.VDonzI18n.getLanguage(), { dateStyle: 'short', timeStyle: 'short' }).format(new Date(ts));
        } catch (_) { return new Date(ts).toLocaleString(); }
      }
      function signalMethodLabel(method) {
        const opt = els.signalSelect && Array.from(els.signalSelect.options).find((o) => o.value === method);
        return opt ? opt.textContent.trim() : method;
      }
      function renderSavedRooms() {
        const list = els.savedRoomList;
        if (!list) return;
        // The lobby list is the shell parent's; frames hide it entirely.
        if (embedMode) { list.replaceChildren(); return; }
        list.replaceChildren();
        if (!state.roomUi.recentRooms.length) {
          const empty = document.createElement('div');
          empty.className = 'saved-room-empty';
          empty.textContent = t('saved.empty');
          list.appendChild(empty);
          return;
        }
        state.roomUi.recentRooms.forEach((entry) => {
          const row = document.createElement('div');
          row.className = 'saved-room';
          row.dataset.roomId = entry.roomId;
          const open = document.createElement('button');
          open.type = 'button';
          open.className = 'saved-room-open';
          open.title = entry.roomId;
          open.setAttribute('aria-label', t('saved.open') + ' ' + shortRoomLabel(entry.roomId));
          const top = document.createElement('span');
          top.className = 'saved-room-top';
          const label = document.createElement('span');
          label.className = 'saved-room-label';
          label.textContent = shortRoomLabel(entry.roomId);
          const mode = document.createElement('span');
          mode.className = 'saved-room-mode';
          mode.textContent = modeLabel(entry.mode);
          top.append(label, mode);
          const sub = document.createElement('span');
          sub.className = 'saved-room-sub';
          const bits = [signalMethodLabel(entry.signal)];
          const when = formatSavedRoomTime(entry.ts);
          if (when) bits.push(t('saved.when', { time: when }));
          sub.textContent = bits.join(' · ');
          open.append(top, sub);
          const newTab = document.createElement('button');
          newTab.type = 'button';
          newTab.className = 'saved-room-newtab';
          newTab.dataset.newtabRoomId = entry.roomId;
          newTab.setAttribute('aria-label', t('saved.openTab') + ' ' + shortRoomLabel(entry.roomId));
          newTab.title = t('saved.openTab');
          newTab.textContent = '↗';
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'saved-room-remove';
          remove.dataset.removeRoomId = entry.roomId;
          remove.setAttribute('aria-label', t('saved.remove') + ' ' + shortRoomLabel(entry.roomId));
          remove.title = t('saved.remove');
          remove.textContent = '×';
          row.append(open, newTab, remove);
          list.appendChild(row);
        });
      }
      function saveRoomFromInput() {
        const roomId = normalizeRoomToken(els.roomInput.value);
        if (!roomId) { showToast(t('room.need'), 'err'); return; }
        if (savedRoomEntry(roomId)) { showToast(t('saved.duplicate'), 'warn'); return; }
        const selected = els.signalSelect.value;
        const signal = SIGNAL_METHODS.includes(selected) ? selected : 'tracker';
        const entry = { roomId, mode: 'file', signal, ts: Date.now() };
        let added = false;
        const stored = mutateSavedRooms((list) => {
          if (list.some((r) => r.roomId === roomId)) return list;
          added = true;
          return [entry, ...list];
        });
        if (!stored) { showToast(t('saved.storage.failed'), 'err'); return; }
        if (!added) { showToast(t('saved.duplicate'), 'warn'); return; }
        // capSavedRooms() may retain all pinned entries and evict the new
        // unpinned one. Report the actual post-cap list rather than claiming a
        // save that cannot be reopened from the saved-room list.
        if (!savedRoomEntry(roomId)) {
          showToast(t('saved.cap', { max: SAVED_ROOMS_MAX }), 'warn');
          return;
        }
        els.roomInput.value = roomId;
        showToast(t('saved.added'), 'ok');
      }
      function removeSavedRoom(roomId) {
        const id = normalizeRoomToken(roomId);
        if (conversationMenuRoomId === id) hideConversationContextMenu(false);
        cancelConversationLongPress();
        removeMutedRoom(id);
        // Only an explicit removal in this tab leaves its room. Other tabs
        // adopt the saved list via adoptStoredSavedRooms without disconnecting.
        if (!embedMode && shellRoomOf(id)) shellLeaveRoom(id);
        let removed = false;
        const stored = mutateSavedRooms((list) => {
          const next = list.filter((r) => r.roomId !== id);
          removed = next.length !== list.length;
          return next;
        });
        if (!stored) { showToast(t('saved.storage.failed'), 'err'); return; }
        if (removed) showToast(t('saved.removed'), 'ok');
      }
      // Pin/unpin is local-only: it rewrites the stored entry in place (no
      // reordering of the stored list, no peer/signal traffic). Storage
      // events carry the change to other tabs of this browser.
      function toggleSavedRoomPinned(roomId) {
        const id = normalizeRoomToken(roomId);
        let pinned = false;
        let found = false;
        const stored = mutateSavedRooms((list) => list.map((r) => {
          if (r.roomId !== id) return r;
          found = true;
          pinned = r.pinned !== true;
          const next = { ...r };
          if (pinned) next.pinned = true; else delete next.pinned;
          return next;
        }));
        if (!found) return;
        if (!stored) { showToast(t('saved.storage.failed'), 'err'); return; }
        showToast(t(pinned ? 'conversation.pin.added' : 'conversation.pin.removed'), 'ok');
      }
      function openSavedRoom(roomId) {
        const entry = savedRoomEntry(roomId);
        if (!entry) return;
        window.location.hash = formatRoomHash(entry);
      }
      // Each tab runs ONE active room. Opening a saved room in a new tab is
      // therefore how several rooms stay live at once: every tab is an
      // independent room session with its own signaling and WebRTC state.
      function openSavedRoomInNewTab(roomId) {
        const entry = savedRoomEntry(roomId);
        if (!entry) return;
        const base = window.location.href.split('#')[0];
        const win = window.open(base + formatRoomHash(entry), '_blank');
        if (win) { try { win.opener = null; } catch (_) {} }
        else showToast(t('saved.popupBlocked'), 'err');
      }
      function rememberRecentRoom(mode, roomId) {
        if (!roomId || mode === 'home') return;
        const id = normalizeRoomToken(roomId);
        if (!id) return;
        // Embed frames never write the parent-owned saved list (that would
        // fight the shell: ordering churn + storage loops), but their own
        // in-memory list still shows the active room and its mode.
        if (embedMode) {
          const prevEmbed = state.roomUi.recentRooms.find((r) => r.roomId === id);
          const embedEntry = { roomId: id, mode, signal: state.signalMethod, ts: Date.now() };
          if (prevEmbed && prevEmbed.pinned === true) embedEntry.pinned = true;
          const list = state.roomUi.recentRooms.filter((r) => r.roomId !== id);
          list.unshift(embedEntry);
          state.roomUi.recentRooms = capSavedRooms(list);
          renderConversationList();
          return;
        }
        // Entering a room refreshes ITS entry (mode/signal/time) and moves it
        // to the front; other rooms (including ones added by another tab)
        // stay saved. Persist failures never block room entry. A pinned
        // room keeps its pin when refreshed.
        mutateSavedRooms((list) => {
          const prev = list.find((r) => r.roomId === id);
          const entry = { roomId: id, mode, signal: state.signalMethod, ts: Date.now() };
          if (prev && prev.pinned === true) entry.pinned = true;
          return [entry, ...list.filter((r) => r.roomId !== id)];
        });
      }
      // ---------- multi-room shell (parent tab only; embed frames never run it) ----------
      // One iframe per joined room, each an independent engine instance. The
      // parent only manages the saved list, visibility, unread and lifecycle;
      // switching never leaves a room, so background rooms stay connected.
      function shellActive() { return !embedMode && !!els.roomFrameHost; }
      // Normal rooms (file/push/view) are shell-managed; OBS clean stays a
      // direct standalone page with its own session.
      function shellRoute(mode, clean) { return shellActive() && ROOM_MODES.includes(mode) && !clean; }
      // Join (if offline) and make visible. A configuration change remains
      // uncommitted until its replacement frame is ready.
      function shellEnsureRoom(roomId, config = null) {
        const id = normalizeRoomToken(roomId);
        if (!id) return false;
        shellCancelReplacements();
        const existing = shellRoomOf(id);
        if (existing) {
          if (config && (existing.mode !== config.mode || existing.signal !== config.signal)) {
            // Keep the original route/session until a replacement has actually
            // booted. Cancelling or failing must not rewrite saved preferences.
            shellWriteOuterHash();
            if (existing.leaving || !window.confirm(t('shell.reconfigure.confirm', {
              room: shortRoomLabel(id),
              from: `${modeLabel(existing.mode)} · ${signalMethodLabel(existing.signal)}`,
              to: `${modeLabel(config.mode)} · ${signalMethodLabel(config.signal)}`,
            }))) return false;
            shellJoinRoom(id, config, existing);
            return false;
          }
          // A frame that never became ready is retried on the next click
          // instead of staying a dead room forever.
          if (existing.failed && !existing.leaving) {
            existing.failed = false;
            existing.live = false;
            // A reloading frame fires pagehide -> LEAVE; that is not a user
            // leave, so the parent ignores LEAVE while retrying.
            existing.retrying = true;
            try { existing.iframe.contentWindow.location.reload(); } catch (_) {}
            shellWatchReady(existing);
          }
          shellShowRoom(id);
          return true;
        }
        return !!shellJoinRoom(id, config);
      }
      function shellActionMessage(ev) {
        const data = ev.data;
        // Only messages from a registered room frame are trusted, and only
        // from this origin. Room identity comes from OUR registry, never from
        // the payload, so a frame can only speak for its own room.
        let room = null;
        for (const registered of state.shell.rooms.values()) {
          if (registered.iframe && registered.iframe.contentWindow === ev.source) { room = registered; break; }
          const pending = registered.replacement;
          if (pending && pending.iframe.contentWindow === ev.source) { room = pending; break; }
        }
        if (!room || ev.origin !== window.location.origin || !isRoomReport(data)) return null;
        if (data.type === SHELL_MSG.READY && (data.roomId !== room.roomId || data.mode !== room.mode || data.signal !== room.signal)) return null;
        if ((data.type === SHELL_MSG.CAPABILITY || data.type === SHELL_MSG.APPLY_RESULT)
          && data.epoch !== room.epoch) return null;
        if (data.type === SHELL_MSG.CAPABILITY && data.roomId !== room.roomId) return null;
        return { room, data };
      }
      function shellResolveApply(room, result) {
        const pending = room && room.applyPending;
        if (!pending || pending.requestId !== result.requestId || pending.epoch !== result.epoch) return;
        clearTimeout(pending.timer);
        room.applyPending = null;
        pending.resolve(result);
      }
      function shellOnMessage(ev) {
        const msg = shellActionMessage(ev);
        if (!msg) return;
        const { room, data } = msg;
        if (room.replaces) {
          if (data.type !== SHELL_MSG.READY || room.replaces.replacement !== room) return;
          shellCommitReplacement(room);
        }
        if (state.shell.rooms.get(room.roomId) !== room) return;
        if (data.type === SHELL_MSG.READY) {
          // READY confirms the frame's route for this registry epoch. Keep a
          // parent-owned snapshot so address serialization never consults the
          // mutable saved-preference list.
          room.runtimeSnapshot = Object.freeze({
            roomId: room.roomId, mode: room.mode, signal: room.signal, epoch: room.epoch,
          });
          room.live = true;
          room.failed = false;
          room.capability = null;
          room.retrying = false;
          syncPanelApplyRow();
          clearTimeout(room.readyTimer);
          room.readyTimer = null;
          // A theme toggle during frame load is lost in the iframe document;
          // READY is the reliable moment to re-apply the parent's choice.
          try {
            const doc = room.iframe && room.iframe.contentDocument;
            const mode = document.documentElement.getAttribute('data-mode') === 'night' ? 'night' : 'day';
            if (doc && doc.body) {
              doc.documentElement.setAttribute('data-mode', mode);
              doc.body.setAttribute('data-mode', mode);
            }
          } catch (_) {}
          // A re-posted stale count must not reappear after a ready/switch.
          if (room.roomId === state.shell.visibleRoom) room.unread = 0;
          renderConversationList();
          renderConversationIdentity();
          shellPost(room, { type: SHELL_MSG.VISIBLE, visible: room.roomId === state.shell.visibleRoom });
          shellPostReadCoverage(room);
          return;
        }
        if (data.type === SHELL_MSG.UNREAD) {
          room.unread = room.roomId === state.shell.visibleRoom ? 0 : data.count;
          renderConversationList();
          return;
        }
        if (data.type === SHELL_MSG.PREVIEW) {
          // Only a short summary of the latest message, never the record.
          const text = typeof data.text === 'string' ? truncateText(String(data.text).replace(/[\u0000-\u001f\u007f]/g, ' ').trim(), 80) : '';
          const ts = Number.isFinite(data.ts) && data.ts > 0 ? data.ts : 0;
          room.preview = text ? { text, ts } : null;
          renderConversationList();
          return;
        }
        if (data.type === SHELL_MSG.DRAFT) {
          // Boolean only: a non-boolean payload is malformed and ignored.
          // Drafts never touch unread, and the preview is preserved as-is.
          if (room.draft === data.draft) return;
          room.draft = data.draft;
          renderConversationList();
          return;
        }
        if (data.type === SHELL_MSG.CAPABILITY) {
          room.capability = { apply: data.apply, epoch: data.epoch };
          syncPanelApplyRow();
          return;
        }
        if (data.type === SHELL_MSG.APPLY_RESULT) {
          shellResolveApply(room, data);
          return;
        }
        if (data.type === SHELL_MSG.LEAVE) {
          // Only acks a leave we asked for: a frame reloading itself also
          // fires pagehide/LEAVE, and must not be torn down mid-retry.
          if (room.leaving && room.leaveFinish) room.leaveFinish();
          return;
        }
      }
      function shellRoomOf(roomId) {
        return state.shell.rooms.get(normalizeRoomToken(roomId)) || null;
      }
      function shellLiveCount() {
        let n = 0;
        state.shell.rooms.forEach((room) => { if (room.live && !room.leaving) n++; });
        return n;
      }
      // Cap counts every registered frame, not only READY ones: four booting
      // frames already occupy the slots.
      function shellFrameCount() {
        let n = 0;
        state.shell.rooms.forEach(() => { n++; });
        return n;
      }
      function shellPost(room, msg) {
        if (!room || !room.iframe) return;
        try { room.iframe.contentWindow.postMessage(msg, window.location.origin); } catch (_) {}
      }
      // The child cannot hit-test overlays in the parent document. Mark the
      // frame synchronously, then notify it so uncovering retries pending reads.
      function shellPostReadCoverage(room) {
        if (!room || !room.iframe) return;
        const covered = els.signalConfigDialog.open || (isMobileConversation() && state.roomUi.mobilePane === 'nav');
        room.iframe.toggleAttribute('data-covered', covered);
        shellPost(room, { type: SHELL_MSG.COVERED, covered });
      }
      function shellSyncReadCoverage() {
        if (!shellActive()) return;
        state.shell.rooms.forEach((room) => shellPostReadCoverage(room));
      }
      function shellSyncVisibility() {
        state.shell.rooms.forEach((room) => {
          const visible = room.roomId === state.shell.visibleRoom;
          if (room.iframe) {
            const hidden = visible ? 'false' : 'true';
            if (room.iframe.getAttribute('aria-hidden') !== hidden) {
              const generation = Number(room.iframe.getAttribute('data-capture-generation')) || 0;
              room.iframe.setAttribute('data-capture-generation', String(generation + 1));
            }
            room.iframe.classList.toggle('is-visible', visible);
            room.iframe.setAttribute('aria-hidden', hidden);
          }
          shellPost(room, { type: SHELL_MSG.VISIBLE, visible });
          shellPostReadCoverage(room);
        });
        renderConversationIdentity();
      }
      function shellWriteOuterHash() {
        // The address describes the confirmed runtime frame, never the saved
        // preference table.  A second tab may delete or edit that table while
        // this tab keeps the iframe alive; serializing the stale preference
        // would either lose the room or point refresh at a different config.
        const room = shellRoomOf(state.shell.visibleRoom);
        const snapshot = room && state.shell.rooms.get(room.roomId) === room
          && room.runtimeSnapshot && room.runtimeSnapshot.epoch === room.epoch
          ? room.runtimeSnapshot : null;
        const target = snapshot ? formatRoomHash(snapshot)
          : window.location.pathname + window.location.search;
        // replaceState (not location.hash): switching rooms is not a
        // navigation, and must not re-enter enterMode/leaveCurrentRoom.
        try { history.replaceState(null, '', target); } catch (_) {}
      }
      function shellApplyTarget() {
        if (!shellActive()) return null;
        const room = shellRoomOf(state.shell.visibleRoom);
        if (!room || !room.live || room.leaving || !room.capability || !room.capability.apply) return null;
        return { room, epoch: room.epoch };
      }
      function shellApplySavedNodes(target) {
        if (!target || state.shell.visibleRoom !== target.room.roomId
          || state.shell.rooms.get(target.room.roomId) !== target.room || target.room.leaving) {
          return Promise.resolve({ ok: false, reason: 'switched' });
        }
        if (target.room.applyPending) return Promise.resolve({ ok: false, reason: 'busy' });
        const requestId = `apply-${++state.shell.nextApply}`;
        return new Promise((resolve) => {
          const pending = { requestId, epoch: target.epoch, resolve, timer: null };
          target.room.applyPending = pending;
          pending.timer = setTimeout(() => {
            if (target.room.applyPending !== pending) return;
            target.room.applyPending = null;
            resolve({ ok: false, reason: 'failed' });
          }, 15000);
          shellPost(target.room, { type: SHELL_MSG.APPLY_NODES, epoch: target.epoch, requestId });
        });
      }
      function shellShowRoom(roomId) {
        const room = shellRoomOf(roomId);
        if (!room) return;
        if (state.shell.visibleRoom && state.shell.visibleRoom !== room.roomId) {
          const previous = shellRoomOf(state.shell.visibleRoom);
          if (previous && previous.applyPending) shellResolveApply(previous, {
            requestId: previous.applyPending.requestId, epoch: previous.applyPending.epoch, ok: false, reason: 'switched',
          });
        }
        state.shell.visibleRoom = room.roomId;
        // An unsaved temporary room must remain joinable from landing with
        // its runtime config, rather than a stale picker's reconfiguration.
        if (!savedRoomEntry(room.roomId)) {
          state.signalMethod = room.runtimeSnapshot.signal;
          els.signalSelect.value = state.signalMethod;
        }
        room.unread = 0;
        els.landingView.classList.add('hidden');
        els.studioView.classList.remove('hidden');
        els.studioView.classList.add('shell-active');
        els.leaveRoomBtn.classList.remove('hidden');
        shellSyncVisibility();
        shellWriteOuterHash();
        // In the shell the room lives in an iframe: closing the nav overlay
        // must not hand focus to the parent's hidden chat pane.
        state.roomUi.mobilePane = 'chat';
        if (els.studioView) els.studioView.dataset.mobilePane = 'chat';
        syncMobileInert();
        renderConversationList();
        try {
          const frame = room.iframe && room.iframe.contentWindow;
          if (frame) frame.focus();
        } catch (_) {}
      }
      function shellCanJoinRoom(roomId) {
        if (shellRoomOf(roomId) || shellFrameCount() < MAX_LIVE_ROOMS) return true;
        showToast(t('shell.cap', { max: MAX_LIVE_ROOMS }), 'warn');
        return false;
      }
      function shellJoinRoom(roomId, config = null, replaces = null) {
        const id = normalizeRoomToken(roomId);
        const saved = config || savedRoomEntry(id);
        if (!saved || !shellActive()) return null;
        const existing = shellRoomOf(id);
        if (existing && !replaces) { shellShowRoom(id); return existing; }
        if (!replaces && !shellCanJoinRoom(id)) return null;
        const base = window.location.href.split('#')[0].split('?')[0];
        const iframe = document.createElement('iframe');
        iframe.className = 'room-frame';
        if (replaces) iframe.dataset.roomPending = '';
        else iframe.dataset.roomFrame = '';
        iframe.dataset.roomId = id;
        iframe.setAttribute('aria-hidden', 'true');
        iframe.title = shortRoomLabel(id);
        iframe.setAttribute('allow', 'camera; microphone; display-capture; autoplay; fullscreen');
        iframe.src = `${base}?${SHELL_EMBED_PARAM}=1${formatRoomHash({ ...saved, roomId: id })}`;
        const epoch = ++state.shell.nextEpoch;
        const room = {
          roomId: id, mode: saved.mode, signal: saved.signal, iframe,
          epoch, runtimeSnapshot: Object.freeze({ roomId: id, mode: saved.mode, signal: saved.signal, epoch }),
          capability: null, applyPending: null,
          live: false, unread: 0, preview: null, draft: false,
          leaving: false, leaveFinish: null, replaces,
        };
        iframe.addEventListener('load', () => {
          // Theme/language live in localStorage per origin; frames read them
          // at boot, and the storage event keeps later switches in sync.
          shellPost(room, { type: SHELL_MSG.SESSION, epoch: room.epoch });
          shellPost(room, { type: SHELL_MSG.VISIBLE, visible: !room.replaces && room.roomId === state.shell.visibleRoom });
          shellPostReadCoverage(room);
          try {
            const doc = iframe.contentDocument;
            if (doc) {
              const closeParentMenus = () => {
                hideConversationContextMenu(false);
                hideChatContextMenu(false);
              };
              doc.addEventListener('pointerdown', closeParentMenus, true);
              doc.addEventListener('touchstart', closeParentMenus, true);
            }
          } catch (_) {}
        });
        if (replaces) replaces.replacement = room;
        else state.shell.rooms.set(id, room);
        els.roomFrameHost.appendChild(iframe);
        shellWatchReady(room);
        if (!replaces) shellShowRoom(id);
        return room;
      }
      function shellCancelReplacements() {
        state.shell.rooms.forEach((room) => {
          const pending = room.replacement;
          if (!pending) return;
          room.replacement = null;
          clearTimeout(pending.readyTimer);
          shellPost(pending, { type: SHELL_MSG.LEAVE });
          pending.iframe.remove();
        });
      }
      function shellCommitReplacement(room) {
        const previous = room.replaces;
        if (state.shell.rooms.get(room.roomId) !== previous || previous.leaving) return;
        previous.replacement = null;
        clearTimeout(previous.readyTimer);
        room.replaces = null;
        room.iframe.removeAttribute('data-room-pending');
        room.iframe.dataset.roomFrame = '';
        previous.iframe.removeAttribute('data-room-frame');
        previous.iframe.classList.remove('is-visible');
        previous.iframe.setAttribute('aria-hidden', 'true');
        state.shell.rooms.set(room.roomId, room);
        // Retire only the replaced engine. Give its graceful leave/history
        // flush the same bounded window as an ordinary independent leave.
        shellPost(previous, { type: SHELL_MSG.LEAVE });
        setTimeout(() => previous.iframe.remove(), 1500);
        mutateSavedRooms((list) => {
          const entry = list.find((r) => r.roomId === room.roomId);
          return [{ ...entry, roomId: room.roomId, mode: room.mode, signal: room.signal, ts: entry ? entry.ts : Date.now() },
            ...list.filter((r) => r.roomId !== room.roomId)];
        });
        shellShowRoom(room.roomId);
      }
      // Ends ONE room's session but keeps its saved row (offline, rejoinable).
      // The frame leaves gracefully (announces to peers, flushes history);
      // the iframe is removed on its ack or after a bounded timeout.
      function shellLeaveRoom(roomId) {
        const room = shellRoomOf(roomId);
        if (conversationMenuRoomId === normalizeRoomToken(roomId)) hideConversationContextMenu(false);
        cancelConversationLongPress();
        if (!room || room.leaving) return;
        shellCancelReplacements();
        const finish = () => {
          // Idempotent: an ack and the timeout may both fire, and a room may
          // already be gone.
          if (state.shell.rooms.get(room.roomId) !== room) return;
          clearTimeout(room.leaveTimer);
          room.leaveTimer = null;
          state.shell.rooms.delete(room.roomId);
          pruneMutedRooms();
          room.preview = null;
          room.draft = false;
          try { room.iframe.remove(); } catch (_) {}
          if (state.shell.visibleRoom === room.roomId) {
            const next = Array.from(state.shell.rooms.values()).find((r) => r.live && !r.leaving) || null;
            state.shell.visibleRoom = next ? next.roomId : '';
            // The outer URL must never keep naming a room we just left:
            // otherwise a refresh would auto-rejoin it.
            shellWriteOuterHash();
            if (next) shellShowRoom(next.roomId);
            else if (state.shell.rooms.size) shellSyncVisibility();
            else enterMode('home', '');
            renderConversationList();
            return;
          }
          shellSyncVisibility();
        };
        room.leaving = true;
        room.leaveFinish = finish;
        if (!room.live) {
          // Never-ready frame: nothing to announce; drop it now.
          finish();
          return;
        }
        shellPost(room, { type: SHELL_MSG.LEAVE });
        // Bounded fallback when the frame never acks (dead/hung frame).
        room.leaveTimer = setTimeout(finish, 1500);
        renderConversationList();
      }
      // A frame that never posts READY (crash, CSP, bad script) must not stay
      // a silently dead visible room: mark it failed and let the user retry
      // or leave it.
      function shellWatchReady(room) {
        clearTimeout(room.readyTimer);
        room.readyTimer = setTimeout(() => {
          if (room.live) return;
          if (room.replaces) {
            if (room.replaces.replacement !== room) return;
            room.replaces.replacement = null;
            shellPost(room, { type: SHELL_MSG.LEAVE });
            room.iframe.remove();
            showToast(t('shell.frameFailed', { room: shortRoomLabel(room.roomId) }), 'err');
            return;
          }
          if (state.shell.rooms.get(room.roomId) !== room) return;
          room.failed = true;
          showToast(t('shell.frameFailed', { room: shortRoomLabel(room.roomId) }), 'err');
          renderConversationList();
        }, 20000);
      }
      // Frame side: announce readiness once the room engine is set up, post the
      // unread count as records arrive, and validate parent messages by shape.
      function embedAnnounceReady() {
        if (!embedFramed) return;
        embedPost(SHELL_MSG.READY, { roomId: state.roomId, mode: state.mode, signal: state.signalMethod });
        // SESSION can arrive while local initialization is pending. Re-send
        // after READY, which resets the parent's capability snapshot.
        embedAnnounceCapability();
      }
      // Closing every room when the route becomes a direct page (OBS clean or
      // home via hash): each frame gets the graceful LEAVE first, and the
      // registry is dropped immediately so the direct session can start.
      // The frames' own leave announces to peers and snapshots history.
      function shellCloseAllRooms() {
        shellCancelReplacements();
        hideConversationContextMenu(false);
        cancelConversationLongPress();
        state.shell.rooms.forEach((room) => {
          room.iframe.setAttribute('aria-hidden', 'true');
          shellPost(room, { type: SHELL_MSG.LEAVE });
          setTimeout(() => { try { room.iframe.remove(); } catch (_) {} }, 1200);
        });
        state.shell.rooms.clear();
        state.shell.visibleRoom = '';
        pruneMutedRooms();
        els.studioView.classList.remove('shell-active');
      }
      // Outer room route in the shell: join (if offline) and switch. The
      // frame engine owns everything inside the room; the parent keeps the
      // saved list, visibility, unread and lifecycle.
      function enterShellRoute(mode, roomId, signal) {
        const id = normalizeRoomToken(roomId) || generateMnemonicToken(10);
        // Refuse a new session before changing saved preferences or the view.
        // An existing frame remains selectable even when all slots are full.
        if (!shellCanJoinRoom(id)) {
          shellWriteOuterHash();
          return;
        }
        const existing = shellRoomOf(id);
        const config = { mode, signal: SIGNAL_METHODS.includes(signal) ? signal : 'tracker' };
        if (existing && (existing.mode !== config.mode || existing.signal !== config.signal)) {
          shellEnsureRoom(id, config);
          return;
        }
        let entry = savedRoomEntry(id);
        if (!entry) {
          mutateSavedRooms((list) => [
            { roomId: id, ...config, ts: Date.now() },
            ...list.filter((r) => r.roomId !== id),
          ]);
          // A full pinned list deliberately evicts this new entry. It may
          // still be joined for this visit, but must remain unsaved.
          entry = savedRoomEntry(id);
        } else {
          const nextMode = config.mode;
          const nextSignal = config.signal;
          if (nextMode !== entry.mode || nextSignal !== entry.signal) {
            const keepTs = entry.ts;
            mutateSavedRooms((list) => list.map((r) => r.roomId === id
              ? { ...r, mode: nextMode, signal: nextSignal, ts: keepTs } : r));
            // Use the committed entry below; the old object still has the
            // route metadata from before this navigation.
            entry = savedRoomEntry(id);
          }
        }
        els.landingView.classList.add('hidden');
        els.studioView.classList.remove('hidden');
        els.leaveRoomBtn.classList.remove('hidden');
        els.p2pErrorOverlay.classList.add('hidden');
        document.body.classList.remove('obs-clean');
        els.exitCleanBtn.classList.add('hidden');
        setDetailsOpen(false);
        // Keep the saved entry's mode/signal in sync with the route as read.
        if (!shellEnsureRoom(id, entry || config)) {
          // Capped: keep the current view; the route's hash is not adopted.
          shellWriteOuterHash();
          return;
        }
        renderConversationIdentity();
      }
      // ---------- embed frame side (runs inside ?embed=1) ----------
      // The frame is one room's whole engine. It reports readiness/unread and
      // obeys visibility/leave from the shell; it never touches the saved
      // list or the outer URL.
      function embedPost(type, payload = {}) {
        if (!embedFramed) return;
        try { window.parent.postMessage({ type, ...payload }, window.location.origin); } catch (_) {}
      }
      function embedCanApplyNodes() {
        return state.mode !== 'home' && state.signalMethod !== 'manual' && !!state.roomId;
      }
      function embedAnnounceCapability() {
        if (state.roomUi.shellEpoch === null) return;
        embedPost(SHELL_MSG.CAPABILITY, {
          roomId: state.roomId, epoch: state.roomUi.shellEpoch, apply: embedCanApplyNodes(),
        });
      }
      async function embedApplyNodes(data) {
        const epoch = state.roomUi.shellEpoch;
        const fail = (reason) => embedPost(SHELL_MSG.APPLY_RESULT, {
          epoch: data.epoch, requestId: data.requestId, ok: false, reason,
        });
        if (epoch === null || data.epoch !== epoch) return fail('stale');
        if (!state.roomUi.shellVisible) return fail('switched');
        if (!embedCanApplyNodes()) return fail('unsupported');
        if (state.roomUi.shellApplyPending) return fail('busy');
        state.roomUi.shellApplyPending = data.requestId;
        try {
          await restartSelectedSignaling({ keepEstablished: true });
          embedPost(SHELL_MSG.APPLY_RESULT, {
            epoch, requestId: data.requestId, ok: true, reason: 'applied',
          });
        } catch (_) {
          fail('failed');
        } finally {
          if (state.roomUi.shellApplyPending === data.requestId) state.roomUi.shellApplyPending = null;
        }
      }
      function embedOnMessage(ev) {
        if (!embedFramed) return;
        if (ev.source !== window.parent || ev.origin !== window.location.origin) return;
        const data = ev.data;
        if (!isRoomCommand(data)) return;
        if (data.type === SHELL_MSG.SESSION) {
          state.roomUi.shellEpoch = data.epoch;
          embedAnnounceCapability();
          return;
        }
        if (data.type === SHELL_MSG.APPLY_NODES) {
          embedApplyNodes(data);
          return;
        }
        if (data.type === SHELL_MSG.VISIBLE) {
          const visible = data.visible;
          // Visibility only changes what this room SHOWS/PLAYS. The room stays
          // connected either way: no leave, no signaling restart.
          const visibilityChanged = state.roomUi.shellVisible !== visible;
          state.roomUi.shellVisible = visible;
          if (visibilityChanged && !visible) invalidatePendingCaptureRequests();
          if (!visible) resetChatSwipe();
          if (visible) {
            // Read on switch: the badge is the parent's, the count is ours.
            state.roomUi.shellUnread = 0;
            embedPost(SHELL_MSG.UNREAD, { count: 0 });
            // Returning to the room: the pending unread boundary becomes
            // the shown divider and is cleared as pending.
            if (state.roomUi.chatUnreadPending) {
              state.roomUi.chatUnreadShown = state.roomUi.chatUnreadPending;
              state.roomUi.chatUnreadPending = null;
            }
            renderChatMessages();
            const unreadEl = els.chatList && els.chatList.querySelector('.chat-unread-divider');
            if (unreadEl && state.roomUi.chatUnreadShown) {
              // Land on the first unread instead of skipping many unread.
              els.chatList.scrollTop = Math.max(0, unreadEl.offsetTop - 8 - els.chatList.clientHeight * 0.25) || unreadEl.offsetTop;
            } else scrollChatToLatest();
          } else {
            resetChatScrollUI();
            state.roomUi.chatUnreadShown = null;
            // Hidden by a room switch: no menu (or stale actions) may linger.
            if (typeof hideChatContextMenu === 'function') hideChatContextMenu(false);
          }
          applyShellMediaPolicy();
          updateChatJump();
          return;
        }
        if (data.type === SHELL_MSG.COVERED) {
          // Parent's mobile sidebar overlays this frame: the room is active
          // but not readable until the parent clears the cover.
          chatReadShellCovered = data.covered;
          scheduleChatReadRefresh();
          return;
        }
        if (data.type === SHELL_MSG.READ) {
          // Mark-read acknowledgement from the parent: clear accumulated
          // background unread and any divider already laid into the hidden
          // DOM, so reentry has no stale unread boundary.
          state.roomUi.shellUnread = 0;
          state.roomUi.chatUnreadPending = null;
          state.roomUi.chatUnreadShown = null;
          if (els.chatList) els.chatList.querySelectorAll('.chat-unread-divider').forEach((el) => el.remove());
          if (state.roomUi.shellVisible) {
            state.roomUi.unread = 0;
            updateChatJump();
          }
          // Explicit shell action: the user marked this room read even though
          // it may stay hidden; pending live messages are read-ACKed now.
          flushChatRead(true);
          return;
        }
        if (data.type === SHELL_MSG.LEAVE) {
          // Graceful independent leave: announce to peers, then ack only after
          // the queued history write settles, so removing the frame cannot
          // lose the last debounced records. The ack is still sent on failure
          // (the UI reports storage failures; the frame must not hang).
          Promise.resolve(leaveCurrentRoom(true)).catch(() => {}).finally(() => embedPost(SHELL_MSG.LEAVE));
        }
      }
      // Background rooms stay CONNECTED but must not play remote media: both
      // video tiles and voice <audio> are muted while hidden and restored
      // when shown. Newly arriving tracks go through the same helpers, so the
      // policy holds for tracks that arrive later, not only at switch time.
      function applyEmbedVisibility() {
        const visible = state.roomUi.shellVisible;
        els.videoGrid.querySelectorAll('.video-tile').forEach((tile) => {
          const v = tile.querySelector('video');
          applyTileMutePolicy(tile, v);
          if (visible && v) v.play().catch(() => {});
        });
        document.querySelectorAll('#voiceAudioWrap audio').forEach((a) => {
          a.muted = !visible;
          if (visible) a.play().catch(() => {});
        });
      }
      function embedCountUnread() {
        if (!embedMode || state.roomUi.shellVisible) return;
        state.roomUi.shellUnread++;
        embedPost(SHELL_MSG.UNREAD, { count: state.roomUi.shellUnread });
      }
      function shellShowHome() {
        // The parent normally owns only registered frames. A direct OBS
        // engine still owns state.mode after its clean layout is dismissed;
        // returning home must leave that engine, not hide it as a shell room.
        if (state.mode !== 'home') leaveCurrentRoom(false);
        shellCancelReplacements();
        document.body.classList.remove('obs-clean');
        els.landingView.classList.remove('hidden');
        els.studioView.classList.add('hidden');
        els.leaveRoomBtn.classList.add('hidden');
        setGlobalStatus('status.ready', '');
        els.trackerStatusCard.classList.remove('hidden');
        els.signalStatusCard.classList.add('hidden');
        els.manualPanel.classList.add('hidden');
        setDetailsOpen(false);
        if (state.shell.visibleRoom) {
          const previous = shellRoomOf(state.shell.visibleRoom);
          if (previous && previous.applyPending) shellResolveApply(previous, {
            requestId: previous.applyPending.requestId, epoch: previous.applyPending.epoch, ok: false, reason: 'switched',
          });
        }
        state.shell.visibleRoom = '';
        syncPanelApplyRow();
        shellSyncVisibility();
        try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch (_) {}
      }

      // Compact sidebar row helpers. Avatars are one initial plus a theme-aware
      // tone; times stay short (today: HH:MM, otherwise month/day).
      function conversationAvatarTone(roomId) {
        let sum = 0;
        for (const ch of String(roomId || '')) sum = (sum + ch.codePointAt(0)) % 6;
        return sum;
      }
      function conversationAvatarInitial(roomId) {
        return Array.from(shortRoomLabel(roomId))[0] || '·';
      }
      function formatConversationTime(ts) {
        if (!ts) return '';
        const d = new Date(ts);
        if (!Number.isFinite(d.getTime())) return '';
        try {
          const now = new Date();
          const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
          return new Intl.DateTimeFormat(window.VDonzI18n.getLanguage(),
            sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric' }).format(d);
        } catch (_) { return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
      }
      function conversationPreviewText(room) {
        return room && room.preview && room.preview.text ? room.preview.text : '';
      }
      // Saved rows PLUS every running frame, even one no longer in saved
      // storage (removed elsewhere or beyond the cap): live rooms stay
      // reachable from the sidebar.
      function conversationEntries() {
        const entries = state.roomUi.recentRooms.slice();
        if (!shellActive()) return orderPinnedFirst(entries);
        const seen = new Set(entries.map((r) => r.roomId));
        state.shell.rooms.forEach((room, id) => {
          if (room.leaving || seen.has(id)) return;
          entries.push({ roomId: id, mode: room.mode || 'file', signal: room.signal || '', ts: 0 });
        });
        // Stable pinned-first: pinned rooms lead in stored order; live-but-
        // unsaved rooms (never pinned) stay after unpinned saved rooms.
        return orderPinnedFirst(entries);
      }
      const ROOM_FILTERS = ['all', 'unread', 'pinned', 'drafts'];
      function roomFilterValue() {
        return ROOM_FILTERS.includes(state.roomUi.roomFilter) ? state.roomUi.roomFilter : 'all';
      }
      // One predicate per tab, reading the same shell records the rows render
      // from (unread count posted by the frame, live draft boolean). Drafts
      // require a live frame, matching the row's draft marker rule.
      function matchesRoomFilter(entry, filter) {
        if (!filter || filter === 'all') return true;
        if (filter === 'pinned') return entry.pinned === true;
        const room = shellActive() ? shellRoomOf(entry.roomId) : null;
        if (!room) return false;
        if (filter === 'unread') return (room.unread || 0) > 0;
        if (filter === 'drafts') return room.draft === true && !room.leaving;
        return true;
      }
      // Tabs mirror the filter + derive the Unread count (rooms, not
      // messages) from the same entries the list renders, so panel and
      // rows can never disagree. Called from every list render, which is
      // also where unread/draft/pin changes land — live updates for free.
      function syncConversationFilterBar(entries) {
        const bar = els.conversationFilterBar;
        if (!bar) return;
        const active = roomFilterValue();
        bar.querySelectorAll('[data-room-filter]').forEach((tab) => {
          tab.setAttribute('aria-pressed', tab.dataset.roomFilter === active ? 'true' : 'false');
        });
        const countEl = bar.querySelector('[data-filter-count="unread"]');
        if (countEl) {
          let n = 0;
          for (const e of entries || []) { if (matchesRoomFilter(e, 'unread')) n++; }
          countEl.textContent = n > 0 ? String(n) : '';
          countEl.classList.toggle('hidden', n <= 0);
          const tab = bar.querySelector('[data-room-filter="unread"]');
          if (tab) tab.setAttribute('aria-label', t('conversation.filter.unread.aria', { n }));
        }
      }
      // Matches the FULL room id (not the shortened label) and the preview.
      function matchesConversationSearch(entry, query) {
        if (!query) return true;
        if (String(entry.roomId).includes(query)) return true;
        const room = shellActive() ? shellRoomOf(entry.roomId) : null;
        const preview = conversationPreviewText(room).toLowerCase();
        return !!preview && preview.includes(query);
      }
      function renderConversationList() {
        const list = els.conversationList;
        if (!list) return;
        // Status refreshes rebuild this list; never drop the user's focus.
        // Capture the row id + exact action before the rebuild; restore by
        // matching dataset values, never by interpolating a raw id into CSS.
        const focused = document.activeElement && list.contains(document.activeElement)
          ? document.activeElement : null;
        const focusRowId = focused ? (focused.closest('.conversation-row')?.dataset.roomId || '') : '';
        const focusAction = !focused ? '' : focused.hasAttribute('data-pin-room-id') ? 'pin'
          : focused.hasAttribute('data-mute-room-id') ? 'mute'
          : focused.hasAttribute('data-leave-room-id') ? 'leave'
          : focused.hasAttribute('data-remove-room-id') ? 'remove'
          : focused.classList.contains('conversation-item') ? 'open' : '';
        list.replaceChildren();
        const entries = conversationEntries();
        syncConversationFilterBar(entries);
        const query = String(state.roomUi.searchQuery || '').trim().toLowerCase();
        const filter = roomFilterValue();
        if (!entries.length) {
          const empty = document.createElement('div');
          empty.className = 'conversation-empty';
          empty.textContent = t('conversation.empty');
          list.appendChild(empty);
          syncConversationMenuToRow();
          return;
        }
        // Filter narrows the pinned-first order; it never reorders.
        const shown = entries.filter((entry) =>
          matchesRoomFilter(entry, filter) && matchesConversationSearch(entry, query));
        if (!shown.length) {
          const none = document.createElement('div');
          none.className = 'conversation-empty conversation-filter-empty';
          const label = document.createElement('span');
          label.textContent = t('conversation.search.empty');
          const clear = document.createElement('button');
          clear.type = 'button';
          clear.className = 'conversation-filter-clear';
          clear.dataset.clearRoomFilter = '';
          clear.textContent = t('conversation.filter.clear');
          none.appendChild(label);
          none.appendChild(document.createTextNode(' '));
          none.appendChild(clear);
          list.appendChild(none);
          syncConversationMenuToRow();
          return;
        }
        shown.forEach((entry) => {
          // One row per SAVED room. data-live reflects a running frame; the
          // inner button is aria-current only for the VISIBLE room. Clicking a
          // row joins it (if offline) and switches; live rooms keep running.
          const room = shellActive() ? shellRoomOf(entry.roomId) : null;
          const live = !!(room && room.live && !room.leaving);
          const muted = isRoomMuted(entry.roomId);
          const current = embedMode
            ? entry.roomId === state.roomId && entry.mode === state.mode
            : entry.roomId === state.shell.visibleRoom;
          const row = document.createElement('div');
          row.className = 'conversation-row';
          row.dataset.roomId = entry.roomId;
          row.dataset.mode = entry.mode;
          row.dataset.signal = entry.signal || '';
          row.dataset.live = live ? 'true' : 'false';
          row.dataset.unread = room && room.unread > 0 ? String(room.unread) : '';
          row.dataset.draft = room && room.draft ? 'true' : 'false';
          row.dataset.pinned = entry.pinned === true ? 'true' : 'false';
          row.dataset.muted = muted ? 'true' : 'false';
          row.dataset.preview = conversationPreviewText(room);
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'conversation-item';
          item.setAttribute('aria-current', current ? 'true' : 'false');
          item.dataset.roomId = entry.roomId;
          item.dataset.mode = entry.mode;
          item.dataset.signal = entry.signal || '';
          const avatar = document.createElement('span');
          avatar.className = 'conversation-avatar';
          avatar.dataset.tone = String(conversationAvatarTone(entry.roomId));
          avatar.setAttribute('aria-hidden', 'true');
          avatar.textContent = Array.from(shortRoomLabel(entry.roomId))[0] || '·';
          const body = document.createElement('span');
          body.className = 'conversation-item-body';
          const top = document.createElement('span');
          top.className = 'conversation-item-top';
          const label = document.createElement('span');
          label.className = 'conversation-item-label';
          label.textContent = shortRoomLabel(entry.roomId);
          const meta = document.createElement('span');
          meta.className = 'conversation-item-meta';
          const modeEl = document.createElement('span');
          modeEl.className = 'conversation-item-mode';
          modeEl.textContent = modeLabel(entry.mode);
          meta.appendChild(modeEl);
          const timeEl = document.createElement('span');
          timeEl.className = 'conversation-item-time';
          timeEl.textContent = formatConversationTime((room && room.preview && room.preview.ts) || entry.ts);
          if (timeEl.textContent) meta.appendChild(timeEl);
          top.appendChild(label); top.appendChild(meta);
          if (room && room.unread > 0) {
            if (muted) {
              const dot = document.createElement('span');
              dot.className = 'conversation-muted-dot';
              dot.setAttribute('aria-label', t('conversation.unread.aria', { n: room.unread }));
              top.appendChild(dot);
            } else {
              const badge = document.createElement('span');
              badge.className = 'conversation-unread';
              badge.textContent = String(room.unread);
              badge.setAttribute('aria-label', t('conversation.unread.aria', { n: room.unread }));
              top.appendChild(badge);
            }
          }
          const sub = document.createElement('span');
          sub.className = 'conversation-item-sub';
          // Latest running frame preview first; else the short real identity.
          // The full key lives in title (and the room identity block).
          const preview = conversationPreviewText(room);
          // A live draft marker replaces the preview line only; the stored
          // preview itself is untouched and returns when the draft clears.
          if (room && room.draft && live) {
            const draftEl = document.createElement('span');
            draftEl.className = 'conversation-draft';
            draftEl.textContent = t('conversation.draft');
            sub.textContent = '';
            sub.appendChild(draftEl);
            if (preview) sub.appendChild(document.createTextNode(' · ' + preview));
          } else {
            sub.textContent = preview || (current
              ? t('conversation.current')
              : live ? t('conversation.live') : t('conversation.offline'));
          }
          item.title = entry.roomId;
          body.appendChild(top); body.appendChild(sub);
          item.appendChild(avatar); item.appendChild(body);
          const actions = document.createElement('div');
          actions.className = 'conversation-row-actions';
          if (live || (room && !room.leaving)) {
            // A failed/booting frame can also be left without deleting the
            // saved room; only the × removes the entry.
            const leave = document.createElement('button');
            leave.type = 'button';
            leave.className = 'conversation-row-btn';
            leave.dataset.leaveRoomId = entry.roomId;
            leave.setAttribute('aria-label', t('conversation.leaveRoom.aria', { room: shortRoomLabel(entry.roomId) }));
            leave.title = t('conversation.leaveRoom');
            leave.textContent = '⏻';
            actions.appendChild(leave);
          }
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'conversation-row-btn';
          remove.dataset.removeRoomId = entry.roomId;
          remove.setAttribute('aria-label', t('saved.remove') + ' ' + shortRoomLabel(entry.roomId));
          remove.title = t('saved.remove');
          remove.textContent = '×';
          actions.appendChild(remove);
          row.appendChild(item);
          if (shellActive()) {
            // Pin + mute share one stacked state column between the item and
            // its action rail so neither icon eats the room label.
            const stateWrap = document.createElement('div');
            stateWrap.className = 'conversation-row-state';
            const pin = document.createElement('button');
            pin.type = 'button';
            pin.className = 'conversation-row-btn conversation-pin-btn';
            pin.dataset.pinRoomId = entry.roomId;
            const isPinned = entry.pinned === true;
            pin.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
            pin.setAttribute('aria-label', t(isPinned ? 'conversation.pin.remove.aria' : 'conversation.pin.add.aria', { room: shortRoomLabel(entry.roomId) }));
            pin.title = t(isPinned ? 'conversation.pin.remove' : 'conversation.pin.add');
            pin.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 17v5"/><path d="M9 3h6l1 7 3 3H5l3-3z"/></svg>';
            const mute = document.createElement('button');
            mute.type = 'button';
            mute.className = 'conversation-row-btn conversation-mute-btn';
            mute.dataset.muteRoomId = entry.roomId;
            mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
            mute.setAttribute('aria-label', t(muted ? 'conversation.menu.unmute' : 'conversation.menu.mute') + ' ' + shortRoomLabel(entry.roomId));
            mute.title = t(muted ? 'conversation.menu.unmute' : 'conversation.menu.mute');
            mute.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M11 5 6 9H2v6h4l5 4z"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
            stateWrap.appendChild(pin);
            stateWrap.appendChild(mute);
            row.appendChild(stateWrap);
            row.appendChild(actions);
          }
          list.appendChild(row);
        });
        if (focusRowId && focusAction) {
          const row = Array.from(list.querySelectorAll('.conversation-row'))
            .find((el) => el.dataset.roomId === focusRowId);
          const target = row && (focusAction === 'pin'
            ? row.querySelector('[data-pin-room-id]')
            : focusAction === 'mute'
            ? row.querySelector('[data-mute-room-id]')
            : focusAction === 'leave'
            ? row.querySelector('[data-leave-room-id]')
            : focusAction === 'remove'
              ? row.querySelector('[data-remove-room-id]')
              : row.querySelector('.conversation-item'));
          if (target) target.focus({ preventScroll: true });
        }
        syncConversationMenuToRow();
      }
      function renderConversationIdentity() {
        // Shell: identity is the VISIBLE frame's room. The parent itself never
        // joins a room, so state.roomId stays empty there.
        const shellRoom = shellActive() && state.shell.visibleRoom ? state.shell.visibleRoom : '';
        const shownRoom = shellRoom || state.roomId;
        if (els.conversationTitle) els.conversationTitle.textContent = shortRoomLabel(shownRoom);
        if (els.conversationSubtitle) {
          els.conversationSubtitle.textContent = shellRoom
            ? t('conversation.liveCount', { n: shellLiveCount() })
            : state.mode === 'home' ? ''
              : modeLabel(state.mode) + ' · ' + t('conversation.online', { n: onlineMemberCount() });
        }
        if (els.roomIdentityValue) {
          els.roomIdentityValue.textContent = shownRoom || '';
          els.roomIdentityValue.title = shownRoom || '';
        }
        if (els.conversationTitle) els.conversationTitle.title = shownRoom || '';
        // Avatar + full profile hero share the visible room identity. Home
        // clears both so a previous room never lingers behind the landing.
        const identityRoom = shownRoom && state.mode !== 'home' ? shownRoom : '';
        if (els.conversationAvatar) {
          els.conversationAvatar.textContent = identityRoom ? conversationAvatarInitial(identityRoom) : '';
          if (identityRoom) els.conversationAvatar.dataset.tone = String(conversationAvatarTone(identityRoom));
          else els.conversationAvatar.removeAttribute('data-tone');
        }
        if (els.roomDetailsAvatar) {
          els.roomDetailsAvatar.textContent = identityRoom ? conversationAvatarInitial(identityRoom) : '';
          if (identityRoom) els.roomDetailsAvatar.dataset.tone = String(conversationAvatarTone(identityRoom));
          else els.roomDetailsAvatar.removeAttribute('data-tone');
        }
        if (els.roomDetailsName) {
          els.roomDetailsName.textContent = identityRoom;
          els.roomDetailsName.title = identityRoom;
        }
        if (els.roomDetailsSubtitle) {
          els.roomDetailsSubtitle.textContent = identityRoom
            ? t('conversation.online', { n: onlineMemberCount() })
            : '';
        }
        renderConversationList();
      }
      function renderRoomMembers() {
        const list = els.roomMemberList;
        if (!list) return;
        list.replaceChildren();
        const connected = openCtrlSessions();
        const selfShortId = shortPeerId(state.peerId);
        const rows = [{
          id: state.peerId || '',
          name: state.displayName || t('conversation.member.self'),
          initialSeed: state.displayName || selfShortId,
          shortId: selfShortId,
          self: true,
          voice: voiceStateValue(),
        }];
        connected.forEach((session) => {
          const shortId = shortPeerId(session.remotePeerId);
          rows.push({
            id: session.remotePeerId || '',
            name: session.remoteDisplayName || ('…' + shortId),
            initialSeed: session.remoteDisplayName || shortId,
            shortId,
            self: false,
            bridge: session.bridge,
            voice: session.remoteVoiceState || 'off',
          });
        });
        rows.forEach((row) => {
          const el = document.createElement('div');
          el.className = 'room-member';
          el.dataset.peerId = row.id;
          el.dataset.connection = row.self ? 'self' : row.bridge ? 'bridge' : 'direct';
          if (row.bridge) el.dataset.bridgeVia = row.bridge.via;
          const avatar = document.createElement('span');
          avatar.className = 'conversation-avatar room-member-avatar';
          avatar.setAttribute('aria-hidden', 'true');
          avatar.textContent = Array.from(String(row.initialSeed || '').trim())[0] || '·';
          avatar.dataset.tone = String(conversationAvatarTone(row.id || row.shortId || row.name));
          const body = document.createElement('div');
          body.className = 'room-member-body';
          const name = document.createElement('span');
          name.className = 'room-member-name';
          name.textContent = row.name;
          const tags = document.createElement('span');
          tags.className = 'room-member-tags';
          if (row.self) {
            const selfTag = document.createElement('span');
            selfTag.textContent = t('conversation.member.self');
            tags.appendChild(selfTag);
          }
          if (row.shortId) {
            const uTag = document.createElement('span');
            uTag.textContent = `${t('peer.uuid.label')}: ${row.shortId}`;
            tags.appendChild(uTag);
          }
          if (row.bridge) {
            const routeTag = document.createElement('span');
            routeTag.textContent = t('peer.bridge', { id: shortPeerId(row.bridge.via) });
            tags.appendChild(routeTag);
          }
          if (row.voice === 'live' || row.voice === 'muted') {
            const v = document.createElement('span');
            v.textContent = t(row.voice === 'live' ? 'conversation.member.voice.live' : 'conversation.member.voice.muted');
            tags.appendChild(v);
          }
          body.appendChild(name); body.appendChild(tags);
          el.appendChild(avatar); el.appendChild(body);
          list.appendChild(el);
        });
        if (!connected.length) {
          const hint = document.createElement('div');
          hint.className = 'conversation-empty';
          hint.textContent = t('conversation.members.empty');
          list.appendChild(hint);
        }
        if (els.roomVoiceSummary) {
          els.roomVoiceSummary.textContent = t(voiceStatusKey(voiceConnectionState()));
        }
      }
      // ---------- room details: shared content (files + links; local view) ----------
      const ROOM_SHARED_PAGE_SIZE = 50;
      const roomSharedUrlCache = new WeakMap();
      function roomSharedFileExtension(name) {
        const base = String(name || '');
        const dot = base.lastIndexOf('.');
        if (dot <= 0 || dot === base.length - 1) return '';
        return base.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase();
      }
      function roomSharedCountChar(text, ch) {
        let n = 0;
        for (let i = 0; i < text.length; i++) if (text[i] === ch) n++;
        return n;
      }
      function roomSharedTrimUrl(raw) {
        let url = String(raw || '').trim();
        const trailing = /[.,!?;:'"，。！？；：、）】》]+$/u;
        for (;;) {
          const before = url;
          url = url.replace(trailing, '');
          const last = url[url.length - 1];
          if (last === ')' && roomSharedCountChar(url, ')') > roomSharedCountChar(url, '(')) {
            url = url.slice(0, -1);
          } else if (last === ']' && roomSharedCountChar(url, ']') > roomSharedCountChar(url, '[')) {
            url = url.slice(0, -1);
          } else if (last === '}' && roomSharedCountChar(url, '}') > roomSharedCountChar(url, '{')) {
            url = url.slice(0, -1);
          }
          if (url === before) break;
        }
        return url;
      }
      function roomSharedLinksFromText(text) {
        if (typeof text !== 'string' || !text) return [];
        const out = [];
        const re = /https?:\/\/[^\s<>"'`]+/gi;
        let m;
        while ((m = re.exec(text)) !== null) {
          const raw = roomSharedTrimUrl(m[0]);
          if (!raw) continue;
          try {
            const parsed = new URL(raw);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
            if (parsed.username || parsed.password) continue;
            if (/^https?:\/\/[^/?#]*@/i.test(raw)) continue;
            if (!parsed.hostname) continue;
            out.push(raw);
          } catch (_) {}
        }
        return out;
      }
      function roomSharedLinksFromRecord(rec) {
        if (!rec || typeof rec !== 'object' || typeof rec.text !== 'string' || !rec.text) return [];
        const cached = roomSharedUrlCache.get(rec);
        if (cached && cached.text === rec.text) return cached.urls;
        const urls = roomSharedLinksFromText(rec.text);
        roomSharedUrlCache.set(rec, { text: rec.text, urls });
        return urls;
      }
      function roomSharedTimeLabel(ts) {
        const d = new Date(Number(ts) || 0);
        if (!Number.isFinite(d.getTime()) || d.getTime() <= 0) return '';
        try {
          return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        } catch (_) { return d.toLocaleString(); }
      }
      function roomSharedWalk(onFile, onLink) {
        const records = state.chatRecords;
        let total = 0;
        for (let i = records.length - 1; i >= 0; i--) {
          const rec = records[i];
          if (!rec || typeof rec.id !== 'string') continue;
          if (rec.kind === 'file' && rec.file && rec.file.name) {
            total++;
            if (onFile) onFile(rec, rec.file);
          }
          const urls = roomSharedLinksFromRecord(rec);
          for (let j = 0; j < urls.length; j++) {
            total++;
            if (onLink) onLink(rec, urls[j]);
          }
        }
        return total;
      }
      function roomSharedTotalCount() {
        return roomSharedWalk();
      }
      function roomSharedItemMatches(rec, label, query) {
        if (!query) return true;
        const hay = [
          label,
          chatRecordAuthorName(rec),
          rec.name || '',
          rec.fromShort || '',
        ].join('\n').toLowerCase();
        return hay.includes(query);
      }
      function roomSharedItemMeta(item) {
        const parts = [];
        if (item.kind === 'file') parts.push(formatBytes(item.size));
        const sender = chatRecordAuthorName(item.rec);
        if (sender) parts.push(sender);
        const time = roomSharedTimeLabel(item.rec.ts);
        if (time) parts.push(time);
        return parts.join(' · ');
      }
      function roomSharedRow(item) {
        const row = document.createElement('div');
        row.className = 'shared-row';
        row.dataset.sharedKind = item.kind;
        const jump = document.createElement('button');
        jump.type = 'button';
        jump.className = 'shared-jump';
        jump.dataset.sharedId = item.id;
        jump.setAttribute('aria-label', t('shared.jump.aria', { name: item.kind === 'file' ? item.name : item.url }));
        const icon = document.createElement('span');
        icon.className = 'shared-icon' + (item.kind === 'link' ? ' is-link' : '');
        icon.textContent = item.kind === 'link' ? '🔗' : (roomSharedFileExtension(item.name) || 'FILE');
        const info = document.createElement('span');
        info.className = 'shared-info';
        const name = document.createElement('span');
        name.className = 'shared-name';
        name.textContent = item.kind === 'file' ? item.name : item.url;
        const meta = document.createElement('span');
        meta.className = 'shared-meta';
        meta.textContent = roomSharedItemMeta(item);
        info.appendChild(name);
        info.appendChild(meta);
        jump.appendChild(icon);
        jump.appendChild(info);
        row.appendChild(jump);
        if (item.kind === 'link') {
          const copy = document.createElement('button');
          copy.type = 'button';
          copy.className = 'shared-copy';
          copy.dataset.sharedUrl = item.url;
          copy.textContent = t('shared.copy');
          copy.title = t('shared.copy');
          copy.setAttribute('aria-label', t('shared.copy.aria', { url: item.url }));
          row.appendChild(copy);
        }
        return row;
      }
      function clearRoomSharedRows() {
        if (els.sharedList) els.sharedList.replaceChildren();
        if (els.sharedMoreBtn) els.sharedMoreBtn.classList.add('hidden');
        if (els.sharedEmpty) {
          els.sharedEmpty.textContent = t('shared.empty');
          els.sharedEmpty.classList.remove('hidden');
        }
      }
      function setRoomSharedCount(total) {
        if (!els.sharedCount) return;
        els.sharedCount.textContent = String(total);
        els.sharedCount.setAttribute('aria-label', t('shared.count.aria', { n: total }));
      }
      function renderRoomShared() {
        const details = els.roomShared;
        if (!details || !details.open) return false;
        const tab = state.roomUi.sharedTab === 'links' ? 'links' : 'files';
        state.roomUi.sharedTab = tab;
        if (els.sharedFilesBtn) els.sharedFilesBtn.setAttribute('aria-pressed', tab === 'files' ? 'true' : 'false');
        if (els.sharedLinksBtn) els.sharedLinksBtn.setAttribute('aria-pressed', tab === 'links' ? 'true' : 'false');
        const query = String(els.sharedSearch ? els.sharedSearch.value : '').trim().toLowerCase();
        const limit = state.roomUi.sharedLimit;
        const fragment = document.createDocumentFragment();
        let matched = 0;
        let shown = 0;
        const onFile = tab === 'files' ? (rec, file) => {
          const name = String(file.name);
          if (!roomSharedItemMatches(rec, name, query)) return;
          matched++;
          if (shown >= limit) return;
          fragment.appendChild(roomSharedRow({
            kind: 'file', id: rec.id, rec, name,
            size: Number.isFinite(file.size) ? file.size : 0,
          }));
          shown++;
        } : null;
        const onLink = tab === 'links' ? (rec, url) => {
          if (!roomSharedItemMatches(rec, url, query)) return;
          matched++;
          if (shown >= limit) return;
          fragment.appendChild(roomSharedRow({ kind: 'link', id: rec.id, rec, url }));
          shown++;
        } : null;
        const total = roomSharedWalk(onFile, onLink);
        setRoomSharedCount(total);
        if (els.sharedList) els.sharedList.replaceChildren(fragment);
        if (els.sharedMoreBtn) {
          els.sharedMoreBtn.textContent = t('shared.more');
          els.sharedMoreBtn.classList.toggle('hidden', matched <= shown);
        }
        if (els.sharedEmpty) {
          if (!matched) {
            els.sharedEmpty.textContent = query ? t('shared.no.match') : t('shared.empty');
            els.sharedEmpty.classList.remove('hidden');
          } else {
            els.sharedEmpty.classList.add('hidden');
          }
        }
        return true;
      }
      function notifyRoomSharedChanged() {
        if (!els.roomShared) return;
        if (els.roomShared.open) {
          if (state.roomUi.detailsOpen) renderRoomShared();
          else clearRoomSharedRows(); // refresh rows when the drawer reopens
          return;
        }
        if (state.roomUi.detailsOpen) setRoomSharedCount(roomSharedTotalCount());
        clearRoomSharedRows();
      }
      function setRoomSharedTab(tab) {
        state.roomUi.sharedTab = tab === 'links' ? 'links' : 'files';
        state.roomUi.sharedLimit = ROOM_SHARED_PAGE_SIZE;
        if (els.sharedFilesBtn) els.sharedFilesBtn.setAttribute('aria-pressed', state.roomUi.sharedTab === 'files' ? 'true' : 'false');
        if (els.sharedLinksBtn) els.sharedLinksBtn.setAttribute('aria-pressed', state.roomUi.sharedTab === 'links' ? 'true' : 'false');
        if (els.roomShared && els.roomShared.open) renderRoomShared();
      }
      function resetRoomSharedState({ clearQuery = false } = {}) {
        if (els.roomShared) els.roomShared.open = false;
        state.roomUi.sharedTab = 'files';
        state.roomUi.sharedLimit = ROOM_SHARED_PAGE_SIZE;
        if (clearQuery && els.sharedSearch) els.sharedSearch.value = '';
        if (els.sharedFilesBtn) els.sharedFilesBtn.setAttribute('aria-pressed', 'true');
        if (els.sharedLinksBtn) els.sharedLinksBtn.setAttribute('aria-pressed', 'false');
        clearRoomSharedRows();
        setRoomSharedCount(0);
      }
      function updateMediaButton() {
        const visible = state.roomUi.mediaVisible;
        if (els.roomMediaBtn) {
          els.roomMediaBtn.setAttribute('aria-pressed', visible ? 'true' : 'false');
          els.roomMediaBtn.textContent = t('conversation.media');
          const label = t(visible ? 'conversation.media.hide' : 'conversation.media.show');
          els.roomMediaBtn.title = label;
          els.roomMediaBtn.setAttribute('aria-label', label);
        }
        if (els.roomMediaPanel) els.roomMediaPanel.classList.toggle('hidden', !visible);
      }
      function setMediaVisible(visible, userChoice = false) {
        state.roomUi.mediaVisible = !!visible;
        if (userChoice) state.roomUi.mediaUserChoice = true;
        updateMediaButton();
      }
      function setDetailsOpen(open, focus = true) {
        const wasOpen = state.roomUi.detailsOpen;
        state.roomUi.detailsOpen = !!open;
        if (state.roomUi.detailsOpen) notifyRoomSharedChanged();
        els.studioView.dataset.detailsOpen = open ? 'true' : 'false';
        if (els.roomDetailsPanel) els.roomDetailsPanel.classList.toggle('is-closed', !open);
        if (els.roomDetailsBtn) {
          els.roomDetailsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
          els.roomDetailsBtn.title = t(open ? 'conversation.details.close' : 'conversation.details.open');
        }
        // Opening moves focus into the drawer; on mobile the overlay starts at
        // its Close button so the hidden background is never tabbable.
        if (open && focus && !wasOpen && els.roomDetailsPanel) {
          const target = isMobileConversation() ? els.roomDetailsCloseBtn : els.roomDetailsPanel;
          if (target && target.focus) target.focus();
        }
        // Never strand keyboard focus inside a drawer that just closed.
        if (!open && wasOpen && els.roomDetailsPanel && els.roomDetailsPanel.contains(document.activeElement)) {
          els.roomDetailsBtn.focus();
        }
        syncMobileInert();
      }
      // Docked sidebar collapse (>= tablet width): the rail keeps this toggle
      // visible; the mobile drawer has its own back/close flow and ignores it.
      function updateConversationCollapseUI() {
        const collapsed = !!state.roomUi.conversationCollapsed;
        if (els.studioView) els.studioView.dataset.conversationCollapsed = collapsed ? 'true' : 'false';
        if (!els.conversationCollapseBtn) return;
        const key = collapsed ? 'conversation.nav.expand' : 'conversation.nav.collapse';
        els.conversationCollapseBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        els.conversationCollapseBtn.setAttribute('aria-label', t(key));
        els.conversationCollapseBtn.setAttribute('title', t(key));
        els.conversationCollapseBtn.setAttribute('data-i18n-aria-label', key);
        els.conversationCollapseBtn.setAttribute('data-i18n-title', key);
        els.conversationCollapseBtn.textContent = collapsed ? '›' : '‹';
      }
      function setConversationCollapsed(collapsed, persist = true) {
        const next = !!collapsed;
        const was = !!state.roomUi.conversationCollapsed;
        state.roomUi.conversationCollapsed = next;
        updateConversationCollapseUI();
        if (persist) {
          try { localStorage.setItem(CONVERSATION_COLLAPSED_STORAGE_KEY, next ? '1' : '0'); } catch (_) {}
        }
        // Collapsing hides the focused control's container: keep focus on the
        // toggle, which stays visible in the rail.
        if (next && !was && els.conversationCollapseBtn && els.conversationNav
          && els.conversationNav.contains(document.activeElement)
          && document.activeElement !== els.conversationCollapseBtn) {
          els.conversationCollapseBtn.focus();
        }
      }
      function setMobilePane(pane) {
        const was = state.roomUi.mobilePane;
        state.roomUi.mobilePane = pane === 'nav' ? 'nav' : 'chat';
        if (els.studioView) els.studioView.dataset.mobilePane = state.roomUi.mobilePane;
        // Moving panes deliberately: hand focus to the new pane's entry point.
        if (was !== state.roomUi.mobilePane && isMobileConversation()) {
          if (state.roomUi.mobilePane === 'nav') (document.querySelector('.conversation-item') || els.conversationNavCloseBtn).focus();
          else els.conversationBackBtn.focus();
        }
        syncMobileInert();
      }
      // Mobile overlays are modal in practice: make the covered panes inert so
      // Tab can never reach background controls. Desktop (no overlay) clears it.
      function syncMobileInert() {
        const mobile = isMobileConversation();
        const navOpen = mobile && state.roomUi.mobilePane === 'nav';
        const detailsOpen = mobile && state.roomUi.detailsOpen;
        const setInert = (el, on) => {
          if (!el) return;
          if (on) el.setAttribute('inert', '');
          else el.removeAttribute('inert');
        };
        // The shell keeps the room itself inside iframes: the frame host must
        // never be inert (it is the visible room), only the overlaying panes.
        if (shellActive()) {
          setInert(els.conversationNav, mobile && !navOpen);
          setInert(els.roomFrameHost, false);
          setInert(els.roomDetailsPanel, navOpen);
          shellSyncReadCoverage();
          return;
        }
        setInert(els.conversationNav, mobile && !navOpen);
        setInert(els.chatColumn, navOpen || detailsOpen);
        setInert(els.roomDetailsPanel, navOpen);
        scheduleChatReadRefresh();
      }
      // Escape closes the topmost mobile overlay, restoring focus.
      function onConversationEscape(ev) {
        if (ev.key !== 'Escape' || !isMobileConversation()) return;
        if (state.roomUi.detailsOpen) { ev.preventDefault(); setDetailsOpen(false); return; }
        if (state.roomUi.mobilePane === 'nav') { ev.preventDefault(); setMobilePane('chat'); }
      }
      function resetConversationUi(mode) {
        state.roomUi.mediaUserChoice = false;
        resetChatScrollUI();
        // Media auto-opens for the media-first modes and stays hidden for the
        // chat/file default; the header button always toggles it back.
        setMediaVisible(mode === 'push' || mode === 'view' || state.cleanMode);
        // Details is secondary: only manual-code rooms need it immediately
        // (the code exchange lives there); everything else opens on demand.
        // Auto-open keeps the user's entry focus; explicit opens move focus.
        setDetailsOpen(mode !== 'home' && state.signalMethod === 'manual', false);
        setMobilePane('chat');
        // Find state belongs to one room: a room change closes it (no
        // persistence) and drops any media it hid.
        if (chatSearchState().open) setChatSearchOpen(false, { focus: false });
        else chatSearchState().mediaHidden = false;
        cancelChatReply();
        cancelChatEdit(false);
        exitChatSelection({ focus: false });
        clearChatTypingState();
        hideChatEmojiPicker();
        state.roomUi.chatPinnedId = null;
        state.roomUi.chatPinnedFp = null;
        applyChatPinnedUI();
        resetRoomSharedState({ clearQuery: true });
        renderConversationIdentity();
        renderRoomMembers();
      }
      function chatNearBottom() {
        const list = els.chatList;
        if (!list) return true;
        return list.scrollHeight - list.scrollTop - list.clientHeight < 48;
      }
      function updateChatJump(nearBottom = chatNearBottom()) {
        const btn = els.chatJumpLatestBtn;
        if (!btn) return;
        // The shell's unread badge is the parent's; a hidden frame never
        // shows the in-room jump pill.
        const hiddenFrame = embedMode && !state.roomUi.shellVisible;
        if (!hiddenFrame && nearBottom && state.roomUi.unread) state.roomUi.unread = 0;
        const count = hiddenFrame ? 0 : Math.max(0, state.roomUi.unread || 0);
        const scrolledUp = !hiddenFrame && !nearBottom;
        const show = !hiddenFrame && (scrolledUp || count > 0);
        const key = `${show ? 'show' : 'hide'}:${count}:${getLanguage()}`;
        if (chatJumpUiKey === key) return;
        chatJumpUiKey = key;
        btn.classList.toggle('hidden', !show);
        const countEl = els.chatJumpCount;
        if (countEl) {
          const countText = count > 0 ? String(count) : '';
          if (countEl.textContent !== countText) countEl.textContent = countText;
          countEl.classList.toggle('hidden', count <= 0);
        }
        const label = count > 0
          ? (count === 1 ? t('conversation.jump.latest.one.aria') : t('conversation.jump.latest.aria', { n: count }))
          : t('conversation.jump.down.aria');
        if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
        if (btn.getAttribute('title') !== label) btn.setAttribute('title', label);
      }
      function scrollChatToLatest() {
        const list = els.chatList;
        if (list) list.scrollTop = list.scrollHeight;
        state.roomUi.unread = 0;
        hideChatScrollDate();
        updateChatJump(true);
      }
      function hideChatScrollDate() {
        if (chatScrollDateRaf) { cancelAnimationFrame(chatScrollDateRaf); chatScrollDateRaf = 0; }
        if (chatScrollDateTimer) { clearTimeout(chatScrollDateTimer); chatScrollDateTimer = 0; }
        chatScrollDateText = '';
        const el = els.chatScrollDate;
        if (!el) return;
        if (!el.classList.contains('hidden')) el.classList.add('hidden');
        if (el.textContent !== '') el.textContent = '';
      }
      function resetChatScrollUI() {
        state.roomUi.unread = 0;
        hideChatScrollDate();
        chatJumpUiKey = '';
        const btn = els.chatJumpLatestBtn;
        if (btn) btn.classList.add('hidden');
        const countEl = els.chatJumpCount;
        if (countEl) {
          countEl.textContent = '';
          countEl.classList.add('hidden');
        }
      }
      function chatDateDividerAtTop() {
        const list = els.chatList;
        const dividers = chatDateDividerNodes;
        if (!list || !dividers || !dividers.length) return null;
        const listRect = list.getBoundingClientRect();
        if (listRect.height <= 0) return null;
        // First inline date divider not completely scrolled above the viewport.
        let lo = 0, hi = dividers.length - 1, first = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const node = dividers[mid];
          if (!node || !node.isConnected) return null;
          if (node.getBoundingClientRect().bottom > listRect.top) { first = mid; hi = mid - 1; }
          else lo = mid + 1;
        }
        if (first < 0) return dividers[dividers.length - 1];
        const firstRect = dividers[first].getBoundingClientRect();
        // Inline date pill at the top of the timeline: suppress the floating
        // chip so the two date labels never overlap/duplicate.
        if (firstRect.top < listRect.top + 48) return null;
        return first > 0 ? dividers[first - 1] : null;
      }
      function updateChatScrollDate() {
        const el = els.chatScrollDate;
        if (!el) return;
        if (!state.chatRecords.length) { hideChatScrollDate(); return; }
        const divider = chatDateDividerAtTop();
        const label = divider ? divider.textContent : '';
        if (!label) { hideChatScrollDate(); return; }
        if (chatScrollDateText !== label) {
          chatScrollDateText = label;
          el.textContent = label;
        }
        if (el.classList.contains('hidden')) el.classList.remove('hidden');
        if (el.getAttribute('aria-hidden') !== 'true') el.setAttribute('aria-hidden', 'true');
        if (chatScrollDateTimer) clearTimeout(chatScrollDateTimer);
        chatScrollDateTimer = setTimeout(() => {
          chatScrollDateTimer = 0;
          hideChatScrollDate();
        }, CHAT_SCROLL_DATE_HIDE_MS);
      }
      function onChatListScroll() {
        const nearBottom = chatNearBottom();
        updateChatJump(nearBottom);
        if (nearBottom || !state.chatRecords.length) {
          hideChatScrollDate();
          return;
        }
        if (chatScrollDateRaf) return;
        chatScrollDateRaf = requestAnimationFrame(() => {
          chatScrollDateRaf = 0;
          if (!state.chatRecords.length) { hideChatScrollDate(); return; }
          updateChatScrollDate();
        });
      }
      // ---------- reply bar (per-frame state; no persistence) ----------
      function chatReplyExcerpt(rec) {
        if (!rec) return '';
        const body = rec.kind === 'file' && rec.file
          ? t('conversation.preview.file', { name: rec.file.name })
          : (rec.text || '');
        return truncateText(String(body).replace(/\s+/g, ' ').trim(), 80);
      }
      function renderChatReplyBar() {
        const editing = state.roomUi.chatEditing;
        const reply = state.roomUi.chatReply;
        if (els.chatReplyBar) els.chatReplyBar.classList.toggle('hidden', !editing && !reply);
        if (els.chatComposer) els.chatComposer.classList.toggle('chat-editing', !!editing);
        if (editing) {
          // Visible edit mode reuses the reply bar: label + target excerpt,
          // with the existing cancel control restoring the previous draft.
          const target = state.chatRecords.find((r) => r && r.id === editing.id) || null;
          if (els.chatReplyAuthor) els.chatReplyAuthor.textContent = t('chat.edit');
          if (els.chatReplyExcerpt) els.chatReplyExcerpt.textContent = target ? chatReplyExcerpt(target) : '';
          return;
        }
        if (!reply) return;
        // Resolve the author/excerpt NOW so a later delete only changes the
        // fallback, never the preview text.
        const original = state.chatRecords.find((r) => r && r.id === reply.id) || null;
        if (els.chatReplyAuthor) {
          els.chatReplyAuthor.textContent = original ? chatRecordAuthorName(original) : t('chat.reply.missing');
        }
        if (els.chatReplyExcerpt) {
          els.chatReplyExcerpt.textContent = original
            ? chatReplyExcerpt(original)
            : (reply.excerpt || '');
        }
      }
      // Entry point for the bubble menu (and the per-bubble button): only a
      // record present in THIS room's current records can be replied to.
      function beginChatReply(id) {
        const rec = state.chatRecords.find((r) => r && r.id === id) || null;
        if (!rec) return false;
        state.roomUi.chatReply = { id: rec.id, excerpt: chatReplyExcerpt(rec) };
        renderChatReplyBar();
        if (els.chatInput) els.chatInput.focus();
        return true;
      }
      function cancelChatReply() {
        state.roomUi.chatReply = null;
        renderChatReplyBar();
      }
      function revealChatRecord(id) {
        const list = els.chatList;
        const node = list && id ? list.querySelector('[data-chat-id="' + CSS.escape(id) + '"]') : null;
        if (!node) return false;
        node.scrollIntoView({ block: 'nearest' });
        node.classList.add('quote-flash');
        setTimeout(() => node.classList.remove('quote-flash'), 1200);
        return true;
      }


      async function enterMode(mode, roomId, clean = false, signal = '') {
        // Multi-room shell: normal room routes join/switch registered frames
        // without tearing those engines down. A prior direct OBS engine is
        // not registered and must be retired before handing over to frames.
        if (shellRoute(mode, clean)) {
          // cleanMode is presentation, not session ownership: exiting the
          // layout may have kept a direct engine alive in this document.
          // Retire it before the shell starts a different engine in a frame.
          if (state.mode !== 'home') leaveCurrentRoom(false);
          enterShellRoute(mode, roomId, signal);
          return;
        }
        // OBS clean (or an embed frame) is a DIRECT standalone session: the
        // shell's frames are separate sessions and are closed here.
        if (!embedMode && state.shell.rooms.size) shellCloseAllRooms();
        // Same-room re-entry (hashchange replay of the current URL): the
        // durable store is authoritative for this room's history, so the
        // leaving flush below must NOT rewrite the entry — it would clobber
        // the stored deadline before the reload path can prune it.
        const reEnteringSameRoom = state.mode === mode && state.roomId === normalizeRoomToken(roomId) && mode !== 'home';
        leaveCurrentRoom(false, reEnteringSameRoom);

        state.mode = mode;
        state.roomId = normalizeRoomToken(roomId) || generateMnemonicToken(10);
        state.cleanMode = clean;
        // Absent signal in a room URL always means Tracker (no sticky leak from
        // a previous alternate room); home keeps the picker preference for the
        // next explicit start click, but navigation without the field is legacy.
        if (SIGNAL_METHODS.includes(signal)) {
          state.signalMethod = signal;
          els.signalSelect.value = signal;
        } else if (mode !== 'home') {
          state.signalMethod = 'tracker';
          els.signalSelect.value = 'tracker';
        }

        if (mode === 'home') {
          document.body.classList.remove('obs-clean');
          els.landingView.classList.remove('hidden');
          els.studioView.classList.add('hidden');
          els.leaveRoomBtn.classList.add('hidden');
          setGlobalStatus('status.ready', '');
          els.trackerStatusCard.classList.remove('hidden'); // Tracker is the default option card on home
          els.signalStatusCard.classList.add('hidden');
          els.manualPanel.classList.add('hidden');
          setDetailsOpen(false);
          return;
        }

        els.landingView.classList.add('hidden');
        els.studioView.classList.remove('hidden');
        els.leaveRoomBtn.classList.remove('hidden');
        els.p2pErrorOverlay.classList.add('hidden');
        rememberRecentRoom(mode, state.roomId);
        resetConversationUi(mode);

        if (clean) {
          document.body.classList.add('obs-clean');
          els.exitCleanBtn.classList.remove('hidden');
        } else {
          document.body.classList.remove('obs-clean');
          els.exitCleanBtn.classList.add('hidden');
        }

        const urls = buildShareUrls(window.location.href, { roomId: state.roomId, signal: state.signalMethod });
        els.obsUrlInput.value = urls.obs;
        els.viewUrlInput.value = urls.view;
        els.meetingUrlInput.value = urls.push;
        if (els.chatUrlInput) els.chatUrlInput.value = urls.chat;

        // One run bump per room entry: every family joins the same identity.
        const runId = ++state.runId;
        state.roomEpoch++;
        runRoomToken = state.roomId;
        renderModeTexts(mode);
        loadChatForRoom();

        updateFileChannelBadge();
        startStatsLoop();
        // Signaling cards selected for this room entry (auto shows both).
        syncSignalCards();
        let trackerStartup;
        if (state.signalMethod === 'manual') {
          // No signaling sockets at all; human-paced code exchange.
          setGlobalStatus('manual.wait.codes', 'warn');
        } else {
          // Seeking pill + discovery notice armed ONCE per room entry (shared
          // helper), before any family opens.
          beginSignalingSeek(runId);
          if (state.signalMethod === 'mqtt' || state.signalMethod === 'nostr') {
            await startEncryptedRoom(state.signalMethod, runId);
          } else if (state.signalMethod === AUTO_METHOD) {
            if (!await startAutoSignaling(runId)) return;
          } else {
            // ICE gathering is discovery, not local module initialization.
            trackerStartup = startTrackers(runId);
          }
        }
        // READY commits a replacement in the parent. Required local modules
        // and the room handle must exist first; socket reachability is not a
        // prerequisite. A failed or superseded initializer cannot retire the
        // old engine or commit its pending route/preferences.
        if (isCurrentRun(runId) && roomTokenForRun(runId) === state.roomId) embedAnnounceReady();
        await trackerStartup;
      }

      function leaveCurrentRoom(resetHash = true, keepRoomEntry = false) {
        exitStageFullscreen();
        if (typeof hideChatContextMenu === 'function') hideChatContextMenu(false);
        if (typeof hideConversationContextMenu === 'function') hideConversationContextMenu(false);
        cancelConversationLongPress();
        abortChatSyncCancelWaits();
        // Deliberate leave: announce on open ctrl channels BEFORE teardown
        // closes them. Receivers remove this peer's session/tile at once;
        // anyone who never receives it (abrupt kill/refresh) still falls
        // back to the sustained-ICE-disconnect grace + connectionstate
        // backstop. Session teardown is deferred only for the bounded flush
        // window and stays identity-guarded, so a room entered immediately
        // afterwards can never be cleaned up by this stale pass.
        const draining = broadcastPeerLeave();
        closePeerBridge();
        endChatSyncIn('clear', { notifyCancel: false });
        const leavingSessions = Array.from(state.peers.entries());
        stopLocalMedia(true);
        // Invalidate both signaling families, then detach only the exact
        // sessions captured for this room. A later replacement binding with
        // the same peer id is never cleaned up by this leave.
        state.runId++;
        state.roomEpoch++;
        runRoomToken = '';
        stopAllSignalFamilies();
        manualDiscardInvite();
        stopStatsLoop();
        stopDiscoveryNotice();
        leavingSessions.forEach(([id, session]) => cleanupPeer(id, session, draining.has(session)));
        // Room-scoped file lifecycle: revoke every received blob URL, drop
        // transfer rows and queued sends. The runId bump above already
        // invalidates queued work (see processFileSendQueue guards); clearing
        // here also releases File handles and frees chunk buffers promptly.
        state.transfers.forEach((item) => {
          if (item.blobUrl) { try { URL.revokeObjectURL(item.blobUrl); } catch (_) {} item.blobUrl = null; }
          item.chunks = [];
          item.file = null;
        });
        stopVoiceChat(false);
        // Snapshot-flush this room's history before dropping its scope. The
        // queued write carries its own snapshot, so clearing below cannot
        // lose it, and the next room's load starts from an empty record set:
        // no text is ever carried across room scopes. Same-room refresh is
        // unaffected (it reloads this room's durable entry on entry). Own
        // chat/files stay in IndexedDB for the 48h retention window after
        // leaving — pruning happens on the next startup/room access, not
        // eagerly at leave.
        const flushPending = keepRoomEntry ? null : flushChatHistory();
        endChatSyncIn('clear', { notifyCancel: false });
        clearTimeout(state.chatPersistTimer);
        state.chatPersistTimer = null;
        state.chatRoomCtx = null;
        for (const replay of state.chatSyncOut.values()) cancelChatSyncReplay(replay);
        els.chatReceiptDetails.close();
        embedDraft = false;
        if (els.chatInput) els.chatInput.value = '';
        state.chatRecords = [];
        state.chatSeen = new Set();
        resetChatReadTracking();
        exitChatSelection({ focus: false });
        cancelChatEdit(false);
        clearChatTypingState();
        hideChatEmojiPicker();
        state.roomUi.chatPinnedId = null;
        state.roomUi.chatPinnedFp = null;
        applyChatPinnedUI();
        resetRoomSharedState({ clearQuery: true });
        state.roomUi.chatUnreadPending = null;
        state.roomUi.chatUnreadShown = null;
        resetChatScrollUI();
        clearChatSearchHighlights();
        if (chatSearchState().open) setChatSearchOpen(false, { restoreMedia: false, focus: false });
        state.chatExclusions = null;
        state.chatLastStatus = '';
        state.chatLastStatusKey = '';
        state.chatLastStatusArgs = {};
        state.chatLoadStatusId = null;
        state.transfers.clear();
        state.chatRestoreFailed.clear();
        state.chatRestorePending.clear();
        state.sendQueue.length = 0;
        if (els.transferList) els.transferList.innerHTML = '';
        state.viewQualityPreferences.clear();
        state.selectedViewPeerId = null;
        els.videoGrid.innerHTML = '';
        state.pinnedTileId = null;
        els.videoGrid.classList.remove('has-pinned');
        updateGridLayout();
        els.p2pErrorOverlay.classList.add('hidden');
        document.body.classList.remove('obs-clean');
        els.exitCleanBtn.classList.add('hidden');
        // Only direct engines set mode/roomId in this document. Registered
        // shell rooms own their state in frames and are unaffected by this
        // reset, including when the parent returns to the lobby.
        state.mode = 'home';
        state.roomId = '';
        state.cleanMode = false;
        if (resetHash) {
          history.replaceState(null, '', window.location.pathname + window.location.search);
        }
        // The queued history write carries its own snapshot; callers that
        // must not drop the last debounced records (frame leave) await it.
        return flushPending || Promise.resolve();
      }

      // ============================================================
      // 12. Event Listeners
      // ============================================================
      els.brandHomeBtn.addEventListener('click', () => {
        // The shell keeps joined rooms running when returning to the lobby.
        if (shellActive()) { shellShowHome(); return; }
        leaveCurrentRoom(true);
        enterMode('home', '');
      });

      els.leaveRoomBtn.addEventListener('click', () => {
        // In the shell this leaves only the VISIBLE room; other joined rooms
        // keep running and the saved row stays offline.
        if (shellActive() && state.shell.visibleRoom) { shellLeaveRoom(state.shell.visibleRoom); return; }
        leaveCurrentRoom(true);
        enterMode('home', '');
      });

      // The lobby starts with a complete key. Pasting on first focus should
      // replace it, not append an invitation to the generated words.
      els.roomInput.addEventListener('focus', () => els.roomInput.select());
      els.regenRoomBtn.addEventListener('click', () => {
        els.roomInput.value = generateMnemonicToken(10);
        showToast(t('room.regen.toast'), 'ok');
      });

      els.saveRoomBtn.addEventListener('click', saveRoomFromInput);
      els.savedRoomList.addEventListener('click', (ev) => {
        // The shell parent owns this list; frames only serve their one room.
        if (embedMode) return;
        const remove = ev.target.closest('[data-remove-room-id]');
        if (remove) { removeSavedRoom(remove.getAttribute('data-remove-room-id')); return; }
        const newTab = ev.target.closest('[data-newtab-room-id]');
        if (newTab) { openSavedRoomInNewTab(newTab.getAttribute('data-newtab-room-id')); return; }
        const open = ev.target.closest('.saved-room-open');
        if (open && open.closest('.saved-room')) openSavedRoom(open.closest('.saved-room').getAttribute('data-room-id'));
      });

      els.copyRoomBtn.addEventListener('click', () => {
        copyText(els.roomInput.value.trim(), t('room.copied'));
      });

      els.roomForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const roomId = normalizeRoomToken(els.roomInput.value) || generateMnemonicToken(10);
        // Reopening a live meeting by key must not replace its running frame.
        const mode = shellRoomOf(roomId)?.mode || 'file';
        window.location.hash = formatRoomHash({ mode, roomId, signal: els.signalSelect.value });
      });

      els.signalSelect.addEventListener('change', () => {
        // Update method FIRST: buildShareUrls reads state.signalMethod for
        // the suffix, so building before assignment emitted stale links.
        state.signalMethod = els.signalSelect.value;
        const room = normalizeRoomToken(els.roomInput.value) || state.roomId;
        const urls = buildShareUrls(window.location.href, { roomId: room, signal: state.signalMethod });
        els.obsUrlInput.value = urls.obs;
        els.viewUrlInput.value = urls.view;
        els.meetingUrlInput.value = urls.push;
      });

      // ===== Shared signaling-nodes panel (native <dialog>) =====
      // ONE group table drives labels, inputs, feedback, storage keys and
      // enablement — no per-group copied logic.
      const SIGNAL_PANEL_GROUPS = [
        { group: 'tracker', label: 'Tracker', storageKey: STORAGE_KEY_TRACKERS, isTracker: true },
        { group: 'mqtt', label: 'MQTT', storageKey: STORAGE_KEY_MQTT, isTracker: false },
        { group: 'nostr', label: 'Nostr', storageKey: STORAGE_KEY_NOSTR, isTracker: false },
      ];

      function panelRefs(def) {
        return {
          input: def.group === 'tracker' ? els.signalTrackerInput : def.group === 'mqtt' ? els.signalMqttInput : els.signalNostrInput,
          feedback: def.group === 'tracker' ? els.signalTrackerFeedback : def.group === 'mqtt' ? els.signalMqttFeedback : els.signalNostrFeedback,
          saveBtn: def.group === 'tracker' ? els.signalTrackerSaveBtn : def.group === 'mqtt' ? els.signalMqttSaveBtn : els.signalNostrSaveBtn,
          resetBtn: def.group === 'tracker' ? els.signalTrackerResetBtn : def.group === 'mqtt' ? els.signalMqttResetBtn : els.signalNostrResetBtn,
        };
      }

      function signalFeedback(el, text, tone = '') {
        el.textContent = text || '';
        el.className = 'signal-config-feedback' + (tone ? ' ' + tone : '');
      }

      // Real URL parsing per line: scheme must literally spell ws:// or
      // wss:// (plain ws:// only for loopback hosts), host required, any literal '#' (including a trailing bare
      // one) rejected, credentials rejected. Blank lines skipped. Dedupe on
      // the CANONICAL URL but keep the FIRST entered text, so documented
      // endpoint paths (e.g. Mosquitto) are never rewritten on save.
      // An invalid line rejects the WHOLE group save (atomic).
      function parseEndpointLines(raw, feedbackEl) {
        const seen = new Set();
        const list = [];
        const bad = [];
        raw.split('\n').forEach((line, idx) => {
          const s = line.trim();
          if (!s) return; // blank lines skipped
          if (s.includes('#')) { bad.push(t('nodes.err.hash', { n: idx + 1, line: s.slice(0, 60) })); return; }
          if (!/^wss?:\/\//.test(s)) { bad.push(t('nodes.err.scheme', { n: idx + 1, line: s.slice(0, 60) })); return; }
          let u;
          try { u = new URL(s); } catch (_) { bad.push(t('nodes.err.url', { n: idx + 1, line: s.slice(0, 60) })); return; }
          if (u.username || u.password) { bad.push(t('nodes.err.creds', { n: idx + 1, line: s.slice(0, 60) })); return; }
          if (!u.hostname) { bad.push(t('nodes.err.host', { n: idx + 1, line: s.slice(0, 60) })); return; }
          if (u.protocol === 'ws:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') { bad.push(t('nodes.err.wsRemote', { n: idx + 1, line: s.slice(0, 60) })); return; }
          const key = u.href;
          if (seen.has(key)) return; // dedupe on canonical URL, first wins
          seen.add(key);
          list.push(s); // first-entered TEXT preserved, not normalized
        });
        if (bad.length) {
          signalFeedback(feedbackEl, bad.join('\n'), 'err');
          return null;
        }
        return list;
      }

      // Current effective list for a panel group: tracker reads the persisted
      // tracker store (loadTrackers already falls back to defaults); encrypted
      // groups read their stored override, or the module defaults once loaded.
      function panelListFor(def) {
        if (def.isTracker) return loadTrackers();
        return signalEndpointList(def.group, def.storageKey).list;
      }

      function panelDefaultsFor(def) {
        if (def.isTracker) return [...DEFAULT_TRACKERS];
        return signalEndpointList(def.group, def.storageKey).defaults;
      }

      function setGroupEnabled(def, enabled) {
        const r = panelRefs(def);
        r.input.disabled = !enabled;
        r.saveBtn.disabled = !enabled;
        r.resetBtn.disabled = !enabled;
      }

      function fillPanelInputs() {
        SIGNAL_PANEL_GROUPS.forEach((def) => {
          const r = panelRefs(def);
          const values = panelListFor(def);
          r.input.value = values.join('\n');
          signalFeedback(r.feedback, '');
          // Tracker is always usable; encrypted groups stay WHOLLY disabled
          // (inputs, save, reset — including their custom values) until the
          // module resolves, so async default loading can never overwrite
          // user edits. Reopening the panel retries the load.
          if (def.isTracker) setGroupEnabled(def, true);
          else setGroupEnabled(def, false);
        });
        syncPanelApplyRow();
      }

      function syncPanelApplyRow() {
        // A shell parent is itself home; only the visible registered frame's
        // capability can authorize a node apply. Direct embeds use their own
        // active engine state as before.
        const shellTarget = shellApplyTarget();
        const directRoute = !shellActive() && state.mode !== 'home' && state.signalMethod !== 'manual';
        const hasRoute = !!shellTarget || directRoute;
        els.signalApplyBtn.classList.toggle('hidden', !hasRoute);
        els.signalApplyHint.textContent = hasRoute
          ? t('nodes.apply.hint.room')
          : (state.mode === 'home' ? t('nodes.apply.hint.home') : t('nodes.apply.hint.manual'));
      }

      let panelLoadSeq = 0; // Invalidate stale async fills after close/reopen

      els.signalConfigDialog.addEventListener('close', shellSyncReadCoverage);
      function openSignalConfigPanel() {
        fillPanelInputs();
        els.signalConfigDialog.showModal();
        shellSyncReadCoverage();
        const seq = ++panelLoadSeq;
        // Lazy module load for encrypted-group defaults; shows a real module
        // failure instead of empty faux defaults. A previously SAVED override
        // list was already placed into the (disabled) input at open time, so
        // custom values are visible-but-locked and preserved verbatim.
        ensureSignalModule().then(() => {
          if (seq !== panelLoadSeq || !els.signalConfigDialog.open) return;
          SIGNAL_PANEL_GROUPS.forEach((def) => {
            if (def.isTracker) return;
            const r = panelRefs(def);
            r.input.value = panelListFor(def).join('\n');
            setGroupEnabled(def, true);
            signalFeedback(r.feedback, '');
          });
        }).catch((err) => {
          if (seq !== panelLoadSeq || !els.signalConfigDialog.open) return;
          SIGNAL_PANEL_GROUPS.forEach((def) => {
            if (def.isTracker) return;
            const r = panelRefs(def);
            setGroupEnabled(def, false); // Stay locked until defaults exist; reopen retries
            signalFeedback(r.feedback,
              t('nodes.err.module', { msg: String(err && err.message || err).slice(0, 120) }),
              'err');
          });
        });
      }

      els.signalConfigBtn.addEventListener('click', openSignalConfigPanel);
      els.signalConfigCloseBtn.addEventListener('click', () => els.signalConfigDialog.close());
      // Cancel/Escape is the native dismissal; inputs are re-filled on open,
      // and a stale async default load is invalidated by panelLoadSeq.

      // Shared group save: validate → persist → THEN show the saved (deduped,
      // first-text) list back in the textarea — only after a successful
      // storage write. Storage failure shows an error and never fakes success
      // or clears the displayed override. Saving alone never touches current
      // sockets/status counts (explicit apply or the next room applies it).
      function saveGroup(def) {
        const r = panelRefs(def);
        const list = parseEndpointLines(r.input.value, r.feedback);
        if (!list) return; // Atomic reject: nothing persisted
        if (!list.length) {
          signalFeedback(r.feedback, t('nodes.need.one'), 'err');
          return;
        }
        try {
          localStorage.setItem(def.storageKey, JSON.stringify(list));
        } catch (err) {
          signalFeedback(r.feedback, t('nodes.save.failed', { msg: String(err && err.message || err).slice(0, 80) }), 'err');
          return;
        }
        r.input.value = list.join('\n'); // normalized/deduped list, AFTER the write
        signalFeedback(r.feedback, t('nodes.saved', { n: list.length }), 'ok');
      }

      // Restore = REMOVE the group's storage override and show the CURRENT
      // module defaults (future additions appear after restore; nothing is
      // serialized as a "defaults snapshot").
      function restoreGroup(def) {
        const r = panelRefs(def);
        try { localStorage.removeItem(def.storageKey); } catch (_) {}
        const defaults = panelDefaultsFor(def);
        r.input.value = defaults.join('\n');
        signalFeedback(r.feedback,
          defaults.length ? t('nodes.restore.ok', { n: defaults.length }) : t('nodes.restore.empty'),
          defaults.length ? 'ok' : 'err');
      }

      SIGNAL_PANEL_GROUPS.forEach((def) => {
        panelRefs(def).saveBtn.addEventListener('click', () => saveGroup(def));
        panelRefs(def).resetBtn.addEventListener('click', () => restoreGroup(def));
      });

      // In-room explicit apply: same shared run bump/stop/start path as the
      // reconnect buttons — established sessions retained (keepEstablished),
      // provisional peers cleaned, seek/discovery re-armed exactly once when
      // no connected peer exists, then the current mode restarts against the
      // freshly saved lists.
      els.signalApplyBtn.addEventListener('click', async () => {
        const target = shellApplyTarget();
        els.signalConfigDialog.close();
        if (shellActive()) {
          if (!target) {
            syncPanelApplyRow();
            showToast(t('shell.frameFailed', { room: shortRoomLabel(state.shell.visibleRoom || 'room') }), 'err');
            return;
          }
          const result = await shellApplySavedNodes(target);
          if (!result.ok) {
            showToast(t('shell.frameFailed', { room: shortRoomLabel(target.room.roomId) }), 'err');
          } else {
            showToast(t('reconnect.encrypted', { name: signalMethodLabel(target.room.signal) }), 'ok');
          }
          return;
        }
        if (state.mode !== 'home' && state.signalMethod !== 'manual') {
          await restartSelectedSignaling({ keepEstablished: true });
        }
      });

      // Manual code panel. Applying a valid invite generates the answer code
      // automatically; repeating the same invite is rejected as already applied.
      els.manualGenOfferBtn.addEventListener('click', () => manualGenerateOfferCode());
      els.manualApplyOfferBtn.addEventListener('click', () => manualApplyOfferCode());
      els.manualApplyAnswerBtn.addEventListener('click', () => manualApplyAnswerCode());
      els.manualCopyOfferBtn.addEventListener('click', () => {
        if (els.manualOfferCode.value) copyText(els.manualOfferCode.value, t('manual.offer.copied'));
        else showToast(t('manual.need.offer'), 'err');
      });
      els.manualCopyAnswerBtn.addEventListener('click', () => {
        const code = els.manualAnswerCode.value;
        if (!code) { showToast(t('manual.need.answer.yet'), 'warn'); return; }
        const answer = state.manualPublishedAnswer;
        if (answer && answer.code === code) armPeerConnectWatchdog(answer.session);
        copyText(code, t('manual.answer.copied'));
      });
      els.manualResetBtn.addEventListener('click', () => manualReset());

      // Push controls
      els.btnStartCam.addEventListener('click', () => startMedia('camera'));
      els.btnStartScreen.addEventListener('click', () => startMedia('screen'));
      els.displayNameInput.value = state.displayName || '';
      els.displayNameSaveBtn.addEventListener('click', applyDisplayNameFromInput);
      els.displayNameInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          applyDisplayNameFromInput();
        }
      });
      renderSelfInfoLine();
      els.btnStopMedia.addEventListener('click', () => {
        stopLocalMedia(true);
        showToast(t('capture.stopped'), 'ok');
      });

      els.btnToggleMute.addEventListener('click', () => {
        if (!state.localStream) return;
        state.isMuted = !state.isMuted;
        state.localStream.getAudioTracks().forEach((track) => { track.enabled = !state.isMuted; });
        els.btnToggleMute.textContent = state.isMuted ? t('btn.unmute') : t('btn.mute');
      });

      els.btnToggleCam.addEventListener('click', () => {
        if (!state.localStream) return;
        state.isCamOff = !state.isCamOff;
        state.localStream.getVideoTracks().forEach((track) => { track.enabled = !state.isCamOff; });
        els.btnToggleCam.textContent = state.isCamOff ? t('btn.cam.resume') : t('btn.cam.pause');
      });
      els.btnMirrorCam.addEventListener('click', () => {
        if (!state.localStream || state.localSourceType !== 'camera') return;
        state.mirrorLocalCameraPreview = !state.mirrorLocalCameraPreview;
        setMediaButtonStates();
      });

      // Live quality edits: resolution/fps target the active capture,
      // bitrate caps negotiated senders, hint retargets tracks + senders.
      els.selResolution.addEventListener('change', () => {
        applyCaptureConstraints();
      });
      els.selFps.addEventListener('change', () => {
        applyCaptureConstraints();
      });
      els.selHint.addEventListener('change', () => {
        applyContentHintToAllLocalTracks();
        state.peers.forEach((s) => applyLiveSenderBitrate(s.pc));
      });
      els.selBitrate.addEventListener('change', async () => {
        const { writes, failed } = await applySelectedBitrateNow();
        if (failed > 0) {
          showToast(t('settings.bitrate.rejected', { n: selectedVideoBitrateKbps() / 1000 }), 'err');
        } else if (writes === 0) {
          showToast(t('capture.wait.connection'), 'warn');
        } else {
          showToast(t('settings.bitrate.applied', { n: selectedVideoBitrateKbps() / 1000 }), 'ok');
        }
      });
      els.viewQualitySource.addEventListener('change', () => {
        state.selectedViewPeerId = els.viewQualitySource.value || null;
        resetStatsReadout();
        renderViewQualityControls();
        const session = state.peers.get(state.selectedViewPeerId);
        if (session) sendViewerQualityRequest(session);
      });

      const applyViewQualitySelection = () => {
        const session = state.peers.get(state.selectedViewPeerId);
        if (!session) return;
        const preference = getViewQualityPreference(session.remotePeerId);
        preference.resolution = els.viewQualityResolution.value === 'auto' ? null : els.viewQualityResolution.value;
        preference.bitrateKbps = els.viewQualityBitrate.value === 'auto' ? null : parseInt(els.viewQualityBitrate.value, 10);
        sendViewerQualityRequest(session);
      };
      els.viewQualityResolution.addEventListener('change', applyViewQualitySelection);
      els.viewQualityBitrate.addEventListener('change', applyViewQualitySelection);

      // Multi-tile grid actions (Pin / Per-tile Mute)
      els.videoGrid.addEventListener('click', (ev) => {
        const pinBtn = ev.target.closest('[data-pin]');
        if (pinBtn) {
          togglePinTile(pinBtn.getAttribute('data-pin'));
          return;
        }
        const muteBtn = ev.target.closest('[data-mute]');
        if (muteBtn) {
          const tile = document.getElementById('tile_' + muteBtn.getAttribute('data-mute'));
          const v = tile && tile.querySelector('video');
          if (v && tile) {
            // A visible click toggles the audible state itself, so an
            // autoplay-blocked remote muted outside the stored choice can
            // be unmuted; hidden clicks only flip the stored choice.
            const hidden = embedMode && !state.roomUi.shellVisible;
            tile.dataset.userMuted = hidden
              ? (tile.dataset.userMuted === '1' ? '0' : '1')
              : (v.muted ? '0' : '1');
            applyTileMutePolicy(tile, v);
            muteBtn.textContent = tile.dataset.userMuted === '1' ? t('tile.unmute') : t('tile.mute');
            if (!v.muted) v.play().catch(() => {});
          }
        }
      });

      // View controls
      els.btnUnmuteView.addEventListener('click', () => {
        // A hidden shell room never unmutes: its audio is policy-controlled.
        if (embedMode && !state.roomUi.shellVisible) return;
        els.videoGrid.querySelectorAll('.video-tile:not(#tile_local)').forEach((tile) => {
          tile.dataset.userMuted = '0';
          const v = tile.querySelector('video');
          applyTileMutePolicy(tile, v);
          if (v) v.play().catch(() => {});
          const b = tile.querySelector('[data-mute]');
          if (b) b.textContent = t('tile.mute');
        });
        showToast(t('view.unmuted.toast'), 'ok');
      });

      function updateStageFullscreen() {
        const expanded = document.fullscreenElement === els.videoStage || els.videoStage.classList.contains('stage-expanded');
        const label = t(expanded ? 'btn.view.exitFullscreen' : 'btn.view.fullscreen');
        els.stageFullscreenBtn.setAttribute('aria-pressed', String(expanded));
        els.stageFullscreenBtn.setAttribute('aria-label', label);
        els.stageFullscreenBtn.title = label;
      }
      function exitStageFullscreen() {
        if (document.fullscreenElement === els.videoStage) {
          document.exitFullscreen().catch(() => showToast(t('view.fullscreen.fail'), 'err'));
        }
        els.videoStage.classList.remove('stage-expanded');
        updateStageFullscreen();
      }
      async function toggleStageFullscreen() {
        if (document.fullscreenElement === els.videoStage || els.videoStage.classList.contains('stage-expanded')) {
          exitStageFullscreen();
          return;
        }
        const epoch = state.roomEpoch;
        if (document.fullscreenEnabled && els.videoStage.requestFullscreen) {
          try { await els.videoStage.requestFullscreen(); return; }
          catch (_) { /* Some mobile browsers only support fullscreen for a single video. */ }
        }
        if (epoch !== state.roomEpoch || !state.roomUi.mediaVisible) return;
        els.videoStage.classList.add('stage-expanded');
        updateStageFullscreen();
        els.stageFullscreenBtn.focus();
      }
      document.addEventListener('fullscreenchange', updateStageFullscreen);
      els.stageFullscreenBtn.addEventListener('click', toggleStageFullscreen);
      els.btnFullscreen.addEventListener('click', toggleStageFullscreen);

      els.btnPip.addEventListener('click', () => {
        const targetVideo = els.videoGrid.querySelector('.video-tile.pinned video') ||
          els.videoGrid.querySelector('.video-tile:not(#tile_local) video') ||
          els.videoGrid.querySelector('video');
        if (document.pictureInPictureEnabled && targetVideo && targetVideo.requestPictureInPicture) {
          targetVideo.requestPictureInPicture().catch(() => showToast(t('view.pip.fail'), 'err'));
        }
      });

      els.btnEnterClean.addEventListener('click', () => {
        document.body.classList.add('obs-clean');
        els.exitCleanBtn.classList.remove('hidden');
      });

      els.exitCleanBtn.addEventListener('click', () => {
        document.body.classList.remove('obs-clean');
        els.exitCleanBtn.classList.add('hidden');
        state.cleanMode = false;
        if (state.mode === 'view') els.hudRoleChip.textContent = t('hud.view');
        // Drop only clean=1; keep the room token, signal and any other args.
        // replaceState (not location.hash) avoids a hashchange re-entry.
        const params = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
        if (params.has('clean')) {
          params.delete('clean');
          const query = params.toString();
          const url = window.location.pathname + window.location.search + (query ? '#' + query : '');
          try { window.history.replaceState(null, '', url); } catch (_) {}
        }
      });

      // One selected-method retry for both manual reconnect buttons. The local
      // stream is preserved (not stopped); one run bump invalidates the old
      // work, then the family(ies) for this room restart on the new run.
      // Shared signaling start: ONE seeking pill + ONE armDiscoveryNotice per
      // room entry / re-apply, before any family opens — the exact-once
      // discovery re-arm after teardown that family startups must not repeat.
      // Skipped when an established peer is already live: keep its real
      // "P2P 已直连" pill instead of a fake seeking state that would never
      // clear if no NEW peer joins.
      function beginSignalingSeek(runId) {
        if (hasConnectedPeer()) return;
        if (state.signalMethod === AUTO_METHOD) {
          setGlobalStatus('status.connecting.auto', 'warn');
        } else if (state.signalMethod === 'mqtt' || state.signalMethod === 'nostr') {
          setGlobalStatus('status.connecting.encrypted', 'warn', { nameKey: state.signalMethod === 'mqtt' ? 'method.mqtt' : 'method.nostr' });
        } else {
          setGlobalStatus('status.connecting.tracker', 'warn');
        }
        armDiscoveryNotice(runId);
      }

      // Tear down only provisional peers: sessions that never reached an open
      // ctrl channel / connected PC keep their discovery PCs from being
      // stranded mid-handshake when the route restarts. Established sessions
      // (open ctrl or connected PC) are intentionally retained so applying
      // saved nodes keeps live media/file transfers running.
      function cleanupProvisionalPeers() {
        Array.from(state.peers.entries()).forEach(([remoteId, session]) => {
          if (!isPeerSessionEstablished(session)) cleanupPeer(remoteId, session);
        });
      }

      // keepEstablished (settings apply): only provisional peers are cleaned,
      // established P2P sessions survive the route restart. Default/omitted
      // (explicit reconnect buttons): full recovery — every peer torn down.
      async function restartSelectedSignaling({ keepEstablished = false } = {}) {
        if (keepEstablished) cleanupProvisionalPeers();
        else {
          closePeerBridge();
          Array.from(state.peers.keys()).forEach((id) => cleanupPeer(id));
        }
        els.p2pErrorOverlay.classList.add('hidden');
        if (state.signalMethod === 'manual') {
          manualDiscardInvite();
          setGlobalStatus('manual.reset.status', 'warn');
          showToast(t('manual.no.reconnect'), 'ok');
          return;
        }
        // One bump invalidates the old signaling run, then ONE shared close of
        // every family (tracker + encrypted + hello timer + discovery PCs)
        // before any new transport opens — replacing maps without stopping
        // leaks handles of the previous run. keepEstablished retains the
        // established PCs AND the media/chat/file epoch: retained sessions
        // adopt the new signaling run (their eventual onclose still cleans up
        // normally) while PC-bound work keeps using state.roomEpoch. A full
        // reconnect tears all peers down, so it bumps the epoch too.
        const runId = ++state.runId;
        if (!keepEstablished) state.roomEpoch++;
        runRoomToken = state.roomId;
        // Stop first: the family teardown identifies OLD-run trickle owners by
        // session.runId, so adopting the retained sessions before it would make
        // that pass skip exactly their stale flush timers/queued candidates.
        // Adoption follows synchronously, before any new family starts, so the
        // retained session's eventual onclose still runs the normal cleanup.
        stopAllSignalFamilies();
        if (keepEstablished) {
          state.peers.forEach((session) => {
            if (isPeerSessionEstablished(session)) session.runId = runId;
          });
        }
        // Shared seek once after teardown: pill + discovery notice, exactly
        // once, before any family opens (baseline omitted the re-arm here).
        beginSignalingSeek(runId);
        const stillOwnsRun = () => isCurrentRun(runId) && roomTokenForRun(runId) === state.roomId;
        if (state.signalMethod === 'mqtt' || state.signalMethod === 'nostr') {
          await startEncryptedRoom(state.signalMethod, runId);
          if (stillOwnsRun()) showToast(t('reconnect.encrypted', { name: (state.signalMethod === 'mqtt' ? t('method.mqtt') : t('method.nostr')) }), 'ok');
          return;
        }
        if (state.signalMethod === AUTO_METHOD) {
          startAutoSignaling(runId);
          if (stillOwnsRun()) showToast(t('reconnect.auto'), 'ok');
          return;
        }
        await startTrackers(runId);
        if (stillOwnsRun()) showToast(t('reconnect.tracker'), 'ok');
      }

      els.btnReconnectView.addEventListener('click', () => {
        restartSelectedSignaling();
      });

      els.retryP2pBtn.addEventListener('click', () => {
        restartSelectedSignaling();
      });

      els.dismissErrorBtn.addEventListener('click', () => {
        els.p2pErrorOverlay.classList.add('hidden');
      });

      // Copy URLs
      els.copyObsUrlBtn.addEventListener('click', () => copyText(els.obsUrlInput.value, t('share.copied.obs')));
      els.copyViewUrlBtn.addEventListener('click', () => copyText(els.viewUrlInput.value, t('share.copied.view')));
      els.copyMeetingUrlBtn.addEventListener('click', () => copyText(els.meetingUrlInput.value, t('share.copied.meeting')));

      // File Drop & Input
      els.fileDropZone.addEventListener('click', () => els.fileInput.click());
      els.fileInput.addEventListener('change', (ev) => {
        if (ev.target.files && ev.target.files.length) {
          enqueueFilesForSend(ev.target.files);
          ev.target.value = '';
        }
      });

      els.fileDropZone.addEventListener('dragover', (ev) => {
        ev.preventDefault();
        els.fileDropZone.classList.add('dragover');
      });
      els.fileDropZone.addEventListener('dragleave', () => {
        els.fileDropZone.classList.remove('dragover');
      });
      els.fileDropZone.addEventListener('drop', (ev) => {
        ev.preventDefault();
        els.fileDropZone.classList.remove('dragover');
        if (ev.dataTransfer && ev.dataTransfer.files.length) {
          enqueueFilesForSend(ev.dataTransfer.files);
        }
      });

      // Keep live receive URLs available for repeated downloads until leave.
      els.transferList.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-dl]');
        const item = btn && state.transfers.get(btn.getAttribute('data-dl'));
        if (item?.blobUrl) triggerDownload(item.blobUrl, item.name);
      });

      // Conversation shell controls: presentation only.
      els.roomMediaBtn.addEventListener('click', () => {
        setMediaVisible(!state.roomUi.mediaVisible, true);
      });
      els.roomDetailsBtn.addEventListener('click', () => setDetailsOpen(!state.roomUi.detailsOpen));
      els.roomDetailsCloseBtn.addEventListener('click', () => setDetailsOpen(false));
      // Room details: shared content (native collapsed details; lazy while closed).
      if (els.roomShared) {
        els.roomShared.addEventListener('toggle', () => {
          if (els.roomShared.open) renderRoomShared();
          else clearRoomSharedRows();
        });
      }
      if (els.sharedFilesBtn) els.sharedFilesBtn.addEventListener('click', () => setRoomSharedTab('files'));
      if (els.sharedLinksBtn) els.sharedLinksBtn.addEventListener('click', () => setRoomSharedTab('links'));
      if (els.sharedSearch) {
        els.sharedSearch.addEventListener('input', () => {
          state.roomUi.sharedLimit = ROOM_SHARED_PAGE_SIZE;
          if (els.roomShared && els.roomShared.open) renderRoomShared();
        });
      }
      if (els.sharedMoreBtn) {
        els.sharedMoreBtn.addEventListener('click', () => {
          state.roomUi.sharedLimit += ROOM_SHARED_PAGE_SIZE;
          if (els.roomShared && els.roomShared.open) renderRoomShared();
        });
      }
      if (els.sharedList) {
        els.sharedList.addEventListener('click', async (ev) => {
          const copy = ev.target.closest ? ev.target.closest('.shared-copy') : null;
          if (copy) {
            ev.preventDefault();
            ev.stopPropagation();
            const url = copy.dataset.sharedUrl || '';
            if (url) await copyText(url, t('shared.copied'));
            return;
          }
          const jump = ev.target.closest ? ev.target.closest('.shared-jump') : null;
          if (!jump) return;
          const id = jump.dataset.sharedId || '';
          if (!id) return;
          ev.preventDefault();
          setDetailsOpen(false);
          setMobilePane('chat');
          revealChatRecord(id);
        });
      }
      els.conversationBackBtn.addEventListener('click', () => {
        setMobilePane('nav');
        els.conversationNavCloseBtn.focus();
      });
      els.conversationNavCloseBtn.addEventListener('click', () => {
        setMobilePane('chat');
        els.conversationBackBtn.focus();
      });
      if (els.conversationCollapseBtn) {
        els.conversationCollapseBtn.addEventListener('click', () => {
          setConversationCollapsed(!state.roomUi.conversationCollapsed);
        });
        // State-dependent labels (collapse vs expand) survive a locale switch.
        document.addEventListener('vdonzsi:langchange', updateConversationCollapseUI);
      }
      els.conversationLeaveBtn.addEventListener('click', () => {
        if (shellActive() && state.shell.visibleRoom) { shellLeaveRoom(state.shell.visibleRoom); return; }
        leaveCurrentRoom(true);
        enterMode('home', '');
      });
      // Search filters the sidebar by the full room id (or preview); clearing
      // restores every row and never switches the visible room.
      const syncSearchClear = () => {
        if (!els.conversationSearchClearBtn) return;
        els.conversationSearchClearBtn.classList.toggle('hidden', !(els.conversationSearchInput && els.conversationSearchInput.value));
      };
      const applySearch = (value) => {
        state.roomUi.searchQuery = String(value || '');
        syncSearchClear();
        renderConversationList();
      };
      if (els.conversationSearchInput) {
        els.conversationSearchInput.addEventListener('input', () => applySearch(els.conversationSearchInput.value));
        els.conversationSearchInput.addEventListener('search', () => applySearch(els.conversationSearchInput.value));
        // Escape clears like the native clear affordance, keeping focus.
        els.conversationSearchInput.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Escape' || !els.conversationSearchInput.value) return;
          ev.preventDefault();
          els.conversationSearchInput.value = '';
          applySearch('');
        });
      }
      if (els.conversationSearchClearBtn) {
        els.conversationSearchClearBtn.addEventListener('click', () => {
          if (els.conversationSearchInput) { els.conversationSearchInput.value = ''; els.conversationSearchInput.focus(); }
          applySearch('');
        });
      }
      // Filter tabs + the empty-state clear shortcut share one setter: any
      // tab click re-renders with the new filter (search still applies);
      // clearing resets filter AND search text like the × affordance.
      const applyRoomFilter = (value) => {
        state.roomUi.roomFilter = ROOM_FILTERS.includes(value) ? value : 'all';
        renderConversationList();
      };
      const clearRoomFilterAndSearch = () => {
        state.roomUi.roomFilter = 'all';
        state.roomUi.searchQuery = '';
        if (els.conversationSearchInput) els.conversationSearchInput.value = '';
        syncSearchClear();
        renderConversationList();
      };
      if (els.conversationFilterBar) {
        els.conversationFilterBar.addEventListener('click', (ev) => {
          const tab = ev.target.closest('[data-room-filter]');
          if (!tab) return;
          applyRoomFilter(tab.dataset.roomFilter);
        });
      }
      els.conversationList.addEventListener('click', (ev) => {
        const clearFilter = ev.target.closest('[data-clear-room-filter]');
        if (clearFilter) {
          clearRoomFilterAndSearch();
          return;
        }
        const pin = ev.target.closest('[data-pin-room-id]');
        if (pin) {
          toggleSavedRoomPinned(pin.getAttribute('data-pin-room-id'));
          return;
        }
        const mute = ev.target.closest('[data-mute-room-id]');
        if (mute) {
          toggleRoomMuted(mute.getAttribute('data-mute-room-id'));
          return;
        }
        const leave = ev.target.closest('[data-leave-room-id]');
        if (leave) {
          // Ends only THIS room's session; its saved row stays (offline).
          shellLeaveRoom(leave.getAttribute('data-leave-room-id'));
          return;
        }
        const remove = ev.target.closest('[data-remove-room-id]');
        if (remove) {
          removeSavedRoom(remove.getAttribute('data-remove-room-id'));
          return;
        }
        const item = ev.target.closest('.conversation-item');
        if (!item) return;
        const roomId = item.getAttribute('data-room-id');
        const mode = item.getAttribute('data-mode');
        if (!roomId || !mode) return;
        if (shellActive()) {
          // Join (if offline) and switch; live rooms keep running. Never
          // leaves another room.
          if (!shellEnsureRoom(roomId)) return;
          setMobilePane('chat');
          return;
        }
        if (roomId === state.roomId && mode === state.mode) { setMobilePane('chat'); return; }
        // Selection reuses the existing hash → enterMode lifecycle, so the
        // current room leaves cleanly and the chosen route re-enters.
        const signal = item.getAttribute('data-signal') || state.signalMethod || 'tracker';
        window.location.hash = formatRoomHash({ mode, roomId, signal });
      });
      els.chatJumpLatestBtn.addEventListener('click', scrollChatToLatest);
      // Selection bar controls replace the composer while selecting.
      if (els.chatSelectionCopy) els.chatSelectionCopy.addEventListener('click', () => { copySelectedChatMessages(); });
      if (els.chatSelectionDelete) els.chatSelectionDelete.addEventListener('click', () => { confirmDeleteSelectedChat(); });
      if (els.chatSelectionCancel) els.chatSelectionCancel.addEventListener('click', () => exitChatSelection({ focus: true }));
      // Reply bar: cancel, or jump to (and flash) the referenced original.
      // In edit mode the same bar labels the edit and cancel restores the
      // draft that was in the composer before editing began.
      els.chatReplyCancel.addEventListener('click', () => {
        if (state.roomUi.chatEditing) { cancelChatEdit(true); if (els.chatInput) els.chatInput.focus(); return; }
        cancelChatReply();
        els.chatInput.focus();
      });
      els.chatReplyBar.addEventListener('click', (ev) => {
        if (ev.target.closest('#chatReplyCancel')) return;
        if (state.roomUi.chatEditing) { revealChatRecord(state.roomUi.chatEditing.id); return; }
        const reply = state.roomUi.chatReply;
        if (reply) revealChatRecord(reply.id);
      });
      // Selection mode: any click/tap inside a bubble (including child
      // controls) toggles that message and never triggers reply/download/etc.
      els.chatList.addEventListener('click', (ev) => {
        if (!(state.roomUi.chatSelection instanceof Set)) return;
        const msg = ev.target && ev.target.closest ? ev.target.closest('.chat-msg[data-chat-id]') : null;
        if (!msg) return;
        ev.preventDefault();
        ev.stopPropagation();
        toggleChatSelection(msg.dataset.chatId);
      }, true);
      // Keyboard selection: Space/Enter toggles the focused bubble; Escape
      // cancels the mode (document capture covers focus anywhere).
      els.chatList.addEventListener('keydown', (ev) => {
        if (!(state.roomUi.chatSelection instanceof Set)) return;
        if (ev.key === ' ' || ev.key === 'Spacebar' || ev.key === 'Enter') {
          const msg = ev.target && ev.target.closest ? ev.target.closest('.chat-msg[data-chat-id]') : null;
          if (!msg) return;
          ev.preventDefault();
          ev.stopPropagation();
          toggleChatSelection(msg.dataset.chatId);
        }
      }, true);
      // Quote, per-bubble reply, react button and reaction chips.
      els.chatList.addEventListener('click', (ev) => {
        const receipt = ev.target.closest('.chat-receipt');
        if (receipt) {
          const rec = chatRecordById(receipt.closest('[data-chat-id]').dataset.chatId);
          if (!rec?.readers?.length) return;
          const dialog = els.chatReceiptDetails;
          dialog.dataset.recordId = rec.id;
          renderReceiptDetails(rec);
          dialog.showModal();
          return;
        }
        const quote = ev.target.closest('[data-chat-quote]');
        if (quote) { revealChatRecord(quote.getAttribute('data-chat-quote')); return; }
        const reactBtn = ev.target.closest('[data-chat-react]');
        if (reactBtn) {
          ev.preventDefault();
          openChatEmojiPicker(reactBtn.getAttribute('data-chat-react'), reactBtn);
          return;
        }
        const reactionBtn = ev.target.closest('.chat-reaction[data-emoji]');
        if (reactionBtn) {
          const msgEl = reactionBtn.closest('.chat-msg[data-chat-id]');
          const rec = msgEl && chatRecordById(msgEl.dataset.chatId);
          if (rec) toggleChatReaction(rec, reactionBtn.getAttribute('data-emoji'));
          return;
        }
        const reply = ev.target.closest('[data-chat-reply]');
        if (reply) beginChatReply(reply.getAttribute('data-chat-reply'));
      });
      els.chatReceiptDetails.addEventListener('close', () => {
        delete els.chatReceiptDetails.dataset.recordId;
        els.chatReceiptDetails.querySelector('ul').replaceChildren();
      });
      // Chat find: header magnifier opens the bar above the timeline; Enter
      // goes forward, Shift+Enter back, Escape closes. Composition (IME) keys
      // are ignored so confirming a candidate never jumps the result.
      els.chatSearchBtn.addEventListener('click', () => {
        setChatSearchOpen(!chatSearchState().open);
      });
      els.chatSearchResultsBtn.addEventListener('click', () => {
        if (els.chatSearchResultsBtn.disabled) return;
        const ui = chatSearchState();
        if (!ui.open) return;
        setChatSearchResultsOpen(!ui.resultsOpen);
      });
      els.chatSearchResults.addEventListener('click', (ev) => {
        const row = ev.target && ev.target.closest ? ev.target.closest('.chat-search-result') : null;
        if (!row) return;
        const id = row.getAttribute('data-search-id');
        if (id) selectChatSearchResult(id);
      });
      els.chatSearchClose.addEventListener('click', () => setChatSearchOpen(false));
      els.chatSearchPrev.addEventListener('click', () => chatSearchStep(-1));
      els.chatSearchNext.addEventListener('click', () => chatSearchStep(1));
      els.chatSearchInput.addEventListener('input', () => {
        chatSearchState().query = els.chatSearchInput.value;
        refreshChatSearch(true);
      });
      els.chatSearchInput.addEventListener('keydown', (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Escape') {
          ev.preventDefault();
          if (chatSearchState().resultsOpen) setChatSearchResultsOpen(false, { focus: true });
          else setChatSearchOpen(false);
          return;
        }
        if (ev.key === 'Enter') {
          ev.preventDefault();
          chatSearchStep(ev.shiftKey ? -1 : 1);
        }
      });
      document.addEventListener('keydown', onConversationEscape);
      // Crossing the 720px breakpoint changes which panes are overlays: keep
      // inert/focus rules in sync (desktop clears every inert flag).
      window.addEventListener('resize', () => syncMobileInert());
      els.chatList.addEventListener('scroll', onChatListScroll, { passive: true });
      els.chatList.addEventListener('scroll', scheduleChatReadRefresh, { passive: true });
      if (els.copyChatUrlBtn) els.copyChatUrlBtn.addEventListener('click', () => copyText(els.chatUrlInput.value, t('share.copied.chat')));

      // Chat & voice controls (shared conversation card; hidden under OBS clean)
      els.chatComposer.addEventListener('submit', (ev) => {
        ev.preventDefault();
        sendChatText();
      });
      els.chatInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && state.roomUi.chatEditing) {
          ev.preventDefault();
          cancelChatEdit(true);
          return;
        }
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          sendChatText();
        }
      });
      // Only the JS fallback path listens for growth; the draft bridge
      // listens separately and posts only on nonempty/empty transitions.
      els.chatInput.addEventListener('input', () => { autoGrowChatInput(); embedSyncDraft(); signalChatTypingFromInput(); });
      els.chatAttachBtn.addEventListener('click', () => els.chatFileInput.click());
      els.chatFileInput.addEventListener('change', (ev) => {
        if (ev.target.files && ev.target.files.length) sendChatFiles(ev.target.files);
        ev.target.value = '';
      });
      els.chatClearBtn.addEventListener('click', () => {
        if (state.chatRecords.length && !window.confirm(t('chat.clear.confirm'))) return;
        clearChatHistory().then((statusKey) => {
          // The toast reports what the DURABLE clear did, not a blanket
          // success: a byte-cleanup or persist failure surfaces its own
          // localized failure status instead of "cleared".
          showToast(t(statusKey || 'chat.cleared'), statusKey === 'chat.cleared' ? 'ok' : 'err');
        });
      });
      // Message context menu: right-click, touch long-press, and keyboard
      // (Shift+F10 / Menu key while focus is in the message) all resolve
      // through .chat-msg[data-chat-id] delegation. Actions re-validate the
      // record at click time, so a menu left open across a room switch or a
      // delete can never act on a stale id.
      let chatMenuId = null;
      let chatMenuReturnFocus = null;
      let chatLongPress = null;
      function chatRecordById(id) {
        return id ? state.chatRecords.find((r) => r.id === id) || null : null;
      }
      function hideChatContextMenu(restoreFocus) {
        const menu = els.chatContextMenu;
        if (!menu || menu.classList.contains('hidden')) { chatMenuId = null; return; }
        menu.classList.add('hidden');
        scheduleChatReadRefresh();
        chatMenuId = null;
        if (restoreFocus && chatMenuReturnFocus && chatMenuReturnFocus.isConnected) {
          chatMenuReturnFocus.focus({ preventScroll: true });
        }
        chatMenuReturnFocus = null;
      }
      function showChatContextMenu(id, x, y) {
        const menu = els.chatContextMenu;
        const rec = chatRecordById(id);
        if (!menu || !rec || state.roomUi.chatSelection instanceof Set) return;
        ensureChatContextActions();
        hideChatEmojiPicker();
        hideConversationContextMenu(false);
        cancelConversationLongPress();
        const editAction = menu.querySelector('[data-chat-action="edit"]');
        if (editAction) editAction.classList.toggle('hidden', rec.mine !== true || rec.kind !== 'text');
        resetChatSwipe();
        chatMenuId = id;
        chatMenuReturnFocus = document.activeElement && els.chatList.contains(document.activeElement)
          ? document.activeElement : null;
        menu.classList.remove('hidden');
        const vw = window.innerWidth || document.documentElement.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement.clientHeight || 0;
        const rect = menu.getBoundingClientRect();
        const left = Math.max(4, Math.min(x, Math.max(4, vw - rect.width - 4)));
        const top = Math.max(4, Math.min(y, Math.max(4, vh - rect.height - 4)));
        menu.style.left = left + 'px';
        menu.style.top = top + 'px';
        const first = menu.querySelector('[data-chat-action]');
        if (first) first.focus({ preventScroll: true });
        menu.dataset.chatMenuId = id;
      }
      function chatMenuPoint(ev) {
        const t = ev.touches && ev.touches[0] ? ev.touches[0] : ev.changedTouches && ev.changedTouches[0] ? ev.changedTouches[0] : ev;
        return { x: t.clientX, y: t.clientY };
      }
      function cancelChatLongPress() {
        if (chatLongPress) { clearTimeout(chatLongPress.timer); chatLongPress = null; }
      }
      if (els.chatList) {
        els.chatList.addEventListener('contextmenu', (ev) => {
          if (state.roomUi.chatSelection instanceof Set) { ev.preventDefault(); return; }
          const msg = ev.target.closest && ev.target.closest('.chat-msg[data-chat-id]');
          const id = msg && msg.dataset.chatId;
          if (!id || !chatRecordById(id)) return;
          ev.preventDefault();
          showChatContextMenu(id, ev.clientX, ev.clientY);
        });
        els.chatList.addEventListener('touchstart', (ev) => {
          cancelChatLongPress();
          if (state.roomUi.chatSelection instanceof Set) return;
          if (ev.touches.length !== 1) return;
          // Controls (delete/download) keep their native tap: never arm a
          // long press on them, and never shadow the browser's own menu.
          if (ev.target.closest && ev.target.closest('button, a, input, textarea, select, [data-chat-dl], [data-chat-del]')) return;
          const msg = ev.target.closest && ev.target.closest('.chat-msg[data-chat-id]');
          const id = msg && msg.dataset.chatId;
          if (!id || !chatRecordById(id)) return;
          const p = chatMenuPoint(ev);
          chatLongPress = {
            x: p.x, y: p.y,
            recognized: false,
            timer: setTimeout(() => {
              const pending = chatLongPress;
              if (!pending || !chatRecordById(id)) { chatLongPress = null; return; }
              pending.timer = null;
              pending.recognized = true;
              showChatContextMenu(id, pending.x, pending.y);
              if (navigator.vibrate) { try { navigator.vibrate(10); } catch (_) {} }
            }, 500),
          };
        }, { passive: true });
        const cancelLongPress = (ev) => {
          if (!chatLongPress || chatLongPress.recognized) return;
          const p = chatMenuPoint(ev);
          const dx = p.x - chatLongPress.x;
          const dy = p.y - chatLongPress.y;
          if (dx * dx + dy * dy > 100) cancelChatLongPress();
        };
        els.chatList.addEventListener('touchmove', cancelLongPress, { passive: true });
        // Non-passive touchend: only a recognized long press prevents the
        // release's synthetic click; normal taps keep default behavior.
        els.chatList.addEventListener('touchend', (ev) => {
          const press = chatLongPress;
          if (!press) return;
          cancelChatLongPress();
          if (press.recognized && ev.cancelable) ev.preventDefault();
        }, { passive: false });
        els.chatList.addEventListener('touchcancel', cancelChatLongPress, { passive: true });
        els.chatList.addEventListener('keydown', (ev) => {
          if (state.roomUi.chatSelection instanceof Set) return;
          const isMenuKey = ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey);
          if (!isMenuKey) return;
          const msg = ev.target.closest && ev.target.closest('.chat-msg[data-chat-id]');
          const id = msg && msg.dataset.chatId;
          if (!id || !chatRecordById(id)) return;
          ev.preventDefault();
          const rect = msg.getBoundingClientRect();
          showChatContextMenu(id, rect.left + 8, rect.bottom - 8);
        });
      }
      document.addEventListener('pointerdown', (ev) => {
        if (chatEmojiPickerId && ev.target && ev.target.closest &&
          !ev.target.closest('.chat-emoji-picker') && !ev.target.closest('[data-chat-react]')) hideChatEmojiPicker();
        if (els.chatContextMenu && !els.chatContextMenu.classList.contains('hidden')
          && !ev.target.closest('#chatContextMenu')) hideChatContextMenu(false);
        if (shellActive() && els.conversationContextMenu && !els.conversationContextMenu.classList.contains('hidden')
          && !(ev.target && ev.target.closest && ev.target.closest('#conversationContextMenu'))) {
          hideConversationContextMenu(true);
          clearConversationLongPress();
        }
      }, true);
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && els.videoStage.classList.contains('stage-expanded')) {
          ev.preventDefault();
          exitStageFullscreen();
          return;
        }
        if (ev.key === 'Escape' && chatSearchState().resultsOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          setChatSearchResultsOpen(false, { focus: true });
          return;
        }
        if (ev.key === 'Escape' && chatSearchState().open && els.chatSearchBar && els.chatSearchBar.contains(document.activeElement)) {
          ev.preventDefault();
          ev.stopPropagation();
          setChatSearchOpen(false);
          return;
        }
        if (ev.key === 'Escape' && state.roomUi.chatSelection instanceof Set) {
          ev.preventDefault();
          ev.stopPropagation();
          exitChatSelection({ focus: true });
          return;
        }
        if (ev.key === 'Escape' && state.roomUi.chatEditing) {
          ev.preventDefault();
          cancelChatEdit(true);
          return;
        }
        if (ev.key === 'Escape' && chatEmojiPickerId) {
          ev.preventDefault();
          hideChatEmojiPicker();
          return;
        }
        if (els.chatContextMenu && !els.chatContextMenu.classList.contains('hidden')) {
          const items = Array.from(els.chatContextMenu.querySelectorAll('[data-chat-action]'));
          const idx = items.indexOf(document.activeElement);
          if (ev.key === 'Escape') {
            ev.preventDefault();
            hideChatContextMenu(true);
            return;
          }
          if (idx >= 0 && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
            ev.preventDefault();
            const next = ev.key === 'ArrowDown'
              ? items[(idx + 1) % items.length]
              : items[(idx - 1 + items.length) % items.length];
            if (next) next.focus({ preventScroll: true });
            return;
          }
        }
        if (shellActive() && els.conversationContextMenu && !els.conversationContextMenu.classList.contains('hidden')) {
          const items = Array.from(els.conversationContextMenu.querySelectorAll('[data-conversation-action]:not([disabled])'));
          const idx = items.indexOf(document.activeElement);
          if (ev.key === 'Escape') {
            ev.preventDefault();
            hideConversationContextMenu(true);
            return;
          }
          if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && items.length) {
            ev.preventDefault();
            const next = idx < 0
              ? items[0]
              : ev.key === 'ArrowDown'
                ? items[(idx + 1) % items.length]
                : items[(idx - 1 + items.length) % items.length];
            if (next) next.focus({ preventScroll: true });
            return;
          }
        }
      }, true);
      window.addEventListener('resize', () => { hideChatContextMenu(false); hideChatEmojiPicker(); if (shellActive()) { hideConversationContextMenu(false); cancelConversationLongPress(); } });
      // Shared confirm+delete flow for the per-bubble × button and the
      // context-menu delete action (called directly, never synthetically).
      async function confirmDeleteChatRecord(id) {
        if (!id || !state.chatRecords.some((r) => r.id === id)) return;
        if (!window.confirm(t('chat.delete.confirm'))) return;
        const ctx = state.chatRoomCtx;
        const status = await deleteChatRecords(new Set([id]));
        if (state.chatRoomCtx === ctx) showToast(t(status), status === 'chat.deleted' ? 'ok' : 'err');
      }
      if (els.chatContextMenu) {
        els.chatContextMenu.addEventListener('click', async (ev) => {
          const btn = ev.target.closest('[data-chat-action]');
          if (!btn) return;
          const rec = chatRecordById(chatMenuId);
          const action = btn.getAttribute('data-chat-action');
          hideChatContextMenu(false);
          if (!rec) return;
          if (action === 'reply') {
            beginChatReply(rec.id);
          } else if (action === 'select') {
            enterChatSelection(rec.id);
          } else if (action === 'react') {
            openChatEmojiPicker(rec.id);
          } else if (action === 'edit') {
            if (rec.mine === true && rec.kind === 'text') beginChatEdit(rec.id);
          } else if (action === 'pin') {
            pinChatMessage(rec.id);
          } else if (action === 'copy') {
            const text = rec.kind === 'file' && rec.file
              ? [rec.text || '', rec.file.name || ''].filter(Boolean).join('\n')
              : (rec.text || '');
            await copyText(text, t('chat.copied'));
          } else if (action === 'delete') {
            await confirmDeleteChatRecord(rec.id);
          }
        });
      }
      // Conversation-list context menu: one reusable menu for desktop
      // right-click, mobile long-press, and Shift+F10/Menu. It reuses the
      // existing pin/delete actions and session unread state.
      let conversationMenuRoomId = null;
      let conversationMenuReturnFocus = null;
      let conversationLongPress = null;
      let conversationSuppressClickRoomId = null;
      function conversationRowOf(roomId) {
        if (!els.conversationList) return null;
        return Array.from(els.conversationList.querySelectorAll('.conversation-row'))
          .find((row) => row.dataset.roomId === roomId) || null;
      }
      function syncConversationMenuToRow() {
        if (!conversationMenuRoomId) return;
        const row = conversationRowOf(conversationMenuRoomId);
        if (!row) { hideConversationContextMenu(false); return; }
        if (!conversationMenuReturnFocus || !conversationMenuReturnFocus.isConnected) {
          conversationMenuReturnFocus = row.querySelector('.conversation-item');
        }
        if (els.conversationContextMenu && !els.conversationContextMenu.classList.contains('hidden')) {
          setConversationMenuState(conversationMenuRoomId);
        }
      }
      function hideConversationContextMenu(restoreFocus) {
        const menu = els.conversationContextMenu;
        conversationSuppressClickRoomId = null;
        if (!menu || menu.classList.contains('hidden')) { conversationMenuRoomId = null; return; }
        menu.classList.add('hidden');
        conversationMenuRoomId = null;
        if (restoreFocus && conversationMenuReturnFocus && conversationMenuReturnFocus.isConnected) {
          conversationMenuReturnFocus.focus({ preventScroll: true });
        }
        conversationMenuReturnFocus = null;
      }
      function setConversationMenuState(roomId) {
        const menu = els.conversationContextMenu;
        const id = normalizeRoomToken(roomId);
        if (!menu || !id || !shellActive()) return;
        const entry = savedRoomEntry(id);
        const room = shellActive() ? shellRoomOf(id) : null;
        const pinned = !!(entry && entry.pinned === true);
        const muted = isRoomMuted(id);
        const canRead = !!(room && room.unread > 0);
        const pinBtn = menu.querySelector('[data-conversation-action="pin"]');
        if (pinBtn) {
          const key = pinned ? 'conversation.menu.unpin' : 'conversation.menu.pin';
          pinBtn.setAttribute('data-i18n', key);
          pinBtn.textContent = t(key);
          pinBtn.disabled = !entry;
        }
        const readBtn = menu.querySelector('[data-conversation-action="read"]');
        if (readBtn) {
          readBtn.setAttribute('data-i18n', 'conversation.menu.read');
          readBtn.textContent = t('conversation.menu.read');
          readBtn.disabled = !canRead;
        }
        const muteBtn = menu.querySelector('[data-conversation-action="mute"]');
        if (muteBtn) {
          const key = muted ? 'conversation.menu.unmute' : 'conversation.menu.mute';
          muteBtn.setAttribute('data-i18n', key);
          muteBtn.textContent = t(key);
          muteBtn.disabled = false;
        }
        const deleteBtn = menu.querySelector('[data-conversation-action="delete"]');
        if (deleteBtn) {
          deleteBtn.setAttribute('data-i18n', 'conversation.menu.delete');
          deleteBtn.textContent = t('conversation.menu.delete');
          deleteBtn.disabled = false;
        }
        for (const btn of menu.querySelectorAll('[data-conversation-action]')) btn.dataset.roomId = id;
      }
      function showConversationContextMenu(roomId, x, y) {
        const menu = els.conversationContextMenu;
        const id = normalizeRoomToken(roomId);
        if (!menu || !id || !shellActive()) return;
        const row = conversationRowOf(id);
        if (!row) return;
        hideChatContextMenu(false);
        hideChatEmojiPicker();
        conversationMenuRoomId = id;
        const active = document.activeElement;
        conversationMenuReturnFocus = active && row.contains(active) ? active : row.querySelector('.conversation-item');
        setConversationMenuState(id);
        menu.classList.remove('hidden');
        const vw = window.innerWidth || document.documentElement.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement.clientHeight || 0;
        const rect = menu.getBoundingClientRect();
        const left = Math.max(4, Math.min(x, Math.max(4, vw - rect.width - 4)));
        const top = Math.max(4, Math.min(y, Math.max(4, vh - rect.height - 4)));
        menu.style.left = left + 'px';
        menu.style.top = top + 'px';
        menu.dataset.roomId = id;
        const first = menu.querySelector('[data-conversation-action]:not([disabled])');
        if (first) first.focus({ preventScroll: true });
      }
      function conversationMenuPoint(ev) {
        const t = ev.touches && ev.touches[0] ? ev.touches[0] : ev.changedTouches && ev.changedTouches[0] ? ev.changedTouches[0] : ev;
        return { x: t.clientX, y: t.clientY };
      }
      function clearConversationLongPress() {
        if (!conversationLongPress) return;
        if (conversationLongPress.timer) clearTimeout(conversationLongPress.timer);
        conversationLongPress = null;
      }
      function cancelConversationLongPress() {
        if (!conversationLongPress || conversationLongPress.recognized) return;
        clearConversationLongPress();
      }
      if (shellActive() && els.conversationList) {
        els.conversationList.addEventListener('click', (ev) => {
          if (!conversationSuppressClickRoomId) return;
          const suppressRoom = conversationSuppressClickRoomId;
          conversationSuppressClickRoomId = null;
          const menu = els.conversationContextMenu;
          const stillOpen = !!(menu && !menu.classList.contains('hidden') && conversationMenuRoomId === suppressRoom);
          const row = ev.target && ev.target.closest ? ev.target.closest('.conversation-row[data-room-id]') : null;
          if (!stillOpen || !row || row.dataset.roomId !== suppressRoom) return;
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        }, true);
        els.conversationList.addEventListener('contextmenu', (ev) => {
          const row = ev.target.closest && ev.target.closest('.conversation-row[data-room-id]');
          const roomId = row && row.getAttribute('data-room-id');
          if (!roomId) return;
          ev.preventDefault();
          const menu = els.conversationContextMenu;
          const pending = conversationLongPress;
          if (pending && pending.roomId === roomId) {
            if (pending.timer) { clearTimeout(pending.timer); pending.timer = null; }
            pending.recognized = true;
            conversationSuppressClickRoomId = pending.roomId;
            if (menu && !menu.classList.contains('hidden') && conversationMenuRoomId === roomId) return;
            showConversationContextMenu(roomId, pending.x, pending.y);
            return;
          }
          if (pending) clearConversationLongPress();
          if (menu && !menu.classList.contains('hidden') && conversationMenuRoomId === roomId) return;
          conversationSuppressClickRoomId = null;
          showConversationContextMenu(roomId, ev.clientX, ev.clientY);
        });
        els.conversationList.addEventListener('touchstart', (ev) => {
          clearConversationLongPress();
          conversationSuppressClickRoomId = null;
          if (!ev.touches || ev.touches.length !== 1) return;
          if (ev.target.closest && ev.target.closest('[data-pin-room-id], [data-mute-room-id], [data-leave-room-id], [data-remove-room-id]')) return;
          const row = ev.target.closest && ev.target.closest('.conversation-row[data-room-id]');
          const roomId = row && row.dataset.roomId;
          if (!roomId) return;
          const p = conversationMenuPoint(ev);
          conversationLongPress = {
            x: p.x, y: p.y, roomId, recognized: false,
            timer: setTimeout(() => {
              const pending = conversationLongPress;
              if (!pending || !conversationRowOf(pending.roomId)) { conversationLongPress = null; return; }
              pending.timer = null;
              pending.recognized = true;
              conversationSuppressClickRoomId = pending.roomId;
              showConversationContextMenu(pending.roomId, pending.x, pending.y);
              if (navigator.vibrate) { try { navigator.vibrate(10); } catch (_) {} }
            }, 500),
          };
        }, { passive: true });
        els.conversationList.addEventListener('touchmove', (ev) => {
          if (!conversationLongPress || conversationLongPress.recognized) return;
          const p = conversationMenuPoint(ev);
          const dx = p.x - conversationLongPress.x;
          const dy = p.y - conversationLongPress.y;
          if (dx * dx + dy * dy > 100) cancelConversationLongPress();
        }, { passive: true });
        els.conversationList.addEventListener('touchend', (ev) => {
          const press = conversationLongPress;
          if (!press) return;
          clearConversationLongPress();
          if (press.recognized && ev.cancelable) ev.preventDefault();
        }, { passive: false });
        els.conversationList.addEventListener('touchcancel', clearConversationLongPress, { passive: true });
        els.conversationList.addEventListener('scroll', cancelConversationLongPress, { passive: true });
        els.conversationList.addEventListener('keydown', (ev) => {
          const isMenuKey = ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey);
          if (!isMenuKey) return;
          const row = ev.target.closest && ev.target.closest('.conversation-row[data-room-id]');
          const roomId = row && row.dataset.roomId;
          if (!roomId) return;
          ev.preventDefault();
          const anchor = ev.target.closest('.conversation-item') || row;
          const rect = anchor.getBoundingClientRect();
          showConversationContextMenu(roomId, rect.left + 8, rect.bottom - 8);
        });
      }
      if (shellActive() && els.conversationNav) els.conversationNav.addEventListener('scroll', cancelConversationLongPress, { passive: true });
      if (shellActive()) window.addEventListener('scroll', cancelConversationLongPress, { passive: true });
      if (shellActive()) document.addEventListener('touchstart', (ev) => {
        const menu = els.conversationContextMenu;
        if (menu && !menu.classList.contains('hidden') && ev.target && ev.target.closest && !ev.target.closest('#conversationContextMenu')) {
          hideConversationContextMenu(true);
          clearConversationLongPress();
        }
      }, true);
      if (shellActive() && els.conversationContextMenu) {
        els.conversationContextMenu.addEventListener('click', (ev) => {
          if (!shellActive()) return;
          const btn = ev.target.closest('[data-conversation-action]');
          if (!btn || btn.disabled) return;
          const action = btn.getAttribute('data-conversation-action');
          const roomId = conversationMenuRoomId || btn.getAttribute('data-room-id');
          hideConversationContextMenu(true);
          if (!roomId) return;
          if (action === 'pin') {
            if (savedRoomEntry(roomId)) toggleSavedRoomPinned(roomId);
          } else if (action === 'read') {
            markConversationRead(roomId);
          } else if (action === 'mute') {
            toggleRoomMuted(roomId);
          } else if (action === 'delete') {
            removeSavedRoom(roomId);
          }
        });
      }
      // Swipe LEFT on a bubble body replies to that message. Horizontal
      // intent only, one pointer; vertical scroll, long-press and taps stay
      // native. The list's own click delegation handles the reply button.
      els.chatList.addEventListener('touchstart', (ev) => {
        if (state.roomUi.chatSelection instanceof Set) return resetChatSwipe();
        if (!ev.touches || ev.touches.length !== 1 || (ev.targetTouches && ev.targetTouches.length !== 1)) return resetChatSwipe();
        const touch = ev.touches[0];
        if (!touch || (ev.target.closest('button, input, textarea, select, a, [data-chat-dl], [data-chat-del], [data-chat-reply], [data-chat-quote]'))) return resetChatSwipe();
        const node = ev.target.closest('.chat-msg');
        if (!node) return resetChatSwipe();
        resetChatSwipe();
        chatSwipe = { id: node.dataset.chatId, node, x: touch.clientX, y: touch.clientY, dx: 0, armed: false };
      }, { passive: true });
      els.chatList.addEventListener('touchmove', (ev) => {
        if (state.roomUi.chatSelection instanceof Set) return resetChatSwipe();
        if (!chatSwipe) return;
        if (!ev.touches || ev.touches.length !== 1 || (ev.targetTouches && ev.targetTouches.length !== 1) || !ev.touches[0]) return resetChatSwipe();
        const dx = ev.touches[0].clientX - chatSwipe.x;
        const dy = ev.touches[0].clientY - chatSwipe.y;
        if (Math.abs(dy) > Math.abs(dx)) return resetChatSwipe();
        chatSwipe.dx = dx;
        if (dx < -12) {
          chatSwipe.armed = true;
          chatSwipe.node.classList.add('chat-swiping');
          chatSwipe.node.style.transform = `translateX(${Math.max(dx, -56)}px)`;
        }
      }, { passive: true });
      const finishChatSwipe = (ev, fire) => {
        if (state.roomUi.chatSelection instanceof Set) { resetChatSwipe(); return; }
        if (!chatSwipe) return;
        const { id, armed, dx } = chatSwipe;
        resetChatSwipe();
        if (fire && armed && dx <= -24) beginChatReply(id);
      };
      els.chatList.addEventListener('touchend', (ev) => finishChatSwipe(ev, true), { passive: true });
      els.chatList.addEventListener('touchcancel', (ev) => finishChatSwipe(ev, false), { passive: true });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          invalidatePendingCaptureRequests();
          resetChatSwipe();
        }
      });
      window.addEventListener('pagehide', resetChatSwipe);
      // Chat-card download delegation (receiver-local transfer ids only)
      els.chatList.addEventListener('click', async (ev) => {
        const dl = ev.target.closest('[data-chat-dl]');
        if (dl) {
          const transferId = dl.getAttribute('data-chat-dl');
          const item = state.transfers.get(transferId);
          if (item?.blobUrl) triggerDownload(item.blobUrl, item.name);
          else await downloadChatAttachment(transferId);
          return;
        }
        const del = ev.target.closest('[data-chat-del]');
        if (del) await confirmDeleteChatRecord(del.getAttribute('data-chat-del'));
      });
      els.btnVoiceJoin.addEventListener('click', () => { joinVoiceChat(); });
      els.btnVoiceMute.addEventListener('click', () => { toggleVoiceMute(); });
      els.btnVoiceLeave.addEventListener('click', () => { stopVoiceChat(true); });
      window.addEventListener('pagehide', () => { flushChatHistory(); });
      // Shell <-> room frames. Both directions validate origin and the exact
      // registered window/source; payloads never carry room identity.
      if (shellActive()) window.addEventListener('message', shellOnMessage);
      if (embedFramed) {
        window.addEventListener('message', embedOnMessage);
        // A closing frame announces its leave so shell peers see it at once.
        window.addEventListener('pagehide', () => embedPost(SHELL_MSG.LEAVE));
        // The floating back button belongs to a narrow shell PARENT, not to
        // this (usually narrower) iframe: only a real same-origin shell room
        // frame reserves its corner, following the parent's width. This is
        // layout only and never touches visibility, unread or playback.
        try {
          const shellFrame = window.frameElement && window.frameElement.matches('iframe[data-room-frame]');
          const parentMql = shellFrame ? window.parent.matchMedia('(max-width: 720px)') : null;
          if (parentMql) {
            const applyShellNarrow = () => { document.body.dataset.shellNarrow = parentMql.matches ? '1' : '0'; };
            applyShellNarrow();
            if (parentMql.addEventListener) parentMql.addEventListener('change', applyShellNarrow);
            else if (parentMql.addListener) parentMql.addListener(applyShellNarrow);
            window.addEventListener('pagehide', () => {
              if (parentMql.removeEventListener) parentMql.removeEventListener('change', applyShellNarrow);
              else if (parentMql.removeListener) parentMql.removeListener(applyShellNarrow);
            });
          }
        } catch (_) {}
      }
      // Same-origin tabs and room frames share one saved ID. Read the latest
      // value so queued events cannot undo a newer save. Never write it back.
      window.addEventListener('storage', (ev) => {
        if (ev.key === DISPLAY_NAME_STORAGE_KEY || ev.key === null) {
          const name = loadStoredDisplayName();
          if (name !== state.displayName) applyDisplayName(name);
        }
        if (ev.key === SAVED_ROOMS_STORAGE_KEY || ev.key === null) adoptStoredSavedRooms();
        if (ev.key === MUTED_ROOMS_STORAGE_KEY || ev.key === null) adoptStoredMutedRooms();
      });

      // Hash change listener
      window.addEventListener('hashchange', () => {
        const parsed = parseRoomHash(window.location.hash);
        enterMode(parsed.mode, parsed.roomId, parsed.clean, parsed.signal);
      });

      // Day / night theme
      const THEME_STORAGE_KEY = 'v_donz_si_theme_v1';
      const themeToggleBtn = $('themeToggleBtn');
      const themeColorMeta = document.querySelector('meta[name="theme-color"]');
      function applyTheme(mode, persist = true) {
        const next = mode === 'night' ? 'night' : 'day';
        // Both roots carry the mode: CSS keys on html, body mirrors it for
        // markup/tests that read the document body.
        document.documentElement.setAttribute('data-mode', next);
        document.body.setAttribute('data-mode', next);
        themeColorMeta.setAttribute('content', next === 'night' ? '#070706' : '#EDEAE0');
        if (themeToggleBtn) {
          // The label names the ACTION (switch to the other mode), so it must
          // stay tied to the current mode across reloads and language changes.
          const actionKey = next === 'night' ? 'theme.day' : 'theme.night';
          themeToggleBtn.setAttribute('data-i18n', actionKey);
          themeToggleBtn.textContent = t(actionKey);
        }
        if (persist) {
          try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch (_) {}
        }
        // Room frames keep their own document; mirror the parent's choice.
        if (!embedMode && state.shell.rooms.size) {
          state.shell.rooms.forEach((room) => {
            try {
              const doc = room.iframe && room.iframe.contentDocument;
              if (doc) {
                doc.documentElement.setAttribute('data-mode', next);
                doc.body.setAttribute('data-mode', next);
              }
            } catch (_) {}
          });
        }
      }
      if (themeToggleBtn) {
        themeToggleBtn.addEventListener('click', () => {
          const cur = document.documentElement.getAttribute('data-mode') === 'night' ? 'day' : 'night';
          applyTheme(cur);
        });
      }
      let initialTheme = document.body.getAttribute('data-mode') === 'night' ? 'night' : 'day';
      try {
        const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
        if (savedTheme === 'night' || savedTheme === 'day') initialTheme = savedTheme;
      } catch (_) {}
      applyTheme(initialTheme, false);

      // ===== Language selection =====
      els.languageSelect.value = getLanguage();
      els.languageSelect.addEventListener('change', () => {
        setLanguage(els.languageSelect.value); // vdonzsi:langchange → re-render + state re-labels
        // Same-origin frames do not receive this document's event: re-label
        // each room frame's document explicitly.
        state.shell.rooms.forEach((room) => {
          try {
            const win = room.iframe && room.iframe.contentWindow;
            if (win && win.VDonzI18n) win.VDonzI18n.setLanguage(els.languageSelect.value);
          } catch (_) {}
        });
      });
      document.addEventListener('vdonzsi:langchange', renderI18nStatefulUI);
      // data-i18n on the theme button tracks the intended action, so a locale
      // switch re-renders it from the current mode instead of the old label.
      document.addEventListener('vdonzsi:langchange', () => {
        const mode = document.documentElement.getAttribute('data-mode') === 'night' ? 'night' : 'day';
        if (themeToggleBtn) applyTheme(mode, false);
      });

      // ============================================================
      // 13. Init
      // ============================================================
      els.roomInput.value = generateMnemonicToken(10);
      // Saved rooms are validated/normalized on every load. Startup is
      // READ-ONLY: writing the cleaned list back here could race another tab's
      // just-added rooms, so invalid entries are dropped in memory and only a
      // real mutation (which re-reads storage first) rewrites the list.
      state.roomUi.recentRooms = savedRoomsFromStorage();
      state.roomUi.mutedRooms = mutedRoomsFromStorage();
      pruneMutedRooms();
      renderSavedRooms();
      // Restore the docked sidebar's collapsed/expanded choice (this browser).
      try { state.roomUi.conversationCollapsed = localStorage.getItem(CONVERSATION_COLLAPSED_STORAGE_KEY) === '1'; } catch (_) {}
      updateConversationCollapseUI();

      // Expired-room startup pruning (homepage, no room key needed): the
      // plaintext expiry sidecars carry the deadlines; see
      // pruneExpiredRoomsAtStartup / persistChatRoom.
      ensureChatContextActions();
      ensureChatPinnedBanner();
      ensureChatTypingIndicator();
      pruneExpiredRoomsAtStartup();

      const initial = parseRoomHash(window.location.hash);
      enterMode(initial.mode, initial.roomId, initial.clean, initial.signal);
    })();
