import { SyncPlayer } from './sync-player.js?v=16';

const STORAGE_CLIENT_ID = 'groic_client_id';
const STORAGE_USER_NAME = 'groic_user_name';
const STORAGE_RECENT_ROOMS = 'groic_recent_rooms';

function getOrCreateClientId() {
  let id = localStorage.getItem(STORAGE_CLIENT_ID);
  if (!id) {
    id =
      (crypto.randomUUID && crypto.randomUUID().replace(/-/g, '').slice(0, 16)) ||
      `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(STORAGE_CLIENT_ID, id);
  }
  return id;
}

function getDefaultName() {
  const saved = localStorage.getItem(STORAGE_USER_NAME);
  if (saved) return saved;
  const tag = Math.floor(100 + Math.random() * 900);
  return `Listener ${tag}`;
}

function extractRoomCode(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    const param = url.searchParams.get('room');
    if (param) return param.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const match = url.pathname.match(/\/(?:r|room)\/([A-Za-z0-9]+)/i);
    if (match) return match[1].toUpperCase();
  } catch {
    // Plain room code
  }
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = String(s % 60).padStart(2, '0');
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${secs}`;
  return `${mins}:${secs}`;
}

function formatClock(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ==================== APP STATE ====================

const clientId = getOrCreateClientId();
let roomState = null;
let isRoomMinimized = false;
let liveRecentPreviews = new Map(); // code -> live server preview
let activeTab = 'search';
let unreadChat = 0;
let selectedControlChoice = 'host';
let isSeekingLocally = false;
let isCompactMode = false;
let searchResults = [];
let activeDiscoverCategory = 'trending';
let activeSearchFilter = 'all';
let isInSearchMode = false;
let searchSeq = 0;
let searchAbortController = null;
let suggestAbortController = null;
let suggestDebounce = null;
let inviteCodeFromUrl = null;
let currentRttMs = 0;

// ==================== DOM REFS ====================

const $ = (id) => document.getElementById(id);

const els = {
  lobbyView: $('lobby-view'),
  roomView: $('room-view'),
  nativeAppBadge: $('native-app-badge'),
  homeLiveBanner: $('home-live-banner'),
  homeLiveThumb: $('home-live-thumb'),
  homeLivePill: $('home-live-pill'),
  homeLiveRoom: $('home-live-room'),
  homeLiveSong: $('home-live-song'),
  homeLiveSub: $('home-live-sub'),
  homeLiveToggleBtn: $('home-live-toggle-btn'),
  homeLiveOpenBtn: $('home-live-open-btn'),
  homeLiveLeaveBtn: $('home-live-leave-btn'),
  invitePreview: $('invite-preview'),
  inviteRoomName: $('invite-room-name'),
  inviteRoomMeta: $('invite-room-meta'),
  inviteQuickJoin: $('invite-quick-join'),
  userNameInput: $('user-name-input'),
  roomNameInput: $('room-name-input'),
  createRoomForm: $('create-room-form'),
  createRoomBtn: $('create-room-btn'),
  joinRoomForm: $('join-room-form'),
  joinCodeInput: $('join-code-input'),
  joinRoomBtn: $('join-room-btn'),
  recentRoomsWrap: $('recent-rooms-wrap'),
  recentRoomsList: $('recent-rooms-list'),
  apkDownloadCard: $('apk-download-card'),
  apkVersionPill: $('apk-version-pill'),
  apkDownloadLink: $('apk-download-link'),
  lanTip: $('lan-tip'),

  minimizeRoomBtn: $('minimize-room-btn'),
  leaveRoomBtn: $('leave-room-btn'),
  roomTitle: $('room-title'),
  roomCodeBtn: $('room-code-btn'),
  roomCodeText: $('room-code-text'),
  syncStatusBtn: $('sync-status-btn'),
  syncDot: $('sync-dot'),
  syncLabel: $('sync-label'),
  controlModeBtn: $('control-mode-btn'),
  controlModeLabel: $('control-mode-label'),
  shareRoomBtn: $('share-room-btn'),

  playerStage: $('player-stage'),
  videoTouchShield: $('video-touch-shield'),
  seekLeftFlash: $('seek-left-flash'),
  seekRightFlash: $('seek-right-flash'),
  videoCenterHud: $('video-center-hud'),
  videoBack10Btn: $('video-back10-btn'),
  videoCenterPlay: $('video-center-play'),
  videoFwd10Btn: $('video-fwd10-btn'),
  centerPlayIcon: $('center-play-icon'),
  centerPauseIcon: $('center-pause-icon'),
  videoSettingsPopover: $('video-settings-popover'),
  videoSettingsBtn: $('video-settings-btn'),
  settingsAutoplayBtn: $('settings-autoplay-btn'),
  settingsSpeedVal: $('settings-speed-val'),
  speedOptions: $('speed-options'),
  qualityOptions: $('quality-options'),
  videoTimelineOverlay: $('video-timeline-overlay'),
  emptyStage: $('empty-stage'),
  emptySearchCta: $('empty-search-cta'),
  audioUnlockOverlay: $('audio-unlock-overlay'),
  audioUnlockBtn: $('audio-unlock-btn'),
  reactionLayer: $('reaction-layer'),

  trackThumb: $('track-thumb'),
  trackTitle: $('track-title'),
  trackMeta: $('track-meta'),
  fullscreenBtn: $('fullscreen-btn'),
  compactModeBtn: $('compact-mode-btn'),
  wakeLockBtn: $('wake-lock-btn'),
  timeCurrent: $('time-current'),
  timeRemaining: $('time-remaining'),
  seekSlider: $('seek-slider'),
  loopBtn: $('loop-btn'),
  loopBadge: $('loop-badge'),
  prevBtn: $('prev-btn'),
  playPauseBtn: $('play-pause-btn'),
  playIcon: $('play-icon'),
  pauseIcon: $('pause-icon'),
  nextBtn: $('next-btn'),
  muteBtn: $('mute-btn'),
  volOnIcon: $('vol-on-icon'),
  volOffIcon: $('vol-off-icon'),
  volumeSlider: $('volume-slider'),
  moreReactBtn: $('more-react-btn'),
  moreReactTray: $('more-react-tray'),

  queueBadge: $('queue-badge'),
  chatBadge: $('chat-badge'),
  peopleBadge: $('people-badge'),

  searchForm: $('search-form'),
  searchInput: $('search-input'),
  searchClearBtn: $('search-clear-btn'),
  pasteLinkBtn: $('paste-link-btn'),
  searchSuggestions: $('search-suggestions'),
  batchLinkBanner: $('batch-link-banner'),
  batchBannerTitle: $('batch-banner-title'),
  batchBannerSub: $('batch-banner-sub'),
  batchPlayAllBtn: $('batch-play-all-btn'),
  batchQueueAllBtn: $('batch-queue-all-btn'),
  discoverChips: $('discover-chips'),
  relatedChip: $('related-chip'),
  searchFilterRow: $('search-filter-row'),
  searchStatus: $('search-status'),
  searchResults: $('search-results'),

  nowPlayingQueueCard: $('now-playing-queue-card'),
  nowPlayingQueueBody: $('now-playing-queue-body'),
  autoplayToggleBtn: $('autoplay-toggle-btn'),
  upNextAutoCard: $('up-next-auto-card'),
  upNextAutoBody: $('up-next-auto-body'),
  suggestionsSection: $('suggestions-section'),
  suggestionsCount: $('suggestions-count'),
  suggestionsList: $('suggestions-list'),
  queueHeading: $('queue-heading'),
  clearQueueBtn: $('clear-queue-btn'),
  queueList: $('queue-list'),

  chatMessages: $('chat-messages'),
  chatForm: $('chat-form'),
  chatInput: $('chat-input'),

  peopleSummary: $('people-summary'),
  membersList: $('members-list'),
  copyLinkInlineBtn: $('copy-link-inline-btn'),

  toastContainer: $('toast-container'),
};

function showToast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  els.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms ease-out';
    setTimeout(() => el.remove(), 200);
  }, 2400);
}

function getUserName() {
  const val = els.userNameInput.value.trim() || getDefaultName();
  localStorage.setItem(STORAGE_USER_NAME, val);
  return val;
}

function isHost() {
  return Boolean(roomState && roomState.hostId === clientId);
}

function canControl() {
  if (!roomState) return false;
  return roomState.controlMode === 'everyone' || roomState.hostId === clientId;
}

function getSavedRecentRooms() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_RECENT_ROOMS) || '[]');
  } catch {
    return [];
  }
}

function saveRecentRoom(code, name, lastTrack = null) {
  try {
    const existing = getSavedRecentRooms();
    const prev = existing.find((r) => r.code === code);
    const filtered = existing.filter((r) => r.code !== code);
    filtered.unshift({
      code,
      name: name || prev?.name || code,
      lastTrack: lastTrack || prev?.lastTrack || null,
      at: Date.now(),
    });
    localStorage.setItem(STORAGE_RECENT_ROOMS, JSON.stringify(filtered.slice(0, 6)));
    renderRecentRooms();
  } catch {
    // ignore storage errors
  }
}

