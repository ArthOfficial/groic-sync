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
    onGuestSeekBlocked,
    onDurationKnown,
    onEnded,
    onMediaAction,
    onOpenChatTab,
    onOpenQueueTab,
    onBackPress,
    onSyncStatus,
    onUnlockNeeded,
  }) {
    this.elementId = elementId;
    this.onUserPlay = onUserPlay;
    this.onUserPause = onUserPause;
    this.onUserSeek = onUserSeek;
    this.onGuestSeekBlocked = onGuestSeekBlocked;
    this.onDurationKnown = onDurationKnown;
    this.onEnded = onEnded;
    this.onMediaAction = onMediaAction;
    this.onOpenChatTab = onOpenChatTab;
    this.onOpenQueueTab = onOpenQueueTab;
    this.onBackPress = onBackPress;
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
    this.reportedDurationUid = null;
    this.lastSeekNonce = -1;
    this.suppressEventsUntil = 0;
    this.lastLoadOrPlayAt = 0;
    this.lastBufferingAt = 0;
    this.lastPlayingAt = 0;
    this.lastAutoSeekAt = 0;
    this.baseRate = 1;
    this.activeCatchupRate = 1;
    this.preferredQuality = localStorage.getItem('groic_video_quality') || 'large'; // 480p default
    this.lastSamplePos = null;
    this.lastSampleAt = 0;
    this.lastSampleState = -1;
    this.autoplayCheckTimer = null;
    this.wakeLock = null;
    this.wakeLockWanted = false;
    this.bgWatchdog = null;
    this.seekDetectorTimer = null;

    this.bindMediaSession();
    this.bindAndroidBridge();
    this.startBackgroundWatchdog();
  }

  setPreferredQuality(quality) {
    const allowed = ['default', 'small', 'medium', 'large', 'hd720'];
    const q = allowed.includes(quality) ? quality : 'large';
    this.preferredQuality = q;
    try {
      localStorage.setItem('groic_video_quality', q);
    } catch {
      // ignore
    }
    this.applyPreferredQuality();
  }

  applyPreferredQuality() {
    if (!this.isReady || !this.player) return;
    const q = this.preferredQuality;
    try {
      if (q === 'default') {
        if (typeof this.player.setPlaybackQualityRange === 'function') {
          this.player.setPlaybackQualityRange('small', 'hd720');
        }
        if (typeof this.player.setPlaybackQuality === 'function') {
          this.player.setPlaybackQuality('default');
        }
      } else {
        if (typeof this.player.setPlaybackQualityRange === 'function') {
          this.player.setPlaybackQualityRange(q, q);
        }
        if (typeof this.player.setPlaybackQuality === 'function') {
          this.player.setPlaybackQuality(q);
        }
      }
    } catch {
      // ignore YouTube API quirks
    }
  }

  resetSeekSample() {
    this.lastSamplePos = null;
    this.lastSampleAt = 0;
    this.lastSampleState = -1;
  }

  startIframeSeekDetector() {
    if (this.seekDetectorTimer) return;
    // Detects deliberate user seeks inside YouTube's own iframe (double-tap +/-10s or dragging red bar)
    // by measuring sudden local playback jumps — cleanly distinct from network buffering!
    this.seekDetectorTimer = setInterval(() => {
      if (!this.isReady || !this.player || !this.currentTrack) {
        this.resetSeekSample();
        return;
      }

      const now = Date.now();
      const ytState = this.player.getPlayerState?.();
      const pos = this.getCurrentTime();

      if (now < this.suppressEventsUntil || ytState === 3 || ytState === -1 || ytState === 5) {
        this.lastSamplePos = pos;
        this.lastSampleAt = now;
        this.lastSampleState = ytState;
        return;
      }

      if (this.lastSamplePos !== null && (this.lastSampleState === 1 || this.lastSampleState === 2)) {
        const dtSec = (now - this.lastSampleAt) / 1000;
        if (dtSec > 0.05 && dtSec < 2.0) {
          const expected =
            this.lastSamplePos + (this.lastSampleState === 1 ? dtSec * this.activeCatchupRate : 0);
          const jump = Math.abs(pos - expected);

          // A real double-tap (+/-10s) or timeline drag jumps >= 3.2s within 250ms;
          // buffering only stalls forward progress (jump ~ 0.25s) and resolution switches stay at same second.
          if (jump >= 3.2) {
            if (this.canControl) {
              this.lastLoadOrPlayAt = now;
              this.lastAutoSeekAt = now;
              this.suppressLocalEvents(1400);
              this.onUserSeek?.(pos);
            } else {
              // Guest tried to scrub/double-tap timeline in host-only mode -> snap back to room time!
              const targetPos = this.getTargetPosition();
              this.suppressLocalEvents(1400);
              this.player.seekTo(targetPos, true);
              this.onGuestSeekBlocked?.();
            }
            this.lastSamplePos = pos;
            this.lastSampleAt = now;
            this.lastSampleState = ytState;
            return;
          }
        }
      }

      this.lastSamplePos = pos;
      this.lastSampleAt = now;
      this.lastSampleState = ytState;
    }, 250);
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
        this.suppressLocalEvents(1400);
        try {
          this.player.playVideo();
        } catch {
          // ignore
        }
      }
    }, 2500);
  }

  setSafePlaybackRate(rate) {
    if (!this.isReady || !this.player || typeof this.player.setPlaybackRate !== 'function') return;
    if (this.activeCatchupRate === rate) return;
    try {
      this.player.setPlaybackRate(rate);
      this.activeCatchupRate = rate;
    } catch {
      // ignore unsupported rate
    }
  }

  reconcileDrift(targetPos, { forceHardSeek = false } = {}) {
    if (!this.isReady || !this.player || !this.currentTrack) return 'synced';

    const now = Date.now();
    const actualPos = this.getCurrentTime();
    const signedDrift = targetPos - actualPos; // positive = behind, negative = ahead
    const absDrift = Math.abs(signedDrift);

    if (forceHardSeek) {
      this.setSafePlaybackRate(this.baseRate);
      this.lastLoadOrPlayAt = now;
      this.lastAutoSeekAt = now;
      this.suppressLocalEvents(2000);
      this.player.seekTo(targetPos, true);
      return 'resynced';
    }

    // Zone 1: < 1.2s drift -> leave buffer completely untouched for smooth playback
    if (absDrift < 1.2) {
      if (absDrift < 0.55 && this.activeCatchupRate !== this.baseRate) {
        this.setSafePlaybackRate(this.baseRate);
      }
      return 'synced';
    }

    // Zone 2: 1.2s to 3.8s drift -> gentle speed nudge relative to room speed (ZERO buffer flush!)
    if (absDrift <= 3.8) {
      const nudge = Number(
        Math.max(0.5, Math.min(2, this.baseRate + (signedDrift > 0 ? 0.08 : -0.08))).toFixed(2)
      );
      this.setSafePlaybackRate(nudge);
      return 'catching-up';
    }

    // Zone 3: > 3.8s drift -> hard seek with 8s cooldown & buffer-lead compensation
    const canHardSeek =
      now - this.lastAutoSeekAt > 8_000 &&
      now - this.lastLoadOrPlayAt > 3500 &&
      now - this.lastBufferingAt > 3000;

    if (canHardSeek) {
      this.setSafePlaybackRate(this.baseRate);
      this.lastAutoSeekAt = now;
      this.lastLoadOrPlayAt = now;
      this.resetSeekSample();
      this.suppressLocalEvents(2000);
      const leadTarget = this.targetPlayback.isPlaying ? targetPos + 0.45 * this.baseRate : targetPos;
      this.player.seekTo(leadTarget, true);
      return 'resynced';
    }

    // While on hard-seek cooldown, still gently nudge playback rate toward target
    const softNudge = Number(
      Math.max(0.5, Math.min(2, this.baseRate + (signedDrift > 0 ? 0.12 : -0.12))).toFixed(2)
    );
    this.setSafePlaybackRate(softNudge);
    return 'catching-up';
  }

  async init() {
    if (this.player) return;
    const YT = await loadYouTubeIframeAPI();
    this.player = new YT.Player(this.elementId, {
      height: '100%',
      width: '100%',
      playerVars: {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        fs: 0,
        iv_load_policy: 3,
        modestbranding: 1,
        playsinline: 1,
        rel: 0,
        enablejsapi: 1,
        origin: window.location.origin,
      },
      events: {
        onReady: () => {
          this.isReady = true;
          this.applyPreferredQuality();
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
    const nextBaseRate = Number(this.targetPlayback.rate) || 1;
    const rateChanged = nextBaseRate !== this.baseRate;
    this.baseRate = nextBaseRate;

    this.updateMediaSession();
    this.notifyAndroidBridge();

    if (!this.isReady || !this.player) {
      this.pendingState = { track, playback, canControl };
      return;
    }

    if (rateChanged) {
      this.setSafePlaybackRate(this.baseRate);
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
      this.activeCatchupRate = this.baseRate;
      this.resetSeekSample();
      this.lastLoadOrPlayAt = Date.now();
      this.lastAutoSeekAt = Date.now();
      this.suppressLocalEvents(3200);
      if (this.targetPlayback.isPlaying) {
        this.player.loadVideoById({
          videoId: track.id,
          startSeconds: targetPos,
          suggestedQuality: this.preferredQuality,
        });
        this.applyPreferredQuality();
        this.setSafePlaybackRate(this.baseRate);
        this.scheduleAutoplayCheck();
      } else {
        this.player.cueVideoById({
          videoId: track.id,
          startSeconds: targetPos,
          suggestedQuality: this.preferredQuality,
        });
        this.onUnlockNeeded?.(false);
      }
      this.onSyncStatus?.('synced', 'Synced');
      return;
    }

    // Same video — reconcile play/pause state & drift smoothly without flushing YouTube's buffer
    const ytState = this.player.getPlayerState?.();
    const shouldSeek = forceSeek || hasNewSeekNonce;

    if (this.targetPlayback.isPlaying) {
      const outcome = this.reconcileDrift(targetPos, { forceHardSeek: shouldSeek });
      if (ytState !== 1 && ytState !== 3) {
        this.lastLoadOrPlayAt = Date.now();
        this.suppressLocalEvents(2000);
        this.player.playVideo();
        this.scheduleAutoplayCheck();
      }
      this.onSyncStatus?.(
        outcome === 'catching-up' ? 'syncing' : 'synced',
        outcome === 'resynced' ? 'Resynced' : outcome === 'catching-up' ? 'Syncing' : 'Synced'
      );
    } else {
      this.setSafePlaybackRate(1);
      this.onUnlockNeeded?.(false);
      if (ytState === 1 || ytState === 3) {
        this.suppressLocalEvents(1200);
        this.player.pauseVideo();
      }
      if (shouldSeek || Math.abs(this.getCurrentTime() - targetPos) > 1.2) {
        this.suppressLocalEvents(1000);
        this.player.seekTo(targetPos, true);
      }
      this.onSyncStatus?.('synced', 'Paused');
    }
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
    const outcome = this.reconcileDrift(targetPos, { forceHardSeek: false });

    if (ytState !== 1) {
      this.suppressLocalEvents(1400);
      this.player.playVideo();
      this.scheduleAutoplayCheck();
    } else if (outcome === 'catching-up') {
      this.onSyncStatus?.('syncing', 'Syncing');
    } else if (outcome === 'resynced') {
      this.onSyncStatus?.('syncing', 'Resyncing');
      setTimeout(() => this.onSyncStatus?.('synced', 'Synced'), 800);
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
      this.suppressLocalEvents(1400);
      this.applyPreferredQuality();
      this.onSyncStatus?.('syncing', 'Buffering');
      return;
    }

    if (state === 1) {
      this.lastPlayingAt = now;
      this.applyPreferredQuality();
      if (this.activeCatchupRate === this.baseRate) {
        this.setSafePlaybackRate(this.baseRate);
      }
      // Report exact YouTube duration back to server so server-side Autoplay always knows track end
      if (this.currentTrack && this.reportedDurationUid !== this.currentTrack.uid) {
        const dur = Math.floor(Number(this.player?.getDuration?.()) || 0);
        if (dur >= 5) {
          this.reportedDurationUid = this.currentTrack.uid;
          this.onDurationKnown?.(this.currentTrack.uid, dur);
        }
      }
      this.onUnlockNeeded?.(false);
      this.onSyncStatus?.('synced', 'Synced');
    }

    if (state === 0 && this.currentTrack) {
      this.onEnded?.(this.currentTrack.uid);
      return;
    }

    if (now < this.suppressEventsUntil) {
      return;
    }

    const pos = this.getCurrentTime();

    if (state === 1) {
      // Playing triggered inside YouTube iframe.
      if (this.canControl) {
        if (!this.targetPlayback.isPlaying) {
          this.onUserPlay?.(pos);
        }
      } else if (!this.targetPlayback.isPlaying) {
        // Guest clicked play in host-only mode -> snap back to host paused state
        this.suppressLocalEvents(800);
        this.player.pauseVideo();
      }
    } else if (state === 2) {
      // Paused inside YouTube iframe
      const recentlyStartedOrBuffered =
        now - this.lastLoadOrPlayAt < 1800 || now - this.lastBufferingAt < 1200;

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
        // Guest paused in host-only mode -> show Sync banner or resume
        setTimeout(() => {
          if (this.targetPlayback.isPlaying && this.player?.getPlayerState?.() === 2 && !document.hidden) {
            this.unlockAndSync();
          }
        }, 450);
      }
    }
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
    // Expose handler so the Kotlin Foreground Service & Notifications can drive the web app
    window.GroicBridge = {
      handleMediaAction: (action) => {
        if (action === 'play' || action === 'pause' || action === 'toggle' || action === 'next' || action === 'prev') {
          this.onMediaAction?.(action);
        }
      },
      openChatTab: () => {
        this.onOpenChatTab?.();
      },
      openQueueTab: () => {
        this.onOpenQueueTab?.();
      },
      handleBackPress: () => {
        return this.onBackPress ? this.onBackPress() : 'home';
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
