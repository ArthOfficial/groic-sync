import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomManager, normalizeRoomCode } from '../server/rooms.js';
import { extractVideoId, formatDuration } from '../server/youtube.js';

const SAMPLE_TRACK_A = {
  id: 'dQw4w9WgXcQ',
  title: 'Sample Track A',
  channel: 'Artist A',
  durationSec: 212,
  durationText: '3:32',
  thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
};

const SAMPLE_TRACK_B = {
  id: 'jfKfPfyJRdk',
  title: 'Lofi Beats Radio',
  channel: 'Lofi Girl',
  durationSec: 180,
  durationText: '3:00',
  thumbnail: 'https://i.ytimg.com/vi/jfKfPfyJRdk/hqdefault.jpg',
};

test('extractVideoId handles standard, short, music, shorts, and raw IDs', () => {
  assert.equal(extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://youtu.be/jfKfPfyJRdk?si=abc'), 'jfKfPfyJRdk');
  assert.equal(extractVideoId('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://youtube.com/shorts/jfKfPfyJRdk'), 'jfKfPfyJRdk');
  assert.equal(extractVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('lofi chill beats'), null);
});

test('formatDuration formats minutes and hours properly', () => {
  assert.equal(formatDuration(0), 'LIVE');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
});

test('RoomManager enforces host-only controls, suggestions, and everyone toggle', () => {
  const manager = new RoomManager();
  const room = manager.createRoom({
    name: 'Test Room',
    hostClientId: 'host-1',
    hostSocketId: 'sock-1',
    hostName: 'Alex',
    controlMode: 'host',
  });

  assert.equal(normalizeRoomCode(room.code), room.code);
  assert.equal(room.members.size, 1);

  manager.joinRoom({
    code: room.code,
    clientId: 'guest-1',
    socketId: 'sock-2',
    name: 'Sam',
  });
  assert.equal(room.members.size, 2);

  // Host plays a track
  const playRes = manager.playNow(room, SAMPLE_TRACK_A, 'host-1');
  assert.ok(!playRes.error);
  assert.equal(room.currentTrack.id, SAMPLE_TRACK_A.id);
  assert.equal(room.playback.isPlaying, true);

  // Guest cannot pause in host-only mode
  const guestPause = manager.setPlaybackState(room, { isPlaying: false, position: 10 }, 'guest-1');
  assert.ok(guestPause.error);

  // Guest enqueuing in host-only mode creates a suggestion
  const sugRes = manager.enqueueTrack(room, SAMPLE_TRACK_B, 'guest-1');
  assert.equal(sugRes.mode, 'suggested');
  assert.equal(room.suggestions.length, 1);

  // Host approves suggestion -> moves to queue
  const approveRes = manager.approveSuggestion(room, room.suggestions[0].uid, 'host-1');
  assert.ok(!approveRes.error);
  assert.equal(room.suggestions.length, 0);
  assert.equal(room.queue.length, 1);

  // Host switches controlMode to everyone -> guest can now pause and seek
  manager.setControlMode(room, 'everyone', 'host-1');
  const guestSeek = manager.seek(room, 42, 'guest-1');
  assert.ok(!guestSeek.error);
  assert.equal(room.playback.position, 42);

  // Next track advances from queue cleanly
  const nextRes = manager.nextTrack(room, 'guest-1');
  assert.ok(!nextRes.error);
  assert.equal(room.currentTrack.id, SAMPLE_TRACK_B.id);
  assert.equal(room.queue.length, 0);
});

test('RoomManager computes live playback position and handles duplicate ended events', () => {
  const manager = new RoomManager();
  const room = manager.createRoom({
    name: 'Sync Check',
    hostClientId: 'host-1',
    hostSocketId: 'sock-1',
    hostName: 'Host',
    controlMode: 'host',
  });

  manager.playNow(room, SAMPLE_TRACK_A, 'host-1');
  manager.enqueueTrack(room, SAMPLE_TRACK_B, 'host-1');

  const firstUid = room.currentTrack.uid;
  const startTs = room.playback.updatedAt;
  const posAfter5s = manager.getLivePosition(room, startTs + 5000);
  assert.ok(Math.abs(posAfter5s - 5) < 0.01);

  // First ended advances to Track B
  const firstEnd = manager.nextTrack(room, 'host-1', { fromEnded: true, endedTrackUid: firstUid });
  assert.ok(!firstEnd.ignored);
  assert.equal(room.currentTrack.id, SAMPLE_TRACK_B.id);

  // Duplicate ended from second client for old track UID is ignored
  const dupEnd = manager.nextTrack(room, 'host-1', { fromEnded: true, endedTrackUid: firstUid });
  assert.equal(dupEnd.ignored, true);
  assert.equal(room.currentTrack.id, SAMPLE_TRACK_B.id);
});