function updateHomeLiveBanner() {
  // Priority 1: Currently connected to a room while viewing Homepage (minimized)
  if (roomState && isRoomMinimized) {
    const track = roomState.currentTrack;
    const playing = Boolean(track && roomState.playback?.isPlaying);
    const count = roomState.members?.length || 1;

    els.homeLiveBanner.classList.remove('hidden');
    els.homeLiveBanner.dataset.mode = 'active';
    els.homeLiveBanner.dataset.code = roomState.code;
    els.homeLivePill.textContent = playing ? 'Playing Now' : 'In Room';
    els.homeLivePill.className = playing ? 'pill pill-live' : 'pill pill-accent';
    els.homeLiveRoom.textContent = `${roomState.name} · ${roomState.code}`;
    els.homeLiveSong.textContent = track ? track.title : 'Connected — pick a song inside';
    els.homeLiveSub.textContent = track
      ? `${track.channel} · ${count} ${count === 1 ? 'listener' : 'listeners'}`
      : `${count} ${count === 1 ? 'listener' : 'listeners'} online`;

    if (track?.thumbnail) {
      els.homeLiveThumb.src = track.thumbnail;
      els.homeLiveThumb.classList.remove('hidden');
    } else {
      els.homeLiveThumb.classList.add('hidden');
    }

    els.homeLiveToggleBtn.classList.toggle('hidden', !track || !canControl());
    els.homeLiveToggleBtn.textContent = playing ? '❚❚' : '▶';
    els.homeLiveOpenBtn.textContent = 'Return';
    els.homeLiveLeaveBtn.classList.remove('hidden');
    return;
  }

  // Priority 2: Not currently connected, but a recently joined room is STILL active (has >= 1 person inside)
  const recents = getSavedRecentRooms();
  let liveCandidate = null;
  for (const r of recents) {
    const preview = liveRecentPreviews.get(r.code);
    if (preview && preview.exists && preview.memberCount > 0) {
      liveCandidate = preview;
      if (preview.currentTrack) break;
    }
  }

  if (liveCandidate) {
    const track = liveCandidate.currentTrack;
    els.homeLiveBanner.classList.remove('hidden');
    els.homeLiveBanner.dataset.mode = 'rejoin';
    els.homeLiveBanner.dataset.code = liveCandidate.code;
    els.homeLivePill.textContent = liveCandidate.isPlaying ? 'Still Playing' : 'Active Room';
    els.homeLivePill.className = liveCandidate.isPlaying ? 'pill pill-live' : 'pill pill-accent';
    els.homeLiveRoom.textContent = `${liveCandidate.name} · ${liveCandidate.code}`;
    els.homeLiveSong.textContent = track ? track.title : 'Room is active — tap Rejoin';
    els.homeLiveSub.textContent = `${liveCandidate.memberCount} listening${
      track?.channel ? ` · ${track.channel}` : ''
    }`;

    if (track?.thumbnail) {
      els.homeLiveThumb.src = track.thumbnail;
      els.homeLiveThumb.classList.remove('hidden');
    } else {
      els.homeLiveThumb.classList.add('hidden');
    }

    els.homeLiveToggleBtn.classList.add('hidden');
    els.homeLiveOpenBtn.textContent = 'Rejoin';
    els.homeLiveLeaveBtn.classList.add('hidden');
    return;
  }

  // Hide banner when no recent room is active
  els.homeLiveBanner.classList.add('hidden');
}

function renderRecentRooms() {
  const list = getSavedRecentRooms();
  // Only show rooms that are currently active & joinable (at least 1 person inside or currently joined)
  const activeOnly = list.filter((r) => {
    const isActive = Boolean(roomState && roomState.code === r.code);
    const live = liveRecentPreviews.get(r.code);
    return isActive || Boolean(live && live.exists && live.memberCount > 0);
  });

  if (!activeOnly.length) {
    els.recentRoomsWrap.classList.add('hidden');
    els.recentRoomsList.innerHTML = '';
    updateHomeLiveBanner();
    return;
  }

  els.recentRoomsWrap.classList.remove('hidden');
  els.recentRoomsList.innerHTML = activeOnly
    .map((r) => {
      const live = liveRecentPreviews.get(r.code);
      const isActive = Boolean(roomState && roomState.code === r.code);
      const track = isActive ? roomState.currentTrack : live?.currentTrack;
      const badge = isActive
        ? '<span class="pill pill-live">Joined</span>'
        : live?.isPlaying
        ? '<span class="pill pill-live">Playing</span>'
        : '<span class="pill pill-accent">Active</span>';

      const subText = isActive
        ? track
          ? `Playing: ${track.title}`
          : 'Connected now'
        : track
        ? `${live.memberCount} online · ${track.title}`
        : `${live.memberCount} online · Tap to rejoin`;

      const thumbHtml = track?.thumbnail
        ? `<img class="recent-room-thumb" src="${escapeHtml(track.thumbnail)}" alt="" loading="lazy" />`
        : '';

      return `
        <button type="button" class="recent-room-card is-live" data-recent-code="${escapeHtml(r.code)}">
          ${thumbHtml}
          <div class="recent-room-info">
            <div class="recent-room-title">
              <span>${escapeHtml(live?.name || r.name)}</span>
              <span class="muted">${escapeHtml(r.code)}</span>
              ${badge}
            </div>
            <div class="recent-room-sub">${escapeHtml(subText)}</div>
          </div>
        </button>
      `;
    })
    .join('');

  updateHomeLiveBanner();
}

async function refreshRecentRoomsLive() {
  const list = getSavedRecentRooms();
  if (!list.length) return;
  const codes = list.map((r) => r.code).join(',');
  try {
    const res = await fetch(`/api/rooms/preview?codes=${encodeURIComponent(codes)}`);
    if (!res.ok) return;
    const data = await res.json();
    liveRecentPreviews = new Map();
    for (const item of data.rooms || []) {
      liveRecentPreviews.set(item.code, item);
    }
    renderRecentRooms();
  } catch {
    // ignore offline check
  }
}

// ==================== SOCKET & SYNC PLAYER ====================

const socket = io({
  transports: ['websocket', 'polling'],
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 800,
  reconnectionDelayMax: 4000,
});

const syncPlayer = new SyncPlayer({
  elementId: 'yt-player-host',
  onUserPlay: (pos) => {
    socket.emit('player:play', { position: pos });
  },
  onUserPause: (pos) => {
    socket.emit('player:pause', { position: pos });
  },
  onUserSeek: (pos) => {
    socket.emit('player:seek', { position: pos });
  },
  onGuestSeekBlocked: () => {
    showToast('Timeline locked to host (you can still change your own video quality)');
  },
  onDurationKnown: (trackUid, durationSec) => {
    socket.emit('player:duration', { trackUid, durationSec });
  },
  onEnded: (trackUid) => {
    socket.emit('player:ended', { trackUid });
  },
  onMediaAction: (action, value) => {
    if (!roomState || !roomState.currentTrack) return;
    if (!canControl()) {
      if (action === 'play') syncPlayer.unlockAndSync();
      return;
    }
    if (action === 'play') {
      socket.emit('player:play', { position: syncPlayer.getCurrentTime() });
    } else if (action === 'pause') {
      socket.emit('player:pause', { position: syncPlayer.getCurrentTime() });
    } else if (action === 'toggle') {
      const nextEvent = roomState.playback.isPlaying ? 'player:pause' : 'player:play';
      socket.emit(nextEvent, { position: syncPlayer.getCurrentTime() });
    } else if (action === 'next') {
      socket.emit('player:next', {});
    } else if (action === 'prev') {
      socket.emit('player:prev', {});
    } else if (action === 'seek' && typeof value === 'number') {
      socket.emit('player:seek', { position: value });
    }
  },
  onOpenChatTab: () => {
    if (roomState) {
      if (isRoomMinimized) restoreRoomFromHome();
      switchTab('chat');
    }
  },
  onOpenQueueTab: () => {
    if (roomState) {
      if (isRoomMinimized) restoreRoomFromHome();
      switchTab('queue');
    }
  },
  onBackPress: () => {
    if (roomState && !isRoomMinimized) {
      minimizeRoomToHome();
      return 'minimized';
    }
    return 'home';
  },
  onSyncStatus: (state, label) => {
    els.syncDot.className = 'status-dot';
    if (state === 'syncing') els.syncDot.classList.add('syncing');
    if (state === 'error' || state === 'offline') els.syncDot.classList.add('offline');
    els.syncLabel.textContent = label || 'Synced';
  },
  onUnlockNeeded: (needed) => {
    els.audioUnlockOverlay.classList.toggle('hidden', !needed);
  },
});

let hasCalibratedClock = false;
let smoothedServerOffset = 0;

async function calibrateClock() {
  if (!socket.connected) return;
  let bestRtt = Infinity;
  let bestOffset = 0;

  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const res = await new Promise((resolve) => {
      socket.timeout(3000).emit('clock:ping', t0, (err, data) => {
        resolve(err ? null : data);
      });
    });
    if (!res) continue;
    const t1 = Date.now();
    const rtt = Math.max(0, t1 - t0);
    const offset = res.serverTime - (t0 + rtt / 2);
    if (rtt < bestRtt) {
      bestRtt = rtt;
      bestOffset = offset;
    }
  }

  if (Number.isFinite(bestRtt) && bestRtt < 1500) {
    currentRttMs = Math.round(bestRtt);
    if (!hasCalibratedClock) {
      smoothedServerOffset = bestOffset;
      hasCalibratedClock = true;
    } else {
      // Smooth clock updates so mobile ping spikes never trigger sudden seek jumps
      smoothedServerOffset = smoothedServerOffset * 0.75 + bestOffset * 0.25;
    }
    syncPlayer.setServerOffset(smoothedServerOffset);
    if (roomState) {
      socket.emit('member:rtt', currentRttMs);
    }
  }
}

setInterval(() => {
  if (socket.connected) calibrateClock();
}, 25_000);

