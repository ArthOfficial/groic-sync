import crypto from 'node:crypto';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MEMBER_COLORS = [
  '#f97316',
  '#ef4444',
  '#14b8a6',
  '#38bdf8',
  '#f59e0b',
  '#10b981',
  '#ec4899',
  '#fb7185',
];

const HOST_GRACE_MS = 45_000;
const EMPTY_ROOM_TTL_MS = 10 * 60_000;
const MAX_MESSAGES = 80;
const MAX_HISTORY = 25;
const MAX_QUEUE = 100;

function generateCode(existingRooms) {
  for (let attempt = 0; attempt < 30; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    if (!existingRooms.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function makeUid() {
  return crypto.randomBytes(6).toString('hex');
}

function sanitizeText(value, maxLen, fallback = '') {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

export function normalizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

export class RoomManager {
  constructor(onRoomUpdated) {
    this.rooms = new Map();
    this.socketIndex = new Map(); // socketId -> { code, clientId }
    this.onRoomUpdated = onRoomUpdated || (() => {});
  }

  getRoom(rawCode) {
    const code = normalizeRoomCode(rawCode);
    return this.rooms.get(code) || null;
  }

  getRoomCount() {
    return this.rooms.size;
  }

  getActivePlayingRooms() {
    const playing = [];
    for (const room of this.rooms.values()) {
      if (room.currentTrack && room.playback.isPlaying && this.getOnlineMemberCount(room) > 0) {
        playing.push(room);
      }
    }
    return playing;
  }

  getOnlineMemberCount(room) {
    let count = 0;
    for (const member of room.members.values()) {
      if (member.online) count++;
    }
    return count;
  }

  getLivePosition(room, now = Date.now()) {
    if (!room.currentTrack) return 0;
    const base = Number(room.playback.position) || 0;
    let pos = base;
    if (room.playback.isPlaying) {
      const elapsedSec = Math.max(0, (now - room.playback.updatedAt) / 1000);
      pos = base + elapsedSec * (room.playback.rate || 1);
    }
    if (room.currentTrack.durationSec > 0) {
      pos = Math.min(pos, room.currentTrack.durationSec);
    }
    return Math.max(0, Number(pos.toFixed(3)));
  }

  canControl(room, clientId) {
    if (!room || !clientId) return false;
    if (room.controlMode === 'everyone') return room.members.has(clientId);
    return room.hostId === clientId;
  }

  createRoom({ name, hostClientId, hostSocketId, hostName, controlMode }) {
    const code = generateCode(this.rooms);
    const safeHostName = sanitizeText(hostName, 24, 'Host');
    const safeRoomName = sanitizeText(name, 40, `${safeHostName}'s Room`);
    const safeControlMode = controlMode === 'everyone' ? 'everyone' : 'host';
    const now = Date.now();

    const room = {
      code,
      name: safeRoomName,
      hostId: hostClientId,
      controlMode: safeControlMode,
      loopMode: 'off', // 'off' | 'track' | 'queue'
      autoplay: true,
      createdAt: now,
      emptySince: null,
      seq: 1,
      currentTrack: null,
      playback: {
        isPlaying: false,
        position: 0,
        updatedAt: now,
        rate: 1,
        seekNonce: 0,
      },
      queue: [],
      history: [],
      suggestions: [],
      upNextAuto: null,
      advancingUid: null,
      members: new Map(),
      messages: [],
    };

    const member = {
      clientId: hostClientId,
      socketId: hostSocketId,
      name: safeHostName,
      color: MEMBER_COLORS[0],
      joinedAt: now,
      rttMs: 0,
      online: true,
      disconnectTimer: null,
    };

    room.members.set(hostClientId, member);
    this.rooms.set(code, room);
    this.socketIndex.set(hostSocketId, { code, clientId: hostClientId });

    this.pushSystemMessage(room, `${safeHostName} created the room`);
    return room;
  }

  joinRoom({ code: rawCode, clientId, socketId, name }) {
    const room = this.getRoom(rawCode);
    if (!room) return null;

    const safeName = sanitizeText(name, 24, 'Listener');
    const now = Date.now();
    room.emptySince = null;

    let member = room.members.get(clientId);
    const wasOnline = Boolean(member?.online);

    if (member) {
      if (member.disconnectTimer) {
        clearTimeout(member.disconnectTimer);
        member.disconnectTimer = null;
      }
      if (member.socketId && member.socketId !== socketId) {
        this.socketIndex.delete(member.socketId);
      }
      member.socketId = socketId;
      member.name = safeName;
      member.online = true;
    } else {
      const color = MEMBER_COLORS[room.members.size % MEMBER_COLORS.length];
      member = {
        clientId,
        socketId,
        name: safeName,
        color,
        joinedAt: now,
        rttMs: 0,
        online: true,
        disconnectTimer: null,
      };
      room.members.set(clientId, member);
    }

    // If room had no online host, promote this joiner
    const currentHost = room.members.get(room.hostId);
    if (!currentHost || !currentHost.online) {
      room.hostId = clientId;
    }

    this.socketIndex.set(socketId, { code: room.code, clientId });

    if (!wasOnline) {
      this.pushSystemMessage(room, `${safeName} joined`);
    }
    room.seq++;
    return room;
  }

  leaveBySocket(socketId, { immediate = false } = {}) {
    const binding = this.socketIndex.get(socketId);
    if (!binding) return null;
    this.socketIndex.delete(socketId);

    const room = this.rooms.get(binding.code);
    if (!room) return null;

    const member = room.members.get(binding.clientId);
    if (!member || member.socketId !== socketId) return null;

    if (immediate) {
      return this.removeMember(room, binding.clientId, true);
    }

    member.online = false;
    member.socketId = null;

    if (member.disconnectTimer) clearTimeout(member.disconnectTimer);
    const graceMs = room.hostId === binding.clientId ? HOST_GRACE_MS : 15_000;
    member.disconnectTimer = setTimeout(() => {
      this.removeMember(room, binding.clientId, false);
    }, graceMs);

    if (this.getOnlineMemberCount(room) === 0) {
      room.emptySince = Date.now();
    }

    room.seq++;
    return room;
  }

  removeMember(room, clientId, notifyNow) {
    const member = room.members.get(clientId);
    if (!member) return room;

    if (member.disconnectTimer) {
      clearTimeout(member.disconnectTimer);
      member.disconnectTimer = null;
    }
    if (member.socketId) {
      this.socketIndex.delete(member.socketId);
    }

    const memberName = member.name;
    room.members.delete(clientId);
    this.pushSystemMessage(room, `${memberName} left`);

    // Hand over host if host left
    if (room.hostId === clientId) {
      const nextHost =
        Array.from(room.members.values()).find((m) => m.online) ||
        Array.from(room.members.values())[0];
      if (nextHost) {
        room.hostId = nextHost.clientId;
        this.pushSystemMessage(room, `${nextHost.name} is now the host`);
      }
    }

    if (this.getOnlineMemberCount(room) === 0) {
      room.emptySince = Date.now();
      room.playback.position = this.getLivePosition(room);
      room.playback.isPlaying = false;
      room.playback.updatedAt = Date.now();
    }

    room.seq++;
    if (!notifyNow) {
      this.onRoomUpdated(room);
    }
    return room;
  }

  cleanupEmptyRooms() {
    const now = Date.now();
    for (const [code, room] of this.rooms.entries()) {
      if (
        this.getOnlineMemberCount(room) === 0 &&
        room.emptySince &&
        now - room.emptySince > EMPTY_ROOM_TTL_MS
      ) {
        for (const member of room.members.values()) {
          if (member.disconnectTimer) clearTimeout(member.disconnectTimer);
        }
        this.rooms.delete(code);
      }
    }
  }

  sanitizeTrack(rawTrack, addedByName) {
    const id = String(rawTrack?.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;
    return {
      uid: makeUid(),
      id,
      title: sanitizeText(rawTrack.title, 120, 'YouTube Track'),
      channel: sanitizeText(rawTrack.channel, 60, 'YouTube'),
      durationSec: Math.max(0, Math.floor(Number(rawTrack.durationSec) || 0)),
      durationText: sanitizeText(rawTrack.durationText, 16, ''),
      startSeconds: Math.max(0, Math.floor(Number(rawTrack.startSeconds) || 0)),
      thumbnail:
        typeof rawTrack.thumbnail === 'string' && rawTrack.thumbnail.startsWith('https://')
          ? rawTrack.thumbnail
          : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      addedBy: sanitizeText(addedByName, 24, 'Listener'),
      addedAt: Date.now(),
    };
  }

  playNow(room, rawTrack, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can control playback' };
    const member = room.members.get(clientId);
    const track = this.sanitizeTrack(rawTrack, member?.name);
    if (!track) return { error: 'Invalid YouTube track' };

    if (room.currentTrack) {
      room.history.push(room.currentTrack);
      if (room.history.length > MAX_HISTORY) room.history.shift();
    }

    room.currentTrack = track;
    room.upNextAuto = null;
    room.advancingUid = null;
    room.playback = {
      isPlaying: true,
      position: track.startSeconds || 0,
      updatedAt: Date.now(),
      rate: 1,
      seekNonce: (room.playback.seekNonce || 0) + 1,
    };
    room.seq++;
    this.pushSystemMessage(room, `${member?.name || 'Someone'} played "${track.title}"`);
    return { room };
  }

  enqueueTrack(room, rawTrack, clientId, { playNext = false } = {}) {
    if (!this.canControl(room, clientId)) {
      return this.suggestTrack(room, rawTrack, clientId);
    }
    const member = room.members.get(clientId);
    const track = this.sanitizeTrack(rawTrack, member?.name);
    if (!track) return { error: 'Invalid YouTube track' };

    if (!room.currentTrack) {
      room.currentTrack = track;
      room.playback = {
        isPlaying: true,
        position: track.startSeconds || 0,
        updatedAt: Date.now(),
        rate: 1,
        seekNonce: (room.playback.seekNonce || 0) + 1,
      };
      room.seq++;
      this.pushSystemMessage(room, `${member?.name || 'Someone'} started "${track.title}"`);
      return { room, mode: 'playing' };
    }

    if (room.queue.length >= MAX_QUEUE) {
      return { error: `Queue is full (${MAX_QUEUE} songs max)` };
    }

    if (playNext) {
      room.queue.unshift(track);
    } else {
      room.queue.push(track);
    }
    room.seq++;
    return { room, mode: 'queued' };
  }

  addBatch(room, rawTracks, clientId, { playNow = false } = {}) {
    if (!Array.isArray(rawTracks) || !rawTracks.length) {
      return { error: 'No tracks provided' };
    }
    if (!this.canControl(room, clientId)) {
      // Guest suggesting first track of pasted list
      return this.suggestTrack(room, rawTracks[0], clientId);
    }
    const member = room.members.get(clientId);
    const valid = rawTracks
      .map((t) => this.sanitizeTrack(t, member?.name))
      .filter(Boolean)
      .slice(0, 30);

    if (!valid.length) return { error: 'No valid YouTube tracks found' };

    const shouldStartFirst = playNow || !room.currentTrack;
    let remaining = valid;

    if (shouldStartFirst) {
      const [first, ...rest] = valid;
      if (room.currentTrack) {
        room.history.push(room.currentTrack);
        if (room.history.length > MAX_HISTORY) room.history.shift();
      }
      room.currentTrack = first;
      room.playback = {
        isPlaying: true,
        position: first.startSeconds || 0,
        updatedAt: Date.now(),
        rate: 1,
        seekNonce: (room.playback.seekNonce || 0) + 1,
      };
      remaining = rest;
    }

    const slotsLeft = Math.max(0, MAX_QUEUE - room.queue.length);
    const toQueue = remaining.slice(0, slotsLeft);
    room.queue.push(...toQueue);
    room.seq++;
    this.pushSystemMessage(
      room,
      `${member?.name || 'Someone'} added ${valid.length} ${valid.length === 1 ? 'track' : 'tracks'} from link`
    );
    return { room, count: valid.length, mode: shouldStartFirst ? 'playing' : 'queued' };
  }

  suggestTrack(room, rawTrack, clientId) {
    const member = room.members.get(clientId);
    if (!member) return { error: 'Not in room' };
    const track = this.sanitizeTrack(rawTrack, member.name);
    if (!track) return { error: 'Invalid YouTube track' };
    if (room.suggestions.length >= 25) {
      return { error: 'Suggestion inbox is full' };
    }
    room.suggestions.push(track);
    room.seq++;
    this.pushSystemMessage(room, `${member.name} suggested "${track.title}"`);
    return { room, mode: 'suggested', suggestion: track };
  }

  approveSuggestion(room, uid, clientId, { playNow = false } = {}) {
    if (!this.canControl(room, clientId)) return { error: 'Only host can approve suggestions' };
    const idx = room.suggestions.findIndex((s) => s.uid === uid);
    if (idx === -1) return { error: 'Suggestion no longer available' };
    const [track] = room.suggestions.splice(idx, 1);

    if (playNow || !room.currentTrack) {
      if (room.currentTrack) {
        room.history.push(room.currentTrack);
        if (room.history.length > MAX_HISTORY) room.history.shift();
      }
      room.currentTrack = track;
      room.playback = {
        isPlaying: true,
        position: 0,
        updatedAt: Date.now(),
        rate: room.playback.rate || 1,
        seekNonce: (room.playback.seekNonce || 0) + 1,
      };
    } else {
      room.queue.push(track);
    }
    room.seq++;
    return { room };
  }

  dismissSuggestion(room, uid, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only host can dismiss suggestions' };
    room.suggestions = room.suggestions.filter((s) => s.uid !== uid);
    room.seq++;
    return { room };
  }

  setPlaybackState(room, { isPlaying, position }, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can control playback' };
    if (!room.currentTrack) return { error: 'No song loaded' };

    const now = Date.now();
    const nextPos =
      typeof position === 'number' && Number.isFinite(position)
        ? Math.max(0, position)
        : this.getLivePosition(room, now);

    room.playback = {
      ...room.playback,
      isPlaying: Boolean(isPlaying),
      position:
        room.currentTrack.durationSec > 0
          ? Math.min(nextPos, room.currentTrack.durationSec)
          : nextPos,
      updatedAt: now,
      rate: room.playback.rate || 1,
      seekNonce: room.playback.seekNonce || 0,
    };
    room.seq++;
    return { room };
  }

  seek(room, position, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can seek the timeline' };
    if (!room.currentTrack) return { error: 'No song loaded' };
    const safePos = Math.max(0, Number(position) || 0);
    room.playback = {
      ...room.playback,
      position:
        room.currentTrack.durationSec > 0
          ? Math.min(safePos, room.currentTrack.durationSec)
          : safePos,
      updatedAt: Date.now(),
      seekNonce: (room.playback.seekNonce || 0) + 1,
    };
    room.seq++;
    return { room };
  }

  setPlaybackRate(room, rawRate, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can change playback speed' };
    const allowed = [0.5, 0.75, 1, 1.25, 1.5, 2];
    const rate = allowed.includes(Number(rawRate)) ? Number(rawRate) : null;
    if (!rate) return { error: 'Unsupported playback speed' };

    const now = Date.now();
    const livePos = this.getLivePosition(room, now);
    room.playback = {
      ...room.playback,
      position: livePos,
      updatedAt: now,
      rate,
    };
    room.seq++;
    const member = room.members.get(clientId);
    this.pushSystemMessage(room, `${member?.name || 'Host'} set playback speed to ${rate}×`);
    return { room };
  }

  nextTrack(room, clientId, { fromEnded = false, endedTrackUid = null } = {}) {
    if (!fromEnded && !this.canControl(room, clientId)) {
      return { error: 'Only the host can skip tracks' };
    }
    if (!room.currentTrack) return { room };

    // Prevent duplicate auto-advance from multiple clients firing `ended` for the same track
    if (fromEnded && endedTrackUid && room.currentTrack.uid !== endedTrackUid) {
      return { ignored: true };
    }

    const now = Date.now();
    if (fromEnded && room.loopMode === 'track') {
      room.playback = {
        isPlaying: true,
        position: 0,
        updatedAt: now,
        rate: 1,
        seekNonce: (room.playback.seekNonce || 0) + 1,
      };
      room.seq++;
      return { room };
    }

    const finished = room.currentTrack;
    room.history.push(finished);
    if (room.history.length > MAX_HISTORY) room.history.shift();

    if (room.loopMode === 'queue') {
      room.queue.push({ ...finished, uid: makeUid() });
    }

    const next = room.queue.shift() || null;
    room.currentTrack = next;
    room.upNextAuto = null;
    room.advancingUid = null;
    room.playback = {
      isPlaying: Boolean(next),
      position: next?.startSeconds || 0,
      updatedAt: now,
      rate: room.playback.rate || 1,
      seekNonce: (room.playback.seekNonce || 0) + 1,
    };
    room.seq++;
    return { room, finished };
  }

  prevTrack(room, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can go back' };
    const now = Date.now();
    const livePos = this.getLivePosition(room, now);

    // If > 5s into the song (or no history exists), restart current song from 0:00;
    // pressing Previous again immediately jumps to the previous song in history.
    if (room.currentTrack && (livePos > 5 || room.history.length === 0)) {
      room.playback = {
        ...room.playback,
        isPlaying: true,
        position: 0,
        updatedAt: now,
        seekNonce: (room.playback.seekNonce || 0) + 1,
      };
      room.seq++;
      return { room, action: 'restarted' };
    }

    const prev = room.history.pop();
    if (!prev) return { room };

    if (room.currentTrack) {
      room.queue.unshift(room.currentTrack);
    }
    room.currentTrack = prev;
    room.playback = {
      isPlaying: true,
      position: 0,
      updatedAt: now,
      rate: 1,
      seekNonce: (room.playback.seekNonce || 0) + 1,
    };
    room.seq++;
    return { room, action: 'previous' };
  }

  playFromQueue(room, uid, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can control playback' };
    const idx = room.queue.findIndex((item) => item.uid === uid);
    if (idx === -1) return { error: 'Track not found in queue' };
    const [track] = room.queue.splice(idx, 1);

    if (room.currentTrack) {
      room.history.push(room.currentTrack);
      if (room.history.length > MAX_HISTORY) room.history.shift();
    }
    room.currentTrack = track;
    room.playback = {
      isPlaying: true,
      position: 0,
      updatedAt: Date.now(),
      rate: 1,
      seekNonce: (room.playback.seekNonce || 0) + 1,
    };
    room.seq++;
    return { room };
  }

  removeQueueItem(room, uid, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can edit the queue' };
    room.queue = room.queue.filter((item) => item.uid !== uid);
    room.seq++;
    return { room };
  }

  moveQueueItem(room, uid, direction, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can reorder the queue' };
    const idx = room.queue.findIndex((item) => item.uid === uid);
    if (idx === -1) return { room };
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= room.queue.length) return { room };
    const [item] = room.queue.splice(idx, 1);
    room.queue.splice(targetIdx, 0, item);
    room.seq++;
    return { room };
  }

  clearQueue(room, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can clear the queue' };
    room.queue = [];
    room.seq++;
    return { room };
  }

  setControlMode(room, mode, clientId) {
    if (room.hostId !== clientId) return { error: 'Only the host can change room permissions' };
    const nextMode = mode === 'everyone' ? 'everyone' : 'host';
    room.controlMode = nextMode;
    room.seq++;
    this.pushSystemMessage(
      room,
      nextMode === 'everyone'
        ? 'Everyone in the room can now control playback & queue'
        : 'Playback controls locked to host only'
    );
    return { room };
  }

  setLoopMode(room, mode, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can change repeat mode' };
    if (!['off', 'track', 'queue'].includes(mode)) return { error: 'Invalid loop mode' };
    room.loopMode = mode;
    room.seq++;
    return { room };
  }

  setAutoplay(room, enabled, clientId) {
    if (!this.canControl(room, clientId)) return { error: 'Only the host can toggle Autoplay' };
    room.autoplay = Boolean(enabled);
    room.seq++;
    return { room };
  }

  setUpNextAuto(room, forTrackUid, rawTrack) {
    if (!room || !room.currentTrack || room.currentTrack.uid !== forTrackUid) return false;
    const track = rawTrack ? this.sanitizeTrack(rawTrack, 'Autoplay') : null;
    room.upNextAuto = track;
    room.seq++;
    return true;
  }

  updateTrackDuration(room, trackUid, durationSec) {
    if (!room || !room.currentTrack || room.currentTrack.uid !== trackUid) return false;
    const dur = Math.floor(Number(durationSec) || 0);
    if (dur < 5 || dur > 86400) return false;
    if (room.currentTrack.durationSec === dur) return false;
    room.currentTrack.durationSec = dur;
    return true;
  }

  playAutoRelated(room, rawTrack) {
    const track = this.sanitizeTrack(rawTrack, 'Autoplay');
    if (!track) return { error: 'Invalid track' };
    room.currentTrack = track;
    room.upNextAuto = null;
    room.advancingUid = null;
    room.playback = {
      isPlaying: true,
      position: 0,
      updatedAt: Date.now(),
      rate: room.playback.rate || 1,
      seekNonce: (room.playback.seekNonce || 0) + 1,
    };
    room.seq++;
    this.pushSystemMessage(room, `Autoplay started "${track.title}"`);
    return { room };
  }

  transferHost(room, targetClientId, clientId) {
    if (room.hostId !== clientId) return { error: 'Only the current host can transfer host' };
    const target = room.members.get(targetClientId);
    if (!target || !target.online) return { error: 'Member is not online' };
    room.hostId = targetClientId;
    room.seq++;
    this.pushSystemMessage(room, `${target.name} is now the host`);
    return { room };
  }

  updateMemberRtt(room, clientId, rttMs) {
    const member = room.members.get(clientId);
    if (!member) return;
    member.rttMs = Math.max(0, Math.min(9999, Math.round(Number(rttMs) || 0)));
  }

  addChatMessage(room, clientId, rawText) {
    const member = room.members.get(clientId);
    if (!member) return null;
    const text = sanitizeText(rawText, 320);
    if (!text) return null;

    const msg = {
      id: makeUid(),
      type: 'chat',
      clientId,
      sender: member.name,
      color: member.color,
      text,
      at: Date.now(),
    };
    room.messages.push(msg);
    if (room.messages.length > MAX_MESSAGES) room.messages.shift();
    return msg;
  }

  pushSystemMessage(room, text) {
    const msg = {
      id: makeUid(),
      type: 'system',
      text,
      at: Date.now(),
    };
    room.messages.push(msg);
    if (room.messages.length > MAX_MESSAGES) room.messages.shift();
    return msg;
  }

  serializeRoom(room) {
    const now = Date.now();
    const members = Array.from(room.members.values())
      .filter((m) => m.online)
      .map((m) => ({
        clientId: m.clientId,
        name: m.name,
        color: m.color,
        isHost: m.clientId === room.hostId,
        rttMs: m.rttMs,
      }));

    return {
      code: room.code,
      name: room.name,
      hostId: room.hostId,
      controlMode: room.controlMode,
      loopMode: room.loopMode,
      autoplay: room.autoplay,
      seq: room.seq,
      serverTime: now,
      currentTrack: room.currentTrack,
      playback: {
        ...room.playback,
        livePosition: this.getLivePosition(room, now),
      },
      queue: room.queue,
      suggestions: room.suggestions,
      upNextAuto: room.upNextAuto,
      hasHistory: room.history.length > 0,
      members,
      messages: room.messages,
    };
  }
}
