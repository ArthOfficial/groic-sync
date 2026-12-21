// Synchronized YouTube IFrame Player + Media Session + Wake Lock + Android Bridge

let ytApiPromise = null;

function loadYouTubeIframeAPI() {
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve) => {
    if (window.YT && typeof window.YT.Player === 'function') {
      resolve(window.YT);
      return;
    }
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevReady === 'function') prevReady();
      resolve(window.YT);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    document.head.appendChild(script);
  });
  return ytApiPromise;
}

export class SyncPlayer {
  constructor({
    elementId,
    onUserPlay,
    onUserPause,
    onUserSeek,
    onEnded,
    onMediaAction,
    onOpenChatTab,
    onSyncStatus,
    onUnlockNeeded,
  }) {
    this.elementId = elementId;
    this.onUserPlay = onUserPlay;
    this.onUserPause = onUserPause;
    this.onUserSeek = onUserSeek;
    this.onEnded = onEnded;
    this.onMediaAction = onMediaAction;
    this.onOpenChatTab = onOpenChatTab;
    this.onSyncStatus = onSyncStatus;
    this.onUnlockNeeded = onUnlockNeeded;

    this.player = null;
    this.isReady = false;
    this.pendingState = null;

    this.serverOffsetMs = 0; // serverTime - clientTime
    this.currentTrack = null;
    this.targetPlayback = { isPlaying: false, position: 0, updatedAt: Date.now(), rate: 1 };
    this.canControl = false;
    this.inRoom = false;

    this.loadedVideoId = null;
    this.lastSeekNonce = -1;
    this.suppressEventsUntil = 0;
    this.lastLoadOrPlayAt = 0;
    this.lastBufferingAt = 0;
    this.lastPlayingAt = 0;
    this.lastUserSeekCheckPos = 0;
    this.autoplayCheckTimer = null;
    this.wakeLock = null;
    this.wakeLockWanted = false;
    this.bgWatchdog = null;

    this.bindMediaSession();
    this.bindAndroidBridge();
    this.startBackgroundWatchdog();
  }

  setInRoom(inRoom) {
    this.inRoom = Boolean(inRoom);
    this.notifyAndroidBridge();
  }

  startBackgroundWatchdog() {
    if (this.bgWatchdog) return;
    // Inside Android background WebView, keep YouTube playing if Android/YouTube
    // tries to auto-pause on app switch while the room itself is still playing.
    this.bgWatchdog = setInterval(() => {
      if (!window.GroicAndroid) return;
      if (!this.isReady || !this.player || !this.currentTrack || !this.targetPlayback.isPlaying) {
        return;
      }
      if (Date.now() < this.suppressEventsUntil) return;
      const ytState = this.player.getPlayerState?.();
      if (ytState === 2 || ytState === 5) {
        const targetPos = this.getTargetPosition();
        this.suppressLocalEvents(1100);
        try {
          if (Math.abs(this.getCurrentTime() - targetPos) > 1.2) {
            this.player.seekTo(targetPos, true);
          }
          this.player.playVideo();
        } catch {
          // ignore
        }
      }
    }, 1500);
  }

  async init() {
    if (this.player) return;
    const YT = await loadYouTubeIframeAPI();
    this.player = new YT.Player(this.elementId, {
      height: '100%',
      width: '100%',
      playerVars: {
        autoplay: 0,
        controls: 1,
        modestbranding: 1,
        playsinline: 1,
        rel: 0,
        enablejsapi: 1,
        origin: window.location.origin,
      },
      events: {
        onReady: () => {
          this.isReady = true;
          if (this.pendingState) {
            const state = this.pendingState;
            this.pendingState = null;
            this.applyRoomState(state.track, state.playback, state.canControl, { forceSeek: true });
          }
        },
        onStateChange: (event) => this.handleYTStateChange(event),
        onError: (event) => {
          console.warn('[YouTube Player Error]', event?.data);
          this.onSyncStatus?.('error', 'Video restricted');
        },
      },
    });
  }

  setServerOffset(offsetMs) {
    this.serverOffsetMs = offsetMs;
  }

  getEstimatedServerNow() {
    return Date.now() + this.serverOffsetMs;
  }