socket.on('connect', async () => {
  els.syncDot.className = 'status-dot';
  els.syncLabel.textContent = 'Synced';
  await calibrateClock();

  // Auto-rejoin room after mobile network hiccup or sleep
  if (roomState?.code) {
    socket.emit(
      'room:join',
      { code: roomState.code, clientId, userName: getUserName() },
      (res) => {
        if (res?.ok && res.state) {
          applyFullRoomState(res.state, { forceSeek: true });
        }
      }
    );
  }
});

socket.on('disconnect', () => {
  els.syncDot.className = 'status-dot offline';
  els.syncLabel.textContent = 'Reconnecting';
});

socket.on('room:state', (state) => {
  applyFullRoomState(state);
});

socket.on('player:tick', (tick) => {
  if (!roomState) return;
  if (tick.seq > roomState.seq) {
    socket.emit('room:sync', (res) => {
      if (res?.ok && res.state) applyFullRoomState(res.state);
    });
    return;
  }
  roomState.playback = tick.playback;
  syncPlayer.applySyncTick(tick.playback, tick.trackUid);
});

socket.on('chat:message', (msg) => {
  if (!roomState) return;
  roomState.messages.push(msg);
  if (roomState.messages.length > 80) roomState.messages.shift();
  appendChatMessage(msg);
  if (activeTab !== 'chat' && msg.type === 'chat') {
    unreadChat++;
    updateBadges();
  }

  // Notify user when another member sends a chat message
  if (msg.type === 'chat' && msg.clientId !== clientId) {
    const appInBg = Boolean(window.__groicAppInBackground || document.hidden);
    if (window.GroicAndroid && typeof window.GroicAndroid.showChatNotification === 'function') {
      if (appInBg || activeTab !== 'chat') {
        try {
          window.GroicAndroid.showChatNotification(
            String(msg.sender || 'Room member'),
            String(msg.text || ''),
            String(roomState.name || 'Groic Room')
          );
        } catch {
          // ignore bridge error
        }
      }
    } else if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(`${msg.sender} · ${roomState.name}`, {
          body: msg.text,
          icon: '/icon.svg',
          tag: `groic-chat-${roomState.code}`,
        });
      } catch {
        // ignore
      }
    }
  }
});

socket.on('chat:reaction', (payload) => {
  spawnFloatingReaction(payload);
});

socket.on('room:suggestion-alert', (payload) => {
  if (!roomState || !payload?.track) return;
  if (payload.clientId === clientId) return;

  const by = payload.by || 'Someone';
  const title = payload.track.title || 'a song';
  showToast(`Suggested by ${by}: ${title}`);

  const appInBg = Boolean(window.__groicAppInBackground || document.hidden);
  if (window.GroicAndroid) {
    if (appInBg || activeTab !== 'queue') {
      try {
        if (typeof window.GroicAndroid.showSuggestionNotification === 'function') {
          window.GroicAndroid.showSuggestionNotification(by, title, roomState.name || 'Groic Room');
        } else if (typeof window.GroicAndroid.showChatNotification === 'function') {
          window.GroicAndroid.showChatNotification(
            `${by} suggested a song`,
            title,
            roomState.name || 'Groic Room'
          );
        }
      } catch {
        // ignore bridge error
      }
    }
  } else if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try {
      new Notification(`${by} suggested a song`, {
        body: title,
        icon: '/icon.svg',
        tag: `groic-sug-${roomState.code}`,
      });
    } catch {
      // ignore
    }
  }
});

// ==================== ROOM LIFECYCLE ====================

function enterRoomView(state) {
  isRoomMinimized = false;
  els.lobbyView.classList.add('hidden');
  els.roomView.classList.remove('hidden', 'is-minimized');

  const url = new URL(window.location.href);
  url.pathname = '/';
  url.searchParams.set('room', state.code);
  window.history.pushState({ view: 'room', code: state.code }, '', url.toString());

  saveRecentRoom(state.code, state.name, state.currentTrack);
  syncPlayer.setInRoom(true);
  syncPlayer.init().then(() => {
    applyFullRoomState(state, { forceSeek: true });
  });
  applyFullRoomState(state, { forceSeek: true });

  // Load YouTube-style Home / Discover music feed immediately if not searching
  if (!isInSearchMode) {
    loadDiscoverFeed(activeDiscoverCategory);
  }
}

function minimizeRoomToHome() {
  if (!roomState) return;
  isRoomMinimized = true;
  // Keep #room-view mounted via .is-minimized so YouTube audio keeps streaming smoothly!
  els.roomView.classList.add('is-minimized');
  els.roomView.classList.remove('hidden');
  els.lobbyView.classList.remove('hidden');
  updateHomeLiveBanner();
  refreshRecentRoomsLive();
}

function restoreRoomFromHome() {
  if (!roomState) return;
  isRoomMinimized = false;
  els.lobbyView.classList.add('hidden');
  els.roomView.classList.remove('hidden', 'is-minimized');
}

function exitRoomView() {
  const oldCode = roomState?.code;
  roomState = null;
  isRoomMinimized = false;
  unreadChat = 0;
  syncPlayer.setInRoom(false);
  syncPlayer.applyRoomState(null, null, false);
  els.roomView.classList.add('hidden');
  els.roomView.classList.remove('is-minimized');
  els.lobbyView.classList.remove('hidden');

  const url = new URL(window.location.href);
  url.pathname = '/';
  url.searchParams.delete('room');
  window.history.replaceState({ view: 'home' }, '', url.toString());

  if (oldCode) refreshRecentRoomsLive();
  updateHomeLiveBanner();
}

function applyFullRoomState(state, { forceSeek = false } = {}) {
  const prevTrackId = roomState?.currentTrack?.id || null;
  const prevMsgCount = roomState?.messages?.length || 0;
  roomState = state;

  els.roomTitle.textContent = state.name;
  els.roomCodeText.textContent = state.code;

  // Control mode pill
  const everyoneAllowed = state.controlMode === 'everyone';
  els.controlModeLabel.textContent = everyoneAllowed ? 'Everyone' : 'Host only';
  els.controlModeBtn.classList.toggle('is-open', everyoneAllowed);
  els.controlModeBtn.title = isHost()
    ? 'Tap to switch who can control playback'
    : everyoneAllowed
    ? 'Everyone in this room can control playback'
    : 'Only the host can control playback (you can still suggest songs)';

  // Player & transport
  const hasTrack = Boolean(state.currentTrack);
  els.emptyStage.classList.toggle('hidden', hasTrack);
  els.trackTitle.textContent = hasTrack ? state.currentTrack.title : 'No track loaded';
  els.trackMeta.textContent = hasTrack
    ? `${state.currentTrack.channel} · added by ${state.currentTrack.addedBy}`
    : 'Pick a song from Search to begin';

  if (hasTrack && state.currentTrack.thumbnail) {
    els.trackThumb.src = state.currentTrack.thumbnail;
    els.trackThumb.classList.remove('hidden');
  } else {
    els.trackThumb.classList.add('hidden');
  }

  // Play / Pause icon (both transport deck & middle video button)
  const playing = Boolean(hasTrack && state.playback.isPlaying);
  els.playIcon.classList.toggle('hidden', playing);
  els.pauseIcon.classList.toggle('hidden', !playing);
  els.centerPlayIcon.classList.toggle('hidden', playing);
  els.centerPauseIcon.classList.toggle('hidden', !playing);

  // Show center Play/Pause HUD cleanly whenever track is paused
  if (!hasTrack) {
    els.videoCenterHud.classList.add('hidden');
  } else if (!playing) {
    els.videoCenterHud.classList.remove('hidden');
  }

  // Sync playback speed indicator inside Settings popover
  const activeRate = Number(state.playback?.rate) || 1;
  els.settingsSpeedVal.textContent = `${activeRate}×`;
  els.videoSettingsBtn.classList.toggle('is-active', activeRate !== 1);
  els.speedOptions.querySelectorAll('[data-speed]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.speed) === activeRate);
  });

  // Permission-gated buttons: keep clickable for guests in Host-only mode so we can show a clear message!
  const allowed = canControl();
  els.videoTimelineOverlay.classList.toggle('hidden', !hasTrack);
  els.playPauseBtn.disabled = !hasTrack;
  els.prevBtn.disabled = !hasTrack;
  els.nextBtn.disabled = !hasTrack;
  els.loopBtn.disabled = false;
  els.seekSlider.disabled = !hasTrack;

  els.playPauseBtn.classList.toggle('is-locked', hasTrack && !allowed);
  els.prevBtn.classList.toggle('is-locked', hasTrack && !allowed);
  els.nextBtn.classList.toggle('is-locked', hasTrack && !allowed);
  els.loopBtn.classList.toggle('is-locked', !allowed);
  els.seekSlider.classList.toggle('is-locked', hasTrack && !allowed);
  els.videoCenterPlay.classList.toggle('is-locked', hasTrack && !allowed);
  els.videoBack10Btn.classList.toggle('is-locked', hasTrack && !allowed);
  els.videoFwd10Btn.classList.toggle('is-locked', hasTrack && !allowed);

  // Loop mode
  els.loopBtn.classList.toggle('is-active', state.loopMode !== 'off');
  els.loopBadge.classList.toggle('hidden', state.loopMode !== 'track');
  els.loopBtn.title =
    state.loopMode === 'track'
      ? 'Repeat: Current track'
      : state.loopMode === 'queue'
      ? 'Repeat: Queue'
      : 'Repeat: Off';

  // Sync YouTube player
  syncPlayer.applyRoomState(state.currentTrack, state.playback, allowed, {
    forceSeek: forceSeek || prevTrackId !== (state.currentTrack?.id || null),
  });

  // Show "Up Next" related videos chip whenever a song is playing
  els.relatedChip.classList.toggle('hidden', !hasTrack);
  if (hasTrack && prevTrackId !== state.currentTrack.id && !isInSearchMode && activeDiscoverCategory === 'related') {
    loadDiscoverFeed('related');
  }

  renderQueue();
  renderMembers();
  if (prevMsgCount !== state.messages.length) {
    renderAllChatMessages();
  }
  renderSearchResults(); // updates Play/Queue vs Suggest buttons if permissions flipped
  updateBadges();

  // Keep recent-room last-played track & homepage live banner fresh in real time
  if (state.currentTrack && prevTrackId !== state.currentTrack.id) {
    saveRecentRoom(state.code, state.name, {
      id: state.currentTrack.id,
      title: state.currentTrack.title,
      channel: state.currentTrack.channel,
      thumbnail: state.currentTrack.thumbnail,
    });
  }
  if (isRoomMinimized) {
    updateHomeLiveBanner();
    renderRecentRooms();
  }
}

function updateBadges() {
  if (!roomState) return;
  const pendingSuggestions = (roomState.suggestions || []).length;
  const qCount = roomState.queue.length + pendingSuggestions;
  els.queueBadge.textContent = String(qCount);
  els.queueBadge.classList.toggle('hidden', qCount === 0);
  els.queueBadge.classList.toggle('tab-badge-orange', pendingSuggestions > 0);

  els.chatBadge.textContent = String(unreadChat);
  els.chatBadge.classList.toggle('hidden', unreadChat === 0);

  els.peopleBadge.textContent = String(roomState.members.length);
}

// ==================== RENDERERS ====================

function showSearchSkeletons(count = 5) {
  els.searchResults.innerHTML = Array.from({ length: count })
    .map(() => '<div class="skeleton-card"></div>')
    .join('');
}

function renderSearchResults() {
  if (!searchResults.length) return;
  const allowed = canControl();
  els.searchResults.innerHTML = searchResults
    .map((item, idx) => {
      const actions = allowed
        ? `<button type="button" class="btn btn-primary btn-xs" data-action="play-now" data-idx="${idx}">▶ Play</button>
           <button type="button" class="btn btn-secondary btn-xs" data-action="enqueue" data-idx="${idx}">+ Playlist</button>`
        : `<button type="button" class="btn btn-suggest btn-xs" data-action="enqueue" data-idx="${idx}">Suggest Song</button>`;

      const startBadge =
        item.startSeconds > 0
          ? `<span class="pill pill-orange" style="margin-left:4px;">Starts ${escapeHtml(
              formatTime(item.startSeconds)
            )}</span>`
          : '';
      const subLine = [item.channel, item.viewsText].filter(Boolean).join(' · ');

      return `
        <div class="yt-card">
          <div class="yt-thumb-wrap" data-action="${allowed ? 'play-now' : 'enqueue'}" data-idx="${idx}" title="${allowed ? 'Play now' : 'Suggest track'}">
            <img src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" />
            <span class="yt-play-badge" aria-hidden="true">▶</span>
            ${item.durationText ? `<span class="duration-tag">${escapeHtml(item.durationText)}</span>` : ''}
          </div>
          <div class="yt-card-body">
            <div class="yt-card-title" data-action="${allowed ? 'play-now' : 'enqueue'}" data-idx="${idx}">${escapeHtml(item.title)}${startBadge}</div>
            <div class="row-sub">${escapeHtml(subLine)}</div>
            <div class="yt-card-actions">${actions}</div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderQueue() {
  if (!roomState) return;
  const allowed = canControl();

  // Pinned Now Playing card + Autoplay toggle (in both Playlist tab & ⚙ Settings)
  const current = roomState.currentTrack;
  const autoplayOn = Boolean(roomState.autoplay);
  els.nowPlayingQueueCard.classList.toggle('hidden', !current);
  els.autoplayToggleBtn.textContent = autoplayOn ? 'Autoplay: On' : 'Autoplay: Off';
  els.autoplayToggleBtn.classList.toggle('is-open', autoplayOn);
  els.autoplayToggleBtn.classList.toggle('is-locked', !allowed);
  els.settingsAutoplayBtn.textContent = autoplayOn ? 'On' : 'Off';
  els.settingsAutoplayBtn.classList.toggle('is-open', autoplayOn);
  els.settingsAutoplayBtn.classList.toggle('is-locked', !allowed);

  // Up Next Autoplay Recommendation card (shown when queue is empty and Autoplay is ON)
  const autoRec = roomState.upNextAuto;
  const showAutoCard = Boolean(current && autoplayOn && autoRec && (roomState.queue || []).length === 0);
  els.upNextAutoCard.classList.toggle('hidden', !showAutoCard);
  if (showAutoCard) {
    const playRecBtn = allowed
      ? `<button type="button" class="btn btn-primary btn-xs" id="play-auto-rec-btn">▶ Play</button>`
      : '';
    els.upNextAutoBody.innerHTML = `
      <div class="track-row">
        <div class="thumb-wrap">
          <img src="${escapeHtml(autoRec.thumbnail)}" alt="" />
          ${autoRec.durationText ? `<span class="duration-tag">${escapeHtml(autoRec.durationText)}</span>` : ''}
        </div>
        <div class="row-info">
          <div class="row-title">${escapeHtml(autoRec.title)}</div>
          <div class="row-sub">${escapeHtml(autoRec.channel)} · next based on current song</div>
        </div>
        <div class="row-actions">${playRecBtn}</div>
      </div>
    `;
  }

  if (current) {
    const eqHtml = roomState.playback?.isPlaying
      ? '<span class="eq-bars" aria-hidden="true"><span></span><span></span><span></span></span>'
      : '';
    els.nowPlayingQueueBody.innerHTML = `
      <div class="track-row">
        <div class="thumb-wrap">
          <img src="${escapeHtml(current.thumbnail)}" alt="" />
          ${current.durationText ? `<span class="duration-tag">${escapeHtml(current.durationText)}</span>` : ''}
        </div>
        <div class="row-info">
          <div class="row-title">${eqHtml}${escapeHtml(current.title)}</div>
          <div class="row-sub">${escapeHtml(current.channel)} · added by ${escapeHtml(current.addedBy)}</div>
        </div>
      </div>
    `;
  }

  // Suggestions inbox (visible to everyone if non-empty, actionable by host/controllers)
  const suggestions = roomState.suggestions || [];
  els.suggestionsSection.classList.toggle('hidden', suggestions.length === 0);
  els.suggestionsCount.textContent = `${suggestions.length} pending`;
  els.suggestionsList.innerHTML = suggestions
    .map((item) => {
      const controls = allowed
        ? `<button type="button" class="btn btn-primary btn-xs" data-sug-play="${escapeHtml(item.uid)}">Play</button>
           <button type="button" class="btn btn-suggest btn-xs" data-sug-approve="${escapeHtml(item.uid)}">+ Queue</button>
           <button type="button" class="btn btn-secondary btn-xs" data-sug-dismiss="${escapeHtml(item.uid)}" aria-label="Dismiss">✕</button>`
        : `<span class="pill pill-orange">Suggested</span>`;
      return `
        <div class="track-row suggestion-row">
          <div class="row-info">
            <div class="row-title"><span class="pill pill-orange" style="margin-right:6px;">Suggested</span>${escapeHtml(
              item.title
            )}</div>
            <div class="row-sub">Suggested by ${escapeHtml(item.addedBy)}</div>
          </div>
          <div class="row-actions">${controls}</div>
        </div>
      `;
    })
    .join('');

  const queue = roomState.queue || [];
  const totalSec = queue.reduce((sum, t) => sum + (Number(t.durationSec) || 0), 0);
  els.queueHeading.textContent = queue.length
    ? `Upcoming (${queue.length}${totalSec > 0 ? ` · ${formatTime(totalSec)}` : ''})`
    : 'Upcoming Playlist';
  els.clearQueueBtn.classList.toggle('hidden', !allowed || queue.length === 0);

  if (!queue.length) {
    els.queueList.innerHTML = roomState.autoplay
      ? '<div class="empty-list">Queue is empty — Autoplay will play a related song next, or add tracks from YouTube.</div>'
      : '<div class="empty-list">Queue is empty. Add tracks from the YouTube tab.</div>';
    return;
  }

  els.queueList.innerHTML = queue
    .map((item, idx) => {
      const controls = allowed
        ? `<button type="button" class="btn btn-secondary btn-xs" data-q-play="${escapeHtml(item.uid)}" title="Play now">▶</button>
           <button type="button" class="btn btn-secondary btn-xs" data-q-up="${escapeHtml(item.uid)}" ${
             idx === 0 ? 'disabled' : ''
           } title="Move up">↑</button>
           <button type="button" class="btn btn-secondary btn-xs" data-q-down="${escapeHtml(item.uid)}" ${
             idx === queue.length - 1 ? 'disabled' : ''
           } title="Move down">↓</button>
           <button type="button" class="btn btn-secondary btn-xs" data-q-remove="${escapeHtml(item.uid)}" title="Remove">✕</button>`
        : '';
      return `
        <div class="track-row">
          <div class="thumb-wrap">
            <img src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" />
            ${item.durationText ? `<span class="duration-tag">${escapeHtml(item.durationText)}</span>` : ''}
          </div>
          <div class="row-info">
            <div class="row-title">${escapeHtml(item.title)}</div>
            <div class="row-sub">${escapeHtml(item.channel)} · ${escapeHtml(item.addedBy)}</div>
          </div>
          <div class="row-actions">${controls}</div>
        </div>
      `;
    })
    .join('');
}

function renderMembers() {
  if (!roomState) return;
  const members = roomState.members || [];
  els.peopleSummary.textContent = `${members.length} ${members.length === 1 ? 'listener' : 'listeners'} online`;

  els.membersList.innerHTML = members
    .map((m) => {
      const isMe = m.clientId === clientId;
      const initial = (m.name || '?').slice(0, 1).toUpperCase();
      const transferBtn =
        isHost() && !m.isHost
          ? `<button type="button" class="btn btn-secondary btn-xs" data-transfer-host="${escapeHtml(
              m.clientId
            )}">Make Host</button>`
          : '';
      const pingText = m.rttMs > 0 ? `${m.rttMs} ms sync` : 'Connected';
      return `
        <div class="member-row">
          <div class="member-left">
            <div class="member-avatar" style="background:${escapeHtml(m.color)}">${escapeHtml(initial)}</div>
            <div>
              <div class="member-name">
                <span>${escapeHtml(m.name)}${isMe ? ' (You)' : ''}</span>
                ${m.isHost ? '<span class="pill pill-accent">Host</span>' : ''}
              </div>
              <div class="member-meta">${escapeHtml(pingText)}</div>
            </div>
          </div>
          ${transferBtn}
        </div>
      `;
    })
    .join('');
}