  getTargetPosition() {
    if (!this.currentTrack) return 0;
    const base = Number(this.targetPlayback.position) || 0;
    let pos = base;
    if (this.targetPlayback.isPlaying) {
      const elapsedSec = Math.max(0, (this.getEstimatedServerNow() - this.targetPlayback.updatedAt) / 1000);
      pos = base + elapsedSec * (this.targetPlayback.rate || 1);
    }
    if (this.currentTrack.durationSec > 0) {
      pos = Math.min(pos, this.currentTrack.durationSec);
    }
    return Math.max(0, pos);
  }

  getCurrentTime() {
    if (this.isReady && this.player && typeof this.player.getCurrentTime === 'function') {
      const t = Number(this.player.getCurrentTime());
      if (Number.isFinite(t) && t >= 0) return t;
    }
    return this.getTargetPosition();
  }

  getDuration() {
    if (this.isReady && this.player && typeof this.player.getDuration === 'function') {
      const d = Number(this.player.getDuration());
      if (Number.isFinite(d) && d > 0) return d;
    }
    return Number(this.currentTrack?.durationSec) || 0;
  }

  suppressLocalEvents(ms = 900) {
    this.suppressEventsUntil = Math.max(this.suppressEventsUntil, Date.now() + ms);
  }

  applyRoomState(track, playback, canControl, { forceSeek = false } = {}) {
    this.canControl = Boolean(canControl);
    this.currentTrack = track || null;
    this.targetPlayback = playback || { isPlaying: false, position: 0, updatedAt: Date.now(), rate: 1 };

    this.updateMediaSession();
    this.notifyAndroidBridge();

    if (!this.isReady || !this.player) {
      this.pendingState = { track, playback, canControl };
      return;
    }

    clearTimeout(this.autoplayCheckTimer);

    if (!track) {
      this.loadedVideoId = null;
      this.suppressLocalEvents(1000);
      try {
        this.player.stopVideo();
      } catch {
        // ignore
      }
      this.onUnlockNeeded?.(false);
      this.onSyncStatus?.('synced', 'Idle');
      return;
    }

    const targetPos = this.getTargetPosition();
    const isNewVideo = this.loadedVideoId !== track.id;
    const incomingSeekNonce = Number(this.targetPlayback.seekNonce ?? -1);
    const hasNewSeekNonce =
      incomingSeekNonce >= 0 && incomingSeekNonce !== this.lastSeekNonce;
    if (incomingSeekNonce >= 0) {
      this.lastSeekNonce = incomingSeekNonce;
    }

    if (isNewVideo) {
      this.loadedVideoId = track.id;
      this.lastLoadOrPlayAt = Date.now();
      this.suppressLocalEvents(3200);
      if (this.targetPlayback.isPlaying) {
        this.player.loadVideoById({ videoId: track.id, startSeconds: targetPos });
        this.scheduleAutoplayCheck();
      } else {
        this.player.cueVideoById({ videoId: track.id, startSeconds: targetPos });
        this.onUnlockNeeded?.(false);
      }
      this.onSyncStatus?.('synced', 'Synced');
      return;
    }

    // Same video — reconcile play/pause state & drift
    const ytState = this.player.getPlayerState?.();
    const actualPos = this.getCurrentTime();
    const drift = Math.abs(actualPos - targetPos);
    const shouldSeek = forceSeek || hasNewSeekNonce;

    if (this.targetPlayback.isPlaying) {
      if (shouldSeek || drift > 0.75) {
        this.lastLoadOrPlayAt = Date.now();
        this.suppressLocalEvents(1800);
        this.player.seekTo(targetPos, true);
      }
      if (ytState !== 1 && ytState !== 3) {
        this.lastLoadOrPlayAt = Date.now();
        this.suppressLocalEvents(1800);
        this.player.playVideo();
        this.scheduleAutoplayCheck();
      }
    } else {
      this.onUnlockNeeded?.(false);
      if (ytState === 1 || ytState === 3) {
        this.suppressLocalEvents(1000);
        this.player.pauseVideo();
      }
      if (shouldSeek || drift > 0.5) {
        this.suppressLocalEvents(900);
        this.player.seekTo(targetPos, true);
      }
    }

    this.onSyncStatus?.('synced', drift > 0.75 ? 'Resynced' : 'Synced');
  }