function buildChatNode(msg) {
  const div = document.createElement('div');
  if (msg.type === 'system') {
    div.className = 'chat-system';
    div.textContent = msg.text;
    return div;
  }
  div.className = 'chat-msg';
  div.innerHTML = `
    <div class="chat-msg-head">
      <span class="chat-sender" style="color:${escapeHtml(msg.color || '#ff5a36')}">${escapeHtml(msg.sender)}</span>
      <span class="chat-time">${escapeHtml(formatClock(msg.at))}</span>
    </div>
    <div>${escapeHtml(msg.text)}</div>
  `;
  return div;
}

function renderAllChatMessages() {
  if (!roomState) return;
  els.chatMessages.innerHTML = '';
  for (const msg of roomState.messages) {
    els.chatMessages.appendChild(buildChatNode(msg));
  }
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function appendChatMessage(msg) {
  els.chatMessages.appendChild(buildChatNode(msg));
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function spawnFloatingReaction(payload) {
  const emoji = typeof payload === 'string' ? payload : payload?.emoji;
  if (!emoji) return;
  const sender = payload?.clientId === clientId ? 'You' : payload?.sender || '';
  const suffix = emoji === '👍' && sender ? `${sender} liked` : sender;

  const el = document.createElement('div');
  el.className = 'floating-reaction';
  el.style.left = `${18 + Math.random() * 64}%`;
  el.innerHTML = `<span class="floating-reaction-emoji">${escapeHtml(emoji)}</span>${
    suffix ? `<span class="floating-reaction-name">${escapeHtml(suffix)}</span>` : ''
  }`;
  els.reactionLayer.appendChild(el);
  setTimeout(() => el.remove(), 2350);
}

// ==================== YOUTUBE DISCOVER, AUTOCOMPLETE & SEARCH ====================

function hideSuggestions() {
  els.searchSuggestions.classList.add('hidden');
  els.searchSuggestions.innerHTML = '';
}

function setFeedMode(inSearch) {
  isInSearchMode = inSearch;
  els.discoverChips.classList.toggle('hidden', inSearch);
  els.searchFilterRow.classList.toggle('hidden', !inSearch);
  els.searchClearBtn.classList.toggle('hidden', !els.searchInput.value.trim());
}

async function loadDiscoverFeed(category = 'trending') {
  activeDiscoverCategory = category;
  setFeedMode(false);
  hideSuggestions();
  els.batchLinkBanner.classList.add('hidden');

  els.discoverChips.querySelectorAll('.chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.category === category);
  });

  if (searchAbortController) searchAbortController.abort();
  searchAbortController = new AbortController();
  const reqId = ++searchSeq;

  els.searchStatus.classList.remove('hidden');
  els.searchStatus.textContent =
    category === 'related' ? 'Loading related YouTube songs...' : 'Loading YouTube music feed...';
  showSearchSkeletons(4);

  try {
    let url = `/api/discover?category=${encodeURIComponent(category)}`;
    if (category === 'related' && roomState?.currentTrack?.id) {
      url = `/api/related?id=${encodeURIComponent(roomState.currentTrack.id)}`;
    }
    const res = await fetch(url, { signal: searchAbortController.signal });
    const data = await res.json();
    if (reqId !== searchSeq) return;
    if (!res.ok) throw new Error(data.error || 'Could not load feed');

    searchResults = data.items || [];
    if (!searchResults.length) {
      els.searchStatus.textContent = 'No videos loaded. Try searching any song above.';
      return;
    }
    els.searchStatus.classList.add('hidden');
    renderSearchResults();
  } catch (err) {
    if (err?.name === 'AbortError' || reqId !== searchSeq) return;
    els.searchStatus.textContent = 'Could not load feed. Search any song or paste a YouTube link.';
  }
}

async function fetchAutocomplete(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (query.length < 2 || query.includes('youtu')) {
    hideSuggestions();
    return;
  }

  if (suggestAbortController) suggestAbortController.abort();
  suggestAbortController = new AbortController();

  try {
    const res = await fetch(`/api/suggest?q=${encodeURIComponent(query)}`, {
      signal: suggestAbortController.signal,
    });
    if (!res.ok) return;
    const data = await res.json();
    const list = data.suggestions || [];
    if (!list.length || els.searchInput.value.trim() !== query) {
      hideSuggestions();
      return;
    }
    els.searchSuggestions.innerHTML = list
      .map(
        (s) =>
          `<button type="button" class="suggest-item" data-suggest="${escapeHtml(s)}"><span>⌕</span><span>${escapeHtml(
            s
          )}</span></button>`
      )
      .join('');
    els.searchSuggestions.classList.remove('hidden');
  } catch {
    // ignore aborted/failed autocomplete
  }
}

async function runYouTubeSearch(rawQuery, { filter = activeSearchFilter } = {}) {
  const query = String(rawQuery || '').trim();
  hideSuggestions();

  if (!query) {
    loadDiscoverFeed(activeDiscoverCategory);
    return;
  }

  activeSearchFilter = filter;
  setFeedMode(true);

  if (searchAbortController) searchAbortController.abort();
  searchAbortController = new AbortController();
  const reqId = ++searchSeq;

  els.searchStatus.classList.remove('hidden');
  els.searchStatus.textContent = `Searching YouTube for "${query}"...`;
  showSearchSkeletons(5);

  try {
    const res = await fetch(
      `/api/search?q=${encodeURIComponent(query)}&filter=${encodeURIComponent(filter)}`,
      { signal: searchAbortController.signal }
    );
    const data = await res.json();
    if (reqId !== searchSeq) return;
    if (!res.ok) {
      throw new Error(data.error || 'Search failed');
    }
    searchResults = data.items || [];
    if (!searchResults.length) {
      els.batchLinkBanner.classList.add('hidden');
      els.searchStatus.textContent = `No results found for "${query}".`;
      els.searchResults.innerHTML =
        '<div class="empty-list">Try another song name or paste a direct YouTube link or playlist URL.</div>';
      return;
    }

    // Show Play All / Queue All banner for playlists or multiple pasted links
    if (data.isPlaylist && searchResults.length > 1 && canControl()) {
      els.batchBannerTitle.textContent = data.playlistTitle || 'YouTube Playlist';
      els.batchBannerSub.textContent = `${searchResults.length} tracks ready`;
      els.batchLinkBanner.classList.remove('hidden');
    } else {
      els.batchLinkBanner.classList.add('hidden');
    }

    els.searchStatus.classList.add('hidden');
    renderSearchResults();
    els.searchResults.scrollTop = 0;
  } catch (err) {
    if (err?.name === 'AbortError' || reqId !== searchSeq) return;
    els.searchStatus.textContent = err.message || 'Search failed. Try again.';
  }
}

// ==================== PROGRESS BAR LOOP ====================

function updateSeekVisualFill(current, duration) {
  const pct = duration > 0 ? Math.max(0, Math.min(100, (current / duration) * 100)) : 0;
  els.seekSlider.style.background = `linear-gradient(to right, var(--accent) 0%, var(--accent) ${pct}%, rgba(255,255,255,0.28) ${pct}%, rgba(255,255,255,0.28) 100%)`;
}

function updateTimeLabels(current, duration) {
  els.timeCurrent.textContent = formatTime(current);
  if (duration > 0) {
    const remaining = Math.max(0, duration - current);
    els.timeRemaining.textContent = `-${formatTime(remaining)} / ${formatTime(duration)}`;
  } else {
    els.timeRemaining.textContent = roomState?.currentTrack?.durationText || 'LIVE';
  }
  updateSeekVisualFill(current, duration);
}

let optimisticSeekPos = null;
let optimisticSeekUntil = 0;

setInterval(() => {
  if (!roomState || !roomState.currentTrack || isSeekingLocally) return;
  const duration = syncPlayer.getDuration();
  const current =
    Date.now() < optimisticSeekUntil && optimisticSeekPos !== null
      ? optimisticSeekPos
      : syncPlayer.getCurrentTime();

  updateTimeLabels(current, duration);
  if (duration > 0) {
    els.seekSlider.max = String(Math.floor(duration));
    els.seekSlider.value = String(Math.min(duration, current));
  }
}, 250);

// ==================== SHARE INVITE ====================

async function shareInviteLink() {
  if (!roomState) return;
  const inviteUrl = `${window.location.origin}/?room=${roomState.code}`;
  const shareText = `Join "${roomState.name}" on Groic (Code: ${roomState.code})`;

  if (navigator.share) {
    try {
      await navigator.share({ title: `Groic · ${roomState.name}`, text: shareText, url: inviteUrl });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  try {
    await navigator.clipboard.writeText(inviteUrl);
    showToast(`Invite link copied (${roomState.code})`);
  } catch {
    prompt('Copy this room invite link:', inviteUrl);
  }
}

// ==================== EVENT LISTENERS ====================

function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
  });
  if (tabName === 'chat') {
    unreadChat = 0;
    updateBadges();
    els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
  }
}

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedControlChoice = btn.dataset.controlChoice || 'host';
    document.querySelectorAll('.seg-btn').forEach((b) => {
      const active = b === btn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
  });
});

els.createRoomForm.addEventListener('submit', (e) => {
  e.preventDefault();
  els.createRoomBtn.disabled = true;
  socket.emit(
    'room:create',
    {
      clientId,
      userName: getUserName(),
      roomName: els.roomNameInput.value.trim(),
      controlMode: selectedControlChoice,
    },
    (res) => {
      els.createRoomBtn.disabled = false;
      if (res?.error) return showToast(res.error);
      if (res?.state) enterRoomView(res.state);
    }
  );
});

function joinByCode(rawCode) {
  const code = extractRoomCode(rawCode);
  if (!code) {
    showToast('Enter a valid room code or invite link');
    return;
  }
  els.joinRoomBtn.disabled = true;
  socket.emit(
    'room:join',
    {
      code,
      clientId,
      userName: getUserName(),
    },
    (res) => {
      els.joinRoomBtn.disabled = false;
      if (res?.error) return showToast(res.error);
      if (res?.state) enterRoomView(res.state);
    }
  );
}

els.joinRoomForm.addEventListener('submit', (e) => {
  e.preventDefault();
  joinByCode(els.joinCodeInput.value);
});

els.inviteQuickJoin.addEventListener('click', () => {
  if (inviteCodeFromUrl) joinByCode(inviteCodeFromUrl);
});

els.recentRoomsList.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-recent-code]');
  if (!btn) return;
  const code = btn.dataset.recentCode;
  if (roomState && roomState.code === code) {
    restoreRoomFromHome();
  } else {
    joinByCode(code);
  }
});

els.homeLiveOpenBtn.addEventListener('click', () => {
  const mode = els.homeLiveBanner.dataset.mode;
  const code = els.homeLiveBanner.dataset.code;
  if (mode === 'active' && roomState) {
    restoreRoomFromHome();
  } else if (code) {
    joinByCode(code);
  }
});

els.homeLiveToggleBtn.addEventListener('click', () => {
  if (!roomState?.currentTrack || !canControl()) return;
  const pos = syncPlayer.getCurrentTime();
  const ev = roomState.playback.isPlaying ? 'player:pause' : 'player:play';
  socket.emit(ev, { position: pos });
});

els.homeLiveLeaveBtn.addEventListener('click', () => {
  socket.emit('room:leave', {}, () => {
    exitRoomView();
  });
});

els.minimizeRoomBtn.addEventListener('click', () => {
  minimizeRoomToHome();
});

els.leaveRoomBtn.addEventListener('click', () => {
  socket.emit('room:leave', {}, () => {
    exitRoomView();
  });
});

window.addEventListener('popstate', () => {
  if (roomState && !isRoomMinimized) {
    minimizeRoomToHome();
  }
});

els.roomCodeBtn.addEventListener('click', shareInviteLink);
els.shareRoomBtn.addEventListener('click', shareInviteLink);
els.copyLinkInlineBtn.addEventListener('click', shareInviteLink);

els.syncStatusBtn.addEventListener('click', () => {
  els.syncDot.className = 'status-dot syncing';
  els.syncLabel.textContent = 'Syncing';
  calibrateClock().then(() => {
    socket.emit('room:sync', (res) => {
      if (res?.ok && res.state) {
        applyFullRoomState(res.state, { forceSeek: true });
        showToast('Resynced with room');
      }
    });
  });
});

els.controlModeBtn.addEventListener('click', () => {
  if (!roomState) return;
  if (!isHost()) {
    showToast(
      roomState.controlMode === 'everyone'
        ? 'Everyone can control playback in this room'
        : 'Host-only mode: you can suggest tracks from Search'
    );
    return;
  }
  const nextMode = roomState.controlMode === 'everyone' ? 'host' : 'everyone';
  socket.emit('room:control-mode', { mode: nextMode }, (res) => {
    if (res?.error) showToast(res.error);
  });
});

els.emptySearchCta.addEventListener('click', () => {
  switchTab('search');
  els.searchInput.focus();
});

els.audioUnlockBtn.addEventListener('click', () => {
  syncPlayer.unlockAndSync();
});

let centerHudHideTimer = null;
function showCenterHudTemporarily() {
  if (!roomState?.currentTrack) return;
  els.videoCenterHud.classList.remove('hidden');
  clearTimeout(centerHudHideTimer);
  if (roomState.playback?.isPlaying) {
    centerHudHideTimer = setTimeout(() => {
      if (roomState?.playback?.isPlaying) {
        els.videoCenterHud.classList.add('hidden');
      }
    }, 3000);
  }
}

function hideCenterHud() {
  clearTimeout(centerHudHideTimer);
  if (roomState?.playback?.isPlaying) {
    els.videoCenterHud.classList.add('hidden');
  }
}

let sideFlashTimer = null;
let chainedDelta = 0;
let chainedSide = null;
let chainedResetTimer = null;

function showSideSeekFlash(side, totalDelta, { hideHud = true } = {}) {
  const isRight = side === 'right';
  const target = isRight ? els.seekRightFlash : els.seekLeftFlash;
  const other = isRight ? els.seekLeftFlash : els.seekRightFlash;
  if (hideHud) {
    clearTimeout(centerHudHideTimer);
    els.videoCenterHud.classList.add('hidden');
  }
  other.classList.add('hidden');
  target.textContent = isRight ? `${Math.abs(totalDelta)}s »` : `« ${Math.abs(totalDelta)}s`;
  target.classList.remove('hidden');
  clearTimeout(sideFlashTimer);
  sideFlashTimer = setTimeout(() => {
    target.classList.add('hidden');
  }, 850);
}

function performRelativeSeek(step, side, { showFlash = true, hideHud = true } = {}) {
  if (!roomState?.currentTrack) return;
  if (!canControl()) {
    notifyNotHost('seek');
    return;
  }

  chainedDelta = chainedSide === side ? chainedDelta + step : step;
  chainedSide = side;
  clearTimeout(chainedResetTimer);
  chainedResetTimer = setTimeout(() => {
    chainedDelta = 0;
    chainedSide = null;
  }, 950);

  const now = Date.now();
  const duration = syncPlayer.getDuration();
  const basePos =
    now < optimisticSeekUntil && optimisticSeekPos !== null
      ? optimisticSeekPos
      : syncPlayer.getCurrentTime();
  const nextPos = Math.max(
    0,
    duration > 0 ? Math.min(duration - 1, basePos + step) : basePos + step
  );
  optimisticSeekPos = nextPos;
  optimisticSeekUntil = now + 1100;

  if (showFlash) {
    showSideSeekFlash(side, chainedDelta, { hideHud });
  }
  updateTimeLabels(nextPos, duration);
  if (duration > 0) {
    els.seekSlider.value = String(Math.min(duration, nextPos));
  }
  socket.emit('player:seek', { position: nextPos });
}

let lastHostNoticeAt = 0;
function notifyNotHost(reason = 'playback') {
  const now = Date.now();
  if (now - lastHostNoticeAt < 1400) return;
  lastHostNoticeAt = now;
  if (reason === 'songs') {
    showToast("You're not the host — you can't skip or change songs. Use Suggest Song to request a track!");
  } else if (reason === 'seek') {
    showToast("You're not the host — timeline is locked. You can still change your own quality in ⚙ Settings.");
  } else if (reason === 'speed') {
    showToast("You're not the host — only the host can change playback speed.");
  } else {
    showToast("You're not the host — only the host can play or pause (ask host to switch to Everyone).");
  }
}

function toggleRoomPlayPause() {
  if (!roomState?.currentTrack) return;
  if (!canControl()) {
    notifyNotHost('playback');
    return;
  }
  const pos = syncPlayer.getCurrentTime();
  const pausing = roomState.playback.isPlaying;
  socket.emit(pausing ? 'player:pause' : 'player:play', { position: pos }, (res) => {
    if (res?.error) showToast(res.error);
  });
  showCenterHudTemporarily();
}

let lastTapAt = 0;
let lastTapSide = null;
let singleTapTimer = null;
let touchStartPoint = null;
let ignoreMouseUntil = 0;

function bindInstantTap(el, handler) {
  el.addEventListener(
    'touchend',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      ignoreMouseUntil = Date.now() + 500;
      handler(e);
    },
    { passive: false }
  );
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    if (Date.now() < ignoreMouseUntil) return;
    handler(e);
  });
}

bindInstantTap(els.videoCenterPlay, () => {
  toggleRoomPlayPause();
});

bindInstantTap(els.videoBack10Btn, () => {
  performRelativeSeek(-10, 'left', { showFlash: false });
  showCenterHudTemporarily();
});

bindInstantTap(els.videoFwd10Btn, () => {
  performRelativeSeek(10, 'right', { showFlash: false });
  showCenterHudTemporarily();
});