  applySyncTick(playback, trackUid) {
    if (!this.currentTrack || this.currentTrack.uid !== trackUid) return;
    this.targetPlayback = playback;

    if (!this.isReady || !this.player || !playback.isPlaying) return;

    const ytState = this.player.getPlayerState?.();
    // Ignore drift adjustment while actively buffering
    if (ytState === 3) {
      this.onSyncStatus?.('syncing', 'Buffering');
      return;
    }

    const targetPos = this.getTargetPosition();
    const actualPos = this.getCurrentTime();
    const drift = Math.abs(actualPos - targetPos);

    if (drift > 0.85) {
      this.suppressLocalEvents(1000);
      this.player.seekTo(targetPos, true);
      this.onSyncStatus?.('syncing', 'Resyncing');
      setTimeout(() => this.onSyncStatus?.('synced', 'Synced'), 600);
    } else if (ytState !== 1) {
      this.suppressLocalEvents(1000);
      this.player.playVideo();
      this.scheduleAutoplayCheck();
    } else {
      this.onSyncStatus?.('synced', 'Synced');
    }
  }

  scheduleAutoplayCheck() {
    clearTimeout(this.autoplayCheckTimer);
    this.autoplayCheckTimer = setTimeout(() => {
      if (!this.isReady || !this.player || !this.targetPlayback.isPlaying) return;
      const state = this.player.getPlayerState?.();
      // -1 (unstarted), 2 (paused), 5 (cued) when room is playing => browser blocked autoplay
      if (state === -1 || state === 2 || state === 5) {
        this.onUnlockNeeded?.(true);
      } else {
        this.onUnlockNeeded?.(false);
      }
    }, 1100);
  }

  unlockAndSync() {
    if (!this.isReady || !this.player || !this.currentTrack) return;
    this.onUnlockNeeded?.(false);
    const targetPos = this.getTargetPosition();
    this.suppressLocalEvents(1300);
    try {
      this.player.unMute();
      this.player.seekTo(targetPos, true);
      if (this.targetPlayback.isPlaying) {
        this.player.playVideo();
      }
    } catch {
      // ignore
    }
  }

  handleYTStateChange(event) {
    const state = event?.data;
    const now = Date.now();

    if (state === 3) {
      // Buffering: extend suppression so load/seek buffering never echoes an accidental pause
      this.lastBufferingAt = now;
      this.suppressLocalEvents(1600);
      this.onSyncStatus?.('syncing', 'Buffering');
      return;
    }

    if (state === 1) {
      this.lastPlayingAt = now;
      this.onUnlockNeeded?.(false);
      this.onSyncStatus?.('synced', 'Synced');
    }

    if (state === 0 && this.currentTrack) {
      this.onEnded?.(this.currentTrack.uid);
      return;
    }

    if (now < this.suppressEventsUntil) {
      this.lastUserSeekCheckPos = this.getCurrentTime();
      return;
    }

    const pos = this.getCurrentTime();

    if (state === 1) {
      // Playing triggered inside YouTube iframe
      if (this.canControl) {
        const driftFromTarget = Math.abs(pos - this.getTargetPosition());
        if (!this.targetPlayback.isPlaying) {
          this.onUserPlay?.(pos);
        } else if (driftFromTarget > 1.8) {
          this.onUserSeek?.(pos);
        }
      } else if (!this.targetPlayback.isPlaying) {
        // Guest clicked play in host-only mode -> snap back to host paused state
        this.suppressLocalEvents(800);
        this.player.pauseVideo();
      }
    } else if (state === 2) {
      // Paused inside YouTube iframe
      const recentlyStartedOrBuffered =
        now - this.lastLoadOrPlayAt < 3800 || now - this.lastBufferingAt < 2200;

      if (this.targetPlayback.isPlaying && (recentlyStartedOrBuffered || window.__groicAppInBackground || document.hidden)) {
        // Involuntary mobile/background/buffering pause — NEVER broadcast pause to the room!
        if (window.GroicAndroid) {
          this.suppressLocalEvents(1200);
          try {
            this.player.playVideo();
          } catch {
            // ignore
          }
        } else if (!document.hidden) {
          this.onUnlockNeeded?.(true);
        }
        return;
      }

      if (this.canControl) {
        if (this.targetPlayback.isPlaying) {
          this.onUserPause?.(pos);
        }
      } else if (this.targetPlayback.isPlaying && !document.hidden) {
        // In host-only mode while visible, gently resync back to host
        setTimeout(() => {
          if (this.targetPlayback.isPlaying && this.player?.getPlayerState?.() === 2 && !document.hidden) {
            this.unlockAndSync();
          }
        }, 450);
      }
    }

    this.lastUserSeekCheckPos = pos;
  }