function handleVideoSurfaceTap(clientX) {
  if (!roomState?.currentTrack) return;

  // Close settings popover if open
  if (!els.videoSettingsPopover.classList.contains('hidden')) {
    els.videoSettingsPopover.classList.add('hidden');
    return;
  }

  const now = Date.now();
  const rect = els.videoTouchShield.getBoundingClientRect();
  const relX = (clientX - rect.left) / Math.max(1, rect.width);
  const side = relX < 0.38 ? 'left' : relX > 0.62 ? 'right' : 'center';

  // Double-tap left (< 38%) = -10s; double-tap right (> 62%) = +10s (420ms window)
  if (side !== 'center' && lastTapSide === side && now - lastTapAt < 420) {
    clearTimeout(singleTapTimer);
    lastTapAt = now;
    performRelativeSeek(side === 'right' ? 10 : -10, side);
    return;
  }

  lastTapAt = now;
  lastTapSide = side;
  clearTimeout(singleTapTimer);

  // Single tap on center immediately reveals/hides the Play/Pause HUD;
  // side tap waits 320ms so a quick double-tap doesn't flicker the HUD first,
  // and if HUD is already hidden, reveals it cleanly.
  const delayMs = side === 'center' ? 0 : 320;
  singleTapTimer = setTimeout(() => {
    if (!roomState?.currentTrack) return;
    const hudVisible = !els.videoCenterHud.classList.contains('hidden');
    if (hudVisible && roomState.playback?.isPlaying) {
      hideCenterHud();
    } else {
      showCenterHudTemporarily();
    }
  }, delayMs);
}

// Native touchstart/touchend for 100% reliable mobile taps & double-taps (Android WebView + iOS Safari)
els.videoTouchShield.addEventListener(
  'touchstart',
  (e) => {
    if (e.target.closest('#video-center-hud')) return;
    if (e.touches.length === 1) {
      touchStartPoint = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    } else {
      touchStartPoint = null;
    }
  },
  { passive: true }
);

els.videoTouchShield.addEventListener(
  'touchend',
  (e) => {
    if (e.target.closest('#video-center-hud')) return;
    if (!touchStartPoint || !e.changedTouches.length) return;
    const t = e.changedTouches[0];
    const moved = Math.hypot(t.clientX - touchStartPoint.x, t.clientY - touchStartPoint.y);
    touchStartPoint = null;
    if (moved > 28) return; // ignore accidental drags
    e.preventDefault();
    ignoreMouseUntil = Date.now() + 500;
    handleVideoSurfaceTap(t.clientX);
  },
  { passive: false }
);

// Mouse click fallback for desktop browsers
els.videoTouchShield.addEventListener('click', (e) => {
  if (Date.now() < ignoreMouseUntil) return;
  if (e.target.closest('#video-center-hud')) return;
  handleVideoSurfaceTap(e.clientX);
});

els.videoSettingsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  els.videoSettingsPopover.classList.toggle('hidden');
});

$('settings-close-btn')?.addEventListener('click', () => {
  els.videoSettingsPopover.classList.add('hidden');
});

document.addEventListener('click', (e) => {
  if (
    !els.videoSettingsPopover.classList.contains('hidden') &&
    !e.target.closest('#video-settings-popover') &&
    !e.target.closest('#video-settings-btn')
  ) {
    els.videoSettingsPopover.classList.add('hidden');
  }
});

els.speedOptions.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-speed]');
  if (!btn) return;
  if (!canControl()) {
    notifyNotHost('speed');
    return;
  }
  const rate = Number(btn.dataset.speed);
  socket.emit('player:rate', { rate }, (res) => {
    if (res?.error) showToast(res.error);
    else showToast(`Playback speed set to ${rate}×`);
  });
});

function syncQualityUI(q) {
  els.qualityOptions.querySelectorAll('[data-quality]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.quality === q);
  });
}

els.qualityOptions.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-quality]');
  if (!btn) return;
  const q = btn.dataset.quality;
  syncPlayer.setPreferredQuality(q);
  syncQualityUI(q);
  showToast(`Your video quality set to ${btn.textContent}`);
});

els.fullscreenBtn.addEventListener('click', () => {
  const target = els.playerStage.querySelector('.player-frame') || els.playerStage;
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  } else if (target.requestFullscreen) {
    target.requestFullscreen().catch(() => {});
  } else if (target.webkitRequestFullscreen) {
    target.webkitRequestFullscreen();
  }
});

els.compactModeBtn.addEventListener('click', () => {
  isCompactMode = !isCompactMode;
  els.playerStage.classList.toggle('is-compact', isCompactMode);
  els.compactModeBtn.classList.toggle('is-active', isCompactMode);
});

els.wakeLockBtn.addEventListener('click', async () => {
  const res = await syncPlayer.toggleWakeLock();
  if (!res.supported) {
    showToast('Screen Wake Lock is not supported in this browser');
    return;
  }
  els.wakeLockBtn.classList.toggle('is-active', res.active);
  showToast(res.active ? 'Screen will stay awake' : 'Screen sleep restored');
});

els.playPauseBtn.addEventListener('click', () => {
  toggleRoomPlayPause();
});

els.prevBtn.addEventListener('click', () => {
  if (!roomState?.currentTrack) return;
  if (!canControl()) {
    notifyNotHost('songs');
    return;
  }
  socket.emit('player:prev', {}, (res) => {
    if (res?.error) showToast(res.error);
    else if (res?.action === 'restarted') showToast('Restarted track (tap again for previous)');
  });
});

els.nextBtn.addEventListener('click', () => {
  if (!roomState?.currentTrack) return;
  if (!canControl()) {
    notifyNotHost('songs');
    return;
  }
  els.nextBtn.disabled = true;
  socket.emit('player:next', {}, (res) => {
    els.nextBtn.disabled = !roomState?.currentTrack;
    if (res?.error) showToast(res.error);
  });
});

els.loopBtn.addEventListener('click', () => {
  if (!roomState) return;
  if (!canControl()) {
    notifyNotHost('songs');
    return;
  }
  const order = ['off', 'track', 'queue'];
  const next = order[(order.indexOf(roomState.loopMode) + 1) % order.length];
  socket.emit('room:loop-mode', { mode: next }, (res) => {
    if (res?.error) showToast(res.error);
    else {
      showToast(
        next === 'track' ? 'Repeating current track' : next === 'queue' ? 'Repeating queue' : 'Repeat off'
      );
    }
  });
});

els.seekSlider.addEventListener('pointerdown', (e) => {
  if (roomState?.currentTrack && !canControl()) {
    e.preventDefault();
    notifyNotHost('seek');
  }
});

els.seekSlider.addEventListener('input', () => {
  if (!canControl()) {
    notifyNotHost('seek');
    els.seekSlider.value = String(Math.floor(syncPlayer.getCurrentTime()));
    return;
  }
  isSeekingLocally = true;
  const val = Number(els.seekSlider.value) || 0;
  updateTimeLabels(val, syncPlayer.getDuration());
});

els.seekSlider.addEventListener('change', () => {
  isSeekingLocally = false;
  if (!canControl()) {
    notifyNotHost('seek');
    return;
  }
  const target = Number(els.seekSlider.value) || 0;
  updateTimeLabels(target, syncPlayer.getDuration());
  socket.emit('player:seek', { position: target }, (res) => {
    if (res?.error) showToast(res.error);
  });
});

els.muteBtn.addEventListener('click', () => {
  const muted = syncPlayer.toggleMute();
  els.volOnIcon.classList.toggle('hidden', muted);
  els.volOffIcon.classList.toggle('hidden', !muted);
});

els.volumeSlider.addEventListener('input', () => {
  const val = Number(els.volumeSlider.value);
  syncPlayer.setVolume(val);
  const muted = val === 0;
  els.volOnIcon.classList.toggle('hidden', muted);
  els.volOffIcon.classList.toggle('hidden', !muted);
});

// Tabs
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// Search, Autocomplete & Discover Feed
els.searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  clearTimeout(suggestDebounce);
  els.searchInput.blur();
  runYouTubeSearch(els.searchInput.value);
});

els.searchInput.addEventListener('input', () => {
  const val = els.searchInput.value.trim();
  els.searchClearBtn.classList.toggle('hidden', !val);
  clearTimeout(suggestDebounce);

  if (!val) {
    hideSuggestions();
    loadDiscoverFeed(activeDiscoverCategory);
    return;
  }

  // If user pasted a YouTube link directly, resolve it immediately
  if (val.includes('youtu.be/') || val.includes('youtube.com/')) {
    hideSuggestions();
    runYouTubeSearch(val);
    return;
  }

  // Show live YouTube autocomplete suggestions instead of overwriting results mid-word
  suggestDebounce = setTimeout(() => fetchAutocomplete(val), 220);
});

els.searchClearBtn.addEventListener('click', () => {
  els.searchInput.value = '';
  els.searchClearBtn.classList.add('hidden');
  hideSuggestions();
  loadDiscoverFeed(activeDiscoverCategory);
  els.searchInput.focus();
});

els.pasteLinkBtn.addEventListener('click', async () => {
  try {
    const clip = (await navigator.clipboard.readText()).trim();
    if (clip) {
      els.searchInput.value = clip;
      els.searchClearBtn.classList.remove('hidden');
      runYouTubeSearch(clip);
      return;
    }
  } catch {
    // Fallback prompt if clipboard permission unavailable
  }
  const pasted = prompt('Paste YouTube song or playlist link(s):');
  if (pasted && pasted.trim()) {
    els.searchInput.value = pasted.trim();
    els.searchClearBtn.classList.remove('hidden');
    runYouTubeSearch(pasted.trim());
  }
});

els.searchSuggestions.addEventListener('click', (e) => {
  const item = e.target.closest('[data-suggest]');
  if (!item) return;
  const q = item.dataset.suggest || '';
  els.searchInput.value = q;
  els.searchClearBtn.classList.remove('hidden');
  runYouTubeSearch(q);
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-box-wrap')) {
    hideSuggestions();
  }
});

els.discoverChips.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-category]');
  if (!chip) return;
  loadDiscoverFeed(chip.dataset.category);
});

els.searchFilterRow.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-filter]');
  if (!chip) return;
  const filter = chip.dataset.filter || 'all';
  els.searchFilterRow.querySelectorAll('.chip').forEach((c) => {
    c.classList.toggle('active', c === chip);
  });
  runYouTubeSearch(els.searchInput.value, { filter });
});

els.searchResults.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const track = searchResults[Number(btn.dataset.idx)];
  if (!track) return;

  if (btn.dataset.action === 'play-now') {
    socket.emit('queue:play-now', { track }, (res) => {
      if (res?.error) showToast(res.error);
      else showToast(`Playing "${track.title}"`);
    });
  } else if (btn.dataset.action === 'enqueue') {
    socket.emit('queue:add', { track }, (res) => {
      if (res?.error) showToast(res.error);
      else if (res.mode === 'suggested') showToast('Sent suggestion to host');
      else if (res.mode === 'playing') showToast(`Playing "${track.title}"`);
      else showToast('Added to queue');
    });
  }
});

els.batchPlayAllBtn.addEventListener('click', () => {
  if (!searchResults.length) return;
  socket.emit('queue:add-batch', { tracks: searchResults, playNow: true }, (res) => {
    if (res?.error) showToast(res.error);
    else showToast(`Playing ${res.count} tracks from link`);
  });
});

els.batchQueueAllBtn.addEventListener('click', () => {
  if (!searchResults.length) return;
  socket.emit('queue:add-batch', { tracks: searchResults, playNow: false }, (res) => {
    if (res?.error) showToast(res.error);
    else showToast(`Added ${res.count} tracks to playlist`);
  });
});

function handleAutoplayToggle() {
  if (!roomState) return;
  if (!canControl()) {
    notifyNotHost('songs');
    return;
  }
  const nextVal = !roomState.autoplay;
  socket.emit('room:autoplay', { enabled: nextVal }, (res) => {
    if (res?.error) showToast(res.error);
    else showToast(nextVal ? 'Autoplay ON — plays related songs automatically' : 'Autoplay OFF');
  });
}

// Queue & Suggestions actions
els.autoplayToggleBtn.addEventListener('click', handleAutoplayToggle);
els.settingsAutoplayBtn.addEventListener('click', handleAutoplayToggle);

els.upNextAutoBody.addEventListener('click', (e) => {
  if (!e.target.closest('#play-auto-rec-btn')) return;
  if (!canControl()) {
    notifyNotHost('songs');
    return;
  }
  if (roomState?.upNextAuto) {
    socket.emit('queue:play-now', { track: roomState.upNextAuto });
  }
});

els.suggestionsList.addEventListener('click', (e) => {
  const playNow = e.target.closest('[data-sug-play]');
  if (playNow) {
    socket.emit('suggestion:approve', { uid: playNow.dataset.sugPlay, playNow: true }, (res) => {
      if (res?.error) showToast(res.error);
    });
    return;
  }
  const approve = e.target.closest('[data-sug-approve]');
  if (approve) {
    socket.emit('suggestion:approve', { uid: approve.dataset.sugApprove }, (res) => {
      if (res?.error) showToast(res.error);
    });
    return;
  }
  const dismiss = e.target.closest('[data-sug-dismiss]');
  if (dismiss) {
    socket.emit('suggestion:dismiss', { uid: dismiss.dataset.sugDismiss }, (res) => {
      if (res?.error) showToast(res.error);
    });
  }
});

els.queueList.addEventListener('click', (e) => {
  const playBtn = e.target.closest('[data-q-play]');
  if (playBtn) {
    socket.emit('queue:play-item', { uid: playBtn.dataset.qPlay });
    return;
  }
  const upBtn = e.target.closest('[data-q-up]');
  if (upBtn) {
    socket.emit('queue:move', { uid: upBtn.dataset.qUp, direction: 'up' });
    return;
  }
  const downBtn = e.target.closest('[data-q-down]');
  if (downBtn) {
    socket.emit('queue:move', { uid: downBtn.dataset.qDown, direction: 'down' });
    return;
  }
  const remBtn = e.target.closest('[data-q-remove]');
  if (remBtn) {
    socket.emit('queue:remove', { uid: remBtn.dataset.qRemove });
  }
});

els.clearQueueBtn.addEventListener('click', () => {
  socket.emit('queue:clear', {}, (res) => {
    if (res?.error) showToast(res.error);
  });
});

// Chat & Always-Visible Reactions
els.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = els.chatInput.value.trim();
  if (!text) return;
  els.chatInput.value = '';
  socket.emit('chat:send', { text }, (res) => {
    if (res?.error) showToast(res.error);
  });
});

document.querySelectorAll('.react-btn, .live-react-btn[data-emoji]').forEach((btn) => {
  btn.addEventListener('click', () => {
    socket.emit('chat:react', { emoji: btn.dataset.emoji });
    if (btn.closest('#more-react-tray')) {
      els.moreReactTray.classList.add('hidden');
      els.moreReactBtn.classList.remove('is-open');
      els.moreReactBtn.setAttribute('aria-expanded', 'false');
    }
  });
});

els.moreReactBtn.addEventListener('click', () => {
  const opening = els.moreReactTray.classList.contains('hidden');
  els.moreReactTray.classList.toggle('hidden', !opening);
  els.moreReactBtn.classList.toggle('is-open', opening);
  els.moreReactBtn.setAttribute('aria-expanded', String(opening));
});

// People actions
els.membersList.addEventListener('click', (e) => {
  const transferBtn = e.target.closest('[data-transfer-host]');
  if (!transferBtn) return;
  socket.emit('room:transfer-host', { targetClientId: transferBtn.dataset.transferHost }, (res) => {
    if (res?.error) showToast(res.error);
  });
});

// Visibility recovery: snap right back to exact live timestamp when returning to tab/app
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && roomState) {
    syncPlayer.reacquireWakeLockIfNeeded();
    socket.emit('room:sync', (res) => {
      if (res?.ok && res.state) {
        applyFullRoomState(res.state, { forceSeek: true });
      }
    });
  }
});

// ==================== BOOTSTRAP ====================

async function bootstrap() {
  els.userNameInput.value = getDefaultName();
  syncQualityUI(syncPlayer.preferredQuality || 'large');
  renderRecentRooms();
  refreshRecentRoomsLive();

  // Keep homepage live recent-rooms banner fresh every 15s while on the homepage
  setInterval(() => {
    if (!els.lobbyView.classList.contains('hidden')) {
      refreshRecentRoomsLive();
    }
  }, 15_000);

  if (window.GroicAndroid) {
    els.nativeAppBadge.classList.remove('hidden');
    els.nativeAppBadge.style.cursor = 'pointer';
    els.nativeAppBadge.title = 'Tap to change Groic server URL';
    els.nativeAppBadge.addEventListener('click', () => {
      window.GroicAndroid?.openServerSettings?.();
    });
  }

  // Register PWA Service Worker
  if ('serviceWorker' in navigator && !window.GroicAndroid) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // Detect room code from URL (?room=CODE or /r/CODE)
  const url = new URL(window.location.href);
  const pathMatch = url.pathname.match(/^\/(?:r|room)\/([A-Za-z0-9]+)/i);
  const detectedCode = extractRoomCode(url.searchParams.get('room') || pathMatch?.[1] || '');

  if (detectedCode) {
    inviteCodeFromUrl = detectedCode;
    els.joinCodeInput.value = detectedCode;
    try {
      const res = await fetch(`/api/room/${encodeURIComponent(detectedCode)}`);
      if (res.ok) {
        const preview = await res.json();
        els.invitePreview.classList.remove('hidden');
        els.inviteRoomName.textContent = `${preview.name} (${preview.code})`;
        const nowText = preview.currentTrack ? `Playing: ${preview.currentTrack.title}` : 'Ready to play';
        els.inviteRoomMeta.textContent = `${preview.memberCount} listening · ${nowText}`;
      }
    } catch {
      // ignore preview error
    }
  }

  // Show dedicated Android APK download card on the website homepage (hidden inside the Android app itself)
  if (!window.GroicAndroid) {
    try {
      const apkRes = await fetch('/api/apk');
      if (apkRes.ok) {
        const apk = await apkRes.json();
        if (apk.available) {
          const sizeLabel = apk.sizeBytes > 0 ? ` · ${(apk.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : '';
          const ver = apk.version && apk.version !== 'latest' ? apk.version : 'Latest';
          els.apkVersionPill.textContent = `${ver}${sizeLabel}`;
          els.apkDownloadLink.href = apk.url || '/download/groic.apk';
          els.apkDownloadCard.classList.remove('hidden');
        }
      }
    } catch {
      // ignore
    }
  }

  // Show local Wi-Fi URL tip when accessed on localhost so user can open on their phone easily
  if (['localhost', '127.0.0.1'].includes(window.location.hostname)) {
    try {
      const res = await fetch('/api/network');
      if (res.ok) {
        const info = await res.json();
        if (info.lanUrls?.length) {
          els.lanTip.innerHTML = `Open on your phone (same Wi-Fi): <code>${escapeHtml(
            info.lanUrls[0]
          )}</code>`;
          els.lanTip.classList.remove('hidden');
        }
      }
    } catch {
      // ignore
    }
  }
}

bootstrap();