  setVolume(val) {
    const clamped = Math.max(0, Math.min(100, Number(val) || 0));
    if (this.isReady && this.player) {
      this.player.setVolume(clamped);
      if (clamped > 0 && this.player.isMuted?.()) {
        this.player.unMute();
      }
    }
  }

  toggleMute() {
    if (!this.isReady || !this.player) return false;
    if (this.player.isMuted?.()) {
      this.player.unMute();
      return false;
    }
    this.player.mute();
    return true;
  }

  isMuted() {
    return Boolean(this.isReady && this.player?.isMuted?.());
  }

  // ==================== MEDIA SESSION & BACKGROUND SUPPORT ====================

  bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const handlers = [
      ['play', () => this.onMediaAction?.('play')],
      ['pause', () => this.onMediaAction?.('pause')],
      ['previoustrack', () => this.onMediaAction?.('prev')],
      ['nexttrack', () => this.onMediaAction?.('next')],
      [
        'seekto',
        (details) => {
          if (typeof details?.seekTime === 'number') {
            this.onMediaAction?.('seek', details.seekTime);
          }
        },
      ],
    ];

    for (const [action, fn] of handlers) {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch {
        // Action unsupported on this browser
      }
    }
  }

  updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    if (!this.currentTrack) {
      navigator.mediaSession.playbackState = 'none';
      return;
    }

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.currentTrack.title,
        artist: this.currentTrack.channel,
        album: 'Groic Listen Together',
        artwork: [
          { src: this.currentTrack.thumbnail, sizes: '480x360', type: 'image/jpeg' },
        ],
      });
      navigator.mediaSession.playbackState = this.targetPlayback.isPlaying ? 'playing' : 'paused';

      const duration = this.getDuration();
      const position = Math.min(this.getTargetPosition(), duration || Infinity);
      if (duration > 0 && typeof navigator.mediaSession.setPositionState === 'function') {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: 1,
          position,
        });
      }
    } catch {
      // Ignore browser-specific MediaSession quirks
    }
  }

  bindAndroidBridge() {
    // Expose handler so the Kotlin Foreground Service & Chat Notifications can drive the web app
    window.GroicBridge = {
      handleMediaAction: (action) => {
        if (action === 'play' || action === 'pause' || action === 'toggle' || action === 'next' || action === 'prev') {
          this.onMediaAction?.(action);
        }
      },
      openChatTab: () => {
        this.onOpenChatTab?.();
      },
    };
  }

  notifyAndroidBridge() {
    const bridge = window.GroicAndroid;
    if (!bridge || typeof bridge.updatePlayback !== 'function') return;
    try {
      bridge.updatePlayback(
        JSON.stringify({
          inRoom: Boolean(this.inRoom),
          hasTrack: Boolean(this.currentTrack),
          title: this.currentTrack?.title || '',
          artist: this.currentTrack?.channel || 'Groic Room',
          thumbnail: this.currentTrack?.thumbnail || '',
          isPlaying: Boolean(this.currentTrack && this.targetPlayback.isPlaying),
        })
      );
    } catch {
      // ignore bridge errors
    }
  }

  async toggleWakeLock() {
    if (!('wakeLock' in navigator)) return { supported: false, active: false };
    if (this.wakeLock) {
      this.wakeLockWanted = false;
      try {
        await this.wakeLock.release();
      } catch {
        // ignore
      }
      this.wakeLock = null;
      return { supported: true, active: false };
    }
    try {
      this.wakeLockWanted = true;
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
      return { supported: true, active: true };
    } catch {
      this.wakeLockWanted = false;
      return { supported: true, active: false };
    }
  }

  async reacquireWakeLockIfNeeded() {
    if (this.wakeLockWanted && !this.wakeLock && 'wakeLock' in navigator && !document.hidden) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
      } catch {
        // ignore
      }
    }
  }
}
